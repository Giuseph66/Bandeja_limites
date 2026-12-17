import { rm } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { runCommand } from "./command.mjs";
import { fetchProfile, refreshCredentials, isExpired } from "./oauth.mjs";
import {
  ACCOUNTS_DIR,
  INDEX_PATH,
  backupCredentials,
  ensureVault,
  fingerprint,
  isUsableCredentials,
  liveConfigPath,
  liveCredentialsPath,
  readJsonFile,
  slugify,
  withConfigLock,
  withLock,
  writeJsonAtomic,
} from "./vault.mjs";

const PROVIDER = "claude";
const EMPTY_INDEX = { version: 1, activeId: null, accounts: [] };

/**
 * Chaves do `.claude.json` que pertencem a uma conta específica e por isso
 * viajam junto na troca. O que é mapa indexado por uuid (passesEligibilityCache,
 * groveConfigCache, fableOverageConsentV2, hasShownOpus46Notice) fica de fora:
 * já convive com várias contas sozinho.
 */
const IDENTITY_KEYS = ["oauthAccount", "userID", "cachedUsageUtilization"];

export function accountDir(id) {
  return join(ACCOUNTS_DIR, PROVIDER, id);
}

export function accountCredentialsPath(id) {
  return join(accountDir(id), ".credentials.json");
}

export async function loadIndex() {
  const index = await readJsonFile(INDEX_PATH);
  if (!index || !Array.isArray(index.accounts)) return { ...EMPTY_INDEX };
  return { ...EMPTY_INDEX, ...index, accounts: index.accounts.filter((account) => account?.id) };
}

async function saveIndex(index) {
  await ensureVault();
  await writeJsonAtomic(INDEX_PATH, { ...index, updatedAt: new Date().toISOString() });
}

export async function readLiveCredentials() {
  return readJsonFile(liveCredentialsPath());
}

export async function readAccountCredentials(id) {
  return readJsonFile(accountCredentialsPath(id));
}

async function writeAccountCredentials(id, credentials) {
  await writeJsonAtomic(accountCredentialsPath(id), credentials);
}

export function accountIdentityPath(id) {
  return join(accountDir(id), "identity.json");
}

/**
 * A identidade (e-mail, org, plano) não vem do token — ele é opaco. Vem do
 * `.claude.json`. Trocar só a credencial deixaria o Claude Code reportando a
 * conta anterior, então ela é guardada e trocada junto.
 */
export async function readLiveIdentity(configPath = liveConfigPath()) {
  const config = await readJsonFile(configPath);
  if (!config) return null;

  const identity = {};
  for (const key of IDENTITY_KEYS) {
    if (config[key] !== undefined) identity[key] = config[key];
  }
  return identity.oauthAccount ? identity : null;
}

export async function readAccountIdentity(id) {
  return readJsonFile(accountIdentityPath(id));
}

async function writeAccountIdentity(id, identity) {
  if (!identity) return;
  await writeJsonAtomic(accountIdentityPath(id), identity);
}

/**
 * Mescla só as chaves de identidade no `.claude.json`, preservando projetos,
 * MCP e o resto do estado — que continuam compartilhados entre as contas.
 */
async function applyIdentity(identity) {
  if (!identity?.oauthAccount) return false;

  return withConfigLock(async () => {
    const configPath = liveConfigPath();
    const config = await readJsonFile(configPath);
    if (!config) return false;

    const merged = { ...config };
    for (const key of IDENTITY_KEYS) {
      if (identity[key] === undefined) delete merged[key];
      else merged[key] = identity[key];
    }

    await writeJsonAtomic(configPath, merged);

    // O Claude Code pode ter regravado o config entre a leitura e o rename,
    // desfazendo a troca sem erro nenhum. Confere antes de dar por feito.
    const written = await readJsonFile(configPath);
    if (written?.oauthAccount?.accountUuid !== identity.oauthAccount.accountUuid) {
      throw new Error("O .claude.json foi reescrito durante a troca. Feche sessões do Claude Code e tente de novo.");
    }
    return true;
  });
}

/**
 * Pergunta ao próprio Claude Code quem está logado num config dir. É a
 * identidade autoritativa: o arquivo de credencial não carrega e-mail.
 */
