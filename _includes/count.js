// Counts this page view with our own analytics, beside Plausible. No cookies, and
// nothing is stored in the browser. src/worker.js takes it at /count.
(() => {
  const d = document, missing = d.currentScript.dataset.missing !== undefined;
  // The same switch as Plausible's, for leaving your own browser out.
  try { if (localStorage.plausible_ignore === "true") return; } catch {}
  let view, shown, seconds, depth;
  const send = (k, more) => {
    const body = JSON.stringify({ k, v: view, ...more });
    if (!navigator.sendBeacon || !navigator.sendBeacon("/count", body)) fetch("/count", { method: "POST", body, keepalive: true }).catch(() => {});
  };
  const open = () => {
    view = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
    shown = d.visibilityState === "visible" ? Date.now() : 0;
    seconds = depth = 0;
    const q = {};
    for (const [name, value] of new URLSearchParams(location.search)) if (/^(utm_\w+|ref|source)$/.test(name)) q[name] = value;
    send("view", { p: location.pathname, t: d.title, r: d.referrer, q, ...(missing && { m: 1 }) });
    scrolled();
  };
  const scrolled = () => { depth = Math.max(depth, Math.min(100, Math.round((100 * (scrollY + innerHeight)) / d.documentElement.scrollHeight))); };
  // Left or hidden: how long it was in front in all, and how far down it was read.
  const hidden = () => {
    if (d.visibilityState === "visible") { shown = Date.now(); return; }
    if (!shown) return;
    seconds += (Date.now() - shown) / 1000;
    shown = 0;
    send("leave", { s: Math.round(seconds), d: depth });
  };
  const clicked = (e) => {
    const a = e.target.closest && e.target.closest("a[href]");
    if (!a || (e.type === "auxclick" && e.button !== 1) || !/^https?:$/.test(a.protocol)) return;
    if (/\.(pdf|zip|docx?|xlsx?|pptx?|csv|mp[34]|mov|dmg|key|epub|gpx)$/i.test(a.pathname)) send("file", { to: a.href });
    else if (a.host !== location.host) send("out", { to: a.origin + a.pathname });
  };
  addEventListener("scroll", scrolled, { passive: true });
  d.addEventListener("visibilitychange", hidden);
  d.addEventListener("click", clicked);
  d.addEventListener("auxclick", clicked);
  // Coming back to a page the browser kept is a new view.
  addEventListener("pageshow", (e) => { if (e.persisted) open(); });
  if (d.prerendering) d.addEventListener("prerenderingchange", open, { once: true });
  else open();
})();
