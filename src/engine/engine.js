import { MbsxClient } from "../core/js/client.js";
import { opfsExists, opfsRemove, opfsRename, opfsWriteFile } from "../core/js/opfs.js";
import { PORT_ENGINE, PAGE_OPS, PAGE_METHODS, CONFIRM_METHODS, EXTENSION_PROTOCOL } from "../lib/protocol.js";
import { encryptBackup, decryptBackup, downloadBytes } from "../lib/backup.js";
import { ask, tell } from "../lib/dialog.js";
import { workUnderWay, busyWith, coinsListed } from "../lib/work.js";
import { referrerName } from "../lib/referrer.js";
import { coinName, addressStarts, addressRefusal, addressCaution } from "../lib/address.js";
import { scanProgress, scanText, canStop, stoppedAt, longAgo, dayAndTime, toMillis } from "../lib/scan.js";

const ext = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

const CORE_KEYS = [
  "chain", "bridge_host", "bridge_pubkey", "bridge_pubkey_previous",
  "bridge_verify_certs_mode", "bridge_cert_sha256",
  "require_server_identity",
  "check_update_seconds", "resend_msg_seconds", "max_electrum_servers", "coins",
  "electrum_poll_seconds", "view_key_info_refresh_seconds",
];
const SECRET_KEY = "walletSecret";
const BACKUP_AT_KEY = "backupAt";
const TERMS_KEY = "termsAccepted";
const PREVIOUS_SECRET_KEY = "walletSecretPrevious";
const PREVIOUS_DB = "db.sqlite.previous";
const RESTORED_SECRET_KEY = "walletSecretRestored";
const RESTORE_OK = "mbsx-restore-ok";
const FUNDS_KEY = "fundsInFlight";
const UNDER_WAY_KEY = "swapUnderWay";
const RESTORED_FROM_KEY = "backupRestoredFrom";
const SEARCH_KEY = "searchAfterRestore";
const STOPS_LEFT_KEY = "scanStopsLeft";
const SEARCH_QUIET_MS = 90_000;
const CONFIRM_TIMEOUT_MS = 120_000;
const LOG_MAX = 3000;

let config = null;
let client = null;
let port = null;
let startedAt = 0;
let connectedAt = 0;
let drops = 0;
let protocol = 0;
const pages = new Map();
const lines = [];
let fatal = "";
let restoring = false;
let leaving = false;
let claimed = false;
let coreRevision = "";

function set(id, text, cls) {
  const el = $(id);
  el.textContent = text;
  el.className = cls || "";
}

function fail(msg) {
  fatal = msg;
  set("state", "stopped", "error");
  const el = $("error");
  el.textContent = msg;
  el.hidden = false;
  $("backup-go").disabled = true;
  attentionCount = 0;
  applyToolbarMark();
  $("search").hidden = true;
  $("backup-restored").hidden = true;
}

let logDraw = 0;
function drawLog() {
  logDraw = 0;
  const pre = $("log");
  if (pre.hidden) return;
  pre.textContent = lines.join("\n");
  pre.scrollTop = pre.scrollHeight;
}

function pushLog(text, level) {
  const stamp = new Date().toISOString().slice(11, 19);
  lines.push(`${stamp} ${level === "error" ? "! " : ""}${text}`);
  if (lines.length > LOG_MAX) lines.splice(0, lines.length - LOG_MAX);
  if (!$("log").hidden && !logDraw) logDraw = setTimeout(drawLog, 300);
}

$("log-toggle").addEventListener("click", () => {
  const pre = $("log");
  pre.hidden = !pre.hidden;
  $("log-toggle").textContent = pre.hidden ? "Show" : "Hide";
  drawLog();
});
$("log-export").addEventListener("click", () => {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
  downloadBytes(new TextEncoder().encode(lines.join("\n") + "\n"), `bsx-engine-log-${stamp}.txt`);
});

let maintenance = false;
function statusOrigin() {
  try {
    const raw = config && config.site && config.site.extension_url;
    if (!raw) return "";
    const u = new URL(raw);
    return `${u.protocol}//${u.hostname.replace(/^get\./, "")}`;
  } catch { return ""; }
}
async function pullMaintenance() {
  const origin = statusOrigin();
  if (!origin) return;
  try {
    const res = await fetch(`${origin}/status.json`, { cache: "no-store" });
    if (!res.ok) return;
    const body = await res.json();
    maintenance = !!(body && body.maintenance === true);
  } catch { /* keep the last reading */ }
  showStatus();
}

function showStatus() {
  if (fatal || restoring) return;
  if (!client) { set("state", "loading"); return; }
  if (!client.running) { set("state", "starting"); return; }
  const up = Math.floor((Date.now() - startedAt) / 1000);
  set("state", `running for ${duration(up)}`, "ok");
  if (maintenance) {
    set("glue", "down for maintenance", "warn");
  } else if (client.connected) {
    const since = Math.floor((Date.now() - connectedAt) / 1000);
    set("glue", `connected for ${duration(since)}${protocol ? ` · protocol ${protocol}` : ""}${drops ? ` · ${drops} drop${drops === 1 ? "" : "s"}` : ""}`, "ok");
  } else {
    set("glue", drops ? `reconnecting · ${drops} drop${drops === 1 ? "" : "s"}` : "connecting", "warn");
  }
  const unchecked = [...pages.values()].some((p) => p.verified === "unchecked");
  set("pages", pages.size === 0 ? "none connected" : [...pages.values()].map((p) => p.origin).join(", ") + (unchecked ? " · unchecked" : ""), unchecked ? "warn" : undefined);
}

let lastInfo = null;
async function showProtocol() {
  if (!client || !client.running) return;
  try {
    const info = await client.call("info");
    protocol = Number(info.protocol_version) || 0;
    lastInfo = info;
    showSearch();
  } catch {
    return;
  }
  showStatus();
}

let searchKind = "";
let restoredFrom = "";
let stopsLeft = [];
let scanSeen = false;
let searchWatching = false;
let searchBusy = "";
let searchDrawn = "";
let searchFinishedNoted = false;

async function loadSearchState() {
  try {
    const got = await ext.storage.local.get([RESTORED_FROM_KEY, SEARCH_KEY, STOPS_LEFT_KEY]);
    const kind = got && got[SEARCH_KEY];
    searchKind = kind === "phrase" || kind === "backup" ? kind : "";
    restoredFrom = got && typeof got[RESTORED_FROM_KEY] === "string" ? got[RESTORED_FROM_KEY] : "";
    const left = got && got[STOPS_LEFT_KEY];
    stopsLeft = Array.isArray(left) ? left.filter((x) => typeof x === "string").slice(-20) : [];
  } catch {}
}

function showSearchError(msg) {
  const el = $("search-err");
  el.textContent = msg || "";
  el.hidden = !msg;
}

async function searchAct(key, what) {
  if (searchBusy || restoring) return;
  showSearchError("");
  searchBusy = key;
  showSearch();
  try {
    await what();
    await showProtocol();
  } catch (e) {
    showSearchError(e && e.message ? e.message : String(e));
  } finally {
    searchBusy = "";
    showSearch();
  }
}

function showSearch() {
  const info = lastInfo;
  const coins = Object.entries((info && info.coins) || {}).filter(([, c]) => c);
  const scans = coins.filter(([, c]) => c.deposit_scan);
  if (scans.length > 0) scanSeen = true;
  const restored = !!searchKind;
  const afterBackup = searchKind === "backup";
  const asking = !!(info && info.swap_recovery);
  const stopKey = (t, c) => `${t}:${stoppedAt(c)}`;
  const stopped = coins.filter(([t, c]) => stoppedAt(c) >= 0 && !stopsLeft.includes(stopKey(t, c)));
  const quiet = startedAt > 0 && Date.now() - startedAt > SEARCH_QUIET_MS;
  const finished = restored && !!info && scans.length === 0 && !asking && (scanSeen || quiet);
  const restoringNow = scans.some(([, c]) => c.deposit_scan.from_height !== undefined);
  const showing = !restoring && !fatal && (restored || restoringNow || stopped.length > 0);
  searchWatching = showing && ((restored && !finished) || restoringNow);
  if (finished && !searchFinishedNoted) {
    searchFinishedNoted = true;
    ext.storage.local.remove(SEARCH_KEY).catch(() => {});
  }

  const onlyStopped = !restored && !restoringNow;
  const line = !showing || finished ? ""
    : onlyStopped ? "a search was stopped before its end · see below"
    : afterBackup ? "looking for swaps made after the backup · see below"
    : "looking for earlier payments · see below";
  $("scan-label").hidden = !line;
  $("scan").hidden = !line;
  if (line) set("scan", line, "warn");

  $("search").hidden = !showing;
  if (!showing) { searchDrawn = ""; return; }

  const names = stopped.map(([t]) => coinName(t)).join(" and ");
  $("search-title").textContent = onlyStopped ? `${names} search stopped`
    : afterBackup ? "Looking for swaps made after the backup"
    : restored ? "Restored from the recovery phrase"
    : "Looking for earlier payments";
  const some = stopped.length > 0;
  $("search-text").textContent = onlyStopped
    ? "The search for coins paid to this extension's keys was stopped before it reached the end of the chain. It can go on from the same block. Keep this tab open while it does."
    : finished && afterBackup
      ? `${some ? "The swap server has answered, and a search was stopped before its end." : "The chains have been searched and the swap server has answered."} A swap that was still running is back on the website under Your swaps, and coins that were paid but not swapped are listed on this tab as found by the restore. If nothing is listed, nothing was ${some ? "found so far" : "open"}.`
      : finished
        ? `The keys are back${some ? ", and a search was stopped before its end" : " and the chains have been searched"}. Coins that were paid to them are listed on this tab as found by the restore; if nothing is listed, nothing was found${some ? " so far" : ""}.`
        : `${restored && !afterBackup ? "The keys are back. " : ""}The engine is looking on each coin's chain for coins paid to these keys, which takes a few minutes${afterBackup ? ", and then asks the swap server for swaps that are still open" : ""}. Keep this tab open while it does; after a reload it starts the search again. Anything it finds appears on this tab and on the website under Your swaps.`;

  const rows = [
    ...(finished ? [] : scans.map(([t, c]) => ({ t, c, mode: "scan", act: canStop(c) }))),
    ...stopped.map(([t, c]) => ({ t, c, mode: "stopped", act: true })),
  ];
  const list = $("search-list");
  const shape = JSON.stringify([rows.map((r) => [r.t, r.mode, r.act, r.mode === "stopped" ? stoppedAt(r.c) : 0]), searchBusy, afterBackup]);
  if (shape !== searchDrawn) {
    searchDrawn = shape;
    list.replaceChildren(...rows.map((r) => {
      const li = document.createElement("li");
      const text = document.createElement("span");
      text.className = "scan-text";
      const bar = document.createElement("progress");
      bar.hidden = true;
      bar.setAttribute("aria-label", `${coinName(r.t)} blocks read`);
      li.append(text, bar);
      if (r.act) {
        const act = document.createElement("span");
        act.className = "scan-act";
        const button = document.createElement("button");
        button.type = "button";
        button.className = "secondary small";
        button.disabled = !!searchBusy;
        if (r.mode === "scan") {
          button.textContent = searchBusy === `stop:${r.t}` ? "Stopping…" : `Stop the ${coinName(r.t)} search`;
          button.addEventListener("click", () => void searchAct(`stop:${r.t}`, () => client.call("stopDepositScan", { coin: r.t })));
          const note = document.createElement("small");
          note.className = "muted";
          note.textContent = `It can go on later from the same block.${afterBackup ? " The swap server is asked once no search is running." : ""}`;
          act.append(button, note);
        } else {
          const from = stoppedAt(r.c);
          button.textContent = searchBusy === `go:${r.t}` ? "Starting…" : "Continue the search";
          button.addEventListener("click", () => void searchAct(`go:${r.t}`, () => client.call("rescanDeposits", { coin: r.t, from_height: from })));
          act.append(button);
        }
        li.append(act);
      }
      return li;
    }));
  }
  rows.forEach((r, i) => {
    const li = list.children[i];
    if (!li) return;
    const name = coinName(r.t);
    li.querySelector(".scan-text").textContent = r.mode === "scan"
      ? scanText(r.t, r.c)
      : `${name}: stopped at block ${stoppedAt(r.c).toLocaleString("en-US")}. Coins paid in ${name} after that block have not been looked for.`;
    const bar = li.querySelector("progress");
    const p = r.mode === "scan" ? scanProgress(r.c) : null;
    bar.hidden = !p;
    if (p) { bar.max = p.total; bar.value = p.done; }
  });

  const note = $("search-note");
  const waiting = finished || onlyStopped ? ""
    : scans.length === 0 && asking ? "Asking the swap server for this wallet's open swaps…"
    : scans.length === 0 && stopped.length === 0 ? "Starting the search…"
    : "";
  note.textContent = waiting;
  note.hidden = !waiting;
  $("search-actions").hidden = !(finished || onlyStopped);
  $("search-done").hidden = !finished;
  $("search-leave").hidden = !onlyStopped;
  $("search-leave").dataset.keys = JSON.stringify(stopped.map(([t, c]) => stopKey(t, c)));
}

