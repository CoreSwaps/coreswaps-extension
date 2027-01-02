// Assembles a loadable extension under dist/<browser>/ from src/, the core's
// browser build and the site's config.json. No bundler: every file is copied
// as it is, and the manifest is written per browser.
//
//   node scripts/build.mjs                  chrome and firefox
//   node scripts/build.mjs --browser chrome  one of them
//   --release        take core/build-release (core/build.sh release)
//   --core <dir>     take the core's mbsx.js and mbsx.wasm from this directory
//   --site <origin>  a site the content script may bridge (repeatable);
//                    the default is the development site on 127.0.0.1:5173
//   --report <url>   the spike page posts its results here (scripts/spike-run.mjs)
//   --release-key <file>  the site's release public key (JWK). With it the
//                    extension bridges only a page whose /release.json that
//                    key signed. Without it a site that is not on loopback is
//                    refused unless --unchecked says that is meant.
//
// Chrome: chrome://extensions, Developer mode, Load unpacked, dist/chrome.
// Firefox: about:debugging#/runtime/this-firefox, Load Temporary Add-on,
// dist/firefox/manifest.json. scripts/package.mjs writes the zip and the xpi.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const repo = path.resolve(root, "..");
const args = process.argv.slice(2);

const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const browsers = [];
const sites = [];
let coreDir = "";
let release = false;
let report = "";
let releaseKeyPath = "";
let unchecked = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--browser") browsers.push(args[++i]);
  else if (args[i] === "--site") sites.push(args[++i]);
  else if (args[i] === "--core") coreDir = path.resolve(args[++i]);
  else if (args[i] === "--report") report = args[++i];
  else if (args[i] === "--release") release = true;
  else if (args[i] === "--release-key") releaseKeyPath = path.resolve(args[++i]);
  else if (args[i] === "--unchecked") unchecked = true;
  else { console.error(`unknown argument ${args[i]}`); process.exit(2); }
}
let releaseKey = null;
if (releaseKeyPath) {
  const k = JSON.parse(fs.readFileSync(releaseKeyPath, "utf8"));
  if (k.kty !== "EC" || k.crv !== "P-256" || typeof k.x !== "string" || typeof k.y !== "string" || k.d) {
    console.error(`${releaseKeyPath} is not a P-256 public key in JWK form`);
    process.exit(2);
  }
  releaseKey = { kty: k.kty, crv: k.crv, x: k.x, y: k.y };
}
if (browsers.length === 0) browsers.push("chrome", "firefox");
for (const b of browsers) {
  if (!["chrome", "firefox"].includes(b)) { console.error(`unknown browser ${b}`); process.exit(2); }
}
if (sites.length === 0) sites.push("http://127.0.0.1:5173", "http://localhost:5173");
for (const s of sites) {
  if (!/^https?:\/\/[^/]+$/.test(s)) { console.error(`bad --site ${s}: want scheme://host[:port]`); process.exit(2); }
}
const loopback = (s) => /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(new URL(s).hostname);
const publicSites = sites.filter((s) => !loopback(s));
if (publicSites.length && !releaseKey && !unchecked) {
  console.error(`${publicSites.join(", ")}: a site off loopback needs --release-key (or --unchecked, to build an extension that bridges it without checking)`);
  process.exit(2);
}
function hostPatterns(site) {
  const url = new URL(site);
  const named = `${url.protocol}//${url.host}/*`;
  const anyPort = `${url.protocol}//${url.hostname}/*`;
  return named === anyPort ? [named] : [named, anyPort];
}
const sitePatterns = [...new Set(sites.flatMap(hostPatterns))];
const chromeKey = (() => {
  if (publicSites.length === 0) return null;
  const file = path.join(root, "chrome-key.json");
  if (!fs.existsSync(file)) {
    console.error(`${path.relative(process.cwd(), file)} is missing: a build for ${publicSites.join(", ")} needs the extension's fixed Chrome id (docs/publish.md)`);
    process.exit(2);
  }
  const k = JSON.parse(fs.readFileSync(file, "utf8"));
  const der = Buffer.from(String(k.key || ""), "base64");
  const id = [...createHash("sha256").update(der).digest().subarray(0, 16)]
    .map((b) => b.toString(16).padStart(2, "0")).join("")
    .replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
  if (der.length < 200 || id !== k.id) {
    console.error(`${path.relative(process.cwd(), file)}: the key does not give the id written next to it (${k.id}); it gives ${id}`);
    process.exit(2);
  }
  return { key: der.toString("base64"), id };
})();
const explicitCore = coreDir;
function coreFor(browser) {
  if (explicitCore) return explicitCore;
  if (browser === "chrome") return path.join(repo, "core", release ? "build-release" : "build");
  return path.join(repo, "core", release ? "build-asyncify-release" : "build-asyncify");
}

