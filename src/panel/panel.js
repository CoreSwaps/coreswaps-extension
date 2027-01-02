const ext = globalThis.browser ?? globalThis.chrome;
const PORT = "mbsx-panel";
const DONE = new Set([
  "COMPLETED", "FAILED_REFUNDED", "FAILED_SWIPED", "FAILED_SWIPED_USED_MERCY", "FAILED_SWIPED_MERCY_UNUSED", "FAILED_NOTHING_TO_RECOVER",
  "ABANDONED", "FAILED", "EXPIRED", "TIMEDOUT", "ERROR", "REJECTED", "STALLED_FOR_TEST",
]);
const SETTLED = new Set([
  "COMPLETED", "FAILED_REFUNDED", "FAILED_SWIPED", "FAILED_SWIPED_USED_MERCY", "FAILED_SWIPED_MERCY_UNUSED", "FAILED_NOTHING_TO_RECOVER",
]);
const STATE_LINE = {
  FAILED: "Failed",
  FAILED_REFUNDED: "Failed, refunded",
  FAILED_SWIPED: "Failed, the other side was refunded",
  FAILED_SWIPED_USED_MERCY: "Failed, both sides refunded",
  FAILED_SWIPED_USING_MERCY: "Failed, taking the refund",
  FAILED_SWIPED_MERCY_UNUSED: "Failed, the other side was refunded",
  FAILED_NOTHING_TO_RECOVER: "Failed before anything was sent, nothing to recover",
  ABANDONED: "Abandoned",
  TIMEDOUT: "Timed out",
  ERROR: "Stopped with an error",
  REJECTED: "Rejected by the other side",
  EXPIRED: "Expired",
  STALLED_FOR_TEST: "Stalled (test)",
};
const RANK = {
  SENT: 0, RECEIVING: 0, RECEIVED: 0,
  RECEIVING_ACC: 1, ACCEPTED: 1, AWAITING_LOCK_SIGS: 1,
  SCRIPT_COIN_LOCKED: 2,
  NOSCRIPT_COIN_LOCKED: 3,
  SCRIPT_COIN_LOCK_RELEASED: 3.5,
  SCRIPT_COIN_LOCK_REDEEMED: 4, SCRIPT_COIN_LOCK_TX_SPENT: 4,
  NOSCRIPT_COIN_LOCK_RELEASED: 4.5,
  NOSCRIPT_TX_REDEEMED: 4.7,
  COMPLETED: 5,
};
const EXPLORER = {
  BTC: (id) => `https://mempool.space/tx/${id}`,
  LTC: (id) => `https://litecoinspace.org/tx/${id}`,
  XMR: (id) => `https://xmrchain.net/tx/${id}`,
};

const $ = (id) => document.getElementById(id);
let port = null;
let seq = 0;
const pending = new Map();
let refreshing = false;
let again = false;
let askedEngine = false;
let coinDown = new Set();

function txUrl(coin, txid) {
  if (typeof txid !== "string" || !/^[0-9a-fA-F]{64}$/.test(txid)) return "";
  const link = EXPLORER[String(coin || "").toUpperCase()];
  return link ? link(txid.toLowerCase()) : "";
}

function lockCoins(swap) {
  if (swap.coin_from === "XMR") return { a: swap.coin_to, b: "XMR" };
  if (swap.coin_to === "XMR") return { a: swap.coin_from, b: "XMR" };
  return { a: swap.coin_from, b: swap.coin_to };
}

const LOCK_GRANULARITY = 512;

function chainLockSeconds(seconds) {
  const s = Math.floor(seconds);
  if (!(s > 0)) return 0;
  const rounded = s % LOCK_GRANULARITY === 0 ? s : s + LOCK_GRANULARITY;
  return Math.floor(rounded / LOCK_GRANULARITY) * LOCK_GRANULARITY;
}

function lockSeconds(value) {
  const n = typeof value === "number" ? value : typeof value === "string" && value !== "" ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function lockDuration(seconds) {
  const s = Math.floor(seconds);
  if (s % 3600 === 0) {
    const h = s / 3600;
    return h === 1 ? "1 hour" : `${h} hours`;
  }
  if (s % 60 === 0) {
    const m = s / 60;
    if (m < 60) return m === 1 ? "1 minute" : `${m} minutes`;
    const h = Math.floor(m / 60);
    const rest = m % 60;
    return `${h} hour${h === 1 ? "" : "s"} ${rest} minute${rest === 1 ? "" : "s"}`;
  }
  return s === 1 ? "1 second" : `${s} seconds`;
}

function dayAndTime(ms) {
  return new Date(ms).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })
    + ` ${new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName")?.value ?? ""}`.trimEnd();
}

