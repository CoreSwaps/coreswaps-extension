import { MbsxClient } from "../core/js/client.js";
import { opfsRemove } from "../core/js/opfs.js";

const ext = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
const results = [];

$("ua").textContent = `${navigator.userAgent} · origin ${location.origin}`;

function row(name) {
  const tr = document.createElement("tr");
  const a = document.createElement("td"), b = document.createElement("td");
  a.textContent = name;
  b.textContent = "…";
  tr.append(a, b);
  $("checks").appendChild(tr);
  return (text, cls) => { b.textContent = text; b.className = cls || ""; results.push(`${name}: ${text}`); };
}

const ok = (text) => ({ text, cls: "ok" });
const warn = (text) => ({ text, cls: "warn" });
const bad = (text) => ({ text, cls: "error" });

async function withTimeout(p, ms, what) {
  let t;
  const timeout = new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`${what} took more than ${ms / 1000}s`)), ms); });
  try { return await Promise.race([p, timeout]); } finally { clearTimeout(t); }
}

function ask(worker, msg, ms = 10000) {
  return withTimeout(new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => resolve(data);
    worker.onerror = (e) => reject(new Error(e.message || "worker error"));
    if (msg !== undefined) worker.postMessage(msg);
  }), ms, "the worker").finally(() => worker.terminate());
}

const checks = {
  async "Cross-origin isolation"() {
    const iso = globalThis.crossOriginIsolated;
    const sab = typeof SharedArrayBuffer === "function";
    if (iso && sab) return ok("isolated, SharedArrayBuffer available");
    if (sab) return warn("not isolated, but SharedArrayBuffer is available");
    return bad("no SharedArrayBuffer: threads cannot run here");
  },
  async "Threads in a worker"() {
    const r = await ask(new Worker(new URL("./threads-worker.js", import.meta.url)), 1);
    if (r.error) return bad(r.error);
    return r.ok ? ok("shared memory reaches a nested worker") : bad("the nested worker did not share memory");
  },
  async "Cores"() {
    return ok(`${navigator.hardwareConcurrency || "?"} logical processors`);
  },
  async "OPFS"() {
    if (!navigator.storage || !navigator.storage.getDirectory) return bad("no navigator.storage.getDirectory");
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle("spike-check", { create: true });
    const fh = await dir.getFileHandle("probe", { create: true });
    const parts = [];
    parts.push(typeof fh.createWritable === "function" ? "createWritable" : "no createWritable");
    parts.push(typeof fh.move === "function" ? "move" : "no move");
    const r = await ask(new Worker(new URL("./opfs-worker.js", import.meta.url)), 1);
    try { await root.removeEntry("spike-check", { recursive: true }); } catch {}
    if (r.error) return bad(`sync access handle: ${r.error} (${parts.join(", ")})`);
    if (!r.ok) return bad("the sync access handle did not read back");
    let quota = "";
    try {
      const est = await navigator.storage.estimate();
      if (est && est.quota) quota = `, quota ${(est.quota / 1e9).toFixed(1)} GB`;
    } catch {}
    return ok(`sync access handles work (${parts.join(", ")}${quota})`);
  },
  async "Persistent storage"() {
    if (!navigator.storage || !navigator.storage.persisted) return warn("no navigator.storage.persisted");
    const already = await navigator.storage.persisted();
    if (already) return ok("granted");
    const granted = navigator.storage.persist ? await navigator.storage.persist() : false;
    return granted ? ok("granted now") : warn("not granted: the browser may evict the data under pressure");
  },
  async "Glue"() {
    const cfg = await (await fetch(ext.runtime.getURL("config.json"))).json();
    const SPIKE_DIR = "spike-check";
    const run = async () => {
      const client = await withTimeout(MbsxClient.create({ proxyUrl: cfg.proxy_url, onLog: () => {} }), 90000, "the core");
      let connected = false;
      client.on("bridge", (state) => { if (state === "connected") connected = true; });
      const core = { config_version: 1, debug: false, client: "web-extension" };
      for (const k of ["chain", "bridge_host", "bridge_pubkey", "coins", "require_server_identity", "check_update_seconds", "resend_msg_seconds", "max_electrum_servers"]) {
        if (k in cfg.core) core[k] = cfg.core[k];
      }
      const password = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");
      const dir = client.dataDir(SPIKE_DIR);
      try {
        await withTimeout(client.start({ chain: SPIKE_DIR, password, config: core }), 150000, "start");
        const t0 = Date.now();
        while (!connected && Date.now() - t0 < 45000) await new Promise((r) => setTimeout(r, 500));
        return connected ? ok("handshake") : bad("started, no glue handshake within 45s");
      } finally {
        client.terminate();
        if (dir.startsWith("/opfs/")) await opfsRemove(dir).catch(() => {});
      }
    };
    if (!navigator.locks) return run();
    return navigator.locks.request("mbsx-engine", { ifAvailable: true }, (lock) => {
      if (!lock) return warn("not run: the engine tab is running; close it to run this check");
      return run();
    });
  },
  async "Core loads"() {
    const t0 = performance.now();
    const client = await withTimeout(MbsxClient.create({ onLog: () => {} }), 90000, "the core");
    try {
      const v = await client.version();
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      if (!client.opfs) return warn(`core ${v} in ${secs}s, but no OPFS: ${client.opfsError}`);
      return ok(`core ${v} in ${secs}s, OPFS available`);
    } finally {
      client.terminate();
    }
  },
  async "Proxy accepts this origin"() {
    const cfg = await (await fetch(ext.runtime.getURL("config.json"))).json();
    const glue = new URL(cfg.core.bridge_host);
    const url = `${cfg.proxy_url}/${glue.hostname}/${glue.port || 443}`;
    return withTimeout(new Promise((resolve) => {
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => { ws.close(1000); resolve(ok(`opened ${url}`)); };
      ws.onerror = () => {};
      ws.onclose = (e) => {
        if (e.code !== 1000) resolve(bad(`refused (close ${e.code}); the proxy needs --origin ${location.origin} or ${location.protocol}//*`));
      };
    }), 15000, "the proxy");
  },
  async "Timers while hidden"() {
    const started = performance.now();
    let last = started, worst = 0, n = 0;
    await new Promise((resolve) => {
      const t = setInterval(() => {
        const now = performance.now();
        worst = Math.max(worst, now - last);
        last = now;
        if (++n >= 20) { clearInterval(t); resolve(); }
      }, 250);
    });
    const hidden = document.visibilityState === "hidden" ? "while hidden" : "while visible (hide the tab to make this count)";
    return worst > 1500 ? warn(`worst gap ${Math.round(worst)} ms ${hidden}`) : ok(`worst gap ${Math.round(worst)} ms ${hidden}`);
  },
};

