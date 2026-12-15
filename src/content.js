(() => {
  if (globalThis.__mbsxBridge) return;
  globalThis.__mbsxBridge = true;
  const root = document.documentElement;
  if (root && root.dataset.mbsxHooked === "1") return;
  if (document.readyState !== "loading") {
    if (root) root.dataset.mbsxExtension = "late";
    return;
  }
  const ext = globalThis.browser ?? globalThis.chrome;
  const mark = () => {
    if (document.documentElement) document.documentElement.dataset.mbsxExtension = "1";
  };
  mark();
  document.addEventListener("DOMContentLoaded", mark);
  const TAG = "mbsxEngine";
  const PORT_PAGE = "mbsx-page";
  const EXTENSION_PROTOCOL = 2;
  const version = ext.runtime.getManifest().version;
  const HELLO = { hello: { version, protocol: EXTENSION_PROTOCOL } };
  let verified = null;

  const announce = () => {
    if (verified !== true) return;
    window.postMessage({ [TAG]: 1, from: "engine", ...HELLO }, location.origin);
  };
  let channel = null;
  const asked = new Map();
  const send = (to, m) => {
    const msg = { [TAG]: 1, from: "engine", ...m };
    if (to) to.postMessage(msg);
    else window.postMessage(msg, location.origin);
  };
  const toPage = (m) => {
    if (typeof m.id === "number") {
      const to = asked.get(m.id);
      asked.delete(m.id);
      send(to === undefined ? channel : to, m);
      return;
    }
    send(channel, m);
  };

  let port = null;
  let reconnects = 0;
  function connect() {
    if (port) return port;
    port = ext.runtime.connect({ name: PORT_PAGE });
    port.onMessage.addListener((m) => {
      if (m && m.verified !== undefined) { answered(m.verified === true); return; }
      toPage(m);
    });
    let held = true;
    try { held = window.opener != null; } catch { held = true; }
    try { port.postMessage({ openerHeld: held }); } catch {}
    port.onDisconnect.addListener(() => {
      port = null;
      asked.clear();
      const was = verified;
      if (was === true) toPage({ gone: true });
      if (was === true && reconnects < 5) {
        reconnects += 1;
        verified = null;
        setTimeout(() => {
          try { verify(); } catch { verified = false; }
        }, 1000 * reconnects);
        return;
      }
      verified = false;
    });
    return port;
  }

  function answered(ok) {
    if (verified !== null) return;
    verified = ok;
    if (!ok) return;
    reconnects = 0;
    if (channel) send(channel, HELLO);
    announce();
  }

  function request(data, from) {
    if (!data || data[TAG] !== 1 || data.to !== "engine") return;
    const { id, op, args } = data;
    if (typeof id !== "number" || typeof op !== "string") return;
    if (verified !== true) {
      send(from, { id, error: verified === null ? "the extension has not checked this page yet" : "the extension does not bridge this page" });
      return;
    }
    asked.set(id, from);
    try {
      connect().postMessage({ id, op, args });
    } catch (err) {
      asked.delete(id);
      send(from, { id, error: `the extension is not reachable: ${err && err.message ? err.message : err}` });
    }
  }

  function fromThisDocument(e) {
    if (e.source === window) return true;
    try {
      return typeof wrappedJSObject === "object" && wrappedJSObject && e.source === wrappedJSObject;
    } catch {
      return false;
    }
  }

  window.addEventListener("message", (e) => {
    if (!fromThisDocument(e) || e.origin !== location.origin || !e.data || e.data[TAG] !== 1 || e.data.to !== "engine") return;
    if (e.data.op !== "hello") {
      if (!channel) request(e.data, null);
      return;
    }
    if (channel) return;
    const offered = e.ports && e.ports[0];
    if (!offered) { announce(); return; }
    channel = offered;
    offered.onmessage = (ev) => request(ev.data, offered);
    if (verified === true) send(offered, HELLO);
  });

  const pair = (el, a) => [el.getAttribute(a) || "", el.getAttribute("integrity") || ""];
  const RISKY = new Set(["script", "iframe", "frame", "object", "embed", "base"]);
  const HTML_NS = "http://www.w3.org/1999/xhtml";
  const isPolicy = (el) => document.contentType === "text/html"
    && el.namespaceURI === HTML_NS
    && el.localName === "meta"
    && (el.getAttribute("http-equiv") || "").toLowerCase() === "content-security-policy";
  const policyEnforced = (el) => {
    if (el.parentNode !== document.head) return false;
    for (const s of document.scripts) {
      if (s.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) return false;
    }
    return true;
  };
  const everSeen = [];
  const everWrong = [];
  let cspSeen = false;
  let changedAfterRead = null;
  const observedShadows = new WeakSet();
  function shadowOf(el) {
    if (!el || el.nodeType !== 1) return null;
    try {
      if (ext.dom && typeof ext.dom.openOrClosedShadowRoot === "function") {
        const root = ext.dom.openOrClosedShadowRoot(el);
        if (root && !el.shadowRoot) return { closed: true };
        if (root) return root;
      }
    } catch {}
    return el.shadowRoot || null;
  }
  const noteNode = (n) => {
    if (n.nodeType !== 1) return;
    const name = n.localName;
    if (isPolicy(n)) {
      if (policyEnforced(n)) cspSeen = true;
      else everWrong.push("a policy the browser does not enforce");
    }
    if (name === "script") {
      if (!n.hasAttribute("src")) everWrong.push("an inline script");
      else {
        if (!cspSeen) everWrong.push("a script before the CSP");
        everSeen.push(pair(n, "src"));
      }
    } else if (name === "style") {
      everWrong.push("a style element");
    } else if (name === "link") {
      const rel = (n.getAttribute("rel") || "").trim().toLowerCase();
      if (rel.split(/\s+/).includes("stylesheet") && rel !== "stylesheet") {
        everWrong.push("a stylesheet with an extra relation");
      }
    } else if (RISKY.has(name)) everWrong.push(`a ${name} element`);
    let handler = false;
    for (const a of n.attributes) {
      if (/^on/i.test(a.name)) { everWrong.push(`an ${a.name} handler`); handler = true; break; }
    }
    const rel = name === "link" ? (n.getAttribute("rel") || "").trim().toLowerCase() : "";
    const oddStyle = name === "style" || (rel.split(/\s+/).includes("stylesheet") && rel !== "stylesheet");
    if (changedAfterRead && (handler || RISKY.has(name) || oddStyle)) changedAfterRead();
  };
  function observeShadow(root) {
    if (!root || observedShadows.has(root)) return;
    observedShadows.add(root);
    watch.observe(root, { childList: true, subtree: true, attributes: true });
  }
  function noteDeep(n) {
    if (n.nodeType !== 1) return;
    noteNode(n);
    const sh = shadowOf(n);
    if (!sh) return;
    if (sh.closed) {
      everWrong.push("a closed shadow root");
      if (changedAfterRead) changedAfterRead();
      return;
    }
    observeShadow(sh);
    for (const d of sh.querySelectorAll("*")) noteDeep(d);
  }
  function walkAll(fn) {
    if (!document.documentElement) return;
    const go = (el) => {
      fn(el);
      const sh = shadowOf(el);
      if (!sh) return;
      if (sh.closed) {
        everWrong.push("a closed shadow root");
        return;
      }
      observeShadow(sh);
      for (const child of sh.querySelectorAll("*")) go(child);
    };
    go(document.documentElement);
    for (const el of document.documentElement.querySelectorAll("*")) go(el);
  }
  const watch = new MutationObserver((changes) => {
    for (const c of changes) {
      if (c.type === "attributes") {
        if (/^on/i.test(c.attributeName || "") && c.target.hasAttribute(c.attributeName)) {
          everWrong.push(`an ${c.attributeName} handler`);
          if (changedAfterRead) changedAfterRead();
        }
        continue;
      }
      for (const n of c.addedNodes) {
        noteDeep(n);
        if (n.nodeType === 1 && n.querySelectorAll) for (const d of n.querySelectorAll("*")) noteDeep(d);
      }
    }
  });
  watch.observe(document, { childList: true, subtree: true, attributes: true });
  walkAll(noteNode);

  function pageFacts() {
    const byPath = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const facts = { csp: "", scripts: [], styles: [], preloads: [] };
    const violations = [...everWrong];
    let policies = 0;
    const scripts = new Map();
    for (const p of everSeen) scripts.set(p.join("\n"), p);
    walkAll((el) => {
      const name = el.localName;
      if (name === "script") {
        if (!el.hasAttribute("src")) { violations.push("an inline script"); return; }
        const p = pair(el, "src");
        scripts.set(p.join("\n"), p);
      } else if (name === "style") {
        violations.push("a style element");
      } else if (name === "link") {
        const rel = (el.getAttribute("rel") || "").trim().toLowerCase();
        if (rel.split(/\s+/).includes("stylesheet") && rel !== "stylesheet") violations.push("a stylesheet with an extra relation");
        else if (rel === "stylesheet") facts.styles.push(pair(el, "href"));
        else if (rel === "modulepreload") facts.preloads.push(pair(el, "href"));
      } else if (isPolicy(el)) {
        if (!policyEnforced(el) || policies) violations.push("a policy the browser does not enforce");
        else { facts.csp = el.getAttribute("content") || ""; policies = 1; }
      } else if (RISKY.has(name)) {
        violations.push(`a ${name} element`);
      }
      for (const a of el.attributes) {
        if (/^on/i.test(a.name)) { violations.push(`an ${a.name} handler`); break; }
      }
      const sh = shadowOf(el);
      if (sh && sh.closed) violations.push("a closed shadow root");
    });
    facts.scripts.push(...scripts.values());
    facts.scripts.sort(byPath); facts.styles.sort(byPath); facts.preloads.sort(byPath);
    return { facts, violations };
  }

  function verify() {
    try {
      connect().postMessage({ verify: pageFacts() });
    } catch {
      verified = false;
    }
  }
  let rereading = false;
  const ready = () => {
    verify();
    changedAfterRead = () => {
      if (rereading) return;
      rereading = true;
      queueMicrotask(() => {
        rereading = false;
        if (port) port.postMessage({ verify: pageFacts(), again: true });
      });
    };
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready);
  else ready();

  document.addEventListener("DOMContentLoaded", announce);
  window.addEventListener("load", announce);
})();
