const ext = globalThis.browser ?? globalThis.chrome;
try { importScripts("sites.js", "release.js"); } catch {}
const SITE_ORIGINS = Array.isArray(globalThis.MBSX_SITES) ? globalThis.MBSX_SITES : [];
const RELEASE_KEY = globalThis.MBSX_RELEASE_KEY || null;
const PORT_PAGE = "mbsx-page";
const PORT_ENGINE = "mbsx-engine";
const ENGINE_URL = ext.runtime.getURL("engine/engine.html");
const ENGINE_WAIT_MS = 60_000;
const PAGE_BURST = 60;
const PAGE_PER_SECOND = 20;

let engine = null;
let engineRunning = null;
let engineTabId = null;
const pages = new Map();
const pageOrigins = new Map();
let nextPage = 1;
const waiting = [];
const confirmNeeds = new Map();
let nextConfirmNeed = 1;

ext.windows.onRemoved.addListener((windowId) => {
  if (engine) engine.postMessage({ confirmClosed: windowId });
});

const PORT_PANEL = "mbsx-panel";
const PANEL_METHODS = new Set(["info", "swaps", "swapInfo", "deposits", "requestInfo", "isConnected"]);
ext.runtime.onConnect.addListener((port) => {
  if (port.name === PORT_ENGINE) attachEngine(port);
  else if (port.name === PORT_PAGE) attachPage(port);
  else if (port.name === PORT_PANEL) attachPanel(port);
  else port.disconnect();
});

