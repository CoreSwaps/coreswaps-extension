import { coinName } from "./address.js";

const num = (n) => n.toLocaleString("en-US");

export function scanProgress(coin) {
  const scan = coin && coin.deposit_scan;
  if (!scan || scan.state !== "scanning") return null;
  const from = Number(scan.from_height);
  const to = Number(scan.to_height);
  const at = Number(coin.scanned_height);
  if (!(from > 0 && to >= from) || !Number.isFinite(at)) return null;
  const total = to - from + 1;
  return { done: Math.min(total, Math.max(0, at - from + 1)), total };
}

export function scanText(ticker, coin) {
  const scan = coin.deposit_scan;
  const name = coinName(ticker);
  const from = Number(scan.from_height);
  const to = Number(scan.to_height);
  if (scan.state === "scanning" && from > 0 && to >= from) {
    const p = scanProgress(coin);
    const left = p ? p.total - p.done : 0;
    const how = !p ? "" : left > 0
      ? ` · ${Math.floor((p.done / p.total) * 100)}% done, ${num(left)} ${left === 1 ? "block" : "blocks"} to go`
      : " · all read, finishing";
    return `${name}: reading blocks ${num(from)} to ${num(to)}${how}`;
  }
  const at = Number(coin.catch_up_height);
  const asked = Number(scan.next_index);
  const upTo = Number(scan.to_index);
  const word = scan.state === "searching" ? "finding where to start"
    : scan.state === "catching_up" ? `catching up with the chain${at > 0 ? `, now at block ${num(at)}` : ""}`
    : scan.state === "checking" ? "checking its addresses"
    : scan.state === "scanning" && from > 0 && to < 0 ? `reading blocks from ${num(from)}`
    : scan.state === "scanning" && from > 0 ? "finishing the search"
    : scan.state === "scanning" && asked >= 0 && upTo > 0 ? `checking its addresses, ${num(Math.min(asked, upTo))} of ${num(upTo)} so far`
    : scan.state === "scanning" ? "checking its addresses"
    : "searching";
  return `${name}: ${word}`;
}

export function canStop(coin) {
  const scan = coin && coin.deposit_scan;
  if (!scan || scan.from_height === undefined || scan.state === "searching") return false;
  const from = Number(scan.from_height);
  const to = Number(scan.to_height);
  return from > 0 && !(to >= 0 && to < from);
}

export function stoppedAt(coin) {
  if (!coin || coin.deposit_scan) return -1;
  const at = Number(coin.deposit_scan_stopped_at);
  return Number.isInteger(at) && at >= 0 ? at : -1;
}

function toMillis(t) {
  if (t === undefined || t === null || t === "") return null;
  if (typeof t === "number") return t * 1000;
  const s = String(t);
  if (/^\d+$/.test(s)) return parseInt(s, 10) * 1000;
  const ms = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : s + "Z");
  return isNaN(ms) ? null : ms;
}

export function longAgo(t, now = Date.now()) {
  const ms = toMillis(t);
  if (ms === null) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  const say = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"} ago`;
  if (s < 120) return "a minute ago";
  if (s < 3600) return say(Math.floor(s / 60), "minute");
  if (s < 2 * 86400) return say(Math.floor(s / 3600), "hour");
  return say(Math.floor(s / 86400), "day");
}

export function dayAndTime(t) {
  const ms = toMillis(t);
  if (ms === null) return "";
  const zone = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName");
  return `${new Date(ms).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })} ${zone ? zone.value : ""}`.trimEnd();
}

export { toMillis };
