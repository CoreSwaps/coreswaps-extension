import QRCode from "./qr.js";

const ext = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

let details = null;
let answered = false;

// Swap alerts need the optional notifications permission. It is asked for once, on the first
// swap started here, and the request has to be made inside the click that starts it.
// Start as not asked: if storage has not answered yet, a second prompt is better than skipping the first swap.
const ALERTS_ASKED_KEY = "swapAlertsAsked";
let alertsAsked = false;
Promise.resolve(ext.storage.local.get(ALERTS_ASKED_KEY))
  .then((got) => { if (got && got[ALERTS_ASKED_KEY]) alertsAsked = true; })
  .catch(() => {});
function askForAlerts() {
  if (alertsAsked || !ext.permissions) return;
  alertsAsked = true;
  ext.storage.local.set({ [ALERTS_ASKED_KEY]: true }).catch(() => {});
  try {
    Promise.resolve(ext.permissions.request({ permissions: ["notifications"] })).catch(() => {});
  } catch {}
}

function lockDuration(seconds) {
  const s = Math.floor(Number(seconds));
  if (!(s > 0)) return "";
  if (s % 3600 === 0) return s === 3600 ? "1 hour" : `${s / 3600} hours`;
  if (s % 60 === 0) return s === 60 ? "1 minute" : `${s / 60} minutes`;
  return s === 1 ? "1 second" : `${s} seconds`;
}

function reqFromUrl() {
  try {
    const q = Number(new URL(location.href).searchParams.get("req"));
    if (Number.isInteger(q) && q >= 1) return q;
  } catch {}
  const h = Number(location.hash.slice(1));
  return Number.isInteger(h) && h >= 1 ? h : 0;
}

async function pendingFromStorage() {
  const stores = [];
  if (ext.storage && ext.storage.session) stores.push(ext.storage.session);
  if (ext.storage && ext.storage.local) stores.push(ext.storage.local);
  for (const store of stores) {
    try {
      const got = await store.get("pendingConfirm");
      const pending = got && got.pendingConfirm;
      if (pending && typeof pending === "object") return pending;
    } catch {}
  }
  return {};
}

function pickPending(pending, req) {
  if (req >= 1) {
    const found = pending[String(req)];
    if (found && Number(found.req) === req) return found;
  }
  const keys = Object.keys(pending);
  if (keys.length === 1) {
    const only = pending[keys[0]];
    if (only && typeof only.req === "number") return only;
  }
  return null;
}

async function askEngine(req) {
  try {
    const found = await ext.runtime.sendMessage({ confirmNeed: req || true });
    if (found && typeof found.req === "number") return found;
  } catch {}
  return null;
}

async function readDetails() {
  const req = reqFromUrl();
  for (let i = 0; i < 8; i++) {
    const fromStore = pickPending(await pendingFromStorage(), req);
    if (fromStore) return fromStore;
    const fromEngine = await askEngine(req);
    if (fromEngine) return fromEngine;
    await new Promise((r) => setTimeout(r, 60));
  }
  return null;
}

const ICONS = { BTC: "Bitcoin.png", LTC: "Litecoin.png", XMR: "Monero.png", PART: "Particl.png", FIRO: "Firo.png" };

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

function trimAmount(value) {
  const s = String(value ?? "");
  if (!s.includes(".")) return s || "—";
  const t = s.replace(/0+$/, "").replace(/\.$/, "");
  return t || "0";
}

const AMOUNT = /^\d{1,20}(\.\d{1,12})?$/;
const USD_GUIDE = "Dollar amounts are a guide, not the rate of a swap. The relay reads them from CoinGecko, and from another public price source when CoinGecko has no price for that coin.";

function usdTrim(s) {
  if (!s.includes(".")) return s || "0";
  const t = s.replace(/0+$/, "").replace(/\.$/, "");
  return t || "0";
}