$("search-done").addEventListener("click", () => {
  searchKind = "";
  ext.storage.local.remove(SEARCH_KEY).catch(() => {});
  showSearchError("");
  showSearch();
});
$("search-leave").addEventListener("click", () => {
  let keys = [];
  try { keys = JSON.parse($("search-leave").dataset.keys || "[]"); } catch {}
  stopsLeft = [...new Set([...stopsLeft, ...keys])].slice(-20);
  ext.storage.local.set({ [STOPS_LEFT_KEY]: stopsLeft }).catch(() => {});
  showSearchError("");
  showSearch();
});

let depositsSeen = null;
function showBackupRestored() {
  const box = $("backup-restored");
  const show = !!restoredFrom && !searchKind && !restoring && !fatal && !!client && client.running;
  box.hidden = !show;
  if (!show) return;
  const age = longAgo(restoredFrom);
  const made = dayAndTime(restoredFrom);
  $("backup-restored-title").textContent = `Restored from a backup${age ? ` made ${age}` : ""}`;
  const holds = $("backup-restored-holds");
  holds.hidden = depositsSeen === null;
  if (depositsSeen === null) return;
  const madeAt = toMillis(restoredFrom);
  const count = depositsSeen.filter((d) => madeAt === null || (toMillis(d && d.created_at) ?? 0) <= madeAt).length;
  if (count === 0) {
    holds.className = "warn";
    holds.textContent = `This backup${made ? `, saved ${made},` : ""} holds no swaps. If you expected to see one, an older file was probably chosen: restore the newest backup file below.`;
  } else {
    holds.className = "muted";
    holds.textContent = `The file${made ? ` was saved ${made} and` : ""} holds ${count} ${count === 1 ? "swap" : "swaps"}, listed on the website under Your swaps.`;
  }
}

$("after-backup-no").addEventListener("click", () => {
  restoredFrom = "";
  ext.storage.local.remove(RESTORED_FROM_KEY).catch(() => {});
  showBackupRestored();
});

$("after-backup-go").addEventListener("click", async () => {
  const err = $("after-backup-err");
  const show = (msg) => { err.textContent = msg; err.hidden = false; };
  err.hidden = true;
  if (restoring || !client || !client.running) return;
  const inFlight = fundsNoted === true;
  if (!await ask({
    title: "Look for swaps made after this backup?",
    text: `The keys stay the same. The list of swaps from the backup is replaced by what the search finds on the blockchains and at the swap server, so swaps that already ended are no longer listed. Your backup file still has them. Keep this tab open while it searches; it takes a few minutes.${inFlight ? " A swap in this extension has coins in flight right now: if you can, let it end first." : ""}`,
    yes: "Start the search",
    danger: inFlight,
  })) return;
  const btn = $("after-backup-go");
  btn.disabled = true;
  btn.textContent = "Starting…";
  let replaced = false;
  try {
    if (!client || !client.running || !client.opfs) throw new Error("The swap engine is not running, so the search cannot start. Nothing was changed.");
    let got;
    try {
      got = await client.call("recoveryPhrase", { password: await walletSecret() });
    } catch (e) {
      if (/No recovery phrase is kept/.test(e && e.message ? e.message : "")) throw new Error("The keys in this backup were made before recovery phrases were kept, so the search cannot run. Nothing was changed.");
      throw e;
    }
    const phrase = cleanPhrase(got.phrase);
    const day = String(got.birthday);
    const verdict = await checkPhrase(phrase, day);
    if (verdict !== "ok") throw new Error(`The keys could not be checked for the search (${verdict}). Nothing was changed.`);
    replaced = true;
    await installPhrase(phrase, day, "backup");
  } catch (error) {
    const msg = error && error.message ? error.message : String(error);
    pushLog(`the search after the backup did not start: ${msg}`, "error");
    if (replaced) {
      await tell("The search could not start", msg);
      leaving = true;
      location.reload();
      return;
    }
    show(msg);
  } finally {
    if (!leaving) {
      btn.disabled = false;
      btn.textContent = "Look for swaps made after this backup";
    }
  }
});

let attentionCount = 0;
let attentionGen = 0;

function offerStillOpen(offer) {
  if (!offer || offer.accepted) return false;
  const t = offer.expire_at;
  if (t === undefined || t === null || t === "") return true;
  const n = typeof t === "number" || /^\d+$/.test(String(t)) ? Number(t) : NaN;
  if (!Number.isFinite(n)) return true;
  return n > Math.floor(Date.now() / 1000);
}

function depositNeedsYou(d, offers) {
  if (!d || d.cancelled) return false;
  const state = String(d.state || "");
  if (d.payable && (state === "WAITING" || state === "SHORT")) return true;
  if (state === "REQUESTED" && offers > 0) return true;
  if (state === "RECOVERED") return true;
  if (state === "NO_OFFER") return Number(d.received) > 0 && coinsListed(d);
  return Number(d.received) > 0 && (state === "SHORT" || state === "EXPIRED") && !d.payable;
}

function applyToolbarMark() {
  if (questionOpen() || confirms.size > 0) return;
  if (attentionCount > 0) {
    ext.action.setBadgeBackgroundColor({ color: "#8f5a00" }).catch(() => {});
    ext.action.setBadgeText({ text: attentionCount > 9 ? "9+" : String(attentionCount) }).catch(() => {});
    ext.action.setTitle({ title: `CoreSwaps: ${attentionCount} waiting on you` }).catch(() => {});
  } else {
    ext.action.setBadgeText({ text: "" }).catch(() => {});
    ext.action.setTitle({ title: "" }).catch(() => {});
  }
}

async function markAttention(deposits) {
  const gen = ++attentionGen;
  const rows = (deposits || []).filter((d) => d && !d.cancelled);
  const offers = new Map();
  if (client && client.running) {
    await Promise.all(rows.filter((d) => d.state === "REQUESTED" && d.request_id).map(async (d) => {
      try {
        const info = await client.call("requestInfo", { request_id: d.request_id });
        const open = (Array.isArray(info && info.offers) ? info.offers : []).filter(offerStillOpen).length;
        offers.set(d.request_id, open);
      } catch {}
    }));
  }
  if (gen !== attentionGen) return;
  attentionCount = rows.filter((d) => depositNeedsYou(d, offers.get(d.request_id) || 0)).length;
  applyToolbarMark();
}

async function showDeposits() {
  if (!client || !client.running) return;
  let listed;
  try {
    listed = await client.call("deposits");
  } catch {
    return;
  }
  const open = (listed.deposits || []).filter((d) => d.payable && !d.cancelled);
  depositsSeen = listed.deposits || [];
  showBackupRestored();
  void markAttention(listed.deposits || []);
  void showBackupDue(listed.deposits || []);
  showFound((listed.deposits || []).filter((d) => d.state === "RECOVERED" && !d.cancelled));
  const list = $("deposits");
  list.replaceChildren();
  $("deposits-none").hidden = open.length > 0;
  for (const d of open) {
    const item = document.createElement("li");
    const amount = document.createElement("span");
    amount.className = "amount";
    amount.textContent = `${trimAmount(d.remaining || d.amount_due)} ${d.coin}`;
    const addr = document.createElement("code");
    addr.className = "addr";
    addr.textContent = d.address;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "secondary small";
    copy.textContent = "Copy";
    copy.addEventListener("click", () => {
      navigator.clipboard.writeText(d.address).then(() => { copy.textContent = "Copied"; setTimeout(() => { copy.textContent = "Copy"; }, 1500); }).catch(() => {});
    });
    const until = document.createElement("span");
    until.className = "muted small";
    const left = Math.max(0, Number(d.expire_at) - Math.floor(Date.now() / 1000));
    until.textContent = `for at least ${trimAmount(d.min_amount_to)} ${d.coin_to} · ${left > 0 ? `${duration(left)} left` : "expiring"}`;
    item.append(amount, copy, addr, until);
    list.appendChild(item);
  }
}

