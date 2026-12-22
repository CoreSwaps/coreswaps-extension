export const ENDED = new Set([
  "COMPLETED", "FAILED_REFUNDED", "FAILED_SWIPED", "FAILED_SWIPED_USED_MERCY", "FAILED_SWIPED_MERCY_UNUSED", "FAILED_NOTHING_TO_RECOVER",
  "ABANDONED", "FAILED", "EXPIRED", "TIMEDOUT", "ERROR", "REJECTED", "STALLED_FOR_TEST",
]);

function toMillis(t) {
  if (t === undefined || t === null || t === "") return null;
  if (typeof t === "number" || /^\d+$/.test(String(t))) return Number(t) * 1000;
  const s = String(t);
  const ms = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : s + "Z");
  return isNaN(ms) ? null : ms;
}

const DEPOSIT_AT_REST = new Set(["SWEPT", "SPENT", "EXPIRED", "CANCELLED"]);
const REQUEST_AT_REST = new Set(["ERROR", "EXPIRED", "REVOKED"]);

// The engine says it is busy for a swap, a request, or a deposit it watches, and also while
// it only looks for earlier payments. Given that a search is running, this says whether
// anything else is: "search" only when every deposit, request and swap is at rest. A state
// it does not know counts as a swap. Same rule as busyWith in web/src/lib/status.ts.
export function busyWith(deposits, requests, swaps, now) {
  const stateOf = (x) => String((x && x.state) ?? "").trim().toUpperCase();
  if (deposits.some((d) => !DEPOSIT_AT_REST.has(stateOf(d)))) return "swap";
  if (swaps.some((s) => !ENDED.has(stateOf(s)))) return "swap";
  const open = requests.some((r) => {
    if (REQUEST_AT_REST.has(stateOf(r))) return false;
    const t = r ? r.expire_at : undefined;
    const until = typeof t === "number" || typeof t === "string" ? toMillis(t) : null;
    return until === null || until > now;
  });
  return open ? "swap" : "search";
}

// Whether the engine still lists coins at the deposit address. The received amount is not
// cleared when they leave. Same rule as coinsListed in web/src/lib/status.ts.
export function coinsListed(d) {
  const num = (v) => parseFloat(v || "0") || 0;
  if (!d) return false;
  if (!Array.isArray(d.payments)) return num(d.received) > 0 || num(d.unconfirmed) > 0;
  return d.payments.reduce((n, p) => n + num(p && p.amount), 0) + num(d.unconfirmed) > 0;
}

export function workUnderWay(swaps, requests, now) {
  const stateOf = (x) => String((x && x.state) || "").toUpperCase();
  const list = Array.isArray(swaps) ? swaps.filter(Boolean) : [];
  const open = list.filter((s) => stateOf(s) !== "" && !ENDED.has(stateOf(s))).length;
  const withSwap = new Set(list.map((s) => s.request_id).filter(Boolean));
  const accepted = (Array.isArray(requests) ? requests : []).filter((r) => {
    if (!r || stateOf(r) !== "ACCEPT_SENT" || withSwap.has(r.id)) return false;
    const until = toMillis(r.expire_at);
    return until !== null && until > now;
  }).length;
  return { open, accepted };
}
