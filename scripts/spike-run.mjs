// Runs the spike page headless in one browser and prints its table.
//
//   node scripts/spike-run.mjs chrome    needs a Chromium that still takes
//                                        --load-extension: Chrome for Testing
//                                        or Chromium, not branded Chrome since
//                                        137. CHROME=<binary> names it.
//   node scripts/spike-run.mjs firefox   FIREFOX=<binary> names the build;
//                                        runs through web-ext (npx).
//
// Other arguments go to build.mjs (--core, --release).

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const [browser, ...rest] = process.argv.slice(2);
if (!["chrome", "firefox"].includes(browser)) {
  console.error("usage: spike-run.mjs chrome|firefox [build arguments]");
  process.exit(2);
}

const PORT = 9101;
const REPORT = `http://127.0.0.1:${PORT}/spike`;
const dist = path.join(root, "dist", browser);
execFileSync(process.execPath, [path.join(here, "build.mjs"), "--browser", browser, "--report", REPORT, ...rest], { stdio: "inherit" });

const got = new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      res.writeHead(200, { "Access-Control-Allow-Origin": "*" });
      res.end();
      if (req.method === "POST") { server.close(); resolve(body); }
    });
  });
  server.listen(PORT, "127.0.0.1");
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let child;
const profile = fs.mkdtempSync(path.join(root, "dist", `spike-${browser}-`));
if (browser === "chrome") {
  const bin = process.env.CHROME
    || "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  if (!fs.existsSync(bin)) { console.error(`no Chrome at ${bin}; set CHROME=<binary>`); process.exit(1); }
  const hex = createHash("sha256").update(dist).digest("hex").slice(0, 32);
  const id = [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
  child = spawn(bin, [
    "--headless=new", `--user-data-dir=${profile}`, `--load-extension=${dist}`,
    "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "about:blank",
  ], { stdio: "ignore" });
  void openInChrome(profile, `chrome-extension://${id}/spike/spike.html`);
} else {
  const bin = process.env.FIREFOX || "/Applications/Firefox.app/Contents/MacOS/firefox";
  if (!fs.existsSync(bin)) { console.error(`no Firefox at ${bin}; set FIREFOX=<binary>`); process.exit(1); }
  child = spawn("npx", [
    "--yes", "web-ext", "run", "--source-dir", dist, "--firefox", bin, "--arg=-headless", "--no-input",
    "--no-reload", "--profile-create-if-missing", "--firefox-profile", profile, "--keep-profile-changes",
  ], { stdio: ["ignore", "ignore", "inherit"] });
}

async function openInChrome(profileDir, url) {
  const portFile = path.join(profileDir, "DevToolsActivePort");
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(200);
  const port = fs.readFileSync(portFile, "utf8").split("\n")[0].trim();
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 20; attempt++) {
    const target = await (await fetch(`${base}/json/new?${url}`, { method: "PUT" })).json();
    await sleep(2000);
    const href = await evaluate(target.webSocketDebuggerUrl, "location.href");
    if (href === url) return;
    await fetch(`${base}/json/close/${target.id}`);
    await sleep(1000);
  }
  console.error("the extension page did not open");
  finish(1);
}

function evaluate(wsUrl, expression) {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id === 1) { ws.close(); resolve(m.result && m.result.result ? m.result.result.value : undefined); }
    };
    ws.onerror = () => resolve(undefined);
  });
}

child.on("exit", (code) => { console.error(`the browser exited (${code})`); finish(1); });
const timer = setTimeout(() => { console.error("no results within 5 minutes"); finish(1); }, 300_000);
got.then((text) => { console.log(text); finish(0); });

function finish(code) {
  clearTimeout(timer);
  if (child && !child.killed) child.kill("SIGTERM");
  setTimeout(() => {
    fs.rmSync(profile, { recursive: true, force: true });
    process.exit(code);
  }, 1500);
}
