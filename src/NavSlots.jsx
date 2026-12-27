import { createContext, useContext, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { SummaryButton, CreateMenu, BackButton, PageMenu } from "./UIUtils";
import { IS_MOBILE } from "./platform";

// Buttons phones keep in the top bar; the rest go in the page menu
const MOBILE_INLINE = new Set(["Previous card", "Next card", "Search", "Hide Search", "Edit this plan"]);

export const NavSlotContext = createContext({ left: null, title: null, right: null });

export const NAV_ICONS = {
  prev: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M15 5l-7 7 7 7" />
    </svg>
  ),
  next: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 5l7 7-7 7" />
    </svg>
  ),
  search: (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
        <circle cx="7" cy="7" r="4.2" /><line x1="10.3" y1="10.3" x2="14" y2="14" />
      </g>
    </svg>
  ),
  merge: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 6h2a6 6 0 0 1 6 6a6 6 0 0 1-6 6H3" />
      <path d="M11 12h10" /><path d="M17 8l4 4-4 4" />
    </svg>
  ),
  eye: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" />
    </svg>
  ),
  eyeClosed: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 10s3.6 6 10 6 10-6 10-6" />
      <path d="M12 16v3" /><path d="M6.5 14.5l-1.8 2.4" /><path d="M17.5 14.5l1.8 2.4" />
    </svg>
  ),
  edit: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 20h4L19 9l-4-4L4 16v4z" /><path d="M14 6l4 4" />
    </svg>
  ),
  goTo: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 17L17 7" /><path d="M9 7h8v8" />
    </svg>
  ),
  order: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 6h10" /><path d="M4 12h10" /><path d="M4 18h10" />
      <path d="M19 4v16" /><path d="M16.5 7L19 4l2.5 3" /><path d="M16.5 17l2.5 3 2.5-3" />
    </svg>
  ),
  import: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12" /><path d="M7 10l5 5 5-5" />
      <path d="M5 15v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4" />
    </svg>
  ),
};

// A two-finger swipe right presses the visible back arrow, once per gesture
const backHandlers = [];
const SWIPE_PX = 120;
const GESTURE_GAP_MS = 250;
let swipeX = 0;
let swipeFired = false;
let lastWheel = 0;

// Lets a horizontal scroller that isn't at its left edge keep the swipe for itself
function scrollsLeft(el) {
  for (; el && el !== document.body; el = el.parentElement) {
    if (el.scrollLeft > 0) return true;
  }
  return false;
}

window.addEventListener("wheel", (e) => {
  if (e.timeStamp - lastWheel > GESTURE_GAP_MS) { swipeX = 0; swipeFired = false; }
  lastWheel = e.timeStamp;
  // An open popup or help window owns the screen, so the page under it doesn't go back
  if (swipeFired || e.ctrlKey || !backHandlers.length || document.querySelector(".hp-overlay, .howto-overlay, .busy-overlay")) return;
  // The notebook toolbar keeps the whole gesture, so scrolling it to its left edge never goes back
  if (e.target.closest?.(".nb-toolbar")) { swipeFired = true; return; }
  if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || scrollsLeft(e.target)) { swipeX = 0; return; }
  swipeX += e.deltaX;
  if (swipeX <= -SWIPE_PX) {
    swipeFired = true;
    backHandlers[backHandlers.length - 1].current();
  }
}, { passive: true });

function useSwipeBack(onClick) {
  const ref = useRef(onClick);
  ref.current = onClick;
  useEffect(() => {
    backHandlers.push(ref);
    return () => { backHandlers.splice(backHandlers.indexOf(ref), 1); };
  }, []);
}

// The arrow wears the colour of the page it returns to
export function NavBack({ onClick, title = null, to }) {
  const { left } = useContext(NavSlotContext);
  useSwipeBack(onClick);
  if (!left) return null;
  return (
    <>
      {createPortal(<BackButton onClick={onClick} color={to ? `var(--nav-btn-${to})` : undefined} />, left)}
      <NavTitle title={title} />
    </>
  );
}

export function NavTitle({ title }) {
  const el = useContext(NavSlotContext).title;
  if (!title || !el) return null;
  return createPortal(<span className="app-nav-title" title={title}><span className="app-nav-title-text">{title}</span></span>, el);
}

// stats is a list of summary parts, create.form is a name prompt
export function NavActions({ extra = null, stats = null, buttons = [], create = null }) {
  const el = useContext(NavSlotContext).right;
  if (!el) return null;
  if (IS_MOBILE) {
    const all = buttons.filter(Boolean);
    return createPortal(
      <>
        {extra}
        {all.filter((b) => MOBILE_INLINE.has(b.label)).map((b) => (
          <button key={b.label} className="t-summary-btn app-nav-icon-btn" title={b.label} aria-label={b.label}
            disabled={b.disabled} onClick={b.onClick}>{b.icon}</button>
        ))}
        <PageMenu stats={stats} items={all.filter((b) => !MOBILE_INLINE.has(b.label))} />
        {create?.onClick && (
          <button className="t-add-btn" title={create.label} aria-label={create.label} onClick={create.onClick}>+</button>
        )}
        {create?.form && <CreateMenu {...create.form} />}
      </>,
      el
    );
  }
  return createPortal(
    <>
      {extra}
      {stats && <SummaryButton parts={stats} />}
      {buttons.filter(Boolean).map((b) => (
        <button key={b.label} className="t-summary-btn app-nav-icon-btn" title={b.label} aria-label={b.label}
          disabled={b.disabled} onClick={b.onClick}>{b.icon}</button>
      ))}
      {create?.onClick && (
        <button className="t-add-btn" title={create.label} aria-label={create.label} onClick={create.onClick}>+</button>
      )}
      {create?.form && <CreateMenu {...create.form} />}
    </>,
    el
  );
}
