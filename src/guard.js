(() => {
  const root = document.documentElement;
  if (root && root.dataset.mbsxGuard === "1") return;
  const native = (fn) => {
    try {
      return typeof fn === "function" && /\[native code\]/.test(Function.prototype.toString.call(fn));
    } catch {
      return false;
    }
  };
  const mark = () => {
    if (document.documentElement) document.documentElement.dataset.mbsxHooked = "1";
  };
  const post = window.postMessage;
  if (!native(Function.prototype.toString) || !native(post)) {
    mark();
    return;
  }
  try {
    Object.defineProperty(window, "postMessage", { configurable: false, writable: false, value: post });
  } catch {
    if (window.postMessage !== post) { mark(); return; }
  }
  if (document.documentElement) document.documentElement.dataset.mbsxGuard = "1";
})();
