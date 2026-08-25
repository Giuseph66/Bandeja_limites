import { readCodexCredentials } from "../core/credentials.mjs";
import { cleanError, commandInstalled, runCommand } from "../core/command.mjs";
import { normalizeWindow, quotaFromWindows, unknownQuota } from "../core/quota.mjs";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

export const codexDescriptor = {
  id: "codex",
  displayName: "Codex",
  authFile: "~/.codex/auth.json",
  source: "oauth",
};

async function fetchQuota() {
  try {
    const credentials = await readCodexCredentials();
    const accessToken = credentials?.tokens?.access_token;
    if (!accessToken) return unknownQuota("Token OAuth do Codex não encontrado.", "oauth");

    const response = await fetch(USAGE_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const usage = await response.json();
    const primary = usage.rate_limit?.primary_window;
    const secondary = usage.rate_limit?.secondary_window;
    const windows = [
      primary && { id: "primary", label: "Principal", ...normalizeWindow(primary) },
      secondary && { id: "secondary", label: "Secundário", ...normalizeWindow(secondary) },
    ];

    return {
      quota: quotaFromWindows(windows, "oauth", {
        allowed: usage.rate_limit?.allowed ?? null,
        limitReached: usage.rate_limit?.limit_reached ?? null,
        credits: usage.credits ?? null,
        additionalRateLimits: usage.additional_rate_limits ?? [],
      }),
      plan: usage.plan_type ?? null,
    };
  } catch (error) {
    return {
      quota: unknownQuota(`Não foi possível consultar a quota do Codex: ${cleanError(error)}`, "oauth"),
      plan: null,
    };
  }
}

export async function fetchCodex() {
  const [versionResult, authResult, usageResult] = await Promise.all([
    runCommand("codex", ["--version"]),
    runCommand("codex", ["login", "status"]),
    fetchQuota(),
  ]);
  const output = `${authResult.stdout}\n${authResult.stderr}`;
  const installed = commandInstalled(versionResult);
  const authenticated = authResult.ok && /logged in|authenticated/i.test(output);

  return {
    provider: codexDescriptor.id,
    installed,
    authenticated,
    version: versionResult.ok ? versionResult.stdout.trim() : null,
    authMethod: authenticated && /chatgpt/i.test(output) ? "ChatGPT" : null,
    plan: usageResult.plan,
    quota: usageResult.quota,
    error: !installed ? cleanError(versionResult.stderr) : undefined,
  };
}