function usdAmount(amount, unitPrice) {
  const coinsText = String(amount ?? "");
  const eachText = String(unitPrice ?? "");
  if (!AMOUNT.test(coinsText) || !AMOUNT.test(eachText)) return "";
  const coins = parseFloat(coinsText);
  const each = parseFloat(eachText);
  if (!(coins > 0) || !(each > 0)) return "";
  const value = coins * each;
  if (!isFinite(value) || value <= 0) return "";
  if (value >= 0.01) {
    return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  const places = 4;
  const whole = Math.floor(value);
  let frac = Math.floor((value - whole) * 10 ** places + 1e-6);
  const cap = 10 ** places;
  if (frac >= cap) frac = cap - 1;
  return `$${usdTrim(`${whole}.${String(frac).padStart(places, "0")}`)}`;
}

function usdFor(prices, coin, amount) {
  if (!prices || prices.currency !== "USD" || !prices.prices) return "";
  const ticker = String(coin || "").toUpperCase();
  const unit = prices.prices[ticker];
  return typeof unit === "string" ? usdAmount(amount, unit) : "";
}

function coinIcon(ticker) {
  const file = ICONS[ticker];
  if (!file) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "coin-icon coin-fallback");
    svg.setAttribute("width", "22");
    svg.setAttribute("height", "22");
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
  img.src = new URL(`../coins/${file}`, import.meta.url).href;
  img.width = 22;
  img.height = 22;
  img.alt = "";
  return img;
}

function side(amount, ticker, atLeast, usd) {
  const row = el("span", undefined, "side");
  row.appendChild(coinIcon(ticker));
  const col = el("span", undefined, "amtcol");
  const amt = el("span", undefined, "amt");
  amt.appendChild(el("b", `${atLeast ? "at least " : ""}${trimAmount(amount)}`, "num"));
  amt.appendChild(el("span", ticker, `ticker t-${ticker.toLowerCase()}`));
  col.appendChild(amt);
  if (usd) {
    const note = el("small", `≈ ${usd}`, "usd");
    note.title = USD_GUIDE;
    col.appendChild(note);
  }
  row.appendChild(col);
  return row;
}

function pair(fromAmount, from, toAmount, to, atLeast, prices) {
  const row = el("p", undefined, "pair");
  row.appendChild(side(fromAmount, from, false, usdFor(prices, from, fromAmount)));
  row.appendChild(el("span", "→", "arrow"));
  row.appendChild(side(toAmount, to, atLeast, usdFor(prices, to, toAmount)));
  return row;
}

function originHost(origin) {
  try { return new URL(origin).host; } catch { return origin || ""; }
}

function addressCode(value) {
  const code = el("code", undefined, "addr");
  const s = String(value || "");
  if (!s) {
    code.textContent = "—";
    return code;
  }
  for (let i = 0; i < s.length; i += 4) code.appendChild(el("span", s.slice(i, i + 4), "grp"));
  return code;
}

function field(label, value, cls) {
  const row = el("p", undefined, cls ? `where-row ${cls}` : "where-row");
  row.appendChild(el("span", label));
  row.appendChild(addressCode(value));
  return row;
}

function showOrigin(origin) {
  const host = originHost(origin);
  $("origin").textContent = host;
  $("asked").hidden = !host;
}

const ARM_MS = 1000;
let yesAllowed = false;
let armedAt = 0;
function applyYes() {
  $("yes").disabled = !yesAllowed || Date.now() < armedAt;
}
function setYes(allowed) {
  yesAllowed = allowed;
  applyYes();
}
function arm() {
  armedAt = Date.now() + ARM_MS;
  applyYes();
  setTimeout(applyYes, ARM_MS + 20);
}
window.addEventListener("focus", arm);
window.addEventListener("resize", arm);

function buttons({ noHidden = false, yes = "Confirm", disabled = false } = {}) {
  $("no").hidden = noHidden;
  $("no").disabled = disabled;
  $("yes").textContent = yes;
  setYes(!disabled);
}

function nothing() {
  $("title").textContent = "Nothing to confirm";
  showOrigin("");
  buttons({ yes: "Confirm", disabled: true });
}

