import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, "..", "src");

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : p.endsWith(".js") ? [p] : [];
  });
}

let failed = false;
for (const f of files(src)) {
  try {
    execFileSync(process.execPath, ["--check", f], { stdio: "pipe" });
  } catch (e) {
    failed = true;
    console.error(String(e.stderr || e.message));
  }
}

const protocol = await import(path.join(src, "lib", "protocol.js"));
const literal = (text, name) => {
  const m = text.match(new RegExp(`const ${name} = "([^"]+)"`));
  return m ? m[1] : null;
};
for (const [file, names] of [["background.js", ["PORT_PAGE", "PORT_ENGINE"]], ["content.js", ["TAG", "PORT_PAGE"]]]) {
  const text = fs.readFileSync(path.join(src, file), "utf8");
  for (const n of names) {
    if (literal(text, n) !== protocol[n]) {
      failed = true;
      console.error(`${file}: ${n} is ${literal(text, n)}, protocol.js says ${protocol[n]}`);
    }
  }
}
const content = fs.readFileSync(path.join(src, "content.js"), "utf8");
if (!content.includes(`const EXTENSION_PROTOCOL = ${protocol.EXTENSION_PROTOCOL};`)) {
  failed = true;
  console.error(`content.js: EXTENSION_PROTOCOL differs from protocol.js (${protocol.EXTENSION_PROTOCOL})`);
}