const siteConfig = JSON.parse(fs.readFileSync(path.join(repo, "web", "public", "config.json"), "utf8"));
let proxyUrl = String(siteConfig.proxy_url || "ws://127.0.0.1:9100");
if (publicSites.length) {
  const site = new URL(publicSites[0]);
  let onLoopback = false;
  try { onLoopback = loopback(proxyUrl); } catch { onLoopback = true; }
  if (onLoopback || !proxyUrl.startsWith("wss://")) {
    proxyUrl = `wss://${site.host}/tcp`;
  }
  if (!siteConfig.site || typeof siteConfig.site !== "object") siteConfig.site = {};
  if (!siteConfig.site.extension_url) siteConfig.site.extension_url = `https://get.${site.hostname}/`;
}
siteConfig.proxy_url = proxyUrl;
if (publicSites.length && siteConfig.core && siteConfig.core.chain === "mainnet") {
  let onLoopback = true;
  try { onLoopback = loopback(proxyUrl); } catch { onLoopback = true; }
  if (onLoopback || !String(proxyUrl).startsWith("wss://")) {
    console.error(`a mainnet package cannot ship proxy ${proxyUrl}`);
    process.exit(1);
  }
  const install = siteConfig.site && siteConfig.site.extension_url;
  if (typeof install !== "string" || !install.startsWith("https://")) {
    console.error("a mainnet package must name an https install page in site.extension_url");
    process.exit(1);
  }
}
const proxyOrigin = new URL(proxyUrl).origin;
let installOrigin = "";
try {
  const raw = siteConfig.site && siteConfig.site.extension_url;
  if (raw) {
    const u = new URL(raw);
    if (u.protocol === "https:") installOrigin = u.origin;
  }
} catch {}

function csp() {
  const connect = ["'self'", "wss:", "ws://127.0.0.1:*", "ws://localhost:*", proxyOrigin, ...sites.map((s) => new URL(s).origin)];
  if (installOrigin) connect.push(installOrigin);
  if (report) connect.push(new URL(report).origin);
  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self'",
    `connect-src ${connect.join(" ")}`,
    "img-src 'self' data:",
    "style-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

function manifest(browser) {
  const m = {
    manifest_version: 3,
    name: "CoreSwaps extension",
    version: pkg.version,
    description: "Runs the BasicSwap swap engine in the browser and keeps its keys out of the website's reach.",
    icons: {
      "16": "icons/icon-16.png",
      "32": "icons/icon-32.png",
      "48": "icons/icon-48.png",
      "128": "icons/icon-128.png",
    },
    action: {
      default_title: "CoreSwaps extension",
      default_icon: {
        "16": "icons/icon-16.png",
        "32": "icons/icon-32.png",
      },
    },
    background: browser === "chrome"
      ? { service_worker: "background.js" }
      : { scripts: ["sites.js", "release.js", "background.js"] },
    content_scripts: [
      {
        matches: sitePatterns,
        js: ["guard.js"],
        run_at: "document_start",
        world: "MAIN",
      },
      {
        matches: sitePatterns,
        js: ["content.js"],
        run_at: "document_start",
      },
    ],
    permissions: ["storage", "tabs", "unlimitedStorage", "scripting", "webNavigation", "alarms", ...(browser === "chrome" ? ["sidePanel", "power"] : [])],
    optional_permissions: ["notifications"],
    host_permissions: installOrigin ? [...sitePatterns, `${installOrigin}/*`] : sitePatterns,
    content_security_policy: { extension_pages: csp() },
  };
  if (browser === "chrome") {
    m.cross_origin_embedder_policy = { value: "require-corp" };
    m.cross_origin_opener_policy = { value: "same-origin" };
    if (chromeKey) m.key = chromeKey.key;
    m.side_panel = { default_path: "panel/panel.html" };
  }
  if (browser === "firefox") {
    m.browser_specific_settings = {
      gecko: {
        id: "engine@coreswaps.com",
        strict_min_version: "140.0",
        data_collection_permissions: { required: ["financialAndPaymentInfo"] },
      },
      gecko_android: { strict_min_version: "142.0" },
    };
    m.sidebar_action = {
      default_panel: "panel/panel.html",
      default_title: "CoreSwaps",
      default_icon: { "16": "icons/icon-16.png", "32": "icons/icon-32.png" },
    };
  }
  return m;
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const f = path.join(from, entry.name), t = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(f, t);
    else if (entry.name !== ".DS_Store") fs.copyFileSync(f, t);
  }
}

