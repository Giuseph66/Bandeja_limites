import { fetchProviders } from "./providers/index.mjs";

export class UsageService {
  constructor({ cacheMs = 5_000 } = {}) {
    this.cacheMs = cacheMs;
    this.cached = null;
    this.lastGoodByProvider = new Map();
    this.refreshPromise = null;
  }

  async get({ providerId = null, force = false } = {}) {
    // Um refresh forçado (ex.: após trocar de conta) não pode reaproveitar uma
    // consulta que começou antes dele.
    while (force && this.refreshPromise) await this.refreshPromise.catch(() => {});

    const now = Date.now();
    if (!force && !providerId && this.cached && this.cached.expiresAt > now) return this.cached.value;
    if (this.refreshPromise) return this.refreshPromise;

    this.refreshPromise = this.refresh(providerId).finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  async refresh(providerId) {
    const checkedAt = new Date().toISOString();
    const fetched = await fetchProviders(providerId);
    const providers = fetched.map((provider) => this.withLastGood(provider, checkedAt));
    const stale = providers.some((provider) => provider.stale);
    const value = { ok: true, service: "bandeja_limite", checkedAt, providers, ...(stale && { stale: true }) };

    if (!providerId) this.cached = { value, expiresAt: Date.now() + this.cacheMs };
    return value;
  }

  withLastGood(provider, checkedAt) {
    if (provider.quota?.status === "ok") {
      this.lastGoodByProvider.set(provider.provider, { provider, checkedAt });
      return provider;
    }

    const lastGood = this.lastGoodByProvider.get(provider.provider);
    // Dado antigo de outra conta ativa é pior do que nenhum.
    if (!lastGood || lastGood.provider.activeAccountId !== provider.activeAccountId) return provider;

    const lastError = provider.quota?.reason || provider.error || "Falha temporária ao atualizar.";
    return {
      ...lastGood.provider,
      accounts: provider.accounts,
      stale: true,
      lastSuccessfulAt: lastGood.checkedAt,
      quota: {
        ...lastGood.provider.quota,
        status: "stale",
        metadata: {
          ...(lastGood.provider.quota?.metadata || {}),
          ...(provider.quota?.metadata || {}),
          stale: true,
          lastError,
          failedAt: checkedAt,
        },
      },
    };
  }
}
