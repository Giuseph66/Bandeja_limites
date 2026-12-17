import { chmod, mkdir, readFile, rename, rm, writeFile, readdir, unlink, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";

const XDG_DATA = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");

export const VAULT_DIR = join(XDG_DATA, "bandeja-limite");
export const ACCOUNTS_DIR = join(VAULT_DIR, "accounts");
export const BACKUPS_DIR = join(VAULT_DIR, "backups");
export const INDEX_PATH = join(VAULT_DIR, "accounts.json");
export const LOCK_PATH = join(VAULT_DIR, ".vault.lock");

const LOCK_STALE_MS = 30_000;
const CONFIG_LOCK_STALE_MS = 3_000;
const MAX_BACKUPS = 10;

export function claudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

export function liveCredentialsPath() {
  return join(claudeConfigDir(), ".credentials.json");
}

/**
 * O `.claude.json` guarda a identidade da conta (e-mail, org, plano) separada
 * do token. Sem CLAUDE_CONFIG_DIR ele mora ao lado de ~/.claude, não dentro.
 */
export function liveConfigPath() {
  return process.env.CLAUDE_CONFIG_DIR
    ? join(process.env.CLAUDE_CONFIG_DIR, ".claude.json")
    : join(homedir(), ".claude.json");
}

/**
 * Respeita a trava que o próprio Claude Code usa no `.claude.json`: um
 * diretório `<arquivo>.lock`. Ler-modificar-gravar 90 KB de estado sem isso
 * arriscaria perder escrita concorrente do CLI.
 *
 * O Claude Code deixa o diretório para trás ao sair, então sobra vazia é o caso
 * normal, não sinal de escrita em curso. Uma posse real dura milissegundos —
 * daí a janela curta de stale.
 */
export async function withConfigLock(callback, { staleMs = CONFIG_LOCK_STALE_MS } = {}) {
  const lockPath = `${liveConfigPath()}.lock`;
  const deadline = Date.now() + 10_000;

  for (;;) {
    try {
      await mkdir(lockPath);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;

      const info = await stat(lockPath).catch(() => null);
      if (info && Date.now() - info.mtimeMs > staleMs) {
        await rm(lockPath, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      if (Date.now() > deadline) throw new Error("O Claude Code está escrevendo em .claude.json. Tente de novo.");
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }

  try {
    return await callback();
  } finally {
    await rm(lockPath, { recursive: true, force: true }).catch(() => {});
  }
}

export async function ensureVault() {
  await mkdir(VAULT_DIR, { recursive: true, mode: 0o700 });
  await mkdir(ACCOUNTS_DIR, { recursive: true, mode: 0o700 });
  await mkdir(BACKUPS_DIR, { recursive: true, mode: 0o700 });
  await chmod(VAULT_DIR, 0o700).catch(() => {});
}

export async function readJsonFile(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Grava JSON com troca atômica: escreve num temporário no mesmo diretório e
 * renomeia. Um leitor concorrente nunca enxerga arquivo pela metade.
 */
export async function writeJsonAtomic(path, value, { mode = 0o600 } = {}) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });

  const temporary = join(directory, `.${randomBytes(6).toString("hex")}.tmp`);
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode });
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  await chmod(path, mode).catch(() => {});
}

/**
 * Trava por diretório (mkdir é atômico em POSIX). Protege operações da bandeja
 * entre si — CLI e tray podem rodar ao mesmo tempo.
 */
export async function withLock(callback, { staleMs = LOCK_STALE_MS } = {}) {
  await ensureVault();
  const deadline = Date.now() + 10_000;

  for (;;) {
    try {
      await mkdir(LOCK_PATH);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;

      const info = await stat(LOCK_PATH).catch(() => null);
      if (info && Date.now() - info.mtimeMs > staleMs) {
        await rm(LOCK_PATH, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      if (Date.now() > deadline) throw new Error("Vault ocupado: outra operação de conta está em andamento.");
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }

  try {
    return await callback();
  } finally {
    await rm(LOCK_PATH, { recursive: true, force: true }).catch(() => {});
  }
}

export function fingerprint(credentials) {
  const token = credentials?.claudeAiOauth?.refreshToken;
  if (!token) return null;
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

export function isUsableCredentials(credentials) {
  const oauth = credentials?.claudeAiOauth;
  return Boolean(oauth?.accessToken && oauth?.refreshToken);
}

export async function backupCredentials(credentials, tag) {
  if (!credentials) return null;
  await ensureVault();

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(BACKUPS_DIR, `credentials-${tag}-${stamp}.json`);
  await writeJsonAtomic(path, credentials);
  await pruneBackups();
  return path;
}

// Teto por tipo: várias trocas não podem expulsar o backup de uma conta removida.
const backupKind = (name) => /^credentials-(removida|identidade)-/.exec(name)?.[1] || "troca";
// O carimbo ISO fecha o nome; ordenar o nome inteiro ordenaria pela conta.
const backupStamp = (name) => name.slice(-"0000-00-00T00-00-00-000Z.json".length);

async function pruneBackups() {
  const entries = await readdir(BACKUPS_DIR).catch(() => []);
  const newestFirst = entries
    .filter((name) => name.startsWith("credentials-"))
    .sort((a, b) => backupStamp(b).localeCompare(backupStamp(a)));

  const kept = {};
  for (const name of newestFirst) {
    const kind = backupKind(name);
    kept[kind] = (kept[kind] || 0) + 1;
    if (kept[kind] > MAX_BACKUPS) await unlink(join(BACKUPS_DIR, name)).catch(() => {});
  }
}

export function slugify(value, fallback = "conta") {
  const slug = String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || fallback;
}