let foundDrawn = "";
function showFound(found) {
  const key = JSON.stringify(found.map((d) => [d.deposit_id, d.received, d.unconfirmed, d.refund_address, d.expire_at]));
  $("found").hidden = found.length === 0;
  if (key === foundDrawn) return;
  foundDrawn = key;
  const list = $("found-list");
  list.replaceChildren();
  for (const d of found) {
    const confirmed = parseFloat(d.received) > 0;
    const item = document.createElement("li");
    const amount = document.createElement("span");
    amount.className = "amount";
    amount.textContent = `${trimAmount(confirmed ? d.received : d.unconfirmed)} ${d.coin}${confirmed ? "" : " · not confirmed yet"}`;
    const spacer = document.createElement("span");
    const addr = document.createElement("code");
    addr.className = "addr";
    addr.textContent = d.address;
    const row = document.createElement("div");
    row.className = "refund";
    const note = document.createElement("span");
    note.className = "muted small";
    const fail = (msg) => { note.textContent = msg; note.className = "error small"; };
    if (d.refund_address) {
      const left = Math.max(0, Number(d.expire_at) - Math.floor(Date.now() / 1000));
      note.textContent = `Goes back to ${d.refund_address} ${left > 0 ? `in about ${duration(left)}` : "shortly"}.`;
      if (d.coin !== "XMR" && confirmed) {
        const now = document.createElement("button");
        now.type = "button";
        now.className = "secondary small";
        now.textContent = "Send it back now";
        now.addEventListener("click", async () => {
          if (!await ask({
            title: `Send the ${d.coin} back now?`,
            text: `${trimAmount(d.received)} ${d.coin} goes back to ${d.refund_address}.`,
            yes: "Send it back",
          })) return;
          now.disabled = true;
          try {
            await client.call("rescueDeposit", { deposit_id: d.deposit_id });
            void showDeposits();
          } catch (e) {
            now.disabled = false;
            fail(e && e.message ? e.message : String(e));
          }
        });
        row.append(now);
      }
    } else {
      const input = document.createElement("input");
      input.type = "text";
      input.autocomplete = "off";
      input.spellcheck = false;
      const starts = addressStarts(d.coin);
      input.placeholder = starts ? `your ${d.coin} address to send it back to (starts with ${starts})` : `your ${d.coin} address to send it back to`;
      const save = document.createElement("button");
      save.type = "button";
      save.className = "small";
      save.textContent = "Save the address";
      save.addEventListener("click", async () => {
        const address = input.value.trim();
        if (!address) return;
        save.disabled = true;
        try {
          const checked = await client.call("validateAddress", { coin: d.coin, address });
          if (!checked || checked.valid !== true) throw new Error(addressRefusal(d.coin, checked && checked.reason));
          const caution = addressCaution(d.coin, address);
          if (!await ask({
            title: `Send the ${d.coin} back to this address?`,
            text: `It goes to ${address}. The address cannot be changed afterwards.${caution ? ` ${caution}` : ""}`,
            yes: "Save the address",
            danger: true,
          })) { save.disabled = false; return; }
          await client.call("setDepositRefundAddress", { deposit_id: d.deposit_id, address });
          void showDeposits();
        } catch (e) {
          save.disabled = false;
          const msg = e && e.message ? e.message : String(e);
          fail(/pubkey hash/.test(msg) && starts ? `The engine can only send ${d.coin} back to an address that starts with ${starts}.` : msg);
        }
      });
      row.append(input, save);
    }
    item.append(amount, spacer, addr, row, note);
    list.appendChild(item);
  }
}

async function showBackupDue(deposits) {
  let savedAt = 0;
  try {
    const got = await ext.storage.local.get(BACKUP_AT_KEY);
    savedAt = Number(got && got[BACKUP_AT_KEY]) || 0;
  } catch {}
  const made = (d) => {
    const t = d.created_at;
    if (t === undefined || t === null || t === "") return 0;
    if (typeof t === "number" || /^\d+$/.test(String(t))) return Number(t) * 1000;
    const s = String(t);
    const ms = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : s + "Z");
    return isNaN(ms) ? 0 : ms;
  };
  const due = deposits.some((d) => made(d) > savedAt);
  $("backup-due").hidden = !due;
  if (deposits.length === 0) set("backup-state", "nothing to back up yet");
  else if (due) set("backup-state", "due: a swap is newer than the last backup", "warn");
  else set("backup-state", `last downloaded ${new Date(savedAt).toLocaleString()}`, "ok");
}

function trimAmount(value) {
  const s = String(value ?? "");
  if (!s.includes(".")) return s || "—";
  return s.replace(/0+$/, "").replace(/\.$/, "") || "0";
}

