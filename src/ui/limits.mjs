// Regras de leitura dos limites, usadas pelo painel e pelo indicador da barra.

export const WARNING_AT = 25;
export const CRITICAL_AT = 10;

/** A janela com menos folga é a que de fato bloqueia o uso. */
export function tightestWindow(quota) {
  return (quota?.windows || [])
    .filter((window) => Number.isFinite(window?.remainingPercent))
    .reduce((lowest, window) => (!lowest || window.remainingPercent < lowest.remainingPercent ? window : lowest), null);
}

export function levelFor(remaining) {
  if (!Number.isFinite(remaining)) return "unknown";
  if (remaining <= CRITICAL_AT) return "critical";
  return remaining <= WARNING_AT ? "warning" : "ok";
}

/** Claude manda ISO; Codex pode mandar segundos Unix. */
export function parseReset(value) {
  if (value === null || value === undefined || value === "") return null;
  const date = new Date(typeof value === "number" ? value * 1_000 : value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function countdown(value, now = Date.now(), { prefix = "renova em " } = {}) {
  const date = parseReset(value);
  if (!date) return "sem previsão";

  const minutes = Math.ceil((date.getTime() - now) / 60_000);
  if (minutes <= 0) return "renovando";
  if (minutes < 60) return `${prefix}${minutes} min`;
  if (minutes < 1_440) return `${prefix}${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")}`;
  return `${prefix}${Math.floor(minutes / 1_440)} d ${Math.floor((minutes % 1_440) / 60)} h`;
}

/**
 * Só sugere trocar quando a conta ativa está no fim e outra, com dado atual,
 * tem folga bem maior.
 */
export function suggestAccount(accounts = []) {
  const active = accounts.find((account) => account.active);
  const current = tightestWindow(active?.quota)?.remainingPercent;
  if (!Number.isFinite(current) || current > WARNING_AT) return null;

  const [best] = accounts
    .filter((account) => !account.active && account.quota?.status === "ok")
    .map((account) => ({ account, remaining: tightestWindow(account.quota)?.remainingPercent }))
    .filter(({ remaining }) => Number.isFinite(remaining) && remaining >= current + WARNING_AT)
    .sort((a, b) => b.remaining - a.remaining);

  return best ? { active, current, account: best.account, remaining: best.remaining } : null;
}