function confirmedAt(swap, type) {
  let found = null;
  const want = String(type || "").toLowerCase();
  for (const e of swap.events || []) {
    if (!e || e.event_type !== "TX_STATE_CHANGED") continue;
    if (String(e.event_sub_type || "").toUpperCase() !== "CONFIRMED") continue;
    if (String(e.event_data || "").trim().toLowerCase() !== want) continue;
    const ms = toMillis(e.time ?? e.at ?? e.created_at);
    if (ms !== null) found = ms;
  }
  return found;
}

function lockAConfirmedAt(swap) {
  return confirmedAt(swap, "Lock A");
}

function preRefundConfirmedAt(swap) {
  return confirmedAt(swap, "Lock A pre-Refund");
}

function refundStarted(swap) {
  return (swap.txns || []).some((t) => t && /^lock a pre-refund$/i.test(String(t.type || "").trim())
    && !/^(created|)$/i.test(String(t.state || "").trim()));
}

function engineTime(value) {
  return toMillis(value);
}

function refundWindow(swap) {
  const lock = lockSeconds(swap.lock_time_1);
  if (lock === null) return null;
  const second = lockSeconds(swap.lock_time_2);
  const engineOpen = engineTime(swap.refund_opens_at);
  const engineClose = engineTime(swap.refund_closes_at);
  if (engineOpen !== null || engineClose !== null) {
    return { lock, second, opensAt: engineOpen, closesAt: engineClose };
  }
  const confirmed = lockAConfirmedAt(swap);
  if (confirmed === null) return { lock, second, opensAt: null, closesAt: null };
  const opensAt = confirmed + chainLockSeconds(lock) * 1000;
  const preRefund = preRefundConfirmedAt(swap);
  const closesAt = second === null ? null : (preRefund ?? opensAt) + chainLockSeconds(second) * 1000;
  return { lock, second, opensAt, closesAt };
}

function givesUpLine(swap) {
  if (swap.participating) return "";
  const at = engineTime(swap.gives_up_at);
  if (at === null) return "";
  return `If they still have not locked by about ${dayAndTime(at)}, this side stops waiting and stops releasing its lock. The refund can still start after that.`;
}

function showLock(swap) {
  return !DONE.has(String(swap.state || "").trim().toUpperCase()) && lockSeconds(swap.lock_time_1) !== null;
}

function closeLine(closesAt) {
  return closesAt === null ? "" : `The refund window closes about ${dayAndTime(closesAt)}. If CoreSwaps isn't running before then, the other side can take your coins.`;
}

function lockNoteParts(swap, now = Date.now()) {
  const window = refundWindow(swap);
  if (!window || !showLock(swap)) return null;
  const duration = lockDuration(window.lock);
  const lead = `This swap's lock is ${duration}.`;
  if (refundStarted(swap)) return { lead, refund: "The refund is on its way. Keep CoreSwaps open until it arrives.", close: closeLine(window.closesAt) };
  if (window.opensAt === null) {
    return { lead, refund: `If it stalls, the refund can start about ${duration} after the lock confirms.`, close: "" };
  }
  const who = swap.participating ? `their ${lockCoins(swap).a}` : `your ${lockCoins(swap).a}`;
  const named = `${who[0].toUpperCase()}${who.slice(1)}`;
  const refund = window.opensAt <= now
    ? `${named} refund can start now.`
    : `If the swap stalls, ${who} refund can start about ${dayAndTime(window.opensAt)}.`;
  return { lead, refund, close: closeLine(window.closesAt) };
}