function render() {
  $("body").replaceChildren();
  $("no").hidden = false;
  $("yes").textContent = "Confirm";
  setYes(true);
  $("no").disabled = false;
  if (!details || typeof details.req !== "number") {
    nothing();
    return;
  }
  showOrigin(details.origin);
  const a = details.args || {};
  const body = $("body");
  const coin = (c) => String(c || "").toUpperCase();
  if (details.method === "payDeposit") {
    const d = details.show || {};
    $("title").textContent = `Send ${trimAmount(d.amount_due)} ${coin(d.coin)}`;
    const block = el("div", undefined, "paycode");
    body.appendChild(block);
    const qr = el("img", undefined, "qr");
    qr.alt = `QR code for the ${coin(d.coin)} payment`;
    qr.width = 168;
    qr.height = 168;
    block.appendChild(qr);
    const ticker = coin(d.coin);
    const scheme = { BTC: "bitcoin", LTC: "litecoin", PART: "particl", FIRO: "firo", XMR: "monero" }[ticker];
    const amount = trimAmount(d.amount_due);
    const uri = !scheme ? String(d.address || "")
      : ticker === "XMR" ? `${scheme}:${d.address}?tx_amount=${amount}`
      : `${scheme}:${d.address}?amount=${amount}`;
    QRCode.toDataURL(uri, { margin: 1, width: 168 }).then((url) => { qr.src = url; }).catch(() => { qr.remove(); });
    block.appendChild(field("Address", d.address, "pay"));
    const copy = el("button", "Copy address", "secondary");
    copy.type = "button";
    let copiedAt = 0;
    copy.addEventListener("click", () => {
      navigator.clipboard.writeText(d.address || "").then(() => {
        copy.textContent = "Copied";
        const at = Date.now();
        copiedAt = at;
        setTimeout(() => { if (copiedAt === at) copy.textContent = "Copy address"; }, 1600);
      }).catch(() => {});
    });
    block.appendChild(copy);
    block.appendChild(el("p", "Pay this address. Do not pay an address shown on the website.", "hint"));
    buttons({ noHidden: true, yes: "Close" });
    if (details.chain && details.chain !== "mainnet") body.appendChild(el("p", `Network: ${details.chain}`, "warn"));
    return;
  }
  if (details.method === "createDeposit") {
    $("title").textContent = "Start a swap";
    body.appendChild(pair(a.amount_from, coin(a.coin_from), a.min_amount_to, coin(a.coin_to), true, details.prices));
    body.appendChild(field(`Receive ${coin(a.coin_to)} at`, a.address_to));
    body.appendChild(field(`Refund ${coin(a.coin_from)} to`, a.refund_address));
    if (typeof a.referrer === "string" && /^[a-z0-9._-]{1,64}$/.test(a.referrer)) {
      body.appendChild(el("p", `Referred by ${a.referrer}. The fee you pay is the same.`, "hint"));
    }
  } else if (details.method === "cancelDeposit" || details.method === "rescueDeposit" || details.method === "requestDepositAgain") {
    const d = details.show;
    if (!d) { nothing(); return; }
    const arrived = Number(d.received) > 0;
    if (details.method === "cancelDeposit") $("title").textContent = arrived ? "Refund to your address" : "Cancel this swap";
    else if (details.method === "rescueDeposit") $("title").textContent = "Refund to your address";
    else $("title").textContent = "Ask for offers again";
    const from = details.method === "cancelDeposit" && !arrived ? d.amount_due : (d.received || d.amount_due);
    body.appendChild(pair(from, coin(d.coin), d.min_amount_to, coin(d.coin_to), true));
    if (details.method === "rescueDeposit" || (details.method === "cancelDeposit" && arrived)) {
      body.appendChild(field(`Refund ${coin(d.coin)} to`, d.refund_address));
    }
    if (details.method === "cancelDeposit" && arrived) {
      body.appendChild(el("p", `${trimAmount(d.received)} ${coin(d.coin)} goes back to your refund address, less the network fee.`, "hint"));
    }
  } else if (details.method === "acceptOffer") {
    const offer = details.show && details.show.offer;
    if (!offer) { nothing(); return; }
    $("title").textContent = "Accept an offer";
    const send = coin(offer.coin_send);
    const receive = coin(offer.coin_receive);
    const receiveAmount = offer.amount_receive_after_fees != null && offer.amount_receive_after_fees !== ""
      ? offer.amount_receive_after_fees
      : offer.amount_receive;
    body.appendChild(pair(offer.amount_send, send, receiveAmount, receive, false, details.prices));
    const fees = [];
    const feeBit = (amount, ticker) => {
      const n = Number(amount);
      if (!Number.isFinite(n) || n <= 0) return;
      fees.push(`${trimAmount(amount)} ${ticker}`);
    };
    feeBit(offer.fees_receive_total, coin(offer.fees_receive_coin || receive));
    feeBit(offer.fees_total, coin(offer.fees_coin || send));
    if (fees.length) body.appendChild(el("p", `Fee ${fees.join(" and ")}.`, "hint"));
    if (offer.fees_raised && offer.nominal_fee_bps != null) {
      body.appendChild(el("p", `Raised from ${Number(offer.nominal_fee_bps) / 100}% because the amount is small.`, "hint"));
    }
    const asked = Number(details.show.amount_from);
    if (asked > Number(offer.amount_send)) {
      body.appendChild(el("p", `Of the ${trimAmount(details.show.amount_from)} ${send} you offered, the rest comes back as change.`, "hint"));
    }
    if (offer.below_minimum) {
      const less = offer.shortfall ? `, by ${trimAmount(offer.shortfall)} ${receive}` : "";
      body.appendChild(el("p", `This offer pays less than the minimum you set${less}.`, "error"));
    }
    if (offer.short_lock) {
      body.appendChild(el("p", "This offer's lock time is short. The other side has less time to pay, and you have less time to be back online for the refund.", "error"));
    }
    if (Number(offer.lock_time) > 0) {
      const wait = lockDuration(offer.lock_time);
      body.appendChild(el("p", `If the swap stalls, a refund can start about ${wait} after the first lock confirms. CoreSwaps then has to be running within about ${wait} to send it, or you can lose your coins. Keep this browser open and your computer awake until the swap finishes.`, "warn"));
    }
  } else {
    $("title").textContent = details.method;
    body.appendChild(el("pre", JSON.stringify(a, null, 2), "out"));
  }
  if (details.chain && details.chain !== "mainnet") body.appendChild(el("p", `Network: ${details.chain}`, "warn"));
}

