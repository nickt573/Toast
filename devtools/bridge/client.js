// Dev server only: answers `npm run look` from inside the running app, so it can see what the user sees

const id = Math.random().toString(36).slice(2, 10);
const ua = navigator.userAgent;
const platform = window.__MOCK ? "mock"
  : /Android/.test(ua) ? "android"
  : /iPhone|iPad/.test(ua) ? "ios"
  : window.__TAURI_INTERNALS__ ? "desktop" : "web";

// Errors and warnings since the last read
const logs = [];
const keep = (kind, parts) => {
  logs.push(`${kind}: ${parts.map((p) => (p instanceof Error ? p.stack || p.message : typeof p === "string" ? p : safe(p))).join(" ")}`.slice(0, 600));
  if (logs.length > 200) logs.shift();
};
for (const kind of ["error", "warn"]) {
  const orig = console[kind];
  console[kind] = (...a) => { keep(kind, a); orig.apply(console, a); };
}
window.addEventListener("error", (e) => keep("uncaught", [e.error || e.message]));
window.addEventListener("unhandledrejection", (e) => keep("rejection", [e.reason]));

// Backend calls still running, so settling waits for the data a page is loading
let inflight = 0;
const internals = window.__TAURI_INTERNALS__;
if (internals?.invoke) {
  const orig = internals.invoke.bind(internals);
  try {
    internals.invoke = (...a) => { inflight++; return Promise.resolve(orig(...a)).finally(() => { inflight--; }); };
  } catch { /* a read only invoke just means settling ignores backend calls */ }
}

// The last real input the app received, for calibration and for checking that a touch landed where meant
let lastInput = null;
let wanted = null;
for (const type of ["pointerdown", "pointermove", "touchstart", "mousedown", "mousemove"]) {
  window.addEventListener(type, (e) => {
    const p = e.touches ? e.touches[0] : e;
    if (!p) return;
    lastInput = { type, x: p.clientX, y: p.clientY, at: Date.now(), target: describe(e.target), hit: wanted ? wanted.contains(e.target) : null };
  }, { capture: true, passive: true });
}

function safe(v) {
  try { return JSON.stringify(v); } catch { return String(v); }
}

function visible(el) {
  if (!(el instanceof Element)) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return false;
  const s = getComputedStyle(el);
  return s.visibility !== "hidden" && s.display !== "none" && +s.opacity > 0.01;
}

function ownText(el) {
  let t = "";
  for (const n of el.childNodes) if (n.nodeType === 3) t += n.textContent;
  return t.replace(/\s+/g, " ").trim();
}

function label(el) {
  if (el.matches?.("input, textarea, select")) {
    const v = el.type === "checkbox" || el.type === "radio" ? (el.checked ? "[x]" : "[ ]") : el.value;
    return `${v ? `=${JSON.stringify(String(v).slice(0, 40))}` : ""}${el.placeholder ? ` ph=${JSON.stringify(el.placeholder.slice(0, 30))}` : ""}`;
  }
  return "";
}

function describe(el) {
  if (!(el instanceof Element)) return String(el);
  const cls = [...el.classList].slice(0, 3).join(".");
  const t = (el.innerText || el.getAttribute?.("aria-label") || el.title || "").replace(/\s+/g, " ").trim().slice(0, 40);
  return `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ""}${t ? ` "${t}"` : ""}`;
}

const box = (el) => {
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
};

const interactive = (el) => el.matches("a, button, input, textarea, select, label, summary, [role=button], [role=tab], [onclick], [contenteditable=true], [contenteditable=plaintext-only], [tabindex]:not([tabindex='-1'])")
  || (getComputedStyle(el).cursor === "pointer" && !(el.parentElement && getComputedStyle(el.parentElement).cursor === "pointer"));