function waitingRefundParts(swap, coin, now = Date.now()) {
  const window = refundWindow(swap);
  if (refundStarted(swap)) {
    return { refund: `If they never lock, your ${coin} comes back by the refund path. The refund is on its way, so keep CoreSwaps open until it arrives.`, close: "" };
  }
  if (!window || window.opensAt === null) {
    const duration = window ? lockDuration(window.lock) : "";
    return {
      refund: duration
        ? `If they never lock, your ${coin} can be refunded about ${duration} after the lock confirms. Keep CoreSwaps open and your computer awake until the refund arrives.`
        : `If they never lock, your ${coin} can be refunded once the lock time ends. Keep CoreSwaps open and your computer awake until the refund arrives.`,
      close: "",
    };
  }
  if (window.opensAt <= now) {
    return {
      refund: `If they never lock, your ${coin} refund can start now. Keep CoreSwaps open and your computer awake until the refund arrives.`,
      close: closeLine(window.closesAt),
    };
  }
  return {
    refund: `If they never lock, your ${coin} refund can start about ${dayAndTime(window.opensAt)}. Keep CoreSwaps open and your computer awake until the refund arrives.`,
    close: closeLine(window.closesAt),
  };
}

function confirmTime(coin) {
  if (coin === "XMR") return "about 6 minutes";
  if (coin === "BTC") return "about 10 minutes";
  return "a few minutes";
}

function leaderNote(rank, a, b) {
  if (rank < 1) return "Waiting for the other side to accept.";
  if (rank < 2) return `Your ${a} is going into its lock. It needs to confirm first, ${confirmTime(a)}.`;
  if (rank < 3) return `Your ${a} is locked. Waiting for the other side to lock their ${b}; that takes ${confirmTime(b)} to confirm.`;
  if (rank < 3.5) return `Both sides are locked. Your ${a} is being released to the other side; they take it next.`;
  if (rank < 4) return `The ${a} is released. The other side is taking it, which needs to confirm, ${confirmTime(a)}.`;
  if (rank < 4.5) return `The other side has taken the ${a}, which unlocks your ${b}. It is sent to your address next.`;
  if (rank < 4.7) return `Your ${b} is being sent to your address.`;
  if (rank < 5) return `Your ${b} is on its way to your address, waiting for it to confirm, ${confirmTime(b)}.`;
  return "";
}

function followerNote(rank, a, b) {
  if (rank < 1) return "Waiting for the other side to accept.";
  if (rank < 2) return `The other side is locking their ${a}. It needs to confirm first, ${confirmTime(a)}.`;
  if (rank < 3) return `Their ${a} is locked. Your ${b} is going into its lock and needs ${confirmTime(b)} to confirm.`;
  if (rank < 3.5) return `Both sides are locked. The ${a} is being released to you.`;
  if (rank < 4) return `The ${a} is released to you. Your claim goes out and needs to confirm, ${confirmTime(a)}.`;
  if (rank < 4.5) return `You have taken the ${a}. The other side takes their ${b} next; the swap completes when that confirms.`;
  if (rank < 4.7) return `The other side can take their ${b} now.`;
  if (rank < 5) return `The other side is taking their ${b}; the swap completes when that confirms.`;
  return "";
}