function duration(s) {
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

// Keeps the computer from sleeping while coins are locked, since a sleeping browser can't send a
// refund. Chromium only: Firefox has no power API, and a closed laptop lid still sleeps.
let keptAwake = false;
function keepAwake(on) {
  if (!ext.power || keptAwake === on) return;
  keptAwake = on;
  try {
    if (on) ext.power.requestKeepAwake("system");
    else ext.power.releaseKeepAwake();
  } catch {}
}

// Desktop alerts where the browser has to stay up, once per swap and state. They need the optional
// notifications permission (asked for in confirm.js) and can't fire while the browser is closed.
const ALERTS_SENT_KEY = "swapAlertsSent";
const SLOW_LOCK_MS = 60 * 60 * 1000;
let alertsSent = null;
const lockedSince = new Map();

function alertFor(s, state) {
  const keep = "Keep this browser open and your computer awake until the swap finishes or your refund arrives.";
  if (state === "SCRIPT_COIN_LOCKED" && !s.participating) return ["Your coins are locked", `Your ${s.coin_from} is locked in the swap. ${keep}`];
  if (state === "SCRIPT_COIN_LOCK_PREREFUND") return ["The swap stalled, refund started", "The refund has started. Keep this browser open and your computer awake until it arrives."];
  if (state === "FAILED_REFUNDED") return ["Refund sent", "The swap didn't finish, and your coins were refunded."];
  if (state === "COMPLETED") return ["Swap complete", `Your ${s.participating ? s.coin_from : s.coin_to} has arrived.`];
  if (state.startsWith("FAILED_SWIPED")) return ["Refund not sent in time", "The refund window closed before the refund was sent, and the other side claimed the locked coins."];
  return null;
}

function sendAlert(id, [title, message]) {
  if (!ext.notifications) return;
  try {
    Promise.resolve(ext.notifications.create(id, {
      type: "basic", iconUrl: ext.runtime.getURL("icons/icon-128.png"), title, message,
    })).catch(() => {});
  } catch {}
}

async function alertSwaps(swaps) {
  const now = Date.now();
  if (alertsSent === null) {
    let stored = null;
    try {
      const got = await ext.storage.local.get(ALERTS_SENT_KEY);
      stored = got && got[ALERTS_SENT_KEY];
    } catch {}
    if (alertsSent !== null) return;
    if (stored && typeof stored === "object") {
      alertsSent = stored;
    } else {
      alertsSent = {};
      for (const s of swaps) if (s && s.id) alertsSent[s.id] = String(s.state || "");
      ext.storage.local.set({ [ALERTS_SENT_KEY]: alertsSent }).catch(() => {});
      return;
    }
  }
  let changed = false;
  for (const s of swaps) {
    if (!s || !s.id) continue;
    const state = String(s.state || "");
    if (state === "SCRIPT_COIN_LOCKED" && !s.participating) {
      if (!lockedSince.has(s.id)) lockedSince.set(s.id, now);
      const slowKey = `${s.id}:slow`;
      if (!alertsSent[slowKey] && now - lockedSince.get(s.id) > SLOW_LOCK_MS) {
        alertsSent[slowKey] = true;
        changed = true;
        sendAlert(`swap-${s.id}-slow`, ["The other side hasn't locked yet", `If they never do, your ${s.coin_from} is refunded from this browser. Keep it open and your computer awake until the swap finishes or your refund arrives.`]);
      }
    } else {
      lockedSince.delete(s.id);
    }
    if (alertsSent[s.id] === state) continue;
    alertsSent[s.id] = state;
    changed = true;
    const alert = alertFor(s, state);
    if (alert) sendAlert(`swap-${s.id}-${state}`, alert);
  }
  if (changed) ext.storage.local.set({ [ALERTS_SENT_KEY]: alertsSent }).catch(() => {});
}

let swapsGen = 0;
let fundsNoted = null;
let underWayNoted = null;
let underWay = false;
function noteWork(funds, busy) {
  underWay = busy;
  keepAwake(funds);
  if (fundsNoted !== funds) {
    fundsNoted = funds;
    ext.storage.local.set({ [FUNDS_KEY]: funds }).catch(() => {});
  }
  if (underWayNoted !== busy) {
    underWayNoted = busy;
    ext.storage.local.set({ [UNDER_WAY_KEY]: busy }).catch(() => {});
  }
  if (port) port.postMessage({ fundsInFlight: funds, underWay: busy });
}
let requestsSeen = [];
async function readRequests() {
  if (!client || !client.running) return;
  try {
    const r = await client.call("requests");
    requestsSeen = Array.isArray(r.requests) ? r.requests : [];
  } catch {}
}
async function showSwaps() {
  if (!client || !client.running) return;
  const gen = ++swapsGen;
  try {
    const r = await client.call("swaps");
    const swaps = Array.isArray(r.swaps) ? r.swaps : [];
    let active = 0;
    for (const s of swaps) {
      if (!s) continue;
      if (typeof s.funds_at_risk === "boolean") {
        if (s.funds_at_risk) active++;
        continue;
      }
      try {
        const info = await client.call("swapInfo", { swap_id: s.id, all_events: false });
        if (info && info.funds_at_risk) active++;
      } catch {}
    }
    if (gen !== swapsGen) return;
    void alertSwaps(swaps);
    const { open, accepted } = workUnderWay(swaps, requestsSeen, Date.now());
    const busy = active > 0 || open > 0 || accepted > 0;
    const parts = [];
    if (swaps.length > 0) parts.push(`${swaps.length} total`, `${open} running`, `${active} with funds in flight`);
    if (accepted > 0) parts.push(accepted === 1 ? "1 accepted offer being set up" : `${accepted} accepted offers being set up`);
    set("swaps", parts.length ? parts.join(" · ") : "none", busy ? "warn" : "");
    noteWork(active > 0, busy);
  } catch (e) {
    if (gen !== swapsGen) return;
    set("swaps", `? (${e.message})`, "warn");
  }
}


let activeSecret = "";
async function walletSecret() {
  if (activeSecret) return activeSecret;
  const got = await ext.storage.local.get(SECRET_KEY);
  let s = got && typeof got[SECRET_KEY] === "string" ? got[SECRET_KEY] : "";
  if (!s) {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    s = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    await ext.storage.local.set({ [SECRET_KEY]: s });
  }
  return s;
}

async function loadConfig() {
  const res = await fetch(ext.runtime.getURL("config.json"));
  if (!res.ok) throw new Error(`config.json: ${res.status}`);
  const cfg = await res.json();
  const core = cfg.core || {};
  if (!/^0[23][0-9a-f]{64}$/i.test(core.bridge_pubkey || "")) throw new Error("config.json: bridge_pubkey is not a compressed public key");
  if (!/^wss:\/\//.test(core.bridge_host || "")) throw new Error("config.json: bridge_host must be wss://");
  if (!cfg.proxy_url) throw new Error("config.json: no proxy_url");
  return cfg;
}

const PROXY_KEY = "proxyUrl";
function acceptableProxy(value) {
  try {
    const u = new URL(value);
    if (u.protocol === "wss:") return true;
    if (u.protocol !== "ws:") return false;
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return false;
  }
}
async function chosenProxy() {
  const got = await ext.storage.local.get(PROXY_KEY);
  const named = got && typeof got[PROXY_KEY] === "string" ? got[PROXY_KEY].trim() : "";
  if (named && acceptableProxy(named)) return named;
  return config ? config.proxy_url : "";
}

function coreConfig(cfg) {
  const out = { config_version: 1, debug: cfg.core.chain !== "mainnet", client: "web-extension" };
  for (const k of CORE_KEYS) if (k in cfg.core) out[k] = cfg.core[k];
  out.store_mnemonic = true;
  return out;
}

const PINS_RELEASED_KEY = "strictPinsReleased";
function chainCheckedServers(core) {
  const out = [];
  const add = (url, mode, pin) => {
    if (mode !== "strict") return;
    if (pin) return;
    const m = /^(?:ssl|https|wss):\/\/([^/?#:]+)(?::(\d+))?/i.exec(url || "");
    if (!m) return;
    const scheme = url.slice(0, url.indexOf(":")).toLowerCase();
    const port = m[2] ? Number(m[2]) : (scheme === "https" || scheme === "wss" ? 443 : 0);
    if (port) out.push({ host: m[1].toLowerCase(), port });
  };
  if (core) {
    add(core.bridge_host, core.bridge_verify_certs_mode, core.bridge_cert_sha256);
    for (const coin of Object.values(core.coins || {})) {
      for (const s of coin.electrumx || []) add(s.url, s.verify_certs_mode, s.cert_sha256);
      for (const s of coin.monerod || []) add(s.url, s.verify_certs_mode, s.cert_sha256);
    }
  }
  return out;
}
async function releaseFrozenPins(client, cfg) {
  const chain = cfg.core && cfg.core.chain;
  if (!chain) return;
  const key = `${PINS_RELEASED_KEY}:${chain}`;
  const got = await ext.storage.local.get(key);
  if (got && got[key]) return;
  const want = new Set(chainCheckedServers(cfg.core).map((s) => `${s.host}:${s.port}`));
  const r = await client.call("pinnedCerts");
  const certs = r && Array.isArray(r.certs) ? r.certs : [];
  for (const cert of certs) {
    if (!cert || typeof cert.host !== "string") continue;
    if (!want.has(`${cert.host.toLowerCase()}:${Number(cert.port)}`)) continue;
    await client.call("removePinnedCert", { host: cert.host, port: Number(cert.port) });
  }
  await ext.storage.local.set({ [key]: 1 });
}


async function claimEngine() {
  if (!navigator.locks) throw new Error("This browser has no Web Locks, so two engine tabs could not be kept off one database; the engine is not started.");
  const taken = await new Promise((resolve) => {
    void navigator.locks.request("mbsx-engine", { ifAvailable: true }, (lock) => {
      resolve(lock !== null);
      return lock ? new Promise(() => {}) : undefined;
    });
  });
  if (!taken) throw new Error("The engine is already running in another tab. Close this one.");
}

async function boot() {
  ext.action.setPopup({ popup: "" }).catch(() => {});
  ext.action.setBadgeText({ text: "" }).catch(() => {});
  forgetAllPending().catch(() => {});
  set("version", ext.runtime.getManifest().version);
  set("threads", globalThis.crossOriginIsolated ? "available" : "not available (the page is not cross-origin isolated)", globalThis.crossOriginIsolated ? "ok" : "error");
  config = await loadConfig();
  void pullMaintenance();
  setInterval(() => void pullMaintenance(), 30_000);
  await showProxy();
  set("network", config.core.chain);
  set("glue", config.core.bridge_host.replace(/^wss:\/\//, ""));
  await claimEngine();
  claimed = true;
  client = await MbsxClient.create({ proxyUrl: await chosenProxy(), onLog: pushLog });
  coreRevision = await client.version();
  set("core", coreRevision);
  set("storage", client.opfs ? "persistent (OPFS)" : `none: ${client.opfsError}`, client.opfs ? "ok" : "error");
  if (!client.opfs) throw new Error(`This browser gives the extension no persistent storage (${client.opfsError}); swaps would lose their keys on reload, so the engine is not started.`);
  client.on("bridge", (state) => {
    if (state === "connected") { connectedAt = Date.now(); void showProtocol(); }
    else if (connectedAt) drops++;
    showStatus();
  });
  client.on("event", () => { void showSwaps(); });
  client.on("fatal", (err) => fail(`The swap engine stopped: ${err && err.message ? err.message : err}`));
  client.on("*", (type, data) => { if (port) port.postMessage({ notify: { type, data } }); });
  connectPort();
  showStatus();
  const packageCheck = showPackages();
  const secret = await walletSecret();
  await client.start({ chain: config.core.chain, password: secret, config: coreConfig(config) });
  activeSecret = secret;
  try { await releaseFrozenPins(client, config); } catch (e) { pushLog(`could not release learned pins: ${e && e.message ? e.message : e}`, "error"); }
  startedAt = Date.now();
  if (client.connected) { connectedAt = startedAt; void showProtocol(); }
  $("backup-go").disabled = false;
  $("phrase-go").disabled = false;
  armRestore();
  armWipe();
  await loadSearchState();
  const restored = await consumeRestoreOk();
  if (restored) {
    if (restored === "phrase") $("restore-ok-text").textContent = "The keys were made again from the recovery phrase. The engine is now looking on each chain for earlier payments; what it finds is listed on this tab.";
    $("restore-ok").hidden = false;
  }
  showStatus();
  void packageCheck.then((stop) => {
    if (!stop || fatal) return;
    if (client && client.alive) client.terminate();
    client = null;
    fail("This extension's files are not the published package, so the engine is stopped.");
  });
  void readRequests().then(showSwaps);
  void showPins();
  void showDeposits();
  await discardPrevious();
  void showPrevious();
  void showProtocol();
  let ticks = 0;
  setInterval(() => {
    if (!client) return;
    showStatus();
    void showSwaps();
    if (++ticks % 3 === 0 && (searchWatching || (searchKind && !searchFinishedNoted))) void showProtocol();
  }, 1000);
  setInterval(() => { if (!client) return; void showDeposits(); void readRequests(); if (client.connected) void showProtocol(); }, 5000);
  window.addEventListener("beforeunload", (e) => {
    if (leaving) return;
    if (underWay || $("swaps").className === "warn") e.preventDefault();
  });
}


function connectPort() {
  port = ext.runtime.connect({ name: PORT_ENGINE });
  port.onMessage.addListener((m) => {
    if (m && typeof m.confirmClosed === "number") {
      for (const [req, c] of confirms) if (c.windowId === m.confirmClosed) settle(req, false);
      return;
    }
    if (m && m.confirmNeedId != null) {
      const asked = typeof m.confirmNeed === "number" ? m.confirmNeed : 0;
      port.postMessage({ confirmNeedId: m.confirmNeedId, confirmDetails: detailsForConfirm(asked, m.confirmWindowId) });
      return;
    }
    if (m && m.confirm && typeof m.confirm.req === "number") {
      takeDecision({
        id: ext.runtime.id,
        url: m.confirmUrl,
        tab: { windowId: m.confirmWindowId },
      }, m.confirm);
      return;
    }
    void handle(m);
  });
  port.onDisconnect.addListener(() => {
    port = null;
    setTimeout(connectPort, 1000);
  });
  const tick = setInterval(() => {
    if (port) port.postMessage({ keepalive: true, running: coreRunning() });
    else clearInterval(tick);
  }, 20_000);
}

function coreRunning() {
  return !!(client && client.running) && !fatal;
}

function status() {
  return {
    protocol: EXTENSION_PROTOCOL,
    version: ext.runtime.getManifest().version,
    core: coreRevision,
    running: !!(client && client.running),
    connected: !!(client && client.connected),
    chain: config ? config.core.chain : "",
    bridge_host: config ? config.core.bridge_host : "",
    bridge_pubkey: config ? config.core.bridge_pubkey : "",
    error: fatal,
  };
}

function pageOrigin(id) {
  const p = pages.get(id);
  return p ? p.origin : "";
}

function rememberOrigin(id, origin, verified) {
  if (typeof id !== "number") return;
  if (typeof origin === "string" && origin && origin !== "?") {
    const was = pages.get(id);
    pages.set(id, { origin, verified: verified || (was && was.verified) || "checked" });
  }
}

async function handle(m) {
  if (m.pageHere !== undefined) { rememberOrigin(m.pageHere, m.origin, m.verified); showStatus(); return; }
  if (m.pageGone !== undefined) {
    pages.delete(m.pageGone);
    for (const [req, c] of confirms) if (c.page === m.pageGone && !c.info) settle(req, false);
    showStatus();
    return;
  }
  if (m.page === undefined || typeof m.id !== "number") return;
  rememberOrigin(m.page, m.origin);
  const reply = (r) => { if (port) port.postMessage({ page: m.page, id: m.id, ...r }); };
  let asked = null;
  try {
    if (!PAGE_OPS.has(m.op)) throw new Error(`unknown op ${m.op}`);
    if (m.op === "status") { reply({ result: status() }); return; }
    if (m.op === "getTermsAccepted") {
      const got = await ext.storage.local.get(TERMS_KEY);
      const rec = got && got[TERMS_KEY];
      if (!rec || typeof rec !== "object" || typeof rec.version !== "string" || typeof rec.at !== "number") {
        reply({ result: null });
        return;
      }
      reply({ result: { version: rec.version, at: rec.at } });
      return;
    }
    if (m.op === "setTermsAccepted") {
      const version = m.args && m.args.version;
      const at = m.args && m.args.at;
      if (typeof version !== "string" || !version || typeof at !== "number" || !Number.isFinite(at)) {
        throw new Error("terms acceptance is incomplete");
      }
      await ext.storage.local.set({ [TERMS_KEY]: { version, at } });
      reply({ result: true });
      return;
    }
    if (m.op === "showPay") {
      await openPayFor(m.page, m.args && m.args.deposit_id);
      reply({ result: true });
      return;
    }
    const { method } = m.args || {};
    let args = { ...((m.args && m.args.args) || {}) };
    if (!PAGE_METHODS.has(method)) throw new Error(`the page may not call ${method}`);
    if (restoring) throw new Error("the swap engine is restoring");
    if (fatal) throw new Error(fatal);
    if (!client || !client.running) throw new Error("the swap engine is not running yet");
    if (CONFIRM_METHODS.has(method)) {
      asked = await confirm(m.page, method, args);
      if (!asked.ok) throw new Error("declined in the extension");
    }
    const result = await client.call(method, args);
    if (method === "acceptOffer") void readRequests().then(showSwaps);
    if (method === "createDeposit" && result && typeof result.address === "string") {
      if (asked) await becomePay(asked.req, m.page, result);
      else await showPayWindow(m.page, result);
      void showDeposits();
    } else if (asked && asked.method === "createDeposit") {
      closeConfirm(asked.req);
    }
    reply({ result });
  } catch (e) {
    if (asked && asked.method === "createDeposit") closeConfirm(asked.req);
    reply({ error: String(e && e.message ? e.message : e) });
  }
}


let nextReq = 1;
const confirms = new Map();
const PENDING_CONFIRM = "pendingConfirm";
const CONFIRM_URL = ext.runtime.getURL("confirm/confirm.html");

function confirmStores() {
  if (ext.storage && ext.storage.session) return [ext.storage.session];
  if (ext.storage && ext.storage.local) return [ext.storage.local];
  return [];
}

async function readPendingMap() {
  for (const store of confirmStores()) {
    try {
      const got = await store.get(PENDING_CONFIRM);
      const pending = got && got[PENDING_CONFIRM];
      if (pending && typeof pending === "object") return { ...pending };
    } catch {}
  }
  return {};
}

async function writePendingMap(pending) {
  const empty = Object.keys(pending).length === 0;
  for (const store of confirmStores()) {
    try {
      if (empty) await store.remove(PENDING_CONFIRM);
      else await store.set({ [PENDING_CONFIRM]: pending });
    } catch {}
  }
}

async function storePending(req, details) {
  const pending = await readPendingMap();
  pending[String(req)] = details;
  await writePendingMap(pending);
}

async function forgetPending(req) {
  const pending = await readPendingMap();
  delete pending[String(req)];
  await writePendingMap(pending);
}

async function forgetAllPending() {
  for (const store of [ext.storage && ext.storage.session, ext.storage && ext.storage.local]) {
    if (!store) continue;
    try { await store.remove(PENDING_CONFIRM); } catch {}
  }
}

function confirmPageUrl(req) {
  return `${CONFIRM_URL}?req=${req}#${req}`;
}

function confirmUrlBase(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(url || "").split(/[?#]/)[0];
  }
}

function reqFromSenderUrl(url) {
  try {
    const parsed = new URL(url);
    const q = Number(parsed.searchParams.get("req"));
    if (Number.isInteger(q) && q >= 1) return q;
    const h = Number(parsed.hash.slice(1));
    if (Number.isInteger(h) && h >= 1) return h;
  } catch {}
  return 0;
}

async function offerTerms(offerId) {
  if (!client || !offerId) return null;
  let listed;
  try { listed = await client.call("requests"); } catch { return null; }
  for (const request of listed.requests || []) {
    let info;
    try { info = await client.call("requestInfo", { request_id: request.id }); } catch { continue; }
    const offer = (info.offers || []).find((o) => o.id === offerId);
    if (offer) return { offer, min_amount_to: info.min_amount_to, amount_from: info.amount_from, coin_from: info.coin_from, coin_to: info.coin_to };
  }
  return null;
}

async function depositTerms(depositId) {
  if (!client || !depositId) return null;
  let listed;
  try { listed = await client.call("deposits"); } catch { return null; }
  return (listed.deposits || []).find((d) => d.deposit_id === depositId) || null;
}

async function checkDepositTerms(args) {
  const text = (k) => (args && typeof args[k] === "string" ? args[k] : "");
  for (const k of ["coin_from", "coin_to", "amount_from", "min_amount_to", "address_to", "refund_address"]) {
    if (!text(k)) throw new Error("That swap request is incomplete, so it cannot be shown or started.");
  }
  const amount = async (coin, value, what) => {
    const r = await client.call("amountError", { coin, amount: value });
    if (!r || r.error) throw new Error(`${what}: ${(r && r.error) || "could not be checked"}`);
  };
  const address = async (coin, value, what) => {
    const r = await client.call("validateAddress", { coin, address: value });
    if (r && r.valid === true) return;
    const named = r && (r.reason === "integrated" || r.reason === "witness_version");
    throw new Error(named ? `${what}: ${addressRefusal(coin, r.reason)}` : `${what} is not a ${coin} address.`);
  };
  await amount(text("coin_from"), text("amount_from"), "The amount to send");
  await amount(text("coin_to"), text("min_amount_to"), "The minimum to receive");
  await address(text("coin_to"), text("address_to"), "The address to receive at");
  await address(text("coin_from"), text("refund_address"), "The refund address");
  // A referrer is never worth refusing a swap for: one that is not a name is left out.
  const named = referrerName(args.referrer);
  if (named) args.referrer = named;
  else delete args.referrer;
}

let preparing = false;
function questionOpen() {
  if (preparing) return true;
  for (const c of confirms.values()) if (!c.info) return true;
  return false;
}

async function guidePrices() {
  if (!client) return null;
  try {
    const feed = await client.call("coinPrices");
    if (!feed || feed.currency !== "USD" || !feed.prices || typeof feed.prices !== "object") return null;
    const prices = {};
    for (const [coin, price] of Object.entries(feed.prices)) {
      if (typeof coin !== "string" || typeof price !== "string") continue;
      prices[coin.toUpperCase()] = price;
    }
    return Object.keys(prices).length ? { currency: "USD", prices } : null;
  } catch {
    return null;
  }
}

async function confirm(page, method, args) {
  if (questionOpen()) throw new Error("The extension is already asking about another action. Answer that first, then try again.");
  preparing = true;
  let req, holder;
  try {
    let show;
    if (method === "createDeposit") await checkDepositTerms(args);
    if (method === "acceptOffer") {
      show = await offerTerms(args && args.offer_id);
      if (!show) throw new Error("That offer is not in this engine's requests, so it cannot be shown or accepted.");
    }
    if (method === "cancelDeposit" || method === "rescueDeposit" || method === "requestDepositAgain") {
      show = await depositTerms(args && args.deposit_id);
      if (!show) throw new Error("That deposit is not in this engine, so it cannot be shown or acted on.");
    }
    if (method === "requestDepositAgain") {
      args.coin_to = show.coin_to;
      args.min_amount_to = show.min_amount_to;
    }
    req = nextReq++;
    const details = { req, method, args, origin: pageOrigin(page), chain: config.core.chain };
    if (show) details.show = show;
    if (method === "createDeposit" || method === "acceptOffer") {
      const prices = await guidePrices();
      if (prices) details.prices = prices;
    }
    await ext.action.setBadgeBackgroundColor({ color: "#0073FF" });
    await ext.action.setBadgeText({ text: "1" });
    await storePending(req, details);
    holder = { resolve: null, windowId: null, page, timer: null, details };
    confirms.set(req, holder);
    try {
      holder.windowId = await openConfirmWindow(confirmPageUrl(req));
    } catch (e) {
      confirms.delete(req);
      await forgetPending(req).catch(() => {});
      throw e;
    }
  } finally {
    preparing = false;
  }
  return new Promise((resolve) => {
    holder.timer = setTimeout(() => settle(req, false), CONFIRM_TIMEOUT_MS);
    holder.resolve = (ok) => resolve({ ok, req, method, windowId: holder.windowId });
  });
}

async function becomePay(req, page, deposit) {
  const c = confirms.get(req);
  if (!c) return;
  const details = {
    req,
    method: "payDeposit",
    origin: pageOrigin(page) || (c.details && c.details.origin) || "",
    chain: config.core.chain,
    show: deposit,
  };
  await storePending(req, details);
  c.details = details;
  c.info = true;
  c.page = page;
  watchPayWindow(req, deposit.deposit_id);
}

async function openPayFor(page, depositId) {
  if (typeof depositId !== "string" || !depositId) throw new Error("That deposit is not in this engine.");
  for (const c of confirms.values()) {
    const shown = c.info && c.details && c.details.show;
    if (shown && shown.deposit_id === depositId && c.windowId != null) {
      try { await ext.windows.update(c.windowId, { focused: true }); return; } catch {}
    }
  }
  const listed = await client.call("deposits");
  const deposit = (listed.deposits || []).find((d) => d && d.deposit_id === depositId);
  if (!deposit || deposit.cancelled || !deposit.payable) throw new Error("That deposit cannot be paid.");
  if (!await showPayWindow(page, deposit)) throw new Error("The address window could not be opened.");
}

async function showPayWindow(page, deposit) {
  const req = nextReq++;
  const details = { req, method: "payDeposit", origin: pageOrigin(page), chain: config.core.chain, show: deposit };
  try {
    await storePending(req, details);
    const holder = { resolve: () => {}, windowId: null, page, timer: null, info: true, details };
    confirms.set(req, holder);
    holder.windowId = await openConfirmWindow(confirmPageUrl(req));
    watchPayWindow(req, deposit.deposit_id);
    return true;
  } catch (e) {
    confirms.delete(req);
    pushLog(`could not show the deposit address: ${e.message}`, "error");
    await forgetPending(req).catch(() => {});
    return false;
  }
}

async function openConfirmWindow(url) {
  let left = 0;
  let top = 0;
  const width = 440;
  const height = 400;
  try {
    const current = await ext.windows.getCurrent();
    left = Math.max(0, (current.left || 0) + (current.width || width) - width - 16);
    top = Math.max(0, (current.top || 0) + 64);
  } catch {}
  const size = { url, type: "popup", width, height, focused: true };
  try {
    return (await ext.windows.create({ ...size, left, top })).id;
  } catch {
    // A browser refuses a place that is mostly off the screen, as beside a window that hangs over its edge.
    return (await ext.windows.create(size)).id;
  }
}

function paymentSeen(d) {
  return Number(d && d.unconfirmed) > 0 || Number(d && d.received) > 0 || !!(d && d.state && d.state !== "WAITING");
}

function watchPayWindow(req, depositId) {
  if (!depositId) return;
  const poll = async () => {
    const c = confirms.get(req);
    if (!c || !c.info) return;
    try {
      const listed = await client.call("deposits");
      const d = (listed.deposits || []).find((x) => x.deposit_id === depositId);
      if (paymentSeen(d)) { closeConfirm(req); return; }
    } catch {}
    const again = confirms.get(req);
    if (again) again.watch = setTimeout(() => { void poll(); }, 3000);
  };
  const c = confirms.get(req);
  if (c) c.watch = setTimeout(() => { void poll(); }, 2000);
}

function settle(req, ok, opts) {
  const c = confirms.get(req);
  if (!c) return;
  clearTimeout(c.timer);
  clearTimeout(c.watch);
  c.timer = null;
  if (!c.decided) {
    c.decided = true;
    if (typeof c.resolve === "function") c.resolve(ok);
  }
  if (opts && opts.keep) {
    c.info = true;
    return;
  }
  confirms.delete(req);
  if (c.windowId != null) ext.windows.remove(c.windowId).catch(() => {});
  forgetPending(req).catch(() => {});
  if (confirms.size === 0) {
    ext.action.setPopup({ popup: "" }).catch(() => {});
    applyToolbarMark();
  }
}

function closeConfirm(req) {
  settle(req, true);
}

function fromConfirmPage(sender) {
  if (!sender || sender.id !== ext.runtime.id) return false;
  if (typeof sender.url !== "string") return false;
  return confirmUrlBase(sender.url) === confirmUrlBase(CONFIRM_URL);
}

function fromConfirmWindow(sender, req, c) {
  if (!fromConfirmPage(sender)) return false;
  if (reqFromSenderUrl(sender.url) === req) return true;
  const windowId = sender.tab && typeof sender.tab.windowId === "number" ? sender.tab.windowId : null;
  return windowId !== null && c.windowId != null && windowId === c.windowId;
}

function detailsForConfirm(req, windowId) {
  if (req >= 1) {
    const c = confirms.get(req);
    if (c && c.details && c.details.req === req) return c.details;
  }
  const open = [...confirms.values()].filter((c) => c && c.details);
  if (typeof windowId === "number") {
    const mine = open.find((c) => c.windowId === windowId);
    if (mine) return mine.details;
  }
  return open.length === 1 ? open[0].details : null;
}

function takeDecision(sender, decision) {
  const c = confirms.get(decision.req);
  if (!c) return;
  if (!fromConfirmWindow(sender, decision.req, c)) {
    pushLog(`a decision for request ${decision.req} came from ${sender && sender.url ? sender.url : "an unknown page"} and was not taken`, "error");
    return;
  }
  const keep = !!(decision.ok && c.details && c.details.method === "createDeposit");
  settle(decision.req, !!decision.ok, { keep });
}

ext.runtime.onMessage.addListener((m, sender, sendResponse) => {
  if (m && m.confirmNeed !== undefined) {
    if (!fromConfirmPage(sender)) { sendResponse(null); return; }
    const asked = typeof m.confirmNeed === "number" ? m.confirmNeed : 0;
    sendResponse(detailsForConfirm(asked, sender.tab && sender.tab.windowId));
    return;
  }
  if (!m || !m.confirm || typeof m.confirm.req !== "number") return;
  takeDecision(sender, m.confirm);
});
ext.windows.onRemoved.addListener((windowId) => {
  for (const [req, c] of confirms) if (c.windowId === windowId) settle(req, false);
});


function armRestore() {
  if (client && client.opfs && !restoring) {
    $("restore-go").disabled = false;
    $("phrase-restore-go").disabled = false;
  }
}

async function markRestoreOk(what = "backup") {
  try {
    if (ext.storage.session) {
      await ext.storage.session.set({ [RESTORE_OK]: what });
      return;
    }
  } catch {}
  try { localStorage.setItem(RESTORE_OK, what); } catch {}
}

async function consumeRestoreOk() {
  const kind = (v) => (v === "phrase" ? "phrase" : v ? "backup" : "");
  if (ext.storage.session) {
    const got = await ext.storage.session.get(RESTORE_OK);
    if (got && got[RESTORE_OK]) {
      await ext.storage.session.remove(RESTORE_OK);
      return kind(got[RESTORE_OK]);
    }
    return "";
  }
  const v = localStorage.getItem(RESTORE_OK);
  if (!v) return "";
  localStorage.removeItem(RESTORE_OK);
  return kind(v);
}

async function discardPrevious() {
  try {
    const got = await ext.storage.local.get([PREVIOUS_SECRET_KEY, RESTORED_SECRET_KEY]);
    if (!got || typeof got[PREVIOUS_SECRET_KEY] !== "string") return;
    if (typeof got[RESTORED_SECRET_KEY] === "string" && got[RESTORED_SECRET_KEY] !== activeSecret) {
      pushLog("the previous database is kept: this engine did not start on the restored one", "error");
      return;
    }
    await opfsRemove(`${client.dataDir(config.core.chain)}/${PREVIOUS_DB}`);
    await ext.storage.local.remove([PREVIOUS_SECRET_KEY, RESTORED_SECRET_KEY]);
    $("previous").hidden = true;
  } catch (e) {
    pushLog(`could not discard the previous database: ${e.message}`, "error");
  }
}

async function previousSecret() {
  const got = await ext.storage.local.get(PREVIOUS_SECRET_KEY);
  return got && typeof got[PREVIOUS_SECRET_KEY] === "string" ? got[PREVIOUS_SECRET_KEY] : "";
}

async function showPrevious() {
  try {
    $("previous").hidden = !(await previousSecret());
  } catch {}
}

async function rollBack() {
  const secret = await previousSecret();
  if (!secret) throw new Error("There is no previous database set aside.");
  if (!config) throw new Error("The configuration did not load, so the data directory is not known.");
  const dir = `/opfs/mbsx/${config.core.chain}`;
  const live = `${dir}/db.sqlite`;
  const previous = `${dir}/${PREVIOUS_DB}`;
  if (!(await opfsExists(previous))) throw new Error("The previous database file is no longer there.");
  restoring = true;
  leaving = true;
  set("state", "going back to the previous database", "warn");
  if (client && client.alive) client.terminate();
  client = null;
  for (const name of ["db.sqlite-journal", "db.sqlite-wal", "db.sqlite-shm"]) await opfsRemove(`${dir}/${name}`);
  await opfsRemove(live);
  await opfsRename(previous, live);
  await ext.storage.local.set({ [SECRET_KEY]: secret });
  await ext.storage.local.remove([PREVIOUS_SECRET_KEY, RESTORED_SECRET_KEY, RESTORED_FROM_KEY, SEARCH_KEY, STOPS_LEFT_KEY]);
  location.reload();
}

$("previous-go").addEventListener("click", async () => {
  if (!await ask({
    title: "Go back to the previous database?",
    text: "The database that was here before the last restore is put back. The restored one is removed; its backup file is still yours.",
    yes: "Go back",
    danger: true,
  })) return;
  $("previous-go").disabled = true;
  try {
    await rollBack();
  } catch (e) {
    $("previous-go").disabled = false;
    pushLog(`could not go back to the previous database: ${e.message}`, "error");
    await tell("Could not go back", e.message);
  }
});

function isSqlite(bytes) {
  const magic = "SQLite format 3\0";
  if (bytes.length < 100) return false;
  for (let i = 0; i < magic.length; i++) if (bytes[i] !== magic.charCodeAt(i)) return false;
  return true;
}

function pubkeyAllowed(key) {
  const k = String(key || "").toLowerCase();
  if (k === String(config.core.bridge_pubkey || "").toLowerCase()) return true;
  const previous = config.core.bridge_pubkey_previous;
  return Array.isArray(previous) && previous.some((p) => typeof p === "string" && p.toLowerCase() === k);
}

function assertBackup(meta, db) {
  if (meta.chain !== config.core.chain) {
    throw new Error(`That backup is for ${meta.chain}; this extension runs on ${config.core.chain}`);
  }
  if (!isSqlite(db)) throw new Error("The backup's database is damaged");
  if (meta.bridge_pubkey) {
    if (!pubkeyAllowed(meta.bridge_pubkey)) throw new Error("That backup was made against a different glue server. Restore it where it was made.");
  } else if (meta.bridge_host && meta.bridge_host !== config.core.bridge_host) {
    throw new Error(`That backup was made against ${meta.bridge_host}, not this extension's glue server.`);
  }
  if (!meta.wallet_secret) throw new Error("The backup carries no wallet secret");
}

function showRestoreError(msg) {
  const el = $("restore-err");
  el.textContent = msg;
  el.hidden = false;
}

async function confirmReplace(box = "restore-replace", tick = "Tick the box to replace the swaps in this extension with this file.") {
  if (!$(box).checked) {
    throw new Error(tick);
  }
  const running = client && client.running && client.alive;
  if (!running) {
    return ask({
      title: "Restore without the engine?",
      text: "The engine is not running, so whether a swap is in progress here cannot be checked. If one is, restoring replaces its keys.",
      yes: "Restore anyway",
      danger: true,
    });
  }
  let busy = "swap";
  try {
    busy = await busyKind();
  } catch {
    busy = "swap";
  }
  if (busy === "clear") return true;
  if (busy === "search") {
    return ask({
      title: "Still looking for earlier payments",
      text: "No swap is running, but the engine is still checking the blockchains for coins paid to this extension's keys. Restoring now ends that search and replaces the keys.",
      yes: "Restore anyway",
      danger: true,
    });
  }
  return ask({
    title: "A swap is in progress",
    text: "Restoring now replaces its keys, and it can no longer complete in this extension.",
    yes: "Restore anyway",
    danger: true,
  });
}

async function openChecker() {
  const url = new URL("../core/js/worker.js", import.meta.url);
  const checker = new MbsxClient(new Worker(url, { type: "module" }), pushLog);
  try {
    await checker._ready;
  } catch (e) {
    checker.terminate();
    throw e;
  }
  if (!checker.opfs) {
    const why = checker.opfsError || "no persistent storage";
    checker.terminate();
    throw new Error(why);
  }
  return checker;
}

async function checkStaged(path, password) {
  const deadline = Date.now() + 8000;
  let last;
  for (let attempt = 0; attempt < 4; attempt++) {
    const checker = await openChecker();
    try {
      for (;;) {
        const verdict = await checker.checkDb(path, password);
        if (verdict !== "not-sqlite" || Date.now() > deadline) return verdict;
        await new Promise((r) => setTimeout(r, 400));
      }
    } catch (e) {
      last = e;
      if (!e || !e.message || !e.message.includes("could not be mounted")) throw e;
    } finally {
      checker.terminate();
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw last;
}

async function installBackup(meta, db) {
  if (!client || !client.opfs) throw new Error("This extension has no persistent storage to restore into.");
  const dir = client.dataDir(config.core.chain);
  const staged = `${dir}/db.sqlite.restoring`;
  restoring = true;
  leaving = true;
  set("state", "checking the backup", "warn");
  $("search").hidden = true;
  $("backup-restored").hidden = true;
  $("backup-go").disabled = true;
  if (client.alive) client.terminate();
  client = null;

  try {
    await opfsWriteFile(staged, db);
  } catch (e) {
    await opfsRemove(staged).catch(() => {});
    throw e;
  }
  let verdict;
  try {
    verdict = await checkStaged(staged, meta.wallet_secret);
  } catch (e) {
    await opfsRemove(staged).catch(() => {});
    throw e;
  }
  if (verdict !== "ok") {
    await opfsRemove(staged).catch(() => {});
    const why = {
      "not-sqlite": "its database does not open",
      "no-key": "its database has no wallet key",
      "wrong-password": "its own secret does not open its wallet key",
      "bad-key": "its wallet key is not usable",
    };
    throw new Error(`The backup cannot be used: ${why[verdict] ?? verdict}. Nothing was changed.`);
  }

  let state = "unchanged";
  try {
    const live = `${dir}/db.sqlite`;
    const previous = `${dir}/${PREVIOUS_DB}`;
    for (const name of ["db.sqlite-journal", "db.sqlite-wal", "db.sqlite-shm"]) await opfsRemove(`${dir}/${name}`);
    const keepPrevious = !!(await previousSecret()) && await opfsExists(previous);
    if (!keepPrevious) await opfsRemove(previous);
    const hadLive = await opfsExists(live);
    let oldSecret = activeSecret;
    if (!oldSecret) {
      const got = await ext.storage.local.get(SECRET_KEY);
      oldSecret = got && typeof got[SECRET_KEY] === "string" ? got[SECRET_KEY] : "";
    }
    if (hadLive && keepPrevious) {
      await opfsRemove(live);
      state = "the database from the earlier restore is removed; the one before it is still set aside";
    } else if (hadLive) {
      await opfsRename(live, previous);
      state = "the old database is set aside";
    }
    try {
      await opfsRename(staged, live);
    } catch (e) {
      if (hadLive && !keepPrevious) await opfsRename(previous, live).catch(() => {});
      else if (!hadLive) state = "unchanged";
      throw e;
    }
    try {
      if (oldSecret && !keepPrevious) await ext.storage.local.set({ [PREVIOUS_SECRET_KEY]: oldSecret });
      await ext.storage.local.set({ [SECRET_KEY]: meta.wallet_secret, [RESTORED_SECRET_KEY]: meta.wallet_secret });
    } catch (e) {
      await opfsRemove(live).catch(() => {});
      if (hadLive && !keepPrevious) {
        await opfsRename(previous, live).catch(() => {});
        await ext.storage.local.remove(PREVIOUS_SECRET_KEY);
        state = "unchanged";
      }
      throw e;
    }
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    throw new Error(`${msg}. The extension's swap state is ${state}.`);
  }
  try {
    await ext.storage.local.remove([SEARCH_KEY, STOPS_LEFT_KEY, RESTORED_FROM_KEY]);
    if (typeof meta.created_at === "string" && toMillis(meta.created_at) !== null) await ext.storage.local.set({ [RESTORED_FROM_KEY]: meta.created_at });
  } catch {}
  await markRestoreOk();
  location.reload();
}

async function showPins() {
  const list = $("pins");
  const none = $("pins-none");
  if (!list || !client || !client.running) return;
  list.replaceChildren();
  let certs = [];
  try {
    const r = await client.call("pinnedCerts");
    certs = Array.isArray(r.certs) ? r.certs : [];
  } catch (e) {
    none.hidden = false;
    none.textContent = e && e.message ? e.message : String(e);
    return;
  }
  none.hidden = certs.length > 0;
  none.textContent = "None yet.";
  for (const cert of certs) {
    if (!cert || typeof cert.host !== "string") continue;
    const li = document.createElement("li");
    li.textContent = `${cert.host}:${cert.port} `;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary";
    button.textContent = "Forget";
    button.addEventListener("click", async () => {
      await client.call("removePinnedCert", { host: cert.host, port: cert.port });
      await showPins();
    });
    li.appendChild(button);
    list.appendChild(li);
  }
}

const PACKAGE_FILES = [
  "manifest.json",
  "background.js",
  "content.js",
  "guard.js",
  "late.js",
  "release.js",
  "lib/protocol.js",
  "engine/engine.js",
  "engine/engine.html",
  "confirm/confirm.js",
  "confirm/confirm.html",
  "confirm/qr.js",
  "panel/panel.html",
  "core/js/client.js",
  "core/js/worker.js",
  "core/build/mbsx.js",
  "core/build/mbsx.wasm",
];
async function ownFileSha256(name) {
  try {
    const res = await fetch(ext.runtime.getURL(name));
    if (!res.ok) return "";
    const digest = await crypto.subtle.digest("SHA-256", await res.arrayBuffer());
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch { return ""; }
}
async function showPackages() {
  const url = config && config.site && config.site.extension_url;
  if (!url) {
    set("package", "No install page is named in this build.");
    return false;
  }
  try {
    const r = await ext.runtime.sendMessage({ packages: url });
    if (!r || r.error || !r.chrome || !r.firefox) {
      set("package", r && r.error ? r.error : "Could not check the published package.", "warn");
      return false;
    }
    const hashes = `Chrome ${r.chrome.sha256} · Firefox ${r.firefox.sha256}`;
    const firefox = typeof ext.runtime.getBrowserInfo === "function";
    const published = firefox ? r.firefox : r.chrome;
    const version = ext.runtime.getManifest().version;
    const id = ext.runtime.id;
    if (!published.version && !published.manifest) {
      set("package", `${hashes}. The signed record does not name a version, so this extension was not compared with the published package.`, "warn");
      return false;
    }
    const versionOk = published.version === version;
    const editions = Array.isArray(published.editions)
      ? published.editions.filter((e) => e && typeof e.id === "string" && e.id && e.files && typeof e.files === "object")
      : [];
    const known = [];
    if (published.id) known.push(published.id);
    for (const e of editions) if (!known.includes(e.id)) known.push(e.id);
    const idOk = known.length === 0 || known.includes(id);
    const matched = editions.find((e) => e.id === id);
    const signedFiles = matched ? matched.files : (published.files && typeof published.files === "object" ? published.files : {});
    const listed = PACKAGE_FILES.every((name) => typeof signedFiles[name] === "string");
    let filesOk = false;
    let unread = false;
    if (listed) {
      filesOk = true;
      for (const name of PACKAGE_FILES) {
        const got = await ownFileSha256(name);
        if (!got) { unread = true; filesOk = false; break; }
        if (got !== signedFiles[name]) { filesOk = false; break; }
      }
    }
    if (versionOk && idOk && filesOk) {
      set("package", `${hashes}. This extension is ${version}, the published package.`, "ok");
      return false;
    }
    if (unread) {
      set("package", `${hashes}. This extension's files could not be read, so they were not compared.`, "warn");
      return false;
    }
    if (versionOk && idOk && !listed) {
      set("package", `${hashes}. The signed record does not name this extension's files, so they were not compared.`, "warn");
      return false;
    }
    const why = !idOk
      ? "This add-on is not the published one."
      : !versionOk
        ? `This extension is ${version}. The published package is ${published.version || "unknown"}. This add-on id still holds the wallet.`
        : "This extension's files are not the published package. This add-on id still holds the wallet.";
    set("package", `${hashes}. ${why}`, "warn");
    return versionOk && idOk && listed && !filesOk;
  } catch (e) {
    set("package", e && e.message ? e.message : String(e), "warn");
    return false;
  }
}

async function showProxy() {
  const named = await chosenProxy();
  $("proxy-now").textContent = named === config.proxy_url ? `Using the shared proxy, ${config.proxy_url}` : `Using ${named}`;
  const got = await ext.storage.local.get(PROXY_KEY);
  $("proxy-url").value = got && typeof got[PROXY_KEY] === "string" ? got[PROXY_KEY] : "";
}
$("proxy").addEventListener("submit", async (e) => {
  e.preventDefault();
  const value = $("proxy-url").value.trim();
  if (!acceptableProxy(value)) {
    $("proxy-now").textContent = "That address has to be wss, or ws on this machine.";
    return;
  }
  await ext.storage.local.set({ [PROXY_KEY]: value });
  await showProxy();
});
$("proxy-clear").addEventListener("click", async () => {
  await ext.storage.local.remove(PROXY_KEY);
  $("proxy-url").value = "";
  await showProxy();
});
$("backup").addEventListener("submit", async (e) => {
  e.preventDefault();
  const passphrase = $("passphrase").value;
  const btn = $("backup-go");
  btn.disabled = true;
  try {
    const db = await client.snapshotDb();
    const meta = {
      format: "bsx-swap-backup", version: 1, chain: config.core.chain,
      created_at: new Date().toISOString(), site: "extension", bridge_host: config.core.bridge_host,
      bridge_pubkey: config.core.bridge_pubkey,
      wallet_secret: await walletSecret(),
    };
    const bytes = await encryptBackup(meta, db, passphrase);
    const stamp = meta.created_at.slice(0, 19).replace(/[T:]/g, "-");
    downloadBytes(bytes, `coreswaps-${config.core.chain}-${stamp}.bsxbackup`);
    $("passphrase").value = "";
    const now = Date.now();
    await ext.storage.local.set({ [BACKUP_AT_KEY]: now }).catch(() => {});
    $("backup-due").hidden = true;
    set("backup-state", `last downloaded ${new Date(now).toLocaleString()}`, "ok");
  } catch (err) {
    pushLog(`backup failed: ${err.message}`, "error");
    await tell("Backup failed", err.message);
  } finally {
    if (!restoring) btn.disabled = false;
  }
});

$("restore").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("restore-err").hidden = true;
  const btn = $("restore-go");
  const file = $("restore-file").files && $("restore-file").files[0];
  if (!file) { showRestoreError("Choose a backup file"); return; }
  btn.disabled = true;
  btn.textContent = "Restoring…";
  let replaced = false;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const opened = await decryptBackup(bytes, $("restore-pass").value);
    assertBackup(opened.meta, opened.db);
    if (!await confirmReplace()) return;
    if (!client || !client.opfs) throw new Error("This extension has no persistent storage to restore into.");
    replaced = true;
    $("restore-pass").value = "";
    await installBackup(opened.meta, opened.db);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    pushLog(`restore failed: ${msg}`, "error");
    if (replaced) {
      await tell("The restore failed", msg);
      leaving = true;
      location.reload();
      return;
    }
    showRestoreError(msg);
  } finally {
    if (!leaving) {
      btn.disabled = false;
      btn.textContent = "Restore";
    }
  }
});


const PHRASE_CODE_KEY = "phraseCode";
const PHRASE_CODE_MIN = 12;
const PHRASE_CODE_ROUNDS = 600_000;

function b64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}
function fromB64(text) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}
async function phraseCodeBits(code, saltB64) {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(code).normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: fromB64(saltB64), iterations: PHRASE_CODE_ROUNDS }, material, 256);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bits));
}
async function phraseCodeRecord() {
  const got = await ext.storage.local.get(PHRASE_CODE_KEY);
  const rec = got && got[PHRASE_CODE_KEY];
  if (!rec || typeof rec.salt !== "string" || typeof rec.check !== "string") return null;
  return rec;
}
async function savePhraseCode(code) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const check = await phraseCodeBits(code, b64(salt));
  await ext.storage.local.set({ [PHRASE_CODE_KEY]: { salt: b64(salt), check: b64(check) } });
}
async function phraseCodeMatches(code) {
  const rec = await phraseCodeRecord();
  if (!rec) return false;
  const check = await phraseCodeBits(code, rec.salt);
  const saved = fromB64(rec.check);
  if (check.length !== saved.length) return false;
  let diff = 0;
  for (let i = 0; i < check.length; i++) diff |= check[i] ^ saved[i];
  return diff === 0;
}

