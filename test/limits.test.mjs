import assert from "node:assert/strict";
import { countdown, suggestAccount, tightestWindow } from "../src/ui/limits.mjs";

const quota = (...remaining) => ({ status: "ok", windows: remaining.map((remainingPercent) => ({ remainingPercent })) });
const now = Date.parse("2026-01-01T00:00:00Z");

assert.equal(tightestWindow(quota(77, 2)).remainingPercent, 2);
assert.equal(tightestWindow({ windows: [] }), null);
assert.equal(countdown("2026-01-01T00:46:00Z", now), "renova em 46 min");
assert.equal(countdown("2026-01-01T04:05:00Z", now), "renova em 4 h 05");
assert.equal(countdown(now / 1000 + 2 * 86_400, now), "renova em 2 d 0 h");
assert.equal(countdown(null, now), "sem previsão");

const active = { id: "a", active: true, quota: quota(5, 80) };
const free = { id: "b", quota: quota(90, 70) };
assert.equal(suggestAccount([active, free]).account.id, "b");
assert.equal(suggestAccount([active, { ...free, quota: { ...free.quota, status: "stale" } }]), null);
assert.equal(suggestAccount([{ ...active, quota: quota(60) }, free]), null);
console.log("PASS  regras de leitura dos limites");
