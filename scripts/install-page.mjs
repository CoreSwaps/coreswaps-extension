// Assembles the extension's install page into one directory to serve.
//
//   node scripts/install-page.mjs --out <dir> --site https://swap.example
//        [--chrome <zip>] [--firefox <xpi>]
//
// The packages default to packages/coreswaps-extension-{chrome.zip,firefox.xpi}.
// Serve the directory from its own host, not under the site's origin: the
// content script runs on every page of the site and would hold this one
// against the release manifest.

import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, sign as signBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

const args = process.argv.slice(2);
let out = "", site = "";
let chrome = path.join(root, "packages", "coreswaps-extension-chrome.zip");
let firefox = path.join(root, "packages", "coreswaps-extension-firefox.xpi");
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--out") out = path.resolve(args[++i] || "");
  else if (a === "--site") site = args[++i] || "";
  else if (a === "--chrome") chrome = path.resolve(args[++i] || "");
  else if (a === "--firefox") firefox = path.resolve(args[++i] || "");
  else { console.error(`unknown argument ${a}`); process.exit(2); }
}
if (!out || !site) {
  console.error("usage: node scripts/install-page.mjs --out <dir> --site <origin> [--chrome <zip>] [--firefox <xpi>]");
  process.exit(2);
}
if (!/^https:\/\/[^/]+\/?$/.test(site)) { console.error(`--site must be an https origin, not ${site}`); process.exit(2); }
for (const f of [chrome, firefox]) {
  if (!fs.existsSync(f)) { console.error(`no package at ${f}; build it with scripts/package.mjs`); process.exit(1); }
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const f of ["style.css", "install.js", "theme.js", "robots.txt"]) {
  fs.copyFileSync(path.join(root, "install-page", f), path.join(out, f));
}
{
  const html = fs.readFileSync(path.join(root, "install-page", "index.html"), "utf8");
  const withSite = html.replace('data-site=""', `data-site="${new URL(site).origin}"`);
  if (withSite === html) { console.error("install-page/index.html: no data-site attribute to fill in"); process.exit(1); }
  // The header and footer use site-relative links ("/", "/#/faq"), as on the site itself.
  // This page is served from its own host, so point them at the site's origin.
  const linked = withSite.replace(/href="\/(?!\/)/g, `href="${new URL(site).origin}/`);
  fs.writeFileSync(path.join(out, "index.html"), linked);
}
fs.copyFileSync(path.join(root, "src", "icons", "icon.svg"), path.join(out, "logo.svg"));
// The site header's wordmark, dark and light, under the names the page uses.
for (const [from, to] of [["wordmark-ice.svg", "wordmark.svg"], ["wordmark-paper.svg", "wordmark-ink.svg"]]) {
  fs.copyFileSync(path.resolve(root, "..", "web", "public", from), path.join(out, to));
}
fs.mkdirSync(path.join(out, "fonts"), { recursive: true });
for (const f of fs.readdirSync(path.resolve(root, "..", "web", "src", "fonts"))) {
  if (f !== ".DS_Store") fs.copyFileSync(path.resolve(root, "..", "web", "src", "fonts", f), path.join(out, "fonts", f));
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
function zipEntry(file, entry) {
  try {
    const bytes = execFileSync("unzip", ["-p", file, entry], { maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    if (bytes && bytes.length) return bytes;
  } catch {}
  return null;
}
function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
// Chrome rewrites manifest.json on install: sorted keys, 3-space indent, short
// arrays on one line, plus the store public key and update_url. The engine
// hashes that file, not the zip that was uploaded.
function chromeJson(value, indent) {
  const pad = " ".repeat(indent);
  const padIn = " ".repeat(indent + 3);
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    const simple = value.every((item) => item === null || ["string", "number", "boolean"].includes(typeof item));
    const parts = value.map((item) => chromeJson(item, simple ? 0 : indent));
    return "[ " + parts.join(", ") + " ]";
  }
  const lines = Object.keys(value).sort().map((key) => `${padIn}${JSON.stringify(key)}: ${chromeJson(value[key], indent + 3)}`);
  return `{\n${lines.join(",\n")}\n${pad}}`;
}
function chromeInstalledManifest(bytes, storeKey) {
  const manifest = JSON.parse(bytes.toString("utf8"));
  manifest.key = storeKey;
  manifest.update_url = "https://clients2.google.com/service/update2/crx";
  return Buffer.from(chromeJson(manifest, 0) + "\n");
}
// Mozilla's signed xpi drops the trailing newline on manifest.json.
function firefoxSignedManifest(bytes) {
  return bytes.length && bytes[bytes.length - 1] === 0x0a ? bytes.subarray(0, -1) : bytes;
}
function fileHashes(file) {
  const hashes = {};
  for (const name of PACKAGE_FILES) {
    const bytes = zipEntry(file, name) || zipEntry(file, `coreswaps/${name}`);
    if (!bytes) {
      console.error(`${path.basename(file)}: missing ${name}`);
      process.exit(1);
    }
    hashes[name] = sha256(bytes);
  }
  return hashes;
}

function manifestFacts(file) {
  let m;
  for (const entry of ["manifest.json", "coreswaps/manifest.json"]) {
    try { m = JSON.parse(execFileSync("unzip", ["-p", file, entry], { encoding: "utf8" })); break; } catch { m = null; }
  }
  if (!m) return {};
  const facts = {};
  if (typeof m.version === "string") facts.version = m.version;
  const gecko = m.browser_specific_settings && m.browser_specific_settings.gecko;
  if (gecko && typeof gecko.id === "string") facts.gecko = gecko.id;
  if (typeof m.key === "string") {
    facts.id = [...createHash("sha256").update(Buffer.from(m.key, "base64")).digest().subarray(0, 16)]
      .map((b) => b.toString(16).padStart(2, "0")).join("")
      .replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
  }
  return facts;
}

function chromeKeyFile() {
  const file = path.join(root, "chrome-key.json");
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; }
}
function chromeStoreId() {
  const id = String(chromeKeyFile().store_id || "");
  if (!/^[a-p]{32}$/.test(id)) {
    console.error("extension/chrome-key.json: store_id must be the Chrome Web Store extension id");
    process.exit(1);
  }
  return id;
}
function chromeStoreKey() {
  const key = String(chromeKeyFile().store_key || "");
  if (!key.startsWith("MIIBIjAN")) {
    console.error("extension/chrome-key.json: store_key must be the store extension's public key");
    process.exit(1);
  }
  return key;
}
const storeId = chromeStoreId();
const storeZip = path.join(root, "packages", "coreswaps-extension-chrome-store.zip");
if (!fs.existsSync(storeZip)) {
  console.error(`no package at ${storeZip}; the install page signs the store copy as well as the download`);
  process.exit(1);
}
{
  const page = fs.readFileSync(path.join(out, "index.html"), "utf8");
  if (!page.includes(storeId)) {
    console.error(`install-page/index.html does not link the Chrome Web Store id ${storeId}`);
    process.exit(1);
  }
}

const sums = { site };
for (const [name, file] of [["coreswaps-extension-chrome.zip", chrome], ["coreswaps-extension-firefox.xpi", firefox]]) {
  const bytes = fs.readFileSync(file);
  fs.writeFileSync(path.join(out, name), bytes);
  const files = fileHashes(file);
  sums[name] = { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, manifest_sha256: files["manifest.json"], files, ...manifestFacts(file) };
  console.log(`${name}  ${sums[name].sha256}  ${(bytes.length / 1e6).toFixed(1)} MB  ${sums[name].version || "no version"}${sums[name].id ? `  id ${sums[name].id}` : ""}`);
}
fs.writeFileSync(path.join(out, "sums.json"), JSON.stringify(sums, null, 2) + "\n");
const keyPath = process.env.MBSX_RELEASE_KEY || "";
if (!keyPath) {
  console.log("packages.json not written: MBSX_RELEASE_KEY is not set, so the engine tab cannot check these hashes");
} else {
  const pem = fs.readFileSync(keyPath.replace(/^~(?=\/|$)/, os.homedir()), "utf8");
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    console.error("MBSX_RELEASE_KEY is not a P-256 key");
    process.exit(2);
  }
  const pack = (name) => {
    const row = sums[name];
    return {
      file: name,
      sha256: row.sha256,
      version: row.version || "",
      manifest_sha256: row.manifest_sha256 || "",
      files: row.files,
      id: row.id || row.gecko || "",
    };
  };
  const chromePack = pack("coreswaps-extension-chrome.zip");
  const storeFiles = fileHashes(storeZip);
  const storeManifest = zipEntry(storeZip, "manifest.json");
  if (storeManifest) storeFiles["manifest.json"] = sha256(chromeInstalledManifest(storeManifest, chromeStoreKey()));
  const storeFacts = manifestFacts(storeZip);
  if (storeFacts.id) {
    console.error("the Chrome Web Store zip still has a key field");
    process.exit(1);
  }
  if (!storeFacts.version || storeFacts.version !== chromePack.version) {
    console.error(`the store zip is ${storeFacts.version || "unversioned"}; the download is ${chromePack.version || "unversioned"}`);
    process.exit(1);
  }
  const storeBytes = fs.readFileSync(storeZip);
  chromePack.store = {
    file: "coreswaps-extension-chrome-store.zip",
    sha256: createHash("sha256").update(storeBytes).digest("hex"),
    version: storeFacts.version,
    manifest_sha256: storeFiles["manifest.json"],
    files: storeFiles,
    id: storeId,
  };
  console.log(`coreswaps-extension-chrome-store.zip  ${chromePack.store.sha256}  id ${storeId}`);
  const firefoxPack = pack("coreswaps-extension-firefox.xpi");
  const firefoxManifest = zipEntry(firefox, "manifest.json");
  if (firefoxManifest) {
    firefoxPack.files = { ...firefoxPack.files, "manifest.json": sha256(firefoxSignedManifest(firefoxManifest)) };
    firefoxPack.manifest_sha256 = firefoxPack.files["manifest.json"];
  }
  const payload = JSON.stringify({
    format: "mbsx-packages",
    chrome: chromePack,
    firefox: firefoxPack,
  });
  const signature = signBytes("sha256", Buffer.from(payload), { key, dsaEncoding: "ieee-p1363" }).toString("base64");
  fs.writeFileSync(path.join(out, "packages.json"), JSON.stringify({ payload, signature }) + "\n");
  console.log("packages.json signed");
}
console.log(`install page written to ${out}`);