async function run() {
  $("checks").textContent = "";
  results.length = 0;
  results.push(navigator.userAgent, location.origin);
  for (const [name, fn] of Object.entries(checks)) {
    const set = row(name);
    try {
      const r = await fn();
      set(r.text, r.cls);
    } catch (e) {
      set(String(e && e.message ? e.message : e), "error");
    }
  }
  await report();
}

async function report() {
  try {
    const { report: url } = await (await fetch("./report.json")).json();
    if (url) await fetch(url, { method: "POST", body: results.join("\n") });
  } catch {}
}

$("run").addEventListener("click", () => { void run(); });
$("copy").addEventListener("click", () => { void navigator.clipboard.writeText(results.join("\n")); });


let held = null;
$("hold").addEventListener("click", async () => {
  if (held) { held.close(1000); return; }
  const cfg = await (await fetch(ext.runtime.getURL("config.json"))).json();
  const glue = new URL(cfg.core.bridge_host);
  const url = `${cfg.proxy_url}/${glue.hostname}/${glue.port || 443}`;
  const t0 = Date.now();
  const ws = new WebSocket(url);
  held = ws;
  $("hold").textContent = "Close";
  const tick = setInterval(() => {
    $("hold-state").textContent = `open for ${Math.round((Date.now() - t0) / 1000)}s · ${document.visibilityState}`;
  }, 1000);
  ws.onclose = (e) => {
    clearInterval(tick);
    held = null;
    $("hold").textContent = "Open and hold";
    $("hold-state").textContent = `closed after ${Math.round((Date.now() - t0) / 1000)}s (code ${e.code}${e.reason ? `, ${e.reason}` : ""})`;
  };
  ws.onerror = () => {};
});

void run();