// Targets: "css=.sel", "text=Plans", "nth=2:css=.row", or plain text tried exactly, then as a selector, then as a substring
function resolveAll(target) {
  if (!target) return [];
  let nth = null;
  let t = target;
  const m = /^nth=(-?\d+):(.*)$/.exec(t);
  if (m) { nth = +m[1]; t = m[2]; }
  let found = [];
  const byText = (txt, exact) => {
    const all = [...document.querySelectorAll("body *")].filter(visible);
    const hits = all.filter((el) => {
      const s = (el.innerText || el.value || el.placeholder || el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      return exact ? s === txt : s.includes(txt);
    });
    // The deepest match is the element the user means, and one a person can press comes before plain text
    const deepest = hits.filter((el) => !hits.some((o) => o !== el && el.contains(o)));
    const pressable = (el) => { for (let e = el; e && e !== document.body; e = e.parentElement) if (interactive(e)) return true; return false; };
    return [...deepest.filter(pressable), ...deepest.filter((el) => !pressable(el))];
  };
  if (t.startsWith("css=")) found = [...document.querySelectorAll(t.slice(4))].filter(visible);
  else if (t.startsWith("text=")) found = byText(t.slice(5), true);
  else {
    found = byText(t, true);
    if (!found.length) { try { found = [...document.querySelectorAll(t)].filter(visible); } catch { found = []; } }
    if (!found.length) found = byText(t, false);
  }
  if (nth !== null) found = found.slice(nth < 0 ? nth : nth, nth < 0 ? (nth === -1 ? undefined : nth + 1) : nth + 1);
  return found;
}

function resolve(target) {
  const el = resolveAll(target)[0];
  if (!el) throw new Error(`nothing visible matches ${target}`);
  return el;
}

// Where a real touch should land: the middle of the visible part, kept inside the viewport
function point(el) {
  wanted = el;
  el.scrollIntoView({ block: "nearest", inline: "nearest" });
  const r = el.getBoundingClientRect();
  const x = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1);
  const y = Math.min(Math.max(r.top + Math.min(r.height / 2, 22), 1), innerHeight - 1);
  const top = document.elementFromPoint(x, y);
  return { x: Math.round(x), y: Math.round(y), covered: top && top !== el && !el.contains(top) ? describe(top) : null, el: describe(el) };
}

// A text outline of what is on screen: every visible piece of text and every control, nested by container
function outline({ root = "body", all = false, max = 400 } = {}) {
  const lines = [];
  const base = typeof root === "string" ? resolve(root === "body" ? "css=body" : root) : root;
  const walk = (el, depth) => {
    if (lines.length >= max || !visible(el)) return;
    const r = el.getBoundingClientRect();
    if (!all && (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth)) return;
    const own = el.tagName.toLowerCase() === "svg" ? el.textContent.trim().slice(0, 12) : ownText(el);
    const ctrl = interactive(el);
    const kids = [...el.children].filter(visible);
    const shown = own || ctrl || el.matches("img, svg, canvas, video, hr, [role=dialog], dialog");
    if (shown) {
      const cls = [...el.classList].slice(0, 2).join(".");
      const b = box(el);
      const st = getComputedStyle(el);
      const flags = [
        ctrl ? "*" : "",
        el.disabled || el.getAttribute("aria-disabled") === "true" ? "disabled" : "",
        document.activeElement === el ? "focused" : "",
        el.scrollHeight > el.clientHeight + 4 && /auto|scroll/.test(st.overflowY) ? `scrolls ${el.scrollTop}/${el.scrollHeight - el.clientHeight}` : "",
        own && el.scrollWidth > el.clientWidth + 1 && st.overflow !== "visible" ? "clipped" : "",
      ].filter(Boolean).join(" ");
      lines.push(`${"  ".repeat(depth)}${el.tagName.toLowerCase()}${cls ? `.${cls}` : ""}${own ? ` "${own.slice(0, 60)}"` : ""}${label(el)} @${b.x},${b.y} ${b.w}x${b.h} ${st.fontSize}${flags ? ` [${flags}]` : ""}`);
    }
    // An icon is one line, its paths and circles are noise
    if (el.tagName.toLowerCase() === "svg") return;
    for (const k of kids) walk(k, shown ? depth + 1 : depth);
  };
  walk(base, 0);
  if (lines.length >= max) lines.push(`... cut at ${max} lines`);
  return lines.join("\n");
}

const STYLE_KEYS = ["font-family", "font-size", "font-weight", "line-height", "color", "background-color", "padding", "margin", "border", "border-radius", "box-shadow", "gap", "height", "width"];

