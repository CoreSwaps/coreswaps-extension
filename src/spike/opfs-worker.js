onmessage = async () => {
  try {
    let dir = await navigator.storage.getDirectory();
    dir = await dir.getDirectoryHandle("spike-check");
    const fh = await dir.getFileHandle("probe");
    const h = await fh.createSyncAccessHandle();
    const bytes = new TextEncoder().encode("spike");
    h.truncate(0);
    h.write(bytes, { at: 0 });
    h.flush();
    const back = new Uint8Array(5);
    h.read(back, { at: 0 });
    h.close();
    postMessage({ ok: new TextDecoder().decode(back) === "spike" });
  } catch (e) {
    postMessage({ error: String(e && e.message || e) });
  }
};