function stateLine(swap) {
  const state = String(swap.state || "").toUpperCase();
  if (STATE_LINE[state]) return STATE_LINE[state];
  return state.toLowerCase().replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

function journey(swap) {
  const rank = RANK[String(swap.state || "").toUpperCase()];
  if (rank === undefined) return null;
  const { a, b } = lockCoins(swap);
  const lead = !swap.participating;
  const labels = lead
    ? ["Offer accepted", `Your ${a} locked`, `Their ${b} locked`, `They take the ${a}`, `Your ${b} arrives`]
    : ["Offer accepted", `Their ${a} locked`, `Your ${b} locked`, `You take the ${a}`, `They take the ${b}`];
  const tips = lead
    ? [
      "The other side accepts, and the swap starts.",
      `Your ${a} goes into a lock. It has to confirm before they pay.`,
      `They lock their ${b}. Both sides are then committed.`,
      `They take your ${a}. That spend has to confirm.`,
      `Your ${b} is sent to your address.`,
    ]
    : [
      "The other side accepts, and the swap starts.",
      `They lock their ${a}. It has to confirm before you pay.`,
      `Your ${b} goes into a lock.`,
      `You take their ${a}. Your claim has to confirm.`,
      `They take their ${b}, and the swap finishes.`,
    ];
  const at = Math.floor(rank);
  const steps = labels.map((label, i) => ({ label, tip: tips[i], state: i < at ? "done" : i === at ? "now" : "todo" }));
  const signing = lead && String(swap.state || "").toUpperCase() === "AWAITING_LOCK_SIGS";
  const note = signing
    ? `Your side is signed. Waiting for the other side to sign before your ${a} is locked.`
    : lead ? leaderNote(rank, a, b) : followerNote(rank, a, b);
  let wait = null;
  if (rank >= 1 && rank < 5) {
    if (rank < 2) wait = { type: "Lock A", coin: a, what: "lock" };
    else if (rank < 3) wait = { type: "Lock B", coin: b, what: "lock" };
    else if (rank >= 3.5 && rank < 4) wait = { type: "Lock A Spend", coin: a, what: "claim" };
    else if (rank >= 4) wait = { type: "Lock B Spend", coin: b, what: lead ? "payout" : "claim" };
  }
  return { steps, note, wait };
}

function connect() {
  port = ext.runtime.connect({ name: PORT });
  port.onMessage.addListener((m) => {
    if (m && m.notify) { void refresh(); return; }
    if (!m || typeof m.id !== "number") return;
    const job = pending.get(m.id);
    if (!job) return;
    clearTimeout(job.timer);
    pending.delete(m.id);
    if (m.error) job.reject(new Error(m.error));
    else job.resolve(m.result);
  });
  port.onDisconnect.addListener(() => {
    port = null;
    for (const job of pending.values()) {
      clearTimeout(job.timer);
      job.reject(new Error("the panel disconnected"));
    }
    pending.clear();
    setTimeout(connect, 1000);
  });
}

function call(method, args) {
  if (!port) return Promise.reject(new Error("the panel is not connected"));
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("no answer from the swap engine"));
    }, 15000);
    pending.set(id, { resolve, reject, timer });
    port.postMessage({ id, op: "call", args: { method, args: args || {} } });
  });
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function withTip(node, text) {
  if (!text) return node;
  node.classList.add("tip");
  node.tabIndex = 0;
  const box = el("span", "tip-box", text);
  box.setAttribute("role", "tooltip");
  node.append(box);
  return node;
}

function setStatus(text, tone) {
  const line = document.querySelector("p.status");
  if (!text) { line.hidden = true; return; }
  line.hidden = false;
  $("status").textContent = text;
  $("dot").className = tone ? `dot ${tone}` : "dot";
}

const SOON_S = 10 * 60;

function trimAmount(s) {
  if (s === undefined || s === null || s === "") return "0";
  s = String(s);
  if (!/^\d{1,20}(\.\d{1,12})?$/.test(s)) return s;
  if (!s.includes(".")) return s;
  const t = s.replace(/0+$/, "").replace(/\.$/, "");
  return t === "" ? "0" : t;
}

function toMillis(t) {
  if (t === undefined || t === null || t === "") return null;
  if (typeof t === "number") return t * 1000;
  if (/^\d+$/.test(t)) return parseInt(t, 10) * 1000;
  const zoned = /(Z|[+-]\d\d:?\d\d)$/.test(t);
  const ms = Date.parse(zoned ? t : t + "Z");
  return isNaN(ms) ? null : ms;
}

function secondsUntil(t) {
  const ms = toMillis(t);
  return ms === null ? null : Math.round((ms - Date.now()) / 1000);
}

function timeUntil(t) {
  const s = secondsUntil(t);
  if (s === null) return "";
  if (s <= 0) return "expired";
  if (s < 60) return `in ${s}s`;
  if (s < 3600) return `in ${Math.floor(s / 60)}m`;
  if (s < 86400) return `in ${Math.floor(s / 3600)}h`;
  return `in ${Math.floor(s / 86400)}d`;
}

function shortAddr(address) {
  if (!address || address.length <= 18) return address || "";
  return `${address.slice(0, 8)}…${address.slice(-6)}`;
}

function blockCount(d) {
  const state = String(d.state || "").toUpperCase();
  const confirms = Number(d.confirms);
  const needed = Number(d.confirms_needed);
  let done = 0;
  let need = 0;
  if (Number.isFinite(confirms) && Number.isFinite(needed) && needed > 0) {
    need = needed;
    done = Math.min(Math.max(confirms, 0), needed);
  } else if (state === "SEEN" || Number(d.unconfirmed) > 0) {
    need = String(d.coin || "").toUpperCase() === "XMR" ? 10 : 1;
  } else {
    return "";
  }
  if (need <= 1) return "";
  return `${done} of ${need} blocks`;
}