function insets() {
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
  document.body.append(probe);
  const s = getComputedStyle(probe);
  const out = { top: s.paddingTop, right: s.paddingRight, bottom: s.paddingBottom, left: s.paddingLeft };
  probe.remove();
  return out;
}

// Fallback for platforms with no native input tool: events the page sees as a tap or click
function synthClick(el) {
  const { x, y } = point(el);
  const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window };
  el.dispatchEvent(new PointerEvent("pointerdown", { ...opts, pointerType: "touch", isPrimary: true }));
  el.dispatchEvent(new MouseEvent("mousedown", opts));
  if (el.matches("input, textarea, select, [contenteditable]")) el.focus();
  el.dispatchEvent(new PointerEvent("pointerup", { ...opts, pointerType: "touch", isPrimary: true }));
  el.dispatchEvent(new MouseEvent("mouseup", opts));
  el.click();
}

// Hover without a mouse: every :hover rule gets a twin right after it that matches [data-look-hover]
const mirrored = new WeakSet();
function mirrorHover(list) {
  for (let i = 0; i < list.cssRules.length; i++) {
    const r = list.cssRules[i];
    if (r.cssRules && !(r instanceof CSSStyleRule)) { mirrorHover(r); continue; }
    if (!(r instanceof CSSStyleRule) || mirrored.has(r) || !r.selectorText.includes(":hover")) continue;
    mirrored.add(r);
    const twin = r.selectorText.replace(/:hover\b/g, "[data-look-hover]") + r.cssText.slice(r.selectorText.length);
    try { list.insertRule(twin, i + 1); mirrored.add(list.cssRules[i + 1]); i++; } catch { /* a selector this engine cannot parse stays as is */ }
  }
}

let hovered = [];
function hoverAt(x, y) {
  for (const sheet of document.styleSheets) { try { mirrorHover(sheet); } catch { /* cross origin sheets cannot be read */ } }
  const top = x == null ? null : document.elementFromPoint(x, y);
  const path = [];
  for (let el = top; el; el = el.parentElement) path.push(el);
  const opts = { clientX: x ?? 0, clientY: y ?? 0, view: window };
  const left = hovered.filter((el) => !path.includes(el));
  const entered = path.filter((el) => !hovered.includes(el));
  if (hovered[0] && hovered[0] !== top) {
    hovered[0].dispatchEvent(new PointerEvent("pointerout", { ...opts, bubbles: true, relatedTarget: top }));
    hovered[0].dispatchEvent(new MouseEvent("mouseout", { ...opts, bubbles: true, relatedTarget: top }));
  }
  for (const el of left) {
    el.removeAttribute("data-look-hover");
    el.dispatchEvent(new PointerEvent("pointerleave", { ...opts, relatedTarget: top }));
    el.dispatchEvent(new MouseEvent("mouseleave", { ...opts, relatedTarget: top }));
  }
  if (top && hovered[0] !== top) {
    top.dispatchEvent(new PointerEvent("pointerover", { ...opts, bubbles: true, relatedTarget: hovered[0] || null }));
    top.dispatchEvent(new MouseEvent("mouseover", { ...opts, bubbles: true, relatedTarget: hovered[0] || null }));
  }
  for (const el of entered.reverse()) {
    el.setAttribute("data-look-hover", "");
    el.dispatchEvent(new PointerEvent("pointerenter", { ...opts, relatedTarget: hovered[0] || null }));
    el.dispatchEvent(new MouseEvent("mouseenter", { ...opts, relatedTarget: hovered[0] || null }));
  }
  if (top) {
    top.dispatchEvent(new PointerEvent("pointermove", { ...opts, bubbles: true }));
    top.dispatchEvent(new MouseEvent("mousemove", { ...opts, bubbles: true }));
  }
  hovered = path;
  return top ? describe(top) : "nothing hovered";
}

