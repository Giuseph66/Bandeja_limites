// Cenários que faziam a conta pedir login de novo.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = await mkdtemp(join(tmpdir(), "bandeja-relogin-"));
const configDir = join(sandbox, "claude");
await mkdir(configDir, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = configDir;
process.env.XDG_DATA_HOME = join(sandbox, "data");

const accounts = await import("../src/core/accounts.mjs");
const vault = await import("../src/core/vault.mjs");

const HOUR = 3_600_000;
const credentials = (tag, expiresIn = HOUR) => ({
  claudeAiOauth: { accessToken: `access-${tag}`, refreshToken: `refresh-${tag}`, expiresAt: Date.now() + expiresIn },
});
const identity = (tag) => ({ oauthAccount: { accountUuid: `uuid-${tag}`, emailAddress: `${tag}@exemplo.com` } });
const livePath = join(configDir, ".credentials.json");
const configPath = join(configDir, ".claude.json");

async function seed({ active, stored, live, liveIdentity }) {
  const list = [];
  for (const [tag, creds] of Object.entries(stored)) {
    await vault.writeJsonAtomic(accounts.accountCredentialsPath(tag), creds);
    await vault.writeJsonAtomic(accounts.accountIdentityPath(tag), identity(tag));
    list.push({ id: tag, label: tag, email: `${tag}@exemplo.com`, fingerprint: vault.fingerprint(creds) });
  }
  await vault.writeJsonAtomic(vault.INDEX_PATH, { version: 1, activeId: active, accounts: list });
  await writeFile(livePath, JSON.stringify(live));
  await writeFile(configPath, JSON.stringify(liveIdentity));
}

let refreshCalls = 0;
let refreshAnswer = "ok";
globalThis.fetch = async (url, options = {}) => {
  const token = options.headers?.Authorization?.replace("Bearer ", "");
  if (String(url).includes("/oauth/profile")) {
    const tag = token.replace(/^access-/, "").replace(/-.*/, "");
    return Response.json({ account: { uuid: `uuid-${tag}`, email: `${tag}@exemplo.com` } });
  }
  if (String(url).includes("/oauth/token")) {
    refreshCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (refreshAnswer === "revoked") return new Response('{"error":"invalid_grant"}', { status: 400 });
    const old = JSON.parse(options.body).refresh_token;
    return Response.json({ access_token: `${old.replace("refresh", "access")}-novo`, refresh_token: `${old}-novo`, expires_in: 28_800 });
  }
  throw new Error(`rede inesperada: ${url}`);
};

// 1. Sessão antiga renova A e grava no ~/.claude depois que a bandeja ativou B.
await seed({
  active: "b",
  stored: { a: credentials("a"), b: credentials("b") },
  live: credentials("a-rotacionado"),
  liveIdentity: identity("b"),
});
const sync = await accounts.syncActiveAccount();
const index = await accounts.loadIndex();
assert.equal((await accounts.readAccountCredentials("a")).claudeAiOauth.refreshToken, "refresh-a-rotacionado", "token novo de A vai para A");
assert.equal((await accounts.readAccountCredentials("b")).claudeAiOauth.refreshToken, "refresh-b", "cofre de B intacto");
assert.equal((await accounts.readAccountIdentity("a")).oauthAccount.accountUuid, "uuid-a", "identidade de A não recebe a de B");
assert.deepEqual([index.activeId, index.takeover?.from, index.takeover?.to], ["a", "b", "a"]);
assert.equal(sync.conflict, true, "identidade local divergente é sinalizada");
console.log("PASS  sessão antiga renovando outra conta não contamina o cofre");

// 2. Duas renovações simultâneas da mesma conta parada viram uma só.
await seed({ active: "a", stored: { a: credentials("a"), b: credentials("b", -HOUR) }, live: credentials("a"), liveIdentity: identity("a") });
refreshCalls = 0;
const [first, second] = await Promise.all([accounts.ensureFreshCredentials("b"), accounts.ensureFreshCredentials("b")]);
assert.equal(refreshCalls, 1);
assert.equal(first.claudeAiOauth.refreshToken, "refresh-b-novo");
assert.equal(second.claudeAiOauth.refreshToken, "refresh-b-novo");
assert.equal((await accounts.readAccountCredentials("b")).claudeAiOauth.refreshToken, "refresh-b-novo");
console.log("PASS  renovação concorrente usa o refresh token uma vez só");

// 3. Cadeia que está viva no ~/.claude não é renovada pela bandeja.
await seed({ active: "b", stored: { a: credentials("a", -HOUR), b: credentials("b") }, live: credentials("a"), liveIdentity: identity("a") });
refreshCalls = 0;
assert.equal((await accounts.ensureFreshCredentials("a")).claudeAiOauth.accessToken, "access-a");
assert.equal(refreshCalls, 0);
console.log("PASS  token em uso pelo Claude Code não é renovado pela bandeja");

// 4. Refresh token revogado marca a conta para novo login.
await seed({ active: "a", stored: { a: credentials("a"), b: credentials("b", -HOUR) }, live: credentials("a"), liveIdentity: identity("a") });
refreshAnswer = "revoked";
await assert.rejects(accounts.ensureFreshCredentials("b"));
const listed = await accounts.listAccounts();
assert.equal(listed.accounts.find((account) => account.id === "b").needsLogin, true);
console.log("PASS  refresh revogado marca a conta para novo login");