function depositFace(d, offers, acceptedUntil) {
  const state = String(d.state || "").toUpperCase();
  const coin = String(d.coin || "");
  const until = timeUntil(d.expire_at);
  if (state === "REQUESTED" && acceptedUntil !== undefined) {
    const left = timeUntil(acceptedUntil);
    if (left === "expired") return { text: "Offer accepted, not set up in time" };
    return { text: `Offer accepted, waiting for the other side${left ? ` · ${left.replace(/^in /, "")} left` : ""}` };
  }
  if (state === "WAITING" && d.payable) {
    return { text: `Pay ${trimAmount(d.remaining || d.amount_due)} ${coin}${until ? ` · ${until}` : ""}`, warn: true };
  }
  if (state === "SHORT" && d.payable) {
    return { text: `${trimAmount(d.remaining)} ${coin} still due${until ? ` · ${until}` : ""}`, warn: true };
  }
  if (state === "RECOVERED" && !d.refund_address) return { text: "Needs an address to go back to", warn: true };
  if (state === "REQUESTED" && offers > 0) {
    return { text: offers === 1 ? "1 offer to review" : `${offers} offers to review`, act: true };
  }
  if (state === "NO_OFFER") return { text: "Paid, no offer came", warn: true };
  if (state === "EXPIRED") return { text: "Paid too late", warn: true };
  if (state === "SEEN") {
    const blocks = blockCount(d);
    const word = coin === "XMR" ? "unlock" : "confirm";
    return { text: `Payment seen, waiting for it to ${word}${blocks ? ` · ${blocks}` : ""}` };
  }
  if (state === "RECEIVED") return { text: "Paid, sending the swap request" };
  if (state === "REQUESTED") return { text: "Paid, waiting for offers" };
  if (state === "SWEEPING") return { text: "Refund on its way" };
  if (state === "RECOVERED") return { text: "Found by the restore" };
  if (state === "SHORT") return { text: "Partly paid", warn: true };
  return { text: state.toLowerCase().replace(/_/g, " ") };
}

// Whether the engine still lists coins at the deposit address. The received amount is not
// cleared when they leave. Same rule as coinsListed in lib/work.js.
function coinsListed(d) {
  const num = (v) => parseFloat(v || "0") || 0;
  if (!d) return false;
  if (!Array.isArray(d.payments)) return num(d.received) > 0 || num(d.unconfirmed) > 0;
  return d.payments.reduce((n, p) => n + num(p && p.amount), 0) + num(d.unconfirmed) > 0;
}

function comingBack(d) {
  const state = String(d.state || "").toUpperCase();
  if (!d.refund_address) return false;
  if (state === "NO_OFFER") return coinsListed(d);
  if (state === "SWEEPING" || state === "RECOVERED") return true;
  return (state === "SHORT" || state === "EXPIRED") && !d.payable && Number(d.received) > 0;
}

function depositAmount(d) {
  if (Number(d.received) > 0) return d.received;
  if (Number(d.unconfirmed) > 0) return d.unconfirmed;
  return d.amount_due || "";
}

const ICONS = { BTC: "Bitcoin.png", LTC: "Litecoin.png", XMR: "Monero.png", PART: "Particl.png", FIRO: "Firo.png" };

function coinIcon(ticker) {
  const file = ICONS[ticker];
  if (!file) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "coin-icon coin-fallback");
    svg.setAttribute("width", "20");
    svg.setAttribute("height", "20");
    svg.setAttribute("viewBox", "0 0 20 20");
    svg.setAttribute("aria-hidden", "true");
    const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    circle.setAttribute("cx", "10");
    circle.setAttribute("cy", "10");
    circle.setAttribute("r", "10");
    const letter = document.createElementNS("http://www.w3.org/2000/svg", "text");
    letter.setAttribute("x", "10");
    letter.setAttribute("y", "14");
    letter.setAttribute("text-anchor", "middle");
    letter.textContent = ticker.slice(0, 1) || "?";
    svg.append(circle, letter);
    return svg;
  }
  const img = document.createElement("img");
  img.className = "coin-icon";
  img.src = `../coins/${file}`;
  img.width = 20;
  img.height = 20;
  img.alt = "";
  return img;
}