const ops = {
  ping: () => true,
  // Resolves once the page has had no DOM changes or running animations for `quiet` ms
  settle: ({ quiet = 250, max = 3000 } = {}) => new Promise((done) => {
    const start = Date.now();
    let last = Date.now();
    const mo = new MutationObserver(() => { last = Date.now(); });
    mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    const tick = () => {
      const moving = document.getAnimations().some((a) => a.playState === "running" && a.effect?.getComputedTiming().iterations !== Infinity);
      if (moving || inflight > 0) last = Date.now();
      if (Date.now() - last >= quiet || Date.now() - start >= max) { mo.disconnect(); done(Date.now() - start); }
      else setTimeout(tick, 50);
    };
    setTimeout(tick, 50);
  }),
  info: () => ({
    inflight,
    id, platform, url: location.href, w: innerWidth, h: innerHeight, dpr: devicePixelRatio,
    screen: { x: screenX, y: screenY, w: outerWidth, h: outerHeight }, insets: insets(),
    kb: getComputedStyle(document.documentElement).getPropertyValue("--kb").trim() || "0px",
    focused: describe(document.activeElement), title: document.title,
  }),
  outline: (a) => outline(a),
  find: ({ target }) => resolveAll(target).slice(0, 20).map((el) => ({ el: describe(el), ...box(el) })),
  point: ({ target }) => point(resolve(target)),
  style: ({ target, keys }) => resolveAll(target).slice(0, 12).map((el) => {
    const s = getComputedStyle(el);
    return { el: describe(el), ...box(el), ...Object.fromEntries((keys || STYLE_KEYS).map((k) => [k, s.getPropertyValue(k)])) };
  }),
  logs: () => logs.splice(0),
  hover: ({ x, y }) => hoverAt(x, y),
  last: () => lastInput,
  click: ({ target }) => { const el = resolve(target); synthClick(el); return describe(el); },
  fill: ({ target, value }) => {
    const el = resolve(target);
    el.focus();
    if (el.isContentEditable) { document.execCommand("selectAll"); document.execCommand("insertText", false, value); }
    else {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : el instanceof HTMLSelectElement ? HTMLSelectElement : HTMLInputElement;
      Object.getOwnPropertyDescriptor(proto.prototype, "value").set.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return describe(el);
  },
  scroll: ({ target, dy = 400 }) => {
    const el = target ? resolve(target) : [...document.querySelectorAll("*")].filter((e) => /auto|scroll/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 4 && visible(e)).sort((a, b) => b.clientHeight - a.clientHeight)[0];
    if (!el) return "nothing scrolls";
    el.scrollTop += dy;
    return `${describe(el)} ${el.scrollTop}/${el.scrollHeight - el.clientHeight}`;
  },
  // A transparent layer that swallows one real tap and reports where the page saw it
  catcher: ({ on }) => {
    document.getElementById("__look-catch")?.remove();
    if (!on) return true;
    const c = document.createElement("div");
    c.id = "__look-catch";
    c.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:transparent;touch-action:none";
    const grab = (e) => {
      e.preventDefault(); e.stopPropagation();
      const p = e.touches ? e.touches[0] : e;
      lastInput = { type: `caught-${e.type}`, x: p.clientX, y: p.clientY, at: Date.now() };
    };
    for (const t of ["pointerdown", "touchstart", "mousedown", "mousemove", "click"]) c.addEventListener(t, grab, { passive: false });
    document.body.append(c);
    return true;
  },
  eval: async ({ code }) => {
    const fn = new Function("helpers", `return (async () => { ${/^\s*(return|const|let|var|for|if|await|throw)\b/.test(code) || code.includes(";") ? code : `return (${code})`} })()`);
    return fn({ resolve, resolveAll, outline, describe, box, invoke: (c, a) => window.__TAURI_INTERNALS__.invoke(c, a) });
  },
};

const hot = import.meta.hot;
if (hot) {
  const hello = () => hot.send("toast-look:hello", { id, platform, ua: ua.slice(0, 120), w: innerWidth, h: innerHeight, started: Date.now() });
  hello();
  hot.on("vite:ws:connect", hello);
  // Repeated so a restarted dev server learns about the app again
  setInterval(hello, 4000);
  document.addEventListener("visibilitychange", hello);
  hot.on("toast-look:run", async ({ seq, op, args }) => {
    try {
      if (!ops[op]) throw new Error(`unknown op ${op}`);
      let value = await ops[op](args);
      value = value === undefined ? null : JSON.parse(safe(value) ?? "null");
      hot.send("toast-look:result", { seq, ok: true, value });
    } catch (e) {
      hot.send("toast-look:result", { seq, ok: false, error: `${e?.message || e}`.slice(0, 800) });
    }
  });
}
