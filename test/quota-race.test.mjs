// Trocar de conta no meio da consulta não pode misturar o uso das duas.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = await mkdtemp(join(tmpdir(), "bandeja-race-"));
const configDir = join(sandbox, "claude");
await mkdir(configDir, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = configDir;
process.env.XDG_DATA_HOME = join(sandbox, "data");

const accounts = await import("../src/core/accounts.mjs");
const vault = await import("../src/core/vault.mjs");
const { fetchClaude } = await import("../src/providers/claude.mjs");

const credentials = (tag) => ({
  claudeAiOauth: { accessToken: `access-${tag}`, refreshToken: `refresh-${tag}`, expiresAt: Date.now() + 3_600_000 },
});
const identity = (tag) => ({ oauthAccount: { accountUuid: `uuid-${tag}`, emailAddress: `${tag}@exemplo.com` } });

const list = [];
for (const tag of ["a", "b"]) {
  await vault.writeJsonAtomic(accounts.accountCredentialsPath(tag), credentials(tag));
  await vault.writeJsonAtomic(accounts.accountIdentityPath(tag), identity(tag));
  list.push({ id: tag, label: tag, email: `${tag}@exemplo.com`, fingerprint: vault.fingerprint(credentials(tag)) });
}
await vault.writeJsonAtomic(vault.INDEX_PATH, { version: 1, activeId: "b", accounts: list });
await writeFile(join(configDir, ".credentials.json"), JSON.stringify(credentials("b")));
await writeFile(join(configDir, ".claude.json"), JSON.stringify(identity("b")));

// Enquanto a conta A é consultada, o usuário troca a ativa de B para A.
const usage = { "access-a": 10, "access-b": 90 };
globalThis.fetch = async (_url, { headers }) => {
  const token = headers.Authorization.replace("Bearer ", "");
  if (token === "access-a") await accounts.switchAccount("a");
  return new Response(JSON.stringify({ five_hour: { utilization: usage[token] } }));
};

const result = await fetchClaude();
assert.deepEqual(result.accounts.map((account) => [account.id, account.quota.usedPercent]), [["a", 10], ["b", 90]]);
console.log("PASS  troca durante a consulta não mistura o uso das contas");