export async function identifyConfigDir(configDir = null) {
  const result = await runCommand("claude", ["auth", "status", "--json"], {
    env: configDir ? { ...process.env, CLAUDE_CONFIG_DIR: configDir } : process.env,
    timeout: 15_000,
  });

  try {
    const status = JSON.parse(result.stdout);
    return status?.loggedIn ? status : { loggedIn: false, ...status };
  } catch {
    return { loggedIn: false, unavailable: true };
  }
}

function describeAccount(account, { active = false } = {}) {
  return {
    id: account.id,
    label: account.label,
    email: account.email || null,
    orgName: account.orgName || null,
    orgId: account.orgId || null,
    plan: account.plan || null,
    authMethod: account.authMethod || null,
    addedAt: account.addedAt || null,
    lastUsedAt: account.lastUsedAt || null,
    lastSyncedAt: account.lastSyncedAt || null,
    needsLogin: Boolean(account.needsLogin),
    active,
  };
}

export async function listAccounts() {
  const index = await loadIndex();
  return {
    activeId: index.activeId,
    takeover: index.takeover || null,
    accounts: index.accounts.map((account) => describeAccount(account, { active: account.id === index.activeId })),
  };
}

function uniqueId(index, base) {
  const slug = slugify(base);
  if (!index.accounts.some((account) => account.id === slug)) return slug;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${slug}-${suffix}`;
    if (!index.accounts.some((account) => account.id === candidate)) return candidate;
  }
}

function accountFromStatus(id, label, status, credentials) {
  const now = new Date().toISOString();
  return {
    id,
    provider: PROVIDER,
    label: label || status?.email || id,
    email: status?.email || null,
    orgId: status?.orgId || null,
    orgName: status?.orgName || null,
    plan: status?.subscriptionType || credentials?.claudeAiOauth?.subscriptionType || null,
    authMethod: status?.authMethod || null,
    addedAt: now,
    lastSyncedAt: now,
    fingerprint: fingerprint(credentials),
  };
}

/**
 * Adota a credencial que já está ativa no ~/.claude como uma conta do cofre.
 * Roda sozinho na primeira execução para o usuário nunca ficar sem a conta atual.
 */
export async function captureLiveAccount({ label = null } = {}) {
  return withLock(async () => {
    const credentials = await readLiveCredentials();
    if (!isUsableCredentials(credentials)) {
      throw new Error("Nenhuma credencial válida em ~/.claude/.credentials.json para capturar.");
    }

    const index = await loadIndex();
    const liveFingerprint = fingerprint(credentials);
    const existing = index.accounts.find((account) => account.fingerprint === liveFingerprint);
    if (existing) {
      index.activeId = existing.id;
      await saveIndex(index);
      return { created: false, account: describeAccount(existing, { active: true }) };
    }

    const status = await identifyConfigDir();
    const byEmail = status?.email
      ? index.accounts.find((account) => account.email && account.email === status.email)
      : null;

    const identity = await readLiveIdentity();

    if (byEmail) {
      byEmail.fingerprint = liveFingerprint;
      byEmail.lastSyncedAt = new Date().toISOString();
      index.activeId = byEmail.id;
      await writeAccountCredentials(byEmail.id, credentials);
      await writeAccountIdentity(byEmail.id, identity);
      await saveIndex(index);
      return { created: false, account: describeAccount(byEmail, { active: true }) };
    }

    const id = uniqueId(index, label || status?.email || "conta");
    const account = accountFromStatus(id, label, status, credentials);
    account.lastUsedAt = account.addedAt;

    await writeAccountCredentials(id, credentials);
    await writeAccountIdentity(id, identity);
    index.accounts.push(account);
    index.activeId = id;
    await saveIndex(index);
    return { created: true, account: describeAccount(account, { active: true }) };
  });
}

/**
 * Mantém o cofre em dia com o que o Claude Code escreveu sozinho: ele renova o
 * access token no lugar e pode rotacionar o refresh token. Sem esse espelho,
 * a cópia guardada envelhece e a conta exigiria login de novo.
 */
async function findByUuid(index, accountUuid) {
  if (!accountUuid) return null;
  for (const account of index.accounts) {
    const stored = await readAccountIdentity(account.id);
    if (stored?.oauthAccount?.accountUuid === accountUuid) return account;
  }
  return null;
}

export async function syncActiveAccount({ status = null } = {}) {
  // Token que o cofre não conhece foi renovado pelo Claude Code — ou por uma
  // sessão antiga ainda presa à conta anterior. Só o servidor diz de quem é.
  // A consulta vai à rede, por isso fica fora da trava do cofre.
  const snapshot = await readLiveCredentials();
  const known = (await loadIndex()).accounts.some((account) => account.fingerprint === fingerprint(snapshot));
  const profile = isUsableCredentials(snapshot) && !known
    ? await fetchProfile(snapshot.claudeAiOauth.accessToken).catch(() => null)
    : null;

  return withLock(async () => {
    const index = await loadIndex();
    if (index.accounts.length === 0) return { synced: false, reason: "Cofre vazio." };

    const credentials = await readLiveCredentials();
    if (!isUsableCredentials(credentials)) return { synced: false, reason: "Sem credencial ativa legível.", liveMissing: true };

    const liveIdentity = await readLiveIdentity();
    const liveAccountUuid = liveIdentity?.oauthAccount?.accountUuid || null;
    const liveFingerprint = fingerprint(credentials);
    const verified = fingerprint(snapshot) === liveFingerprint ? profile : null;

    // 1. Refresh token idêntico: prova exata. 2. Perfil do servidor. 3. Só sem
    // rede, a identidade local — que uma sessão aberta pode ter regravado.
    let owner = index.accounts.find((account) => account.fingerprint === liveFingerprint);
    if (!owner && verified) {
      owner = (await findByUuid(index, verified.accountUuid))
        || index.accounts.find((account) => verified.email && account.email === verified.email);
    }
    if (!owner && !verified) {
      owner = await findByUuid(index, liveAccountUuid);
      if (!owner) {
        const identity = status ?? (await identifyConfigDir());
        if (identity?.email) owner = index.accounts.find((account) => account.email === identity.email);
        if (!owner && index.activeId && !identity?.email && !liveAccountUuid) {
          owner = index.accounts.find((account) => account.id === index.activeId);
        }
      }
    }

    if (!owner) return { synced: false, reason: "Credencial ativa não pertence a nenhuma conta do cofre.", unknownActive: true };

    const ownerUuid = (await readAccountIdentity(owner.id))?.oauthAccount?.accountUuid || verified?.accountUuid || null;
    const identityMatches = !ownerUuid || !liveAccountUuid || ownerUuid === liveAccountUuid;
    if (!identityMatches && !verified && owner.fingerprint === liveFingerprint) {
      return { synced: false, reason: "Token e identidade ativos são de contas diferentes.", conflict: true };
    }

    // O Claude Code passou a usar outra conta sem a bandeja trocar.
    if (verified && index.activeId && index.activeId !== owner.id) {
      index.takeover = { from: index.activeId, to: owner.id, at: new Date().toISOString() };
    }

    owner.fingerprint = liveFingerprint;
    owner.lastSyncedAt = new Date().toISOString();
    owner.needsLogin = false;
    if (status?.subscriptionType && identityMatches) owner.plan = status.subscriptionType;
    index.activeId = owner.id;

    await writeAccountCredentials(owner.id, credentials);
    // Identidade de outra conta nunca entra no cofre deste dono.
    if (identityMatches) await writeAccountIdentity(owner.id, liveIdentity);
    await saveIndex(index);
    return { synced: true, activeId: owner.id, ...(!identityMatches && { conflict: true }) };
  });
}

export async function dismissTakeover() {
  return withLock(async () => {
    const index = await loadIndex();
    delete index.takeover;
    await saveIndex(index);
    return { dismissed: true };
  });
}

const refreshing = new Map();

/**
 * Garante um access token utilizável para uma conta parada no cofre. Uma
 * renovação por conta por vez, também entre processos: o provedor rotaciona o
 * refresh token, e duas renovações com o mesmo token derrubam a conta.
 */
export function ensureFreshCredentials(id) {
  if (!refreshing.has(id)) {
    refreshing.set(id, renewStored(id).finally(() => refreshing.delete(id)));
  }
  return refreshing.get(id);
}

async function renewStored(id) {
  const credentials = await readAccountCredentials(id);
  if (!isUsableCredentials(credentials)) throw new Error("Conta sem credencial salva.");
  if (!isExpired(credentials.claudeAiOauth)) return credentials;

  // Se é a mesma cadeia que está no ~/.claude, quem renova é o Claude Code.
  // Renovar aqui também invalidaria o token que ele tem em memória.
  const live = await readLiveCredentials();
  if (fingerprint(live) === fingerprint(credentials)) {
    if (!isExpired(live.claudeAiOauth)) return live;
    throw new Error("Conta em uso pelo Claude Code: aguardando ele renovar o token.");
  }

  return withLock(async () => {
    // Outro processo pode ter renovado enquanto esperávamos a trava.
    const current = await readAccountCredentials(id);
    if (!isExpired(current.claudeAiOauth)) return current;

    const index = await loadIndex();
    const account = index.accounts.find((item) => item.id === id);
    let oauth;
    try {
      oauth = await refreshCredentials(current.claudeAiOauth);
    } catch (error) {
      if (error.needsLogin && account) {
        account.needsLogin = true;
        await saveIndex(index);
      }
      throw error;
    }

    const updated = { ...current, claudeAiOauth: oauth };
    await writeAccountCredentials(id, updated);
    if (account) {
      account.fingerprint = fingerprint(updated);
      account.lastRefreshedAt = new Date().toISOString();
      account.needsLogin = false;
      await saveIndex(index);
    }
    return updated;
  });
}

/**
 * Troca a conta ativa. Sincroniza a credencial atual de volta antes de
 * sobrescrever, faz backup e confere o resultado depois de gravar.
 */
export async function switchAccount(id, { force = false } = {}) {
  const preSync = await syncActiveAccount().catch((error) => ({ synced: false, reason: error.message }));
  if (!preSync.synced && preSync.unknownActive && !force) {
    throw new Error(
      "A credencial ativa não pertence a nenhuma conta salva. Rode 'capturar conta ativa' antes de trocar, ou use force."
    );
  }

  let target = await readAccountCredentials(id);
  if (!isUsableCredentials(target)) throw new Error(`Conta "${id}" não tem credencial salva no cofre.`);

  if (isExpired(target.claudeAiOauth)) {
    target = await ensureFreshCredentials(id).catch((error) => {
      throw new Error(`Não foi possível renovar o token de "${id}": ${error.message}`);
    });
  }

  return withLock(async () => {
    const index = await loadIndex();
    const account = index.accounts.find((item) => item.id === id);
    if (!account) throw new Error(`Conta "${id}" não existe.`);
    // Em conflito, clicar na conta já ativa regrava os dois arquivos.
    if (index.activeId === id && !force && !preSync.conflict) {
      return { switched: false, alreadyActive: true, account: describeAccount(account, { active: true }) };
    }

    // A identidade tem que estar pronta antes de qualquer escrita: trocar só o
    // token deixaria o Claude Code reportando a conta anterior, e a próxima
    // sincronização atribuiria a credencial à conta errada.
    const previousIdentity = await readLiveIdentity();
    const targetIdentity = await readAccountIdentity(id);
    if (previousIdentity && !targetIdentity) {
      throw new Error(
        `A conta "${id}" foi salva sem identidade e não pode ser ativada — o token seria de uma conta e o metadado de outra. `
        + `Rode 'accounts add' e logue nela de novo: o login isolado grava a identidade junto.`
      );
    }

    const live = await readLiveCredentials();
    await backupCredentials(live, index.activeId || "desconhecida");
    if (previousIdentity) await backupCredentials(previousIdentity, `identidade-${index.activeId || "desconhecida"}`);

    const livePath = liveCredentialsPath();
    const identityApplied = await applyIdentity(targetIdentity);

    try {
      await writeJsonAtomic(livePath, target);

      const written = await readJsonFile(livePath);
      if (fingerprint(written) !== fingerprint(target)) {
        await writeJsonAtomic(livePath, target);
        const retry = await readJsonFile(livePath);
        if (fingerprint(retry) !== fingerprint(target)) {
          throw new Error("A credencial gravada não bateu com a conta escolhida.");
        }
      }
    } catch (error) {
      // Token e identidade não podem ficar apontando para contas diferentes.
      if (identityApplied) await applyIdentity(previousIdentity).catch(() => {});
      throw new Error(`${error.message} Nada foi confirmado no índice.`);
    }

    account.lastUsedAt = new Date().toISOString();
    account.fingerprint = fingerprint(target);
    index.activeId = id;
    delete index.takeover;
    await saveIndex(index);

    return { switched: true, identitySwapped: identityApplied, account: describeAccount(account, { active: true }) };
  });
}

export async function renameAccount(id, label) {
  return withLock(async () => {
    const index = await loadIndex();
    const account = index.accounts.find((item) => item.id === id);
    if (!account) throw new Error(`Conta "${id}" não existe.`);
    account.label = String(label || "").trim() || account.label;
    await saveIndex(index);
    return describeAccount(account, { active: index.activeId === id });
  });
}

export async function removeAccount(id) {
  return withLock(async () => {
    const index = await loadIndex();
    const account = index.accounts.find((item) => item.id === id);
    if (!account) throw new Error(`Conta "${id}" não existe.`);
    if (index.activeId === id) {
      throw new Error("Não dá para remover a conta ativa. Troque para outra antes.");
    }

    const credentials = await readAccountCredentials(id);
    await backupCredentials(credentials, `removida-${id}`);
    await rm(accountDir(id), { recursive: true, force: true });

    index.accounts = index.accounts.filter((item) => item.id !== id);
    await saveIndex(index);
    return { removed: id };
  });
}

/**
 * Login de uma conta nova num config dir isolado — o ~/.claude ativo não é
 * tocado em momento algum. Precisa de terminal: o fluxo OAuth é interativo.
 */
export async function loginNewAccount({ label = null, stdio = "inherit" } = {}) {
  await ensureVault();
  const staging = join(ACCOUNTS_DIR, PROVIDER, `.staging-${Date.now()}`);

  try {
    const code = await new Promise((resolve, reject) => {
      const child = spawn("claude", ["auth", "login"], {
        stdio,
        env: { ...process.env, CLAUDE_CONFIG_DIR: staging },
      });
      child.on("error", reject);
      child.on("close", resolve);
    });
    if (code !== 0) throw new Error(`'claude auth login' saiu com código ${code}.`);

    const credentials = await readJsonFile(join(staging, ".credentials.json"));
    if (!isUsableCredentials(credentials)) throw new Error("Login não gerou credencial utilizável.");

    const status = await identifyConfigDir(staging);
    if (!status?.loggedIn) throw new Error("Login não foi concluído.");

    // O login isolado escreve a identidade no .claude.json do staging — é dali
    // que ela sai, sem depender do estado da conta ativa.
    const identity = await readLiveIdentity(join(staging, ".claude.json"));

    return await withLock(async () => {
      const index = await loadIndex();
      const duplicate = index.accounts.find((account) => account.email && account.email === status.email);
      if (duplicate) {
        duplicate.fingerprint = fingerprint(credentials);
        duplicate.lastSyncedAt = new Date().toISOString();
        duplicate.plan = status.subscriptionType || duplicate.plan;
        duplicate.needsLogin = false;
        await writeAccountCredentials(duplicate.id, credentials);
        await writeAccountIdentity(duplicate.id, identity);
        await saveIndex(index);
        return { created: false, account: describeAccount(duplicate, { active: index.activeId === duplicate.id }) };
      }

      const id = uniqueId(index, label || status.email || "conta");
      const account = accountFromStatus(id, label, status, credentials);
      await writeAccountCredentials(id, credentials);
      await writeAccountIdentity(id, identity);
      index.accounts.push(account);
      if (!index.activeId) index.activeId = id;
      await saveIndex(index);
      return { created: true, account: describeAccount(account, { active: index.activeId === id }) };
    });
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}