function pairSide(amount, coin, atLeast) {
  const ticker = String(coin || "").toUpperCase();
  const row = el("span", "side");
  row.append(coinIcon(ticker));
  const amt = el("span", "amt");
  const shown = trimAmount(amount);
  amt.append(el("b", "num", atLeast ? `at least ${shown}` : shown));
  const known = /^[A-Z0-9]{2,8}$/.test(ticker);
  amt.append(el("span", known ? `ticker t-${ticker.toLowerCase()}` : "ticker", ticker));
  row.append(amt);
  return row;
}

function pairEl(fromAmount, from, toAmount, to, atLeast) {
  const row = el("span", "pair");
  row.append(pairSide(fromAmount, from, false));
  if (to) {
    row.append(el("span", "arrow", "→"));
    row.append(pairSide(toAmount, to, atLeast));
  }
  return row;
}

function needsYou(d, offers) {
  const state = String(d.state || "").toUpperCase();
  if (d.payable && (state === "WAITING" || state === "SHORT")) return true;
  if (state === "REQUESTED" && offers > 0) return true;
  if (state === "RECOVERED") return true;
  if (state === "NO_OFFER") return Number(d.received) > 0 && coinsListed(d);
  return Number(d.received) > 0 && (state === "SHORT" || state === "EXPIRED") && !d.payable;
}

function pageHref(depositId) {
  const site = siteHref();
  if (!site) return "";
  const base = site.replace(/\/$/, "");
  return depositId ? `${base}/#/swap/${depositId}` : `${base}/#/swaps`;
}

function titleLink(content, href) {
  const h = el("h2");
  if (!href) { h.append(content); return h; }
  const a = el("a");
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.append(content);
  h.append(a);
  return h;
}

function cardForDeposit(d, offers, acceptedUntil) {
  const card = el("section", needsYou(d, offers) ? "card needs" : "card");
  const recovered = String(d.state || "").toUpperCase() === "RECOVERED";
  const to = !recovered && d.coin_to ? d.coin_to : "";
  card.append(titleLink(pairEl(depositAmount(d), d.coin, to ? d.min_amount_to : "", to, true), pageHref(d.deposit_id)));
  const face = depositFace(d, offers || 0, acceptedUntil);
  card.append(el("p", face.warn ? "small warn" : face.act ? "small act" : "muted small", face.text));
  if (comingBack(d)) card.append(el("p", "muted small back", `Back to ${shortAddr(d.refund_address)}`));
  if (d.deposit_id) card.append(el("p", "muted small id", String(d.deposit_id).slice(0, 8)));
  return card;
}

const BLOCK_MINUTES = { XMR: 2, BTC: 10, LTC: 2.5, PART: 2, FIRO: 2.5 };

function aboutLeft(coin, blocks) {
  const per = BLOCK_MINUTES[String(coin || "").toUpperCase()];
  if (!per || !(blocks > 0)) return "";
  const m = Math.ceil(blocks * per);
  return m <= 1 ? "about a minute left" : `about ${m} minutes left`;
}

// For a Monero lock the engine reports the depth at which it can be spent, 10. The swap moves on
// once the lock is 3 deep (the core's m_blocks_confirmed for XMR).
const LOCK_BLOCKS = { XMR: 3 };

function txnWait(txn, coin, what) {
  if (!txn || txn.confirms === undefined || txn.confirms === null) return "";
  const confirms = Number(txn.confirms);
  const reported = Number(txn.confirms_needed);
  if (!Number.isFinite(confirms) || !Number.isFinite(reported) || reported <= 0) return "";
  const lockBlocks = what === "lock" ? LOCK_BLOCKS[String(coin || "").toUpperCase()] : undefined;
  const need = lockBlocks ? Math.min(reported, lockBlocks) : reported;
  const done = Math.min(Math.max(confirms, 0), need);
  if (done >= need) return "";
  const left = aboutLeft(coin, need - done);
  const blocks = need > 1 ? `${done} of ${need} blocks` : "";
  return [blocks, left].filter(Boolean).join(" · ");
}

function lockIsOut(swap) {
  return (swap.txns || []).some((t) => t && t.type === "Lock A");
}