function contentHeight() {
  const kids = [...document.body.children].filter((n) => n instanceof HTMLElement && getComputedStyle(n).display !== "none");
  if (kids.length === 0) return document.body.scrollHeight;
  const top = kids[0].getBoundingClientRect().top;
  const bottom = kids[kids.length - 1].getBoundingClientRect().bottom;
  const pad = parseFloat(getComputedStyle(document.body).paddingBottom) || 0;
  return bottom - top + pad;
}

async function fitWindow() {
  document.documentElement.classList.remove("fitted");
  const extraH = Math.max(0, window.outerHeight - window.innerHeight);
  const extraW = Math.max(0, window.outerWidth - window.innerWidth);
  const height = Math.max(220, Math.ceil(contentHeight() + extraH + 8));
  const width = Math.max(440, document.documentElement.offsetWidth + extraW);
  const top = Math.max(0, Math.min(window.screenY, window.screen.availHeight - height));
  try {
    const win = await ext.windows.getCurrent();
    await ext.windows.update(win.id, { width, height, top });
    document.documentElement.classList.add("fitted");
  } catch {}
}

function paint() {
  render();
  arm();
  requestAnimationFrame(() => { void fitWindow().then(() => requestAnimationFrame(() => { void fitWindow(); })); });
}

async function waitForPay(req) {
  buttons({ noHidden: true, yes: "Starting…", disabled: true });
  const until = Date.now() + 120_000;
  while (Date.now() < until) {
    const found = (await askEngine(req)) || pickPending(await pendingFromStorage(), req);
    if (found && found.method === "payDeposit") {
      details = found;
      answered = false;
      paint();
      return;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  window.close();
}

function answer(ok) {
  if (answered || !details) return;
  if (details.method === "payDeposit") {
    answered = true;
    window.close();
    return;
  }
  if (ok && (!yesAllowed || Date.now() < armedAt)) return;
  answered = true;
  yesAllowed = false;
  $("yes").disabled = true;
  $("no").disabled = true;
  const stay = ok && details.method === "createDeposit";
  if (stay) askForAlerts();
  const p = ext.runtime.sendMessage({ confirm: { req: details.req, ok } });
  if (stay) {
    const req = details.req;
    Promise.resolve(p).catch(() => {}).finally(() => { void waitForPay(req); });
    return;
  }
  Promise.resolve(p).catch(() => {}).finally(() => setTimeout(() => window.close(), 150));
}

$("yes").addEventListener("click", () => answer(true));
$("no").addEventListener("click", () => answer(false));
window.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (details && details.method === "payDeposit") { answered = true; window.close(); return; }
  answer(false);
});

readDetails().then((found) => {
  details = found;
  paint();
  window.addEventListener("pagehide", () => {
    if (answered || !details || details.method === "payDeposit") return;
    ext.runtime.sendMessage({ confirm: { req: details.req, ok: false } });
  });
});
