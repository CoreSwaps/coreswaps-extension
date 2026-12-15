// Builds the extension and writes the installable files to packages/.
//
//   node scripts/package.mjs
//   node scripts/package.mjs --browser firefox
//   node scripts/package.mjs --site https://swap.example --release-key release-key.json
//   node scripts/package.mjs --debug          unpacked cores, not the release ones
//
// Chrome is packed from core/build-release, Firefox from
// core/build-asyncify-release. Build those first (core/build.sh).
// --core, --site and --release-key are passed through to scripts/build.mjs.
// A package for a public site wants --release-key.

import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const repo = path.resolve(root, "..");
const packages = path.join(root, "packages");

const args = process.argv.slice(2);
const browsers = [];
const forward = [];
let release = true;
let coreDir = "";

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--help" || a === "-h") {
    console.log("node scripts/package.mjs [--browser chrome|firefox] [--site <origin>] [--release-key <jwk>|--unchecked] [--core <dir>] [--debug]");
    process.exit(0);
  } else if (a === "--debug") {
    release = false;
  } else if (a === "--browser") {
    const b = args[++i];
    if (!["chrome", "firefox"].includes(b)) {
      console.error(`unknown browser ${b}`);
      process.exit(2);
    }
    browsers.push(b);
    forward.push("--browser", b);
  } else if (a === "--core") {
    coreDir = path.resolve(args[++i] || "");
    forward.push("--core", coreDir);
  } else if (a === "--site" || a === "--report" || a === "--release-key") {
    forward.push(a, args[++i]);
  } else if (a === "--unchecked") {
    forward.push(a);
  } else {
    console.error(`unknown argument ${a}`);
    process.exit(2);
  }
}

const which = browsers.length ? browsers : ["chrome", "firefox"];
if (release) forward.push("--release");

function coreFor(browser) {
  if (coreDir) return coreDir;
  if (browser === "chrome") return path.join(repo, "core", release ? "build-release" : "build");
  return path.join(repo, "core", release ? "build-asyncify-release" : "build-asyncify");
}

function coreScript(browser) {
  if (browser === "chrome") return release ? "release" : "";
  return release ? "asyncify-release" : "asyncify";
}

for (const browser of which) {
  const dir = coreFor(browser);
  if (!fs.existsSync(path.join(dir, "mbsx.wasm"))) {
    const script = coreScript(browser);
    console.error(`no core at ${dir}`);
    console.error(`build it first: ./core/build.sh ${script}`.replace(/ +$/, ""));
    process.exit(1);
  }
}

function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { stdio: "inherit", ...opts });
  if (r.error) {
    console.error(`${cmd}: ${r.error.message}`);
    process.exit(1);
  }
  if (r.status !== 0) process.exit(r.status ?? 1);
  return r;
}

run(process.execPath, [path.join(here, "build.mjs"), ...forward], { cwd: root });

fs.mkdirSync(packages, { recursive: true });

const CHROME_FOLDER = "coreswaps";

function zipDir(dir, dest, folder) {
  fs.rmSync(dest, { force: true });
  if (!folder) {
    run("zip", ["-r", "-X", "-q", dest, ".", "-x", "*.DS_Store", "-x", "*/.DS_Store"], { cwd: dir });
  } else {
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), "mbsx-zip-"));
    fs.cpSync(dir, path.join(stage, folder), { recursive: true, filter: (src) => !src.endsWith(".DS_Store") });
    run("zip", ["-r", "-X", "-q", dest, folder, "-x", "*.DS_Store", "-x", "*/.DS_Store"], { cwd: stage });
    fs.rmSync(stage, { recursive: true, force: true });
  }
  const size = fs.statSync(dest).size;
  console.log(`${path.relative(root, dest)} (${(size / 1e6).toFixed(1)} MB)`);
}

const names = {
  chrome: "coreswaps-extension-chrome.zip",
  firefox: "coreswaps-extension-firefox.xpi",
};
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
function zipEntry(file, entry) {
  try {
    const bytes = execFileSync("unzip", ["-p", file, entry], { maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    if (bytes && bytes.length) return bytes;
  } catch { return null; }
  return null;
}
function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
function refuseSameVersion(existing, dir) {
  if (!fs.existsSync(existing)) return;
  const previous = zipEntry(existing, "manifest.json") || zipEntry(existing, "coreswaps/manifest.json");
  if (!previous) return;
  let oldVersion = "";
  try { oldVersion = JSON.parse(previous.toString("utf8")).version || ""; } catch { return; }
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  if (!oldVersion || manifest.version !== oldVersion) return;
  const changed = [];
  for (const name of PACKAGE_FILES) {
    const now = fs.readFileSync(path.join(dir, name));
    const then = zipEntry(existing, name) || zipEntry(existing, `coreswaps/${name}`);
    if (!then || sha256(then) !== sha256(now)) changed.push(name);
  }
  if (!changed.length) return;
  console.error(`${path.basename(existing)} is already version ${oldVersion} with different files: ${changed.join(", ")}`);
  console.error("Raise the version. A second build must not replace a package of the same version.");
  process.exit(1);
}
function chromeStoreZip(dir, dest) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "mbsx-store-"));
  fs.cpSync(dir, stage, { recursive: true, filter: (src) => !src.endsWith(".DS_Store") });
  const manifestPath = path.join(stage, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  delete manifest.key;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  zipDir(stage, dest, "");
  fs.rmSync(stage, { recursive: true, force: true });
}

for (const browser of which) {
  const dir = path.join(root, "dist", browser);
  const dest = path.join(packages, names[browser]);
  refuseSameVersion(dest, dir);
  zipDir(dir, dest, browser === "chrome" ? CHROME_FOLDER : "");
  if (browser === "chrome") chromeStoreZip(dir, path.join(packages, "coreswaps-extension-chrome-store.zip"));
}

const siteFile = path.join(root, "dist", which[0], "sites.js");
const siteLine = fs.existsSync(siteFile) ? fs.readFileSync(siteFile, "utf8").trim() : "";
const note = [
  "Built by extension/scripts/package.mjs.",
  "How to build: the repo README. Store upload: extension/docs/publish.md.",
  siteLine,
  "",
  "coreswaps-extension-chrome-store.zip",
  "  Chrome Web Store upload. manifest.json is at the root and the key field is removed.",
  "  The store id is lefnkaljclokfbddhdbfogkddmiopldh. It does not share a wallet with the zip below.",
  "",
  "coreswaps-extension-chrome.zip",
  "  Unzip it. It creates a coreswaps folder. Chrome: chrome://extensions, Developer mode,",
  "  Load unpacked, and choose that folder. Brave: brave://extensions, the same steps.",
  "  This copy keeps the key, so its id stays hlmgkefacphmmnhmpbhggnaedjadoelo.",
  "",
  "coreswaps-extension-firefox.xpi",
  "  Firefox: about:debugging#/runtime/this-firefox, Load Temporary Add-on, and choose this file.",
  "  Unsigned, so it does not stay installed after Firefox quits.",
  "",
];
fs.writeFileSync(path.join(packages, "README.txt"), note.join("\n"));