function hidePhraseForms() {
  $("phrase-set").hidden = true;
  $("phrase-ask").hidden = true;
  $("phrase-code-new").value = "";
  $("phrase-code-again").value = "";
  $("phrase-code").value = "";
}

function hidePhrase() {
  $("phrase-words").replaceChildren();
  $("phrase-words").hidden = true;
  $("phrase-made").hidden = true;
  $("phrase-made").textContent = "";
  hidePhraseForms();
  $("phrase-go").hidden = false;
  $("phrase-go").textContent = "Show the words";
}

async function revealPhrase() {
  const got = await client.call("recoveryPhrase", { password: await walletSecret() });
  const list = $("phrase-words");
  list.replaceChildren(...String(got.phrase).split(" ").map((word) => {
    const li = document.createElement("li");
    li.textContent = word;
    return li;
  }));
  list.hidden = false;
  const made = $("phrase-made");
  made.textContent = `Made on ${got.birthday}. Write the date down with the words: a restore asks for it.`;
  made.hidden = false;
  hidePhraseForms();
  $("phrase-go").hidden = false;
  $("phrase-go").textContent = "Hide the words";
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) hidePhrase();
});

$("phrase-go").addEventListener("click", async () => {
  const err = $("phrase-err");
  err.hidden = true;
  if (!$("phrase-words").hidden || !$("phrase-set").hidden || !$("phrase-ask").hidden) { hidePhrase(); return; }
  const btn = $("phrase-go");
  btn.disabled = true;
  try {
    const rec = await phraseCodeRecord();
    (rec ? $("phrase-ask") : $("phrase-set")).hidden = false;
    btn.hidden = true;
    (rec ? $("phrase-code") : $("phrase-code-new")).focus();
  } catch (e) {
    err.textContent = e && e.message ? e.message : String(e);
    err.hidden = false;
  } finally {
    btn.disabled = restoring;
  }
});

