const MAGIC = new TextEncoder().encode("BSXSWAPBK");
const VERSION = 2;
const ITERATIONS = 600_000;
const MAX_ITERATIONS = 2_000_000;
export const MIN_PASSPHRASE = 12;

async function deriveKey(passphrase, salt, iterations) {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}

function u32(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export async function encryptBackup(meta, db, passphrase) {
  if (passphrase.length < MIN_PASSPHRASE) throw new Error(`The passphrase needs at least ${MIN_PASSPHRASE} characters`);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, ITERATIONS);
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  const plain = concat(u32(metaBytes.length), metaBytes, db);
  const header = concat(MAGIC, new Uint8Array([VERSION]), u32(ITERATIONS), salt, iv);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: header }, key, plain));
  return concat(header, cipher);
}

export async function decryptBackup(file, passphrase) {
  const head = MAGIC.length + 1 + 4 + 16 + 12;
  if (file.length < head + 16 || !MAGIC.every((b, i) => file[i] === b)) {
    throw new Error("This is not a CoreSwaps backup file");
  }
  let o = MAGIC.length;
  const version = file[o++];
  if (version !== 1 && version !== VERSION) throw new Error(`Unsupported backup version ${version}`);
  const iterations = new DataView(file.buffer, file.byteOffset + o, 4).getUint32(0); o += 4;
  if (iterations < 10_000 || iterations > MAX_ITERATIONS) throw new Error("Corrupt backup header");
  const salt = file.slice(o, o + 16); o += 16;
  const iv = file.slice(o, o + 12); o += 12;
  const key = await deriveKey(passphrase, salt, iterations);
  const params = { name: "AES-GCM", iv };
  if (version >= 2) params.additionalData = file.slice(0, head);
  let plain;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt(params, key, file.slice(o)));
  } catch {
    throw new Error("Wrong passphrase, or the file is damaged");
  }
  const metaLen = new DataView(plain.buffer, plain.byteOffset, 4).getUint32(0);
  if (4 + metaLen > plain.length) throw new Error("Corrupt backup");
  let meta;
  try {
    meta = JSON.parse(new TextDecoder().decode(plain.slice(4, 4 + metaLen)));
  } catch {
    throw new Error("Corrupt backup");
  }
  if (!meta || meta.format !== "bsx-swap-backup" || typeof meta.wallet_secret !== "string") throw new Error("Corrupt backup");
  return { meta, db: plain.slice(4 + metaLen) };
}

export function downloadBytes(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