const qrLock = JSON.parse(fs.readFileSync(path.join(repo, "web", "package-lock.json"), "utf8"));
const qrVersion = qrLock.packages && qrLock.packages["node_modules/qrcode"] && qrLock.packages["node_modules/qrcode"].version;
if (!qrVersion) {
  console.error("web/package-lock.json does not pin qrcode");
  process.exit(1);
}
const qrExpected = `// qrcode ${qrVersion}, MIT. Bundled from web/node_modules/qrcode.`;
const qrFirst = fs.readFileSync(path.join(root, "src", "confirm", "qr.js"), "utf8").split("\n", 1)[0];
if (qrFirst !== qrExpected) {
  console.error(`confirm/qr.js must start with: ${qrExpected}`);
  process.exit(1);
}

for (const browser of browsers) {
  const out = path.join(root, "dist", browser);
  fs.rmSync(out, { recursive: true, force: true });
  copyDir(path.join(root, "src"), out);
  copyDir(path.join(repo, "web", "public", "coins"), path.join(out, "coins"));
  copyDir(path.join(repo, "web", "src", "fonts"), path.join(out, "lib", "fonts"));
  copyDir(path.join(repo, "core", "js"), path.join(out, "core", "js"));
  fs.mkdirSync(path.join(out, "core", "build"), { recursive: true });
  const core = coreFor(browser);
  for (const f of ["mbsx.js", "mbsx.wasm"]) {
    if (!fs.existsSync(path.join(core, f))) {
      const script = browser === "chrome" ? (release ? "release" : "") : (release ? "asyncify-release" : "asyncify");
      console.error(`no ${f} in ${core}; build the core first (core/build.sh ${script}) or pass --core <dir>`);
      process.exit(1);
    }
  }
  for (const f of ["mbsx.js", "mbsx.wasm", "mbsx.worker.js"]) {
    const from = path.join(core, f);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(out, "core", "build", f));
  }
  fs.writeFileSync(path.join(out, "config.json"), JSON.stringify(siteConfig, null, 2) + "\n");
  if (release && !report) {
    fs.rmSync(path.join(out, "spike"), { recursive: true, force: true });
    const page = path.join(out, "engine", "engine.html");
    const html = fs.readFileSync(page, "utf8");
    const without = html.replace(/<footer class="[^"]*"[^>]*>\s*<a href="\.\.\/spike\/spike\.html">[^<]*<\/a>\s*<\/footer>\n?/, "");
    if (without === html) { console.error("engine.html: the link to the browser checks was not found, so it was not removed"); process.exit(1); }
    fs.writeFileSync(page, without);
  } else {
    fs.writeFileSync(path.join(out, "spike", "report.json"), JSON.stringify({ report }) + "\n");
  }
  const siteOrigins = sites.map((s) => new URL(s).origin);
  fs.writeFileSync(path.join(out, "sites.js"), `globalThis.MBSX_SITES = ${JSON.stringify(siteOrigins)};\n`);
  fs.writeFileSync(path.join(out, "release.js"), `globalThis.MBSX_RELEASE_KEY = ${JSON.stringify(releaseKey)};\n`);
  fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest(browser), null, 2) + "\n");
  const size = fs.statSync(path.join(out, "core", "build", "mbsx.wasm")).size;
  console.log(`${browser}: ${path.relative(process.cwd(), out)} (wasm ${(size / 1e6).toFixed(1)} MB, sites ${sitePatterns.join(" ")}, ${releaseKey ? "release key pinned" : "no release key: pages bridged unchecked"}${browser === "chrome" ? (chromeKey ? `, id ${chromeKey.id}` : ", id from the folder") : ""})`);
}