$("phrase-set").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("phrase-err");
  err.hidden = true;
  const code = $("phrase-code-new").value;
  const again = $("phrase-code-again").value;
  if (code.length < PHRASE_CODE_MIN) { err.textContent = `The code needs at least ${PHRASE_CODE_MIN} characters.`; err.hidden = false; return; }
  if (code !== again) { err.textContent = "Type the same code in both fields."; err.hidden = false; return; }
  const btn = e.submitter;
  if (btn) btn.disabled = true;
  try {
    await savePhraseCode(code);
    await revealPhrase();
  } catch (errShow) {
    const msg = errShow && errShow.message ? errShow.message : String(errShow);
    if (/No recovery phrase is kept/.test(msg)) {
      $("phrase-none").hidden = false;
      hidePhrase();
      $("phrase-go").hidden = true;
    } else {
      err.textContent = msg;
      err.hidden = false;
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});

$("phrase-ask").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("phrase-err");
  err.hidden = true;
  const btn = e.submitter;
  if (btn) btn.disabled = true;
  try {
    if (!await phraseCodeMatches($("phrase-code").value)) {
      err.textContent = "That code does not open the words.";
      err.hidden = false;
      $("phrase-code").value = "";
      return;
    }
    await revealPhrase();
  } catch (errShow) {
    const msg = errShow && errShow.message ? errShow.message : String(errShow);
    if (/No recovery phrase is kept/.test(msg)) {
      $("phrase-none").hidden = false;
      hidePhrase();
      $("phrase-go").hidden = true;
    } else {
      err.textContent = msg;
      err.hidden = false;
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});

