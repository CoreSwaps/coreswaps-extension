(() => {
  const ua = navigator.userAgent;
  const isFirefox = /Firefox\//.test(ua) && !/Seamonkey/.test(ua);
  const isChromium = /Chrome\/|Chromium\//.test(ua) && !/Edg(e|A|iOS)\/.*Mobile|OPR\/.*Mobile/.test(ua);
  const isMobile = /Mobi|Android|iPhone|iPad/.test(ua);
  const desktop = !isMobile;

  const show = (id, on) => { const el = document.getElementById(id); if (el) el.hidden = !on; };
  const year = document.getElementById("year");
  if (year) year.textContent = String(new Date().getFullYear());
  const braveReady = (navigator.brave && typeof navigator.brave.isBrave === "function")
    ? navigator.brave.isBrave().then((v) => !!v).catch(() => false)
    : Promise.resolve(false);
  let isBrave = false;
  let showingAll = false;

  function chromiumCopy(mode) {
    const brave = mode === "brave";
    const all = mode === "all";
    const url = brave ? "brave://extensions" : "chrome://extensions";
    for (const el of document.querySelectorAll(".ext-page")) el.textContent = url;
    for (const el of document.querySelectorAll(".ext-also")) el.hidden = !all;
    const title = brave ? "Brave" : all ? "Chrome, Brave and Edge" : "Chrome and Edge";
    const heading = document.getElementById("chromium-title");
    const updateHeading = document.getElementById("update-chromium-title");
    if (heading) heading.textContent = title;
    if (updateHeading) updateHeading.textContent = title;
    const button = document.getElementById("chromium-file");
    if (button) button.textContent = brave ? "Download for Brave" : "Download for Chrome";
    const store = document.getElementById("store-link");
    if (store) store.textContent = brave ? "Add to Brave" : all ? "Add from the Chrome Web Store" : "Add to Chrome";
  }

  function pick(all) {
    if (typeof all === "boolean") showingAll = all;
    const allOn = showingAll;
    const firefox = desktop && isFirefox;
    const chromium = desktop && isChromium && !isFirefox;
    show("firefox", allOn || firefox);
    show("chromium", allOn || chromium);
    show("update-firefox", allOn || firefox);
    show("update-chromium", allOn || chromium);
    show("update", allOn || firefox || chromium);
    show("get", allOn || firefox || chromium);
    show("other", !(allOn || firefox || chromium));
    if (allOn) chromiumCopy("all");
    else if (chromium && isBrave) chromiumCopy("brave");
    else chromiumCopy("chrome");
  }

  function openUpdate() {
    if (location.hash !== "#update") return;
    const details = document.getElementById("update");
    if (details) details.open = true;
  }

  pick(false);
  braveReady.then((v) => { isBrave = v; if (v) pick(); });
  document.getElementById("show-all").addEventListener("click", (e) => { e.preventDefault(); pick(true); });
  for (const link of document.querySelectorAll('a[href="#update"]')) {
    link.addEventListener("click", () => {
      const details = document.getElementById("update");
      if (details) details.open = true;
    });
  }
  openUpdate();
  window.addEventListener("hashchange", openUpdate);

  const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;
  fetch("sums.json", { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((sums) => {
      if (!sums) return;
      const dl = document.getElementById("sums");
      for (const [file, info] of Object.entries(sums)) {
        if (!info || typeof info !== "object" || !info.sha256) continue;
        const dt = document.createElement("dt"); dt.textContent = file;
        const dd = document.createElement("dd"); dd.textContent = info.sha256;
        dl.append(dt, dd);
        const browser = file.includes("firefox") ? "firefox" : "chromium";
        const size = document.getElementById(`${browser}-size`);
        const version = typeof info.version === "string" && /^[0-9.]{1,20}$/.test(info.version) ? info.version : "";
        const label = info.bytes ? `${version ? `Version ${version} · ` : ""}${mb(info.bytes)}` : "";
        if (size && label) size.textContent = label;
        if (browser === "chromium" && typeof info.id === "string" && /^[a-p]{32}$/.test(info.id)) {
          for (const el of document.querySelectorAll(".chrome-id")) el.textContent = info.id;
        }
      }
      if (typeof sums.site === "string") document.getElementById("site-link").href = sums.site;
    })
    .catch(() => {});
})();