const work = await import(path.join(src, "lib", "work.js"));
const status = fs.readFileSync(path.resolve(here, "..", "..", "web", "src", "lib", "status.ts"), "utf8");
const doneSrc = /export const DONE_STATES = new Set\(\[([\s\S]*?)\]\);/.exec(status);
const done = new Set(doneSrc ? [...doneSrc[1].matchAll(/"(\w+)"/g)].map((m) => m[1]) : []);
if (done.size === 0 || done.size !== work.ENDED.size || [...done].some((s) => !work.ENDED.has(s))) {
  failed = true;
  console.error("lib/work.js: ENDED differs from DONE_STATES in web/src/lib/status.ts");
}
const now = Date.parse("2026-11-26T10:47:00Z");
const request = (over) => ({ id: "r1", state: "ACCEPT_SENT", expire_at: "2026-11-26T10:52:04", ...over });
const cases = [
  ["nothing", [], [], { open: 0, accepted: 0 }],
  ["offers only", [], [request({ state: "OFFER_RECEIVED" })], { open: 0, accepted: 0 }],
  ["accepted, no swap yet", [], [request()], { open: 0, accepted: 1 }],
  ["accepted, unix seconds", [], [request({ expire_at: Math.floor(now / 1000) + 300 })], { open: 0, accepted: 1 }],
  ["accepted, time up", [], [request({ expire_at: "2026-11-26T10:46:59" })], { open: 0, accepted: 0 }],
  ["accepted, no time given", [], [request({ expire_at: "" })], { open: 0, accepted: 0 }],
  ["signed, waiting for the other side", [{ state: "AWAITING_LOCK_SIGS", request_id: "r1" }], [request()], { open: 1, accepted: 0 }],
  ["timed out", [{ state: "TIMEDOUT", request_id: "r1" }], [request()], { open: 0, accepted: 0 }],
  ["completed long ago, request still says accepted", [{ state: "COMPLETED", request_id: "r1" }], [request({ expire_at: "2027-01-01T00:00:00" })], { open: 0, accepted: 0 }],
  ["a state this list does not know", [{ state: "SOME_NEW_STATE", request_id: "r2" }], [], { open: 1, accepted: 0 }],
  ["no lists", undefined, null, { open: 0, accepted: 0 }],
];
for (const [name, swaps, requests, want] of cases) {
  const got = work.workUnderWay(swaps, requests, now);
  if (got.open !== want.open || got.accepted !== want.accepted) {
    failed = true;
    console.error(`lib/work.js, ${name}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  }
}

const busyCases = [
  ["search only", [], [], [], "search"],
  ["deposit waiting for payment", [{ state: "WAITING" }], [], [], "swap"],
  ["deposit paid, no offer came", [{ state: "NO_OFFER" }], [], [], "swap"],
  ["deposits at rest", [{ state: "SWEPT" }, { state: "spent" }, { state: "EXPIRED" }, { state: "CANCELLED" }], [], [], "search"],
  ["swap running", [], [], [{ state: "AWAITING_LOCK_SIGS" }], "swap"],
  ["swaps ended", [], [], [{ state: "COMPLETED" }, { state: "FAILED_REFUNDED" }], "search"],
  ["request open", [], [{ state: "OFFER_RECEIVED", expire_at: "2026-11-26T10:52:04" }], [], "swap"],
  ["request open, no time given", [], [{ state: "OFFER_RECEIVED" }], [], "swap"],
  ["request past its time", [], [{ state: "OFFER_RECEIVED", expire_at: "2026-11-26T10:46:59" }], [], "search"],
  ["request ended", [], [{ state: "EXPIRED" }, { state: "REVOKED" }, { state: "ERROR" }], [], "search"],
  ["a state this list does not know", [{ state: "SOME_NEW_STATE" }], [], [], "swap"],
  ["a deposit with no state", [{}], [], [], "swap"],
];
for (const [name, deposits, requests, swaps, want] of busyCases) {
  const got = work.busyWith(deposits, requests, swaps, now);
  if (got !== want) {
    failed = true;
    console.error(`lib/work.js busyWith, ${name}: ${got}, expected ${want}`);
  }
}
const listedCases = [
  ["payment listed", { received: "0.5", payments: [{ amount: "0.5" }] }, true],
  ["received, coins gone", { received: "0.5", unconfirmed: "0", payments: [] }, false],
  ["nothing listed yet, one unconfirmed", { received: "0", unconfirmed: "0.2", payments: [] }, true],
  ["no payment list, received", { received: "0.5" }, true],
  ["no payment list, nothing", { received: "0", unconfirmed: "0" }, false],
  ["no deposit", null, false],
];
for (const [name, d, want] of listedCases) {
  const got = work.coinsListed(d);
  if (got !== want) {
    failed = true;
    console.error(`lib/work.js coinsListed, ${name}: ${got}, expected ${want}`);
  }
}
const atRest = /const DEPOSIT_AT_REST = new Set\(\[([^\]]*)\]\);\nconst REQUEST_AT_REST = new Set\(\[([^\]]*)\]\);/;
const restHere = atRest.exec(fs.readFileSync(path.join(src, "lib", "work.js"), "utf8"));
const restThere = atRest.exec(status);
if (!restHere || !restThere || restHere[1] !== restThere[1] || restHere[2] !== restThere[2]) {
  failed = true;
  console.error("lib/work.js: the at-rest states differ from web/src/lib/status.ts");
}

const ref = await import(path.join(src, "lib", "referrer.js"));
const refCases = [
  ["a name", "orangefren", "orangefren"],
  ["sent lower case", " OrangeFren ", "orangefren"],
  ["dots, dashes and underscores", "some.site_1-a", "some.site_1-a"],
  ["64 bytes", "a".repeat(64), "a".repeat(64)],
  ["65 bytes", "a".repeat(65), ""],
  ["a space inside", "orange fren", ""],
  ["markup", "<b>x", ""],
  ["outside ASCII", "örange", ""],
  ["empty", "", ""],
  ["not text", 7, ""],
  ["missing", undefined, ""],
];
for (const [name, raw, want] of refCases) {
  const got = ref.referrerName(raw);
  if (got !== want) {
    failed = true;
    console.error(`lib/referrer.js, ${name}: "${got}", expected "${want}"`);
  }
}
const validName = /const VALID = (\/.+\/);/;
const nameHere = validName.exec(fs.readFileSync(path.join(src, "lib", "referrer.js"), "utf8"));
const nameThere = validName.exec(fs.readFileSync(path.resolve(here, "..", "..", "web", "src", "lib", "referrer.ts"), "utf8"));
if (!nameHere || !nameThere || nameHere[1] !== nameThere[1]) {
  failed = true;
  console.error("lib/referrer.js: the name rule differs from web/src/lib/referrer.ts");
}

if (failed) process.exit(1);
console.log("extension: scripts parse, protocol literals match, swap work is counted");