function cleanPhrase(text) {
  return String(text || "").toLowerCase().split(/\s+/).filter(Boolean).join(" ");
}

$("phrase-day").max = new Date().toISOString().slice(0, 10);
$("phrase-text").addEventListener("input", () => {
  const n = cleanPhrase($("phrase-text").value).split(" ").filter(Boolean).length;
  $("phrase-count").textContent = n ? `Recovery phrase · ${n} word${n === 1 ? "" : "s"}` : "Recovery phrase";
});

async function checkPhrase(phrase, day) {
  const checker = await openChecker();
  try {
    return await checker.checkPhrase(phrase, day);
  } finally {
    checker.terminate();
  }
}

async function installPhrase(phrase, day, kind = "phrase") {
  if (!client || !client.opfs) throw new Error("This extension has no persistent storage to restore into.");
  const dir = client.dataDir(config.core.chain);
  restoring = true;
  leaving = true;
  set("state", kind === "backup" ? "starting the search for swaps made after the backup" : "restoring from the recovery phrase", "warn");
  $("search").hidden = true;
  $("backup-restored").hidden = true;
  $("backup-go").disabled = true;
  $("phrase-go").disabled = true;
  hidePhrase();
  if (client.alive) client.terminate();
  client = null;

  let state = "unchanged";
  try {
    const live = `${dir}/db.sqlite`;
    const previous = `${dir}/${PREVIOUS_DB}`;
    const journals = ["db.sqlite-journal", "db.sqlite-wal", "db.sqlite-shm"];
    for (const name of journals) await opfsRemove(`${dir}/${name}`);
    const keepPrevious = !!(await previousSecret()) && await opfsExists(previous);
    if (!keepPrevious) await opfsRemove(previous);
    const hadLive = await opfsExists(live);
    const secret = await walletSecret();
    if (hadLive && keepPrevious) {
      await opfsRemove(live);
      state = "the database from the earlier restore is removed; the one before it is still set aside";
    } else if (hadLive) {
      await opfsRename(live, previous);
      state = "the old database is set aside";
    }
    let fresh = null;
    try {
      if (hadLive && !keepPrevious) await ext.storage.local.set({ [PREVIOUS_SECRET_KEY]: secret, [RESTORED_SECRET_KEY]: secret });
      await ext.storage.local.set({ [SECRET_KEY]: secret });
      fresh = await MbsxClient.create({ proxyUrl: await chosenProxy(), onLog: pushLog });
      await fresh.start({ chain: config.core.chain, password: secret, config: coreConfig(config), restore: { phrase, birthday: day } });
      fresh.terminate();
    } catch (e) {
      if (fresh) fresh.terminate();
      for (const name of ["db.sqlite", ...journals]) await opfsRemove(`${dir}/${name}`).catch(() => {});
      if (hadLive && !keepPrevious) {
        await opfsRename(previous, live).catch(() => {});
        await ext.storage.local.remove([PREVIOUS_SECRET_KEY, RESTORED_SECRET_KEY]).catch(() => {});
        state = "unchanged";
      } else if (!hadLive) {
        state = "unchanged";
      }
      throw e;
    }
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    throw new Error(`${msg}. The extension's swap state is ${state}.`);
  }
  try {
    await ext.storage.local.remove([RESTORED_FROM_KEY, STOPS_LEFT_KEY]);
    await ext.storage.local.set({ [SEARCH_KEY]: kind === "backup" ? "backup" : "phrase" });
  } catch {}
  if (kind !== "backup") await markRestoreOk("phrase");
  location.reload();
}

