onmessage = () => {
  try {
    const mem = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
    const inner = new Worker("./threads-inner.js");
    inner.onmessage = () => postMessage({ ok: new Int32Array(mem.buffer)[0] === 7 });
    inner.onerror = (e) => postMessage({ error: `nested worker: ${e.message}` });
    inner.postMessage(mem);
  } catch (e) {
    postMessage({ error: String(e && e.message || e) });
  }
};
