import { readFile } from "node:fs/promises";
import { homedir } from "node:os";

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function readClaudeCredentials() {
  const credentials = await readJson(`${homedir()}/.claude/.credentials.json`);
  return credentials?.claudeAiOauth ?? null;
}

export async function readCodexCredentials() {
  const home = process.env.CODEX_HOME || `${homedir()}/.codex`;
  return readJson(`${home}/auth.json`);
}
