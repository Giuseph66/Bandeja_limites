// Sandbox: CLAUDE_CONFIG_DIR e XDG_DATA_HOME apontam para temporários, então
// nada aqui encosta na credencial real do usuário.
import { mkdtemp, mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = await mkdtemp(join(tmpdir(), "bandeja-test-"));
const configDir = join(sandbox, "claude");
await mkdir(configDir, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = configDir;
process.env.XDG_DATA_HOME = join(sandbox, "data");

// Sem rede: o perfil fica indisponível e a atribuição usa só dados locais.
globalThis.fetch = async () => { throw new Error("rede desligada no teste"); };

const accounts = await import(new URL("../src/core/accounts.mjs", import.meta.url).href);
const vault = await import(new URL("../src/core/vault.mjs", import.meta.url).href);

function fakeCredentials(tag) {
  return {
    claudeAiOauth: {
      accessToken: `access-${tag}`,
      refreshToken: `refresh-${tag}`,
      expiresAt: Date.now() + 3_600_000,
      refreshTokenExpiresAt: Date.now() + 30 * 86_400_000,
      scopes: ["user:inference"],
      subscriptionType: tag === "a" ? "pro" : "max",
      rateLimitTier: "default",
    },
  };
}

const livePath = join(configDir, ".credentials.json");
const configPath = join(configDir, ".claude.json");

function fakeIdentity(tag) {
  return {
    oauthAccount: {
      accountUuid: `uuid-${tag}`,
      emailAddress: `${tag}@exemplo.com`,
      organizationUuid: `org-${tag}`,
      organizationName: `Org ${tag}`,
    },
    userID: `hash-${tag}`,
    cachedUsageUtilization: { accountUuid: `uuid-${tag}`, utilization: 42 },
  };
}

// Estado compartilhado que NÃO pode viajar junto com a conta.
const sharedConfig = {
  projects: { "/home/jesus": { allowedTools: ["Read"] } },
  mcpServers: { local: { command: "x" } },
  passesEligibilityCache: { "org-a": true },
};
const failures = [];
function check(name, condition, detail = "") {
  console.log(`${condition ? "PASS" : "FALHOU"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!condition) failures.push(name);
}

// 1. conta A vira a ativa a partir da credencial viva
await writeFile(livePath, JSON.stringify(fakeCredentials("a")), { mode: 0o600 });
await writeFile(configPath, JSON.stringify({ ...sharedConfig, ...fakeIdentity("a") }), { mode: 0o600 });
const captured = await accounts.captureLiveAccount({ label: "Pessoal" });
check("captura a conta viva", captured.created && captured.account.id === "pessoal", captured.account.id);
check("captura guarda a identidade", (await accounts.readAccountIdentity("pessoal"))?.oauthAccount?.emailAddress === "a@exemplo.com");

// 2. conta B entra direto no cofre (simula o resultado de um login isolado)
await vault.writeJsonAtomic(accounts.accountIdentityPath("empresa"), fakeIdentity("b"));
await vault.writeJsonAtomic(accounts.accountCredentialsPath("empresa"), fakeCredentials("b"));
const index = await accounts.loadIndex();
index.accounts.push({
  id: "empresa", provider: "claude", label: "Empresa", email: "b@exemplo.com",
  plan: "max", addedAt: new Date().toISOString(), fingerprint: vault.fingerprint(fakeCredentials("b")),
});
await vault.writeJsonAtomic(vault.INDEX_PATH, index);

// 3. troca para B
const switched = await accounts.switchAccount("empresa");
const afterSwitch = JSON.parse(await readFile(livePath, "utf8"));
check("troca para Empresa", switched.switched, switched.account?.label);
check("credencial viva é a da Empresa", afterSwitch.claudeAiOauth.accessToken === "access-b", afterSwitch.claudeAiOauth.accessToken);
check("índice marca Empresa como ativa", (await accounts.loadIndex()).activeId === "empresa");

// O defeito que motivou tudo isso: token de B com identidade de A.
const configAfter = JSON.parse(await readFile(configPath, "utf8"));
check("identidade acompanha o token", configAfter.oauthAccount.emailAddress === "b@exemplo.com", configAfter.oauthAccount.emailAddress);
check("userID acompanha o token", configAfter.userID === "hash-b", configAfter.userID);
check("cache de uso acompanha o token", configAfter.cachedUsageUtilization.accountUuid === "uuid-b");
check("estado compartilhado preservado",
  configAfter.projects?.["/home/jesus"]?.allowedTools?.[0] === "Read" && configAfter.mcpServers?.local?.command === "x");
check("mapa indexado por uuid preservado", configAfter.passesEligibilityCache?.["org-a"] === true);

// Sessão aberta do Claude Code regrava a identidade antiga por cima: o token
// vivo (B) não pode ir parar no cofre de A.
await writeFile(configPath, JSON.stringify({ ...sharedConfig, ...fakeIdentity("a") }), { mode: 0o600 });
const conflicted = await accounts.syncActiveAccount();
check("conflito token/identidade não sincroniza", conflicted.conflict === true);
check("cofre de A intacto no conflito",
  (await accounts.readAccountCredentials("pessoal")).claudeAiOauth.accessToken === "access-a");
await accounts.switchAccount("empresa");
check("clicar na ativa conserta a identidade",
  JSON.parse(await readFile(configPath, "utf8")).oauthAccount.emailAddress === "b@exemplo.com");
const liveMode = (await (await import("node:fs/promises")).stat(livePath)).mode & 0o777;
check("permissão 0600 na credencial viva", liveMode === 0o600, `0${liveMode.toString(8)}`);

// 4. o Claude Code renova o token no lugar; o cofre precisa espelhar
const rotated = fakeCredentials("b");
rotated.claudeAiOauth.accessToken = "access-b-renovado";
rotated.claudeAiOauth.refreshToken = "refresh-b-rotacionado";
await writeFile(livePath, JSON.stringify(rotated), { mode: 0o600 });
const synced = await accounts.syncActiveAccount();
const storedB = await accounts.readAccountCredentials("empresa");
check("sync espelha token rotacionado", synced.synced && storedB.claudeAiOauth.refreshToken === "refresh-b-rotacionado",
  storedB.claudeAiOauth.refreshToken);

// 5. volta para A — e o token rotacionado de B não pode ter se perdido
const back = await accounts.switchAccount("pessoal");
const afterBack = JSON.parse(await readFile(livePath, "utf8"));
const storedBAgain = await accounts.readAccountCredentials("empresa");
check("volta para Pessoal", back.switched && afterBack.claudeAiOauth.accessToken === "access-a");
check("token rotacionado de Empresa preservado", storedBAgain.claudeAiOauth.refreshToken === "refresh-b-rotacionado");

// 6. proteções
const again = await accounts.switchAccount("pessoal");
check("trocar para a conta já ativa é no-op", again.alreadyActive === true);

let blocked = false;
await accounts.removeAccount("pessoal").catch(() => { blocked = true; });
check("remover a conta ativa é bloqueado", blocked);

await accounts.removeAccount("empresa");
check("remove conta inativa", (await accounts.loadIndex()).accounts.length === 1);

const backups = await readdir(join(process.env.XDG_DATA_HOME, "bandeja-limite", "backups"));
check("backups gravados a cada escrita", backups.length >= 3, `${backups.length} arquivos`);

// Poda: os mais novos ficam, mesmo com nome que ordena antes; removida tem cota própria.
const stampOf = (year, n) => `${year}-01-01T00-00-${String(n).padStart(2, "0")}-000Z`;
await vault.writeJsonAtomic(join(vault.BACKUPS_DIR, `credentials-removida-zz-${stampOf(2020, 0)}.json`), {});
for (let n = 0; n < 12; n += 1) {
  await vault.writeJsonAtomic(join(vault.BACKUPS_DIR, `credentials-zz-${stampOf(2020, n)}.json`), {});
}
await vault.backupCredentials(fakeCredentials("a"), "aa");
const remaining = await readdir(vault.BACKUPS_DIR);
check("poda mantém o backup recém-gravado", remaining.some((name) => name.startsWith("credentials-aa-")));
check("poda apaga o mais antigo", !remaining.includes(`credentials-zz-${stampOf(2020, 0)}.json`));
check("poda preserva conta removida", remaining.includes(`credentials-removida-zz-${stampOf(2020, 0)}.json`));

let missing = false;
await accounts.switchAccount("inexistente").catch(() => { missing = true; });
check("trocar para conta inexistente falha", missing);
check("credencial viva intacta após erro", JSON.parse(await readFile(livePath, "utf8")).claudeAiOauth.accessToken === "access-a");

// Conta sem identidade salva não pode ser ativada: token e metadado ficariam
// apontando para contas diferentes.
await vault.writeJsonAtomic(accounts.accountCredentialsPath("sem-identidade"), fakeCredentials("c"));
const staleIndex = await accounts.loadIndex();
staleIndex.accounts.push({ id: "sem-identidade", provider: "claude", label: "Sem identidade", addedAt: new Date().toISOString() });
await vault.writeJsonAtomic(vault.INDEX_PATH, staleIndex);

let refused = false;
await accounts.switchAccount("sem-identidade").catch(() => { refused = true; });
check("recusa trocar para conta sem identidade", refused);
check("token continua o de Pessoal após recusa",
  JSON.parse(await readFile(livePath, "utf8")).claudeAiOauth.accessToken === "access-a");
check("identidade continua a de Pessoal após recusa",
  JSON.parse(await readFile(configPath, "utf8")).oauthAccount.emailAddress === "a@exemplo.com");

console.log(`\n${failures.length === 0 ? "TODOS OS TESTES PASSARAM" : `FALHAS: ${failures.join(", ")}`}`);
console.log(`sandbox: ${sandbox}`);
process.exit(failures.length === 0 ? 0 : 1);
