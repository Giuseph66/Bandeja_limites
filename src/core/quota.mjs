export function unknownQuota(reason, source = null) {
  return {
    status: "unknown",
    source,
    usedPercent: null,
    remainingPercent: null,
    limit: null,
    resetAt: null,
    windows: [],
    metadata: {},
    reason,
  };
}

export function normalizeWindow(window) {
  if (!window) return null;

  const usedPercent = Number.isFinite(Number(window.utilization))
    ? Number(window.utilization)
    : Number.isFinite(Number(window.used_percent))
      ? Number(window.used_percent)
      : null;
  const remainingPercent = usedPercent === null ? null : Math.max(0, 100 - usedPercent);

  return {
    usedPercent,
    remainingPercent,
    resetAt: window.resets_at || window.reset_at || null,
    resetAfterSeconds: window.reset_after_seconds ?? null,
    usedDollars: window.used_dollars ?? null,
    limitDollars: window.limit_dollars ?? null,
    remainingDollars: window.remaining_dollars ?? null,
  };
}

export function quotaFromWindows(windows, source, metadata = {}) {
  const available = windows.filter(Boolean);
  const primary = available[0] ?? null;

  return {
    status: available.length > 0 ? "ok" : "unknown",
    source,
    usedPercent: primary?.usedPercent ?? null,
    remainingPercent: primary?.remainingPercent ?? null,
    limit: null,
    resetAt: primary?.resetAt ?? null,
    windows: available,
    metadata,
    reason: null,
  };
}
