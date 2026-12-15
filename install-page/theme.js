(() => {
  const root = document.documentElement;
  const COOKIE = "coreswaps_theme";

  function chosen() {
    try {
      const m = /(?:^|;\s*)coreswaps_theme=(light|dark)(?:;|$)/.exec(document.cookie);
      return m ? m[1] : null;
    } catch { return null; }
  }
  const DEFAULT_THEME = "dark";
  function domain() {
    try {
      const site = new URL(root.dataset.site || "").hostname;
      if (site && site.includes(".") && location.hostname.endsWith(`.${site}`)) return site;
    } catch {}
    return "";
  }
  function keep(choice) {
    try {
      const d = domain();
      document.cookie = `${COOKIE}=${choice}; Path=/; Max-Age=31536000; SameSite=Lax`
        + (d ? `; Domain=${d}` : "") + (location.protocol === "https:" ? "; Secure" : "");
    } catch {}
  }

  let now = DEFAULT_THEME;
  function show(choice) {
    const shown = choice || DEFAULT_THEME;
    root.dataset.theme = shown;
    now = shown;
    const button = document.getElementById("theme-toggle");
    if (!button) return;
    const label = now === "dark" ? "Switch to the light theme" : "Switch to the dark theme";
    button.title = label;
    button.setAttribute("aria-label", label);
  }
  const sync = () => show(chosen());

  sync();
  document.addEventListener("visibilitychange", () => { if (!document.hidden) sync(); });
  document.addEventListener("DOMContentLoaded", () => {
    sync();
    const button = document.getElementById("theme-toggle");
    if (!button) return;
    button.hidden = false;
    button.addEventListener("click", () => {
      const next = now === "dark" ? "light" : "dark";
      keep(next);
      show(next);
    });
  });
})();