function fromConfirmPage(sender) {
  if (!sender || sender.id !== ext.runtime.id || typeof sender.url !== "string") return false;
  let path;
  try { path = new URL(sender.url).pathname; } catch { path = sender.url.split(/[?#]/)[0]; }
  return path.endsWith("/confirm/confirm.html");
}

const NEWEST_PKG_KEY = "newestPackage";
async function publishedPackages(pageUrl) {
  if (!RELEASE_KEY) return { error: "This build has no release key, so it cannot check a published package." };
  let origin;
  try { origin = new URL(pageUrl).origin; } catch { return { error: "The install page address is not a url." }; }
  let res;
  try {
    res = await fetch(`${origin}/packages.json`, { cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(5000) });
  } catch (e) {
    const timedOut = e && (e.name === "TimeoutError" || e.name === "AbortError");
    return { error: timedOut ? "The install page did not answer." : (e && e.message ? e.message : String(e)) };
  }
  if (!res.ok) return { error: `packages.json: ${res.status}` };
  const j = await res.json();
  if (!j || typeof j.payload !== "string" || typeof j.signature !== "string") return { error: "packages.json is not a signed record" };
  const key = await crypto.subtle.importKey("jwk", RELEASE_KEY, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const sig = Uint8Array.from(atob(j.signature), (c) => c.charCodeAt(0));
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, new TextEncoder().encode(j.payload));
  if (!ok) return { error: "packages.json is not signed by the release key" };
  const payload = JSON.parse(j.payload);
  if (!payload || payload.format !== "mbsx-packages" || !payload.chrome || !payload.firefox) return { error: "packages.json has the wrong shape" };
  const fileMap = (item) => {
    const out = {};
    const files = item && item.files;
    if (!files || typeof files !== "object") return out;
    for (const [name, hash] of Object.entries(files)) {
      if (typeof name !== "string" || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) continue;
      if (name.includes("..") || name.startsWith("/") || name.includes("\\")) continue;
      out[name] = hash;
    }
    return out;
  };
  const edition = (item) => {
    if (!item || typeof item !== "object") return null;
    const id = typeof item.id === "string" ? item.id : "";
    const files = fileMap(item);
    if (!id || id.length > 80 || !Object.keys(files).length) return null;
    return { id, files };
  };
  const row = (item) => {
    const editions = [];
    const main = edition(item);
    if (main) editions.push(main);
    const extra = edition(item && item.store);
    if (extra && !editions.some((e) => e.id === extra.id)) editions.push(extra);
    return {
      sha256: typeof item.sha256 === "string" ? item.sha256 : "",
      version: typeof item.version === "string" ? item.version : "",
      manifest: typeof item.manifest_sha256 === "string" ? item.manifest_sha256 : "",
      files: fileMap(item),
      id: typeof item.id === "string" ? item.id : "",
      editions,
    };
  };
  const chrome = row(payload.chrome);
  const firefox = row(payload.firefox);
  if (!chrome.sha256 || !firefox.sha256) return { error: "packages.json has the wrong shape" };
  const parts = (value) => {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(value || "");
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const cmp = (a, b) => {
    const pa = parts(a);
    const pb = parts(b);
    if (!pa || !pb) return null;
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
    return 0;
  };
  const order = cmp(chrome.version, firefox.version);
  const low = order === null ? "" : (order <= 0 ? chrome.version : firefox.version);
  let seen = {};
  try {
    const got = await ext.storage.local.get(NEWEST_PKG_KEY);
    const v = got && got[NEWEST_PKG_KEY];
    if (v && typeof v === "object") seen = v;
  } catch {}
  const previous = typeof seen[origin] === "string" ? seen[origin] : "";
  if (previous) {
    const against = cmp(low, previous);
    if (against === null || against < 0) return { error: "packages.json is older than a package this extension has already seen" };
  }
  const newest = low;
  if (newest && (!previous || cmp(newest, previous) > 0)) {
    try {
      seen[origin] = newest;
      await ext.storage.local.set({ [NEWEST_PKG_KEY]: seen });
    } catch {}
  }
  return { chrome, firefox };
}

ext.runtime.onMessage.addListener((m, sender, sendResponse) => {
  if (m && typeof m.showEngine === "boolean" && sender && sender.id === ext.runtime.id && typeof sender.url === "string" && sender.url.startsWith(ext.runtime.getURL("panel/"))) {
    void showEngine(m.showEngine);
    return;
  }
  if (m && typeof m.packages === "string" && sender && typeof sender.url === "string" && sender.url.startsWith(ENGINE_URL)) {
    publishedPackages(m.packages).then(sendResponse, (e) => sendResponse({ error: e && e.message ? e.message : String(e) }));
    return true;
  }
  if (!m || !fromConfirmPage(sender)) return;
  if (m.confirmNeed !== undefined) {
    if (!engine) { sendResponse(null); return; }
    const id = nextConfirmNeed++;
    const timer = setTimeout(() => {
      const pending = confirmNeeds.get(id);
      if (!pending) return;
      confirmNeeds.delete(id);
      pending.send(null);
    }, 4000);
    confirmNeeds.set(id, { send: sendResponse, timer });
    engine.postMessage({ confirmNeed: m.confirmNeed, confirmNeedId: id, confirmWindowId: sender.tab && sender.tab.windowId });
    return true;
  }
  if (m.confirm && typeof m.confirm.req === "number" && engine) {
    engine.postMessage({
      confirm: m.confirm,
      confirmUrl: sender.url,
      confirmWindowId: sender.tab && sender.tab.windowId,
    });
  }
});

if (ext.sidePanel && ext.sidePanel.setPanelBehavior) {
  ext.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}
ext.action.onClicked.addListener(() => {
  if (ext.sidebarAction && typeof ext.sidebarAction.open === "function") {
    ext.sidebarAction.open().catch(() => { void showEngine(true); });
    return;
  }
  void showEngine(true);
});

async function openedFromSite(tabId) {
  if (typeof tabId !== "number" || !ext.tabs || !ext.tabs.get) return false;
  let tab;
  try { tab = await ext.tabs.get(tabId); } catch { return false; }
  const openerId = tab && tab.openerTabId;
  if (typeof openerId !== "number") return false;
  let opener;
  try { opener = await ext.tabs.get(openerId); } catch { return false; }
  return isSite(opener.pendingUrl || opener.url || "");
}

async function replaceOpenedTab(tabId) {
  let tab;
  try { tab = await ext.tabs.get(tabId); } catch { return; }
  const url = tab.pendingUrl || tab.url || "";
  if (!isSite(url)) return;
  try { await ext.tabs.remove(tabId); } catch { return; }
  try { await ext.tabs.create({ url, active: tab.active === true }); } catch {}
}

function isSite(url) {
  let page;
  try { page = new URL(url); } catch { return false; }
  if (page.protocol !== "http:" && page.protocol !== "https:") return false;
  return SITE_ORIGINS.some((site) => {
    let allowed;
    try { allowed = new URL(String(site).replace(/\/\*$/, "")); } catch { return false; }
    return allowed.origin === page.origin;
  });
}

function injectBridge(tabId) {
  const guard = ext.scripting.executeScript({
    target: { tabId },
    files: ["guard.js"],
    world: "MAIN",
    injectImmediately: true,
  });
  const bridge = () => {
    const inject = ext.scripting.executeScript({
      target: { tabId },
      files: ["content.js"],
      injectImmediately: true,
    });
    if (inject && inject.catch) inject.catch(() => {});
  };
  if (guard && guard.then) guard.then(bridge, bridge);
  else bridge();
}

if (ext.webNavigation && ext.webNavigation.onCommitted) {
  ext.webNavigation.onCommitted.addListener((details) => {
    if (details.frameId !== 0 || !isSite(details.url)) return;
    if (details.documentLifecycle === "prerender") return;
    injectBridge(details.tabId);
  });
}

function injectOpenPages() {
  const query = ext.tabs.query({});
  if (!query || !query.then) return;
  query.then((tabs) => {
    for (const tab of tabs) {
      if (!tab.id || !isSite(tab.pendingUrl || tab.url || "")) continue;
      const inject = ext.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["late.js"],
        injectImmediately: true,
      });
      if (inject && inject.catch) inject.catch(() => {});
    }
  }).catch(() => {});
}

ext.runtime.onInstalled.addListener(() => {
  void showEngine(false);
  injectOpenPages();
  fetch(ext.runtime.getURL("spike/report.json"))
    .then((r) => r.json())
    .then(({ report }) => { if (report) return ext.tabs.create({ url: ext.runtime.getURL("spike/spike.html") }); })
    .catch(() => {});
});
if (ext.runtime.onStartup) ext.runtime.onStartup.addListener(() => { void showEngine(false); });

function attachEngine(port) {
  if (engine) engine.disconnect();
  engine = port;
  engineRunning = null;
  const tab = port.sender && port.sender.tab;
  engineTabId = tab && typeof tab.id === "number" ? tab.id : null;
  port.onMessage.addListener((m) => {
    if (m.keepalive) {
      if (typeof m.running === "boolean") engineRunning = m.running;
      return;
    }
    if (m && m.confirmNeedId != null) {
      const pending = confirmNeeds.get(m.confirmNeedId);
      if (pending) {
        confirmNeeds.delete(m.confirmNeedId);
        clearTimeout(pending.timer);
        pending.send(m.confirmDetails || null);
      }
      return;
    }
    if (m.page !== undefined) {
      const p = pages.get(m.page);
      if (p) p.postMessage({ id: m.id, result: m.result, error: m.error });
      return;
    }
    if (m && typeof m.fundsInFlight === "boolean") {
      const flags = { fundsInFlight: m.fundsInFlight };
      if (typeof m.underWay === "boolean") flags.swapUnderWay = m.underWay;
      quiet(ext.storage.local.set(flags));
      return;
    }
    if (!m || !m.notify) return;
    for (const p of pages.values()) p.postMessage({ notify: m.notify });
  });
  port.onDisconnect.addListener(() => {
    if (engine === port) {
      engine = null;
      engineRunning = null;
      engineTabId = null;
    }
    for (const p of pages.values()) p.postMessage({ notify: { type: "engine", data: "gone" } });
  });
  for (const [id, p] of pageOrigins) port.postMessage({ pageHere: id, origin: p.origin, verified: p.verified });
  for (const w of waiting.splice(0)) {
    clearTimeout(w.timer);
    port.postMessage(w.msg);
  }
}

function attachPanel(port) {
  const sender = port.sender || {};
  const from = sender.url || "";
  if (sender.id !== ext.runtime.id || !from.startsWith(ext.runtime.getURL("panel/"))) {
    port.disconnect();
    return;
  }
  const id = nextPage++;
  pages.set(id, port);
  port.onMessage.addListener((m) => {
    if (!m || typeof m.id !== "number" || m.op !== "call") return;
    const method = m.args && m.args.method;
    if (!PANEL_METHODS.has(method)) {
      port.postMessage({ id: m.id, error: "the panel may not call that" });
      return;
    }
    const msg = { page: id, id: m.id, op: "call", args: m.args, origin: "" };
    if (engine) { engine.postMessage(msg); return; }
    port.postMessage({ id: m.id, error: "the swap engine is not running yet" });
    void showEngine(false);
  });
  port.onDisconnect.addListener(() => { pages.delete(id); });
}

function attachPage(port) {
  const sender = port.sender || {};
  const from = sender.url || (sender.tab && sender.tab.url) || sender.origin || "";
  if (sender.id !== ext.runtime.id || !isSite(from) || (sender.frameId !== undefined && sender.frameId !== 0)) {
    port.disconnect();
    return;
  }
  const id = nextPage++;
  pages.set(id, port);
  const origin = originOf(sender);
  const tabId = sender.tab && sender.tab.id;
  let verified = null;
  let openerOk = null;
  const pending = [];
  function allowPage() {
    if (openerOk !== null || pages.get(id) !== port) return;
    openerOk = true;
    const queued = pending.splice(0);
    for (const m of queued) deliver(m);
  }
  openedFromSite(tabId).then((blocked) => {
    if (pages.get(id) !== port) return;
    if (!blocked) { allowPage(); return; }
    openerOk = false;
    pending.length = 0;
    pages.delete(id);
    pageOrigins.delete(id);
    port.disconnect();
    void replaceOpenedTab(tabId);
  }).catch(() => {
    openerOk = false;
    if (pages.get(id) === port) port.disconnect();
  });
  if (RELEASE_KEY) void releaseManifest(origin);
  let allowance = PAGE_BURST;
  let refilledAt = Date.now();
  const take = () => {
    const now = Date.now();
    allowance = Math.min(PAGE_BURST, allowance + ((now - refilledAt) / 1000) * PAGE_PER_SECOND);
    refilledAt = now;
    if (allowance < 1) return false;
    allowance -= 1;
    return true;
  };
  port.onMessage.addListener((m) => {
    if (!m) return;
    if (m.openerHeld === true || m.openerHeld === false) {
      if (Object.keys(m).length === 1) return;
    }
    if (openerOk !== true) {
      if (openerOk === null) pending.push(m);
      return;
    }
    deliver(m);
  });
  function deliver(m) {
    if (m.verify !== undefined) {
      void checkPage(origin, m.verify).then((verdict) => {
        if (pages.get(id) !== port) return;
        if (!verdict.ok) {
          refuse(tabId, verdict.reason);
          pages.delete(id);
          pageOrigins.delete(id);
          if (verified !== null && engine) engine.postMessage({ pageGone: id });
          verified = null;
          port.disconnect();
          return;
        }
        if (verified !== null) return;
        verified = verdict.verified;
        pageOrigins.set(id, { origin, verified });
        if (tabId !== undefined) quiet(ext.action.setBadgeText({ text: "", tabId }));
        port.postMessage({ verified: true });
        if (engine) engine.postMessage({ pageHere: id, origin, verified });
      });
      return;
    }
    if (typeof m.id !== "number" || typeof m.op !== "string") return;
    if (verified === null) { port.postMessage({ id: m.id, error: "this page has not been checked against its release" }); return; }
    if (!take()) { port.postMessage({ id: m.id, error: "too many requests from this page" }); return; }
    const msg = { page: id, id: m.id, op: m.op, args: m.args, origin };
    if (engine) { engine.postMessage(msg); return; }
    const timer = setTimeout(() => {
      const i = waiting.findIndex((w) => w.msg === msg);
      if (i >= 0) waiting.splice(i, 1);
      port.postMessage({ id: m.id, error: "the swap engine did not come up" });
    }, ENGINE_WAIT_MS);
    waiting.push({ page: id, msg, timer });
    void showEngine(false);
  }
  port.onDisconnect.addListener(() => {
    const was = pages.delete(id);
    pageOrigins.delete(id);
    for (let i = waiting.length - 1; i >= 0; i--) {
      if (waiting[i].page === id) { clearTimeout(waiting[i].timer); waiting.splice(i, 1); }
    }
    if (was && verified !== null && engine) engine.postMessage({ pageGone: id });
  });
}

const NEWEST_KEY = "newestRelease";
async function newestSeen() {
  try {
    const got = await ext.storage.local.get(NEWEST_KEY);
    const v = got && got[NEWEST_KEY];
    return v && typeof v === "object" ? v : {};
  } catch { return {}; }
}
async function rememberNewest(origin, builtAt) {
  try {
    const seen = await newestSeen();
    if (!(seen[origin] >= builtAt)) {
      seen[origin] = builtAt;
      await ext.storage.local.set({ [NEWEST_KEY]: seen });
    }
  } catch {}
}
const manifests = new Map();
function releaseManifest(origin) {
  let m = manifests.get(origin);
  if (!m) {
    m = fetch(`${origin}/release.json`, { cache: "no-store", credentials: "omit" })
      .then((r) => { if (!r.ok) throw new Error(`release.json: ${r.status}`); return r.json(); })
      .then(async (j) => {
        if (!j || typeof j.payload !== "string" || typeof j.signature !== "string") throw new Error("release.json is not a signed manifest");
        const key = await crypto.subtle.importKey("jwk", RELEASE_KEY, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
        const sig = Uint8Array.from(atob(j.signature), (c) => c.charCodeAt(0));
        const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, new TextEncoder().encode(j.payload));
        if (!ok) throw new Error("release.json is not signed by the release key");
        const payload = JSON.parse(j.payload);
        if (!payload || payload.format !== "mbsx-release" || !payload.page) throw new Error("release.json has the wrong shape");
        if (payload.origin !== undefined && payload.origin !== origin) throw new Error(`release.json was built for ${payload.origin}, not this site`);
        const builtAt = Date.parse(payload.built_at || "");
        if (!Number.isFinite(builtAt)) throw new Error("release.json carries no build time");
        const seen = await newestSeen();
        if (seen[origin] > builtAt) throw new Error("release.json is older than a release this extension has already seen on this site");
        await rememberNewest(origin, builtAt);
        return canonical(payload.page);
      });
    m.catch(() => manifests.delete(origin));
    manifests.set(origin, m);
  }
  return m;
}
function canonical(page) {
  const list = (v) => (Array.isArray(v) ? v : [])
    .map((p) => [String((p && p[0]) ?? ""), String((p && p[1]) ?? "")])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return JSON.stringify({ csp: String(page.csp ?? ""), scripts: list(page.scripts), styles: list(page.styles), preloads: list(page.preloads) });
}
async function checkPage(origin, read) {
  if (!RELEASE_KEY) return { ok: true, verified: "unchecked" };
  if (!read || typeof read !== "object" || !read.facts) return { ok: false, reason: "the page could not be read" };
  if (Array.isArray(read.violations) && read.violations.length) return { ok: false, reason: `the page has ${read.violations[0]}` };
  let manifest;
  try {
    manifest = await releaseManifest(origin);
  } catch (err) {
    manifests.delete(origin);
    return { ok: false, reason: err && err.message ? err.message : String(err) };
  }
  manifests.delete(origin);
  if (canonical(read.facts) !== manifest) return { ok: false, reason: "the page is not the one the release describes" };
  return { ok: true, verified: "checked" };
}
function refuse(tabId, reason) {
  console.warn(`mbsx: not bridging a page: ${reason}`);
  if (tabId === undefined) return;
  quiet(ext.action.setBadgeText({ text: "!", tabId }));
  quiet(ext.action.setBadgeBackgroundColor({ color: "#b3261e", tabId }));
  quiet(ext.action.setTitle({ title: `Swap engine: this page was not bridged. ${reason}.`, tabId }));
}
function quiet(p) { if (p && typeof p.catch === "function") p.catch(() => {}); }

function originOf(sender) {
  if (sender && typeof sender.origin === "string" && sender.origin && sender.origin !== "null") return sender.origin;
  const url = (sender && sender.url) || (sender && sender.tab && sender.tab.url) || "";
  try { return new URL(url).origin; } catch { return ""; }
}

const ENGINE_TAB_KEY = "engineTab";
async function findEngineTab() {
  const tabs = await ext.tabs.query({});
  const found = tabs.find((t) => String(t.pendingUrl || t.url || "").startsWith(ENGINE_URL));
  if (found) return found;
  try {
    const got = ext.storage.session ? await ext.storage.session.get(ENGINE_TAB_KEY) : null;
    const id = got && got[ENGINE_TAB_KEY];
    if (typeof id === "number") return await ext.tabs.get(id);
  } catch {}
  return null;
}
function loaded(tabId, ms) {
  if (!ext.tabs.onUpdated) return new Promise((r) => setTimeout(r, ms));
  return new Promise((resolve) => {
    const done = () => { ext.tabs.onUpdated.removeListener(on); clearTimeout(t); resolve(); };
    const on = (id, info) => { if (id === tabId && info.status === "complete") done(); };
    const t = setTimeout(done, ms);
    ext.tabs.onUpdated.addListener(on);
  });
}
let opening = null;
function showEngine(focus) {
  if (!opening) {
    opening = (async () => {
      let tab = await findEngineTab();
      if (tab) {
        if (focus) {
          await ext.tabs.update(tab.id, { active: true });
          if (tab.windowId !== undefined) await ext.windows.update(tab.windowId, { focused: true });
        }
      } else {
        tab = await ext.tabs.create({ url: ENGINE_URL, pinned: true, active: focus });
        if (ext.storage.session) quiet(ext.storage.session.set({ [ENGINE_TAB_KEY]: tab.id }));
        await loaded(tab.id, 15_000);
      }
      const id = tab.id;
      const delays = [6000, 10000];
      const look = (i) => {
        if (engine || i >= delays.length) return;
        quiet(ext.tabs.reload(id));
        setTimeout(() => look(i + 1), delays[i]);
      };
      setTimeout(() => look(0), delays[0]);
    })().finally(() => { opening = null; });
  }
  return opening;
}

const FUNDS_KEY = "fundsInFlight";
const UNDER_WAY_KEY = "swapUnderWay";
async function engineWanted() {
  const got = await ext.storage.local.get([FUNDS_KEY, UNDER_WAY_KEY]);
  return !!(got && (got[FUNDS_KEY] || got[UNDER_WAY_KEY]));
}
ext.tabs.onRemoved.addListener((tabId) => {
  quiet((async () => {
    const got = ext.storage.session ? await ext.storage.session.get(ENGINE_TAB_KEY) : null;
    if (!got || got[ENGINE_TAB_KEY] !== tabId) return;
    if (await engineWanted()) showEngine(false);
  })());
});
if (ext.alarms) {
  quiet(ext.alarms.create("mbsx-engine", { periodInMinutes: 1 }));
  ext.alarms.onAlarm.addListener((alarm) => {
    if (!alarm || alarm.name !== "mbsx-engine") return;
    quiet((async () => {
      if (!(await engineWanted())) return;
      if (!engine) { showEngine(false); return; }
      if (engineRunning !== false || typeof engineTabId !== "number") return;
      try { await ext.tabs.reload(engineTabId); } catch { showEngine(false); }
    })());
  });
}
