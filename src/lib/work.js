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
