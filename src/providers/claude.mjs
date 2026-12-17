import { cleanError, commandInstalled, runCommand } from "../core/command.mjs";
import { normalizeWindow, quotaFromWindows, unknownQuota } from "../core/quota.mjs";
import {
  captureLiveAccount,
  ensureFreshCredentials,
  identifyConfigDir,
  listAccounts,
  readAccountCredentials,
  syncActiveAccount,
} from "../core/accounts.mjs";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const MIN_REFRESH_MS = 5 * 60_000;
const INITIAL_BACKOFF_MS = 10 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
const STAGGER_MS = 400;

export const claudeDescriptor = {
  id: "claude",
  displayName: "Claude",
  authFile: "~/.claude/.credentials.json",
  source: "oauth",
};

/** Estado de throttle/cache por conta — cada uma tem seu próprio backoff. */
const states = new Map();

function stateFor(accountId) {
  if (!states.has(accountId)) {
    states.set(accountId, { lastGoodQuota: null, nextRequestAt: 0, consecutiveRateLimits: 0, request: null });
  }
  return states.get(accountId);
}

function retryAfterMs(response) {
  const value = response.headers.get("retry-after");
  if (!value) return null;

  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);

  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

function cachedQuota(state, reason, { stale = true } = {}) {
  const metadata = {
    ...(state.lastGoodQuota?.metadata || {}),
    cached: Boolean(state.lastGoodQuota),
    ...(stale && { stale: Boolean(state.lastGoodQuota), lastError: reason }),
    nextRefreshAt: new Date(state.nextRequestAt).toISOString(),
  };

  if (state.lastGoodQuota) {
    return { ...state.lastGoodQuota, status: stale ? "stale" : "ok", metadata };
  }
  return { ...unknownQuota(reason, "oauth"), metadata };
}

function quotaFromUsage(usage) {
  return quotaFromWindows(
    [
      usage.five_hour && { id: "five_hour", label: "5 horas", ...normalizeWindow(usage.five_hour) },
      usage.seven_day && { id: "seven_day", label: "Semanal", ...normalizeWindow(usage.seven_day) },
      usage.seven_day_sonnet && {
        id: "seven_day_sonnet",
        label: "Semanal Sonnet",
        ...normalizeWindow(usage.seven_day_sonnet),
      },
      usage.seven_day_opus && {
        id: "seven_day_opus",
        label: "Semanal Opus",
        ...normalizeWindow(usage.seven_day_opus),
      },
    ],
    "oauth"
  );
}

async function requestQuota(accountId, accessToken) {
  const state = stateFor(accountId);

  try {
    if (!accessToken) return unknownQuota("Token OAuth não encontrado para esta conta.", "oauth");

    const response = await fetch(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "anthropic-beta": "oauth-2025-04-20",
      },
      signal: AbortSignal.timeout(8_000),
    });

    if (response.status === 429) {
      state.consecutiveRateLimits += 1;
      const fallback = Math.min(
        INITIAL_BACKOFF_MS * (2 ** (state.consecutiveRateLimits - 1)),
        MAX_BACKOFF_MS
      );
      const waitMs = Math.max(retryAfterMs(response) || fallback, MIN_REFRESH_MS);
      state.nextRequestAt = Date.now() + waitMs;
      return cachedQuota(state, `Claude limitou as consultas (HTTP 429). Nova tentativa em ${Math.ceil(waitMs / 60_000)} min.`);
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const usage = await response.json();
    const quota = quotaFromUsage(usage);

    state.consecutiveRateLimits = 0;
    state.nextRequestAt = Date.now() + MIN_REFRESH_MS;
    state.lastGoodQuota = {
      ...quota,
      metadata: {
        ...(quota.metadata || {}),
        minRefreshMs: MIN_REFRESH_MS,
        nextRefreshAt: new Date(state.nextRequestAt).toISOString(),
      },
    };
    return state.lastGoodQuota;
  } catch (error) {
    const reason = `Não foi possível consultar a quota do Claude: ${cleanError(error)}`;
    state.nextRequestAt = Math.max(state.nextRequestAt, Date.now() + MIN_REFRESH_MS);
    return cachedQuota(state, reason);
  }
}

async function fetchQuotaFor(accountId, resolveToken) {
  const state = stateFor(accountId);
  if (Date.now() < state.nextRequestAt) {
    return cachedQuota(state, "Aguardando o intervalo seguro para consultar o Claude novamente.", { stale: false });
  }

  if (!state.request) {
    state.request = (async () => {
      let accessToken = null;
      try {
        accessToken = await resolveToken();
      } catch (error) {
        state.nextRequestAt = Date.now() + MIN_REFRESH_MS;
        return cachedQuota(state, `Credencial indisponível: ${cleanError(error)}`);
      }
      return requestQuota(accountId, accessToken);
    })().finally(() => {
      state.request = null;
    });
  }
  return state.request;
}

// Lê sempre a cópia do cofre pelo id, nunca a credencial viva: uma troca de
// conta no meio da consulta gravaria o uso de uma conta no cache da outra.
// Sem renovar — na conta ativa quem renova é o próprio Claude Code.
async function activeAccessToken(accountId) {
  const credentials = await readAccountCredentials(accountId);
  return credentials?.claudeAiOauth?.accessToken || null;
}

async function storedAccessToken(accountId) {
  const credentials = await ensureFreshCredentials(accountId);
  return credentials?.claudeAiOauth?.accessToken || null;
}

/**
 * Adota automaticamente a conta que já está logada, para o cofre nunca começar
 * vazio e o usuário nunca perder a credencial ativa.
 */
async function reconcileVault(status) {
  const synced = await syncActiveAccount({ status }).catch((error) => ({ synced: false, reason: error.message }));
  if (synced.synced) return synced;

  if (status?.loggedIn) {
    await captureLiveAccount().catch(() => {});
  }
  return synced;
}

export async function fetchClaude() {
  const [versionResult, status] = await Promise.all([
    runCommand("claude", ["--version"]),
    identifyConfigDir(),
  ]);

  const installed = commandInstalled(versionResult);
  const authenticated = Boolean(status?.loggedIn);

  const vaultSync = await reconcileVault(status);
  const { activeId, takeover, accounts } = await listAccounts();

  const results = [];
  for (const [position, account] of accounts.entries()) {
    if (position > 0) await new Promise((resolve) => setTimeout(resolve, STAGGER_MS));
    const quota = await fetchQuotaFor(account.id, () =>
      account.active ? activeAccessToken(account.id) : storedAccessToken(account.id)
    );
    results.push({ ...account, quota });
  }

  const active = results.find((account) => account.active) || null;

  return {
    provider: claudeDescriptor.id,
    installed,
    authenticated,
    version: versionResult.ok ? versionResult.stdout.trim() : null,
    authMethod: authenticated ? status.authMethod || null : null,
    email: status?.email || null,
    orgName: status?.orgName || null,
    activeAccountId: activeId,
    identityConflict: Boolean(vaultSync.conflict),
    // Login sumiu do ~/.claude, mas o cofre ainda tem a conta: dá para restaurar.
    liveMissing: Boolean(vaultSync.liveMissing && activeId),
    takeover,
    accounts: results,
    // Espelha a conta ativa para o indicador de painel e a API antiga.
    plan: active?.plan || (authenticated ? status.subscriptionType || null : null),
    quota: active?.quota || unknownQuota("Nenhuma conta ativa no cofre.", "oauth"),
    error: !installed ? cleanError(versionResult.stderr) : undefined,
  };
}
