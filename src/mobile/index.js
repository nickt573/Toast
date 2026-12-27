import { handleBack } from "./backStack";
import { hint } from "./hints";
import { getAutocorrect } from "../daySettings";
import "./tokens.css";
import "./shell.css";
import "./families.css";
import "./homepage.css";
import "./plans.css";
import "./decks.css";
import "./notebooks.css";
import "./stats.css";
import "./togo.css";
import "./cards.css";
import "./sheet.css";
import "./conventions.css";
import "./iphone.css";

// Brings the line being written between the pinned toolbar and the keyboard
function showCaret(field) {
  const sel = window.getSelection();
  if (!sel?.rangeCount) return;
  let box = sel.getRangeAt(0).getBoundingClientRect();
  // An empty line has no caret box of its own
  if (!box.height) box = (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement).getBoundingClientRect();
  let page = field.parentElement;
  while (page && !/auto|scroll/.test(getComputedStyle(page).overflowY)) page = page.parentElement;
  if (!page) return;
  const top = Math.max(page.getBoundingClientRect().top, page.querySelector(".nb-toolstack")?.getBoundingClientRect().bottom ?? 0) + 8;
  const bottom = page.getBoundingClientRect().bottom - 12;
  if (box.bottom > bottom) page.scrollTop += box.bottom - bottom;
  else if (box.top < top) page.scrollTop -= top - box.top;
}

export function initMobile() {
  const root = document.documentElement;

  // The keyboard corrects words only where the setting allows it, and search boxes take queries exactly as typed
  const keyboardRules = (e) => {
    const el = e.target.closest?.("input, textarea, [contenteditable='true']");
    if (!el) return;
    if (el.type !== "search") { el.setAttribute("autocorrect", getAutocorrect() ? "on" : "off"); return; }
    el.setAttribute("autocapitalize", "none");
    el.setAttribute("autocorrect", "off");
    el.spellcheck = false;
  };
  document.addEventListener("touchstart", keyboardRules, { capture: true, passive: true });
  document.addEventListener("focusin", keyboardRules, true);

  // Lets :active fire on iOS
  document.addEventListener("touchstart", () => {}, { passive: true });

  // A tap on a disabled control, or a long press on anything, shows the hint its title holds
  let press = null;
  const hintOf = (el) => el?.closest?.("[title]")?.getAttribute("title")?.trim();
  document.addEventListener("touchstart", (e) => {
    clearTimeout(press?.timer);
    const t = e.touches[0];
    const target = e.target;
    press = {
      x: t.clientX, y: t.clientY, target,
      timer: setTimeout(() => {
        const text = hintOf(target);
        if (text) { hint(text); press.fired = true; }
      }, 550),
    };
  }, { passive: true, capture: true });
  document.addEventListener("touchmove", (e) => {
    if (!press) return;
    const t = e.touches[0];
    if (Math.abs(t.clientX - press.x) > 10 || Math.abs(t.clientY - press.y) > 10) clearTimeout(press.timer);
  }, { passive: true, capture: true });
  document.addEventListener("touchend", (e) => {
    if (!press) return;
    clearTimeout(press.timer);
    if (press.fired) { e.preventDefault(); press = null; return; }
    const off = press.target?.closest?.("button:disabled, [aria-disabled='true']");
    const text = off && hintOf(off);
    if (text) hint(text);
    press = null;
  }, { capture: true });

  // Called by the Android back button, false hands it back to the OS
  window.__toastBack = handleBack;

  // A swipe in from the left edge goes back, the way iOS pages do
  let edge = null;
  document.addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    edge = e.touches.length === 1 && t.clientX < 22 ? { x: t.clientX, y: t.clientY } : null;
  }, { passive: true });
  document.addEventListener("touchend", (e) => {
    if (!edge) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - edge.x;
    const dy = Math.abs(t.clientY - edge.y);
    edge = null;
    if (dx > 80 && dy < dx / 2) handleBack();
  }, { passive: true });
  document.addEventListener("touchcancel", () => { edge = null; }, { passive: true });

  // Number fields get the plain number pad, set before focus so the keyboard picks it up
  document.addEventListener("pointerdown", (e) => {
    const el = e.target;
    if (el instanceof HTMLInputElement && el.type === "number" && !el.inputMode) {
      el.inputMode = Number(el.step) % 1 === 0 || !el.step ? "numeric" : "decimal";
    }
  }, true);

  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  document.addEventListener("pointerdown", (e) => {
    const input = e.target;
    if (!input.matches?.('input[type="search"]:not(:placeholder-shown)')) return;
    if (e.offsetX < input.clientWidth - 30) return;
    e.preventDefault();
    valueSetter.call(input, "");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // Sheets and bars read these to stay above the on-screen keyboard
  const vv = window.visualViewport;
  if (vv) {
    let lastHeight = vv.height;
    let settle = null;
    // Keeps the field being typed in on screen once the keyboard has stopped moving
    const showField = () => {
      clearTimeout(settle);
      settle = setTimeout(() => {
        const field = document.activeElement;
        if (!root.classList.contains("t-kb-open") || !field) return;
        if (field.matches("input, textarea")) field.scrollIntoView({ block: "nearest" });
        else if (field.isContentEditable) showCaret(field);
      }, 120);
    };
    const onResize = () => {
      // iPhones push the page up for the keyboard, which it already makes room for
      const pushed = vv.scale === 1 ? 0 : vv.offsetTop;
      if (vv.offsetTop > pushed) window.scrollTo(0, 0);
      // innerHeight briefly counts the keyboard on iPhones, the root's height never does
      const kb = Math.max(0, root.clientHeight - vv.height - pushed);
      root.style.setProperty("--kb", `${kb}px`);
      root.style.setProperty("--vvh", `${vv.height}px`);
      // A short window alone can be a split screen, so it needs a text field in use too
      const typing = document.activeElement?.matches?.("input, textarea, [contenteditable='true']");
      const open = kb > 40 || (typing && vv.height < screen.height * 0.7);
      root.classList.toggle("t-kb-open", open);
      if (vv.height !== lastHeight) showField();
      lastHeight = vv.height;
    };
    vv.addEventListener("resize", onResize);
    vv.addEventListener("scroll", onResize);
    document.addEventListener("focusin", showField);
    document.addEventListener("focusin", onResize);
    document.addEventListener("focusout", () => setTimeout(onResize));

    // With a hardware keyboard an iPhone lays a small bar over the page without reporting it
    if (CSS.supports("-webkit-touch-callout", "none")) {
      let late = null;
      const checkBar = () => {
        clearTimeout(late);
        late = setTimeout(() => {
          const typing = document.activeElement?.matches?.("input:not([type=checkbox]), textarea, [contenteditable='true']");
          root.classList.toggle("t-kb-bar", !!typing && root.clientHeight - vv.height < 10);
        }, 500);
      };
      document.addEventListener("focusin", checkBar);
      document.addEventListener("focusout", checkBar);
      vv.addEventListener("resize", checkBar);
    }
    onResize();
  }
}