function cardForSwap(swap, href, depositId) {
  const card = el("section", "card");
  const send = swap.participating ? swap.coin_to : swap.coin_from;
  const receive = swap.participating ? swap.coin_from : swap.coin_to;
  const sendAmount = swap.participating ? swap.amount_to : swap.amount_from;
  const gross = swap.participating ? swap.amount_from : swap.amount_to;
  const receiveAmount = swap.amount_receive_after_fees != null && swap.amount_receive_after_fees !== ""
    ? swap.amount_receive_after_fees
    : gross;
  card.append(titleLink(pairEl(sendAmount, send, receiveAmount, receive, false), href || pageHref("")));
  const view = journey(swap);
  if (!view) {
    card.append(el("p", "muted small", stateLine(swap)));
    if (depositId) card.append(el("p", "muted small id", String(depositId).slice(0, 8)));
    return card;
  }
  const list = document.createElement("ol");
  list.className = "steps";
  for (const step of view.steps) {
    list.append(withTip(el("li", step.state, step.label), step.tip));
  }
  card.append(list);
  if (view.note) {
    const txn = view.wait && (swap.txns || []).filter((t) => t && t.type === view.wait.type).pop();
    const wait = txn ? txnWait(txn, view.wait.coin, view.wait.what) : "";
    card.append(el("p", "step-note", wait ? `${view.note} · ${wait}` : view.note));
  }
  if (view.wait) {
    const txn = (swap.txns || []).filter((t) => t && t.type === view.wait.type).pop();
    const txHref = txn && txUrl(view.wait.coin, txn.txid);
    if (txHref) {
      const link = el("a", "tx", `See this ${view.wait.what} on the ${view.wait.coin} chain`);
      link.href = txHref;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      const line = el("p", "muted small");
      line.append(link);
      card.append(line);
    }
  }
  if (!lockIsOut(swap)) {
    const until = timeUntil(swap.expire_at);
    if (until && until !== "expired") {
      const left = secondsUntil(swap.expire_at);
      const soon = left !== null && left < SOON_S;
      card.append(el("p", soon ? "small warn" : "muted small", until));
    }
  }
  const theirLock = view.wait && view.wait.type === "Lock B" && !swap.participating
    && !(swap.txns || []).some((t) => t && t.type === "Lock B");
  if (theirLock) {
    const script = lockCoins(swap).a;
    const refund = waitingRefundParts(swap, script);
    card.append(el("p", "muted small",
      `The other side has not locked their ${view.wait.coin} yet. They send it only after they see your ${script} lock confirm. Keep this browser open and your computer awake until the swap finishes or your refund arrives.`));
    card.append(el("p", "lock-refund", refund.refund));
    if (refund.close) card.append(el("p", "lock-refund", refund.close));
    const giveUp = givesUpLine(swap);
    if (giveUp) card.append(el("p", "lock-refund", giveUp));
    if (coinDown.has(String(script).toUpperCase())) {
      card.append(el("p", "small warn",
        `${script} is not reachable from here right now. They may be waiting to see your lock confirm, and the refund also waits until ${script} answers.`));
    }
  } else {
    const lock = lockNoteParts(swap);
    if (lock) {
      card.append(el("p", "muted small", lock.lead));
      card.append(el("p", "lock-refund", lock.refund));
      if (lock.close) card.append(el("p", "lock-refund", lock.close));
    }
  }
  if (depositId) card.append(el("p", "muted small id", String(depositId).slice(0, 8)));
  return card;
}

function siteHref() {
  const sites = Array.isArray(globalThis.MBSX_SITES) ? globalThis.MBSX_SITES : [];
  return sites.find((s) => String(s).startsWith("https://")) || sites[0] || "";
}

