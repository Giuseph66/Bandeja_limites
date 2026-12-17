const TOKEN_URL = process.env.BANDEJA_LIMITE_TOKEN_URL || "https://platform.claude.com/v1/oauth/token";
const CLIENT_ID = process.env.BANDEJA_LIMITE_CLIENT_ID || "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

/** Margem para não usar um token que expira no meio da requisição. */
export const EXPIRY_SKEW_MS = 90_000;

export function isExpired(oauth, now = Date.now()) {
  const expiresAt = Number(oauth?.expiresAt);
  if (!Number.isFinite(expiresAt)) return true;
  return expiresAt - EXPIRY_SKEW_MS <= now;
}

export function refreshTokenExpired(oauth, now = Date.now()) {
  const expiresAt = Number(oauth?.refreshTokenExpiresAt);
  if (!Number.isFinite(expiresAt)) return false;
  return expiresAt <= now;
}

/**
 * Troca o refresh token por um par novo. O provedor pode rotacionar o refresh
 * token: quem chama é obrigado a persistir o resultado antes de qualquer outra
 * coisa, senão a conta fica sem credencial válida.
 */
export async function refreshCredentials(oauth) {
  if (!oauth?.refreshToken) throw new Error("Conta sem refresh token.");
  if (refreshTokenExpired(oauth)) throw new Error("Refresh token expirado: é necessário logar de novo.");

  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: oauth.refreshToken,
      client_id: CLIENT_ID,
    }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    const error = new Error(`Falha ao renovar token (HTTP ${response.status}) ${detail.slice(0, 200)}`.trim());
    // Refresh token recusado não volta sozinho: só um login novo resolve.
    error.needsLogin = [400, 401].includes(response.status) && /invalid_grant|invalid_token|revoked/i.test(detail);
    throw error;
  }

  const payload = await response.json();
  if (!payload?.access_token) throw new Error("Resposta de renovação sem access_token.");

  const expiresIn = Number(payload.expires_in);
  return {
    ...oauth,
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token || oauth.refreshToken,
    expiresAt: Number.isFinite(expiresIn) ? Date.now() + expiresIn * 1_000 : oauth.expiresAt,
    ...(payload.scope && { scopes: String(payload.scope).split(" ").filter(Boolean) }),
    ...(payload.subscription_type && { subscriptionType: payload.subscription_type }),
  };
}

const PROFILE_URL = process.env.BANDEJA_LIMITE_PROFILE_URL || "https://api.anthropic.com/api/oauth/profile";

/**
 * Pergunta ao servidor de quem é um access token. É a única fonte que não
 * depende de arquivo local — o `.claude.json` pode ter sido regravado por uma
 * sessão antiga do Claude Code.
 */
export async function fetchProfile(accessToken) {
  const response = await fetch(PROFILE_URL, {
    headers: { Authorization: `Bearer ${accessToken}`, "anthropic-beta": "oauth-2025-04-20" },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`Perfil indisponível (HTTP ${response.status}).`);
  const profile = await response.json();
  return { accountUuid: profile?.account?.uuid || null, email: profile?.account?.email || null };
}