$("phrase-restore").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("phrase-restore-err");
  const show = (msg) => { err.textContent = msg; err.hidden = false; };
  err.hidden = true;
  const btn = $("phrase-restore-go");
  const phrase = cleanPhrase($("phrase-text").value);
  const day = $("phrase-day").value;
  if (!phrase) { show("Type the recovery phrase"); return; }
  if (!day) { show("Give the day the phrase was made"); return; }
  btn.disabled = true;
  btn.textContent = "Restoring…";
  let replaced = false;
  try {
    const verdict = await checkPhrase(phrase, day);
    if (verdict === "bad-phrase") throw new Error("Those words are not a recovery phrase: a word is misspelt, missing, or out of order. Nothing was changed.");
    if (verdict === "bad-date") throw new Error("Give the day the phrase was made; it cannot be after today. Nothing was changed.");
    if (verdict !== "ok") throw new Error(`The phrase could not be checked (${verdict}). Nothing was changed.`);
    if (!await confirmReplace("phrase-replace", "Tick the box to replace the swaps and keys in this extension.")) return;
    if (!client || !client.opfs) throw new Error("This extension has no persistent storage to restore into.");
    replaced = true;
    $("phrase-text").value = "";
    await installPhrase(phrase, day);
  } catch (error) {
    const msg = error && error.message ? error.message : String(error);
    pushLog(`restore from the recovery phrase failed: ${msg}`, "error");
    if (replaced) {
      await tell("The restore failed", msg);
      leaving = true;
      location.reload();
      return;
    }
    show(msg);
  } finally {
    if (!leaving) {
      btn.disabled = false;
      btn.textContent = "Restore";
    }
  }
});


function armWipe() {
  if (claimed && config && !restoring) $("wipe-go").disabled = false;
}

// What keeps the engine busy: "clear", "swap", or "search" when all it does is look for
// earlier payments. Anything that cannot be read counts as a swap.
async function busyKind() {
  const r = await client.call("hasActiveSwaps");
  if (!(r && r.has_active_swaps)) return "clear";
  try {
    const info = await client.call("info");
    const searching = !!(info && info.swap_recovery)
      || Object.values((info && info.coins) || {}).some((c) => c && c.deposit_scan);
    if (!searching) return "swap";
    const [d, q, s] = await Promise.all([client.call("deposits"), client.call("requests"), client.call("swaps")]);
    if (!Array.isArray(d && d.deposits) || !Array.isArray(q && q.requests) || !Array.isArray(s && s.swaps)) return "swap";
    return busyWith(d.deposits, q.requests, s.swaps, Date.now());
  } catch {
    return "swap";
  }
}

async function swapsInProgress() {
  if (!client || !client.running || !client.alive || fatal) return "unknown";
  try {
    return await busyKind();
  } catch (e) {
    throw new Error(`Whether a swap is in progress could not be checked (${e && e.message ? e.message : e}). Reload this tab and try again.`);
  }
}

function showWipeBusy(kind) {
  $("wipe-busy").textContent = kind === "search"
    ? "No swap is running, but the engine is still checking the blockchains for earlier payments to this extension's keys. Nothing is deleted until that has finished."
    : "A swap is in progress in this extension, so nothing is deleted until it has ended. To carry the swap to another browser instead, download a backup above and restore it there.";
  $("wipe-busy").hidden = false;
}

async function wipe() {
  restoring = true;
  leaving = true;
  set("state", "clearing this extension", "warn");
  for (const id of ["backup-go", "phrase-go", "restore-go", "phrase-restore-go", "previous-go"]) $(id).disabled = true;
  hidePhrase();
  if (client && client.alive) client.terminate();
  client = null;
  await opfsRemove(`/opfs/mbsx/${config.core.chain}`);
  await ext.storage.local.remove([SECRET_KEY, PREVIOUS_SECRET_KEY, RESTORED_SECRET_KEY, BACKUP_AT_KEY, TERMS_KEY, FUNDS_KEY, UNDER_WAY_KEY, RESTORED_FROM_KEY, SEARCH_KEY, STOPS_LEFT_KEY]);
  location.reload();
}

$("wipe-go").addEventListener("click", async () => {
  if (restoring) return;
  const err = $("wipe-err");
  const btn = $("wipe-go");
  err.hidden = true;
  $("wipe-busy").hidden = true;
  btn.disabled = true;
  let going = false;
  try {
    const state = await swapsInProgress();
    if (state === "swap" || state === "search") { showWipeBusy(state); return; }
    if (state === "unknown") {
      const field = $("wipe-word-field");
      if (field.hidden) { field.hidden = false; $("wipe-word").focus(); return; }
      if ($("wipe-word").value.trim().toLowerCase() !== "start over") throw new Error("Type start over in the box first.");
    }
    const kept = "A backup file brings them back; the recovery phrase makes the keys again, not the history.";
    const sure = await ask({
      title: "Forget everything in this extension?",
      text: state === "unknown"
        ? `The swap keys and the swap history are deleted from this extension. If a swap is in progress, it can no longer complete here. ${kept}`
        : !$("backup-due").hidden
          ? `No backup has been downloaded since the latest swap. The swap keys and the swap history are deleted from this extension. ${kept}`
          : `The swap keys and the swap history are deleted from this extension. ${kept}`,
      yes: "Delete everything",
      danger: true,
    });
    if (!sure || restoring) return;
    if (state === "clear") {
      const now = await swapsInProgress();
      if (now === "swap" || now === "search") { showWipeBusy(now); return; }
      if (now === "unknown") { $("wipe-word-field").hidden = false; return; }
    }
    going = true;
    await wipe();
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (going) {
      pushLog(`start over failed: ${msg}`, "error");
      await tell("Could not remove everything", `${msg}. This tab reloads now; try again from there.`);
      leaving = true;
      location.reload();
      return;
    }
    err.textContent = msg;
    err.hidden = false;
  } finally {
    if (!going) btn.disabled = false;
  }
});

const ADVANCED_KEY = "bsx-engine.show-advanced";
function applyAdvanced(on) {
  for (const el of document.querySelectorAll(".advanced")) el.hidden = !on;
  const button = $("advanced-toggle");
  button.classList.toggle("on", on);
  button.setAttribute("aria-checked", on ? "true" : "false");
  $("advanced-state").textContent = on ? "On" : "Off";
}
applyAdvanced(localStorage.getItem(ADVANCED_KEY) === "1");
$("advanced-toggle").addEventListener("click", () => {
  const on = $("advanced-toggle").getAttribute("aria-checked") !== "true";
  try { localStorage.setItem(ADVANCED_KEY, on ? "1" : "0"); } catch {}
  applyAdvanced(on);
});
$("phrase-restore-open").addEventListener("click", () => {
  const form = $("phrase-restore");
  const open = form.hidden;
  form.hidden = !open;
  $("phrase-restore-open").textContent = open ? "Hide the form" : "Restore from these words";
  if (open) $("phrase-text").focus();
});

boot().catch(async (e) => {
  pushLog(`boot failed: ${e.message}`, "error");
  let extra = "";
  try {
    const got = await ext.storage.local.get(PREVIOUS_SECRET_KEY);
    if (got && typeof got[PREVIOUS_SECRET_KEY] === "string") extra = " The previous database is still set aside.";
  } catch {}
  await consumeRestoreOk();
  fail(`${e.message}${extra}`);
  armRestore();
  armWipe();
  void showPrevious();
});