async function refresh() {
  if (refreshing) { again = true; return; }
  refreshing = true;
  try {
    const listed = await call("swaps");
    const swaps = Array.isArray(listed && listed.swaps) ? listed.swaps : [];
    const stateOf = (s) => String(s && s.state || "").toUpperCase();
    const newest = (a, b) => (toMillis(b && b.created_at) || 0) - (toMillis(a && a.created_at) || 0);
    const running = swaps.filter((s) => s && !DONE.has(stateOf(s))).sort(newest);
    const attention = swaps.filter((s) => s && DONE.has(stateOf(s)) && !SETTLED.has(stateOf(s))).sort(newest);
    const detailed = [];
    for (const s of running.slice(0, 6)) {
      try { detailed.push(await call("swapInfo", { swap_id: s.id, all_events: true })); } catch { detailed.push(s); }
    }
    const deposits = await call("deposits");
    const rows = Array.isArray(deposits && deposits.deposits) ? deposits.deposits : [];
    const busyRequests = new Set(detailed.map((s) => s.request_id).filter(Boolean));
    const openDeposits = rows.filter((d) => {
      if (!d || d.cancelled) return false;
      if (d.request_id && busyRequests.has(d.request_id)) return false;
      const state = String(d.state || "");
      if (d.payable || ["SEEN", "RECEIVED", "REQUESTED", "SHORT", "SWEEPING", "RECOVERED"].includes(state)) return true;
      if (state === "NO_OFFER") return Number(d.received) > 0 && coinsListed(d);
      return Number(d.received) > 0 && state === "EXPIRED";
    });
    const offerCounts = new Map();
    const acceptedUntil = new Map();
    for (const d of openDeposits) {
      if (d.state !== "REQUESTED" || !d.request_id) continue;
      try {
        const info = await call("requestInfo", { request_id: d.request_id });
        if (String(info && info.state || "").toUpperCase() === "ACCEPT_SENT") {
          acceptedUntil.set(d.deposit_id, info.expire_at ?? "");
          continue;
        }
        const open = (Array.isArray(info && info.offers) ? info.offers : [])
          .filter((o) => o && !o.accepted && (secondsUntil(o.expire_at) ?? 1) > 0);
        offerCounts.set(d.deposit_id, open.length);
      } catch {}
    }
    const byRequest = new Map(rows.filter((d) => d && d.request_id && d.deposit_id).map((d) => [d.request_id, d.deposit_id]));
    openDeposits.sort((a, b) =>
      Number(needsYou(b, offerCounts.get(b.deposit_id) || 0)) - Number(needsYou(a, offerCounts.get(a.deposit_id) || 0)) || newest(a, b));
    const covered = new Set(openDeposits.map((d) => d.request_id).filter(Boolean));
    const refunded = new Set(rows.filter((d) => d && d.request_id && String(d.state || "").toUpperCase() === "SWEPT").map((d) => d.request_id));
    const room = Math.max(0, 6 - detailed.length);
    const stuck = [];
    for (const s of attention.filter((s) => !s.request_id || (!covered.has(s.request_id) && !refunded.has(s.request_id))).slice(0, room)) {
      try { stuck.push(await call("swapInfo", { swap_id: s.id, all_events: false })); } catch { stuck.push(s); }
    }
    coinDown = new Set();
    try {
      const info = await call("info");
      const coins = info && info.coins ? info.coins : {};
      for (const [ticker, c] of Object.entries(coins)) {
        if (!c) continue;
        const servers = Array.isArray(c.electrum_servers) ? c.electrum_servers : [];
        const live = servers.length > 0 ? servers.some((s) => s && s.live) : Number(c.chain_height) > 0;
        if (!live) coinDown.add(String(ticker).toUpperCase());
      }
    } catch {}
    const list = $("list");
    list.replaceChildren();
    for (const d of openDeposits) list.append(cardForDeposit(d, offerCounts.get(d.deposit_id) || 0, acceptedUntil.get(d.deposit_id)));
    for (const s of detailed) list.append(cardForSwap(s, pageHref(byRequest.get(s.request_id)), byRequest.get(s.request_id)));
    for (const s of stuck) list.append(cardForSwap(s, pageHref(byRequest.get(s.request_id)), byRequest.get(s.request_id)));
    $("empty").hidden = openDeposits.length + detailed.length + stuck.length > 0;
    setStatus("");
    askedEngine = false;
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    setStatus(
      /not running|did not come up|not connected/i.test(msg) ? "The swap engine is starting." : msg,
      /not running|did not come up|not connected/i.test(msg) ? "warn" : "",
    );
    if (/not running|did not come up/i.test(msg) && !askedEngine) {
      askedEngine = true;
      ext.runtime.sendMessage({ showEngine: false });
    }
  } finally {
    refreshing = false;
    if (again) { again = false; void refresh(); }
  }
}

if (ext.runtime.getBrowserInfo) $("firefox-quit").hidden = false;
const site = siteHref();
if (site) {
  const link = $("site");
  link.href = `${site.replace(/\/$/, "")}/#/swaps`;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.hidden = false;
}
$("engine").addEventListener("click", () => { ext.runtime.sendMessage({ showEngine: true }); });
connect();
void refresh();
setInterval(() => { void refresh(); }, 5000);
