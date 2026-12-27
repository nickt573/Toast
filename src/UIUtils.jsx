import { useState, useRef, useEffect, useLayoutEffect, useId } from "react";
import { createPortal } from "react-dom";
import { loggedInvoke, logError } from "./logger";
import { IS_MOBILE } from "./platform";
import { once } from "./once";
import { openLink } from "./links";
import { NAME_MAX } from "./limits";
import Glyph from "./mobile/Glyph";
import { useMobileBack } from "./mobile/backStack";
import { cutText } from "./mobile/cutText";
import { MobileSheet, SheetGrab } from "./mobile/Sheet";
import Caret from "./Caret";

export function fmtTime(minutes) {
  if (!minutes) return "0m";
  // Time that rounds down to nothing was still studied, so only a true zero reads 0m
  if (minutes > 0 && minutes < 0.5) return "<1m";
  const total = Math.round(minutes);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// The unit's plural for amounts over 1 and for none at all, its name for the rest or without a plural
export const unitName = (name, plural, amount) =>
  (plural && (amount > 1 || amount === 0) ? plural : name);

export function fmtUnit(value, name, plural, fraction = null) {
  if (value === null || value === undefined || !name) return "";
  if (fraction) return `${fraction} ${unitName(name, plural, value)}`;
  const n = Number.isInteger(value) ? value : Math.round(value * 100) / 100;
  return `${n.toLocaleString()} ${unitName(name, plural, n)}`;
}

export function SummaryChip({ parts, className = "" }) {
  return (
    <span className={`t-summary-chip ${className}`.trim()}>
      {parts.filter(Boolean).map((p, i) => <span key={i} className="t-summary-part">{p}</span>)}
    </span>
  );
}

export function BackButton({ onClick, color }) {
  return (
    <button className="app-nav-back" aria-label="Back" title="Back" onClick={onClick}
      style={color ? { "--back-c": color } : undefined}>
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M19 12H5" />
        <path d="M11 6l-6 6 6 6" />
      </svg>
    </button>
  );
}

// Family color for each summary count
const SUMMARY_KINDS = [[/^plan/, "plan"], [/^todo/, "yellow"], [/^(deck|card)/, "blue"], [/^resource/, "clay"], [/^(notebook|page)/, "plum"]];

// A summary part split into its number, its label and the number's color
function summaryPart(p) {
  const m = /^([\d.,]+)\s+(\S.*)$/.exec(p);
  if (!m) return { label: p };
  const color = SUMMARY_KINDS.find(([re]) => re.test(m[2]))?.[1];
  return { num: m[1], label: m[2], style: color ? { "--sum-c": `var(--t-${color})` } : undefined };
}

// Phones show the element in a bottom sheet; desktop renders it in place
// Scrolls a form that just opened until all of it shows
export const showWhole = (el) => el?.scrollIntoView({ block: "nearest" });

// A menu that opens inside a scrolling form scrolls itself into view, so its end is never cut off
export function useMenuInView(open, wrapRef) {
  useEffect(() => {
    if (open && !IS_MOBILE) showWhole(wrapRef.current?.querySelector(".unit-picker-menu:not(.floating-menu)"));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the ref is stable
  }, [open]);
}

export function sheetOnMobile(el, sheetProps) {
  return IS_MOBILE ? <MobileSheet {...sheetProps}>{el}</MobileSheet> : el;
}

// Phone stat tiles, one per summary part
function SummaryTiles({ parts }) {
  return (
    <div className="m-summary-grid">
      {parts.filter(Boolean).map((p, i) => {
        const { num, label, style } = summaryPart(p);
        return <div key={i} className="m-summary-stat" style={style}>{num && <b>{num}</b>}<span>{label}</span></div>;
      })}
    </div>
  );
}

// The page's counts as one line, numbers in their family color
function SummaryText({ parts }) {
  return parts.filter(Boolean).map((p, i, all) => {
    const { num, label, style } = summaryPart(p);
    return <span key={i} style={style}>{num && <><b>{num}</b> </>}{label}{i < all.length - 1 && ", "}</span>;
  });
}

// Phone top bar menu: the page's counts, then its rarer actions
export function PageMenu({ stats, items }) {
  const [open, setOpen] = useState(false);
  const rows = items.filter(Boolean);
  if (rows.length === 0) return null;
  return (
    <>
      <button className="t-summary-btn app-nav-icon-btn m-page-menu-btn" aria-label="Page menu" onClick={() => setOpen(true)}>⋯</button>
      {open && (
        <MobileSheet onClose={() => setOpen(false)} className="m-sheet--actions m-sheet--page">
          {stats && <div className="m-summary-line"><SummaryText parts={stats} /></div>}
          {rows.map((b) => (
            <button key={b.label} className="card-menu-item m-page-menu-item" disabled={b.disabled}
              onClick={() => { setOpen(false); b.onClick(); }}>
              {b.label}
            </button>
          ))}
        </MobileSheet>
      )}
    </>
  );
}

export function SummaryButton({ parts }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="t-summary-wrap">
      {IS_MOBILE && open && (
        <MobileSheet onClose={() => setOpen(false)} title="Stats" className="m-sheet--summary">
          <SummaryTiles parts={parts} />
        </MobileSheet>
      )}
      <button className="t-summary-btn" aria-label="Stats" onClick={IS_MOBILE ? () => setOpen(true) : undefined}>
        <svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14" aria-hidden="true">
          <rect x="3" y="11" width="4" height="9" rx="1" />
          <rect x="10" y="5" width="4" height="15" rx="1" />
          <rect x="17" y="8" width="4" height="12" rx="1" />
        </svg>
      </button>
      <div className="t-summary-menu"><SummaryText parts={parts} /></div>
    </span>
  );
}

// Phones get a separate info button at the end of its row, opening the text in a sheet
function MobileTip({ text, title, glyph = "?", className }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={className ? `m-info-btn ${className}` : "m-info-btn"} aria-label={title ? `About ${title}` : "More info"}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen(true); }}>{glyph}</button>
      {open && <MobileSheet onClose={() => setOpen(false)} title={title} className="m-sheet--tip">{text}</MobileSheet>}
    </>
  );
}

export function Tip(props) {
  return IS_MOBILE ? <MobileTip {...props} /> : <DesktopTip {...props} />;
}

function DesktopTip({ text }) {
  const [visible, setVisible] = useState(false);
  const [tipStyle, setTipStyle] = useState({ top: 0, left: 0, opacity: 0 });
  const badgeRef = useRef(null);
  const tipRef = useRef(null);

  useLayoutEffect(() => {
    if (!visible || !badgeRef.current || !tipRef.current) return;
    const badge = badgeRef.current.getBoundingClientRect();
    const tip = tipRef.current.getBoundingClientRect();
    const GAP = 6;
    const PAD = 8;

    let top = badge.top - tip.height - GAP;
    let left = badge.left + badge.width / 2 - tip.width / 2;

    if (top < PAD) top = badge.bottom + GAP;
    if (left < PAD) left = PAD;
    if (left + tip.width > window.innerWidth - PAD) left = window.innerWidth - tip.width - PAD;

    setTipStyle({ top, left, opacity: 1 });
  }, [visible]);

  return (
    <span
      ref={badgeRef}
      onMouseEnter={() => { setTipStyle(s => ({ ...s, opacity: 0 })); setVisible(true); }}
      onMouseLeave={() => setVisible(false)}
      style={{
        display: "inline-flex", alignItems: "center", justifyContent: "center",
        width: 14, height: 14, borderRadius: "50%", border: "1px solid var(--t-btn-bdr)",
        background: "var(--t-btn)",
        fontSize: 10, color: "var(--t-btn-fg)", cursor: "help", flexShrink: 0,
        marginLeft: 0, userSelect: "none",
      }}
    >
      ?
      {visible && (
        <div ref={tipRef} style={{
          position: "fixed",
          top: tipStyle.top,
          left: tipStyle.left,
          opacity: tipStyle.opacity,
          background: "var(--t-text)",
          color: "var(--t-bg)",
          fontSize: 12,
          padding: "6px 10px",
          borderRadius: "var(--t-r)",
          maxWidth: 240,
          zIndex: 9999,
          pointerEvents: "none",
          lineHeight: 1.45,
          boxShadow: "0 2px 10px rgba(0,0,0,0.20)",
          whiteSpace: "normal",
          wordBreak: "break-word",
        }}>
          {text}
        </div>
      )}
    </span>
  );
}

// Disc and letter live in one SVG so they rasterise as a single unit, since a CSS circle
// and a small glyph snap to the pixel grid by different rules and the letter drifts
// These are glyph outlines lifted out of the body font and placed dead centre on the disc,
// so nothing is measured or hinted at draw time, and they need regenerating if it changes
const DISC_GLYPHS = {
  A: "M4.002 10.006 6.276 3.994H7.726L9.998 10.006H8.571L8.191 8.889H5.809L5.429 10.006ZM6.164 7.817H7.829L6.993 5.375Z",
  D: "M4.319 10.006V3.994H6.235Q7.004 3.994 7.637 4.155Q8.27 4.316 8.728 4.671Q9.185 5.026 9.433 5.598Q9.681 6.17 9.681 6.998Q9.681 7.84 9.431 8.417Q9.18 8.994 8.717 9.344Q8.254 9.694 7.627 9.85Q6.999 10.006 6.235 10.006ZM5.633 8.9H6.254Q6.699 8.9 7.079 8.822Q7.458 8.744 7.737 8.541Q8.015 8.338 8.171 7.964Q8.327 7.59 8.327 6.998Q8.327 6.408 8.171 6.031Q8.015 5.654 7.733 5.448Q7.451 5.242 7.075 5.163Q6.699 5.085 6.254 5.085H5.633Z",
  N: "M4.313 10.006V3.994H6.017L8.417 8.433V3.994H9.687V10.006H7.984L5.583 5.562V10.006Z",
  M: "M3.68 10.006V3.994H5.683L7.0 8.418L8.331 3.994H10.32V10.006H9.036V5.205L7.547 10.006H6.44L4.957 5.205V10.006Z",
};

// How far the letters sit off dead centre, in the same units the paths are drawn in, where
// DISC_DROP moves all three together and a letter can take its own sideways nudge on top
const DISC_DROP = 0;
const DISC_SHIFT = { D: 0.15 };

function LetterDisc({ letter, fill, style }) {
  const clip = "disc" + useId().replace(/[^a-zA-Z0-9]/g, "");
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" role="img" aria-hidden="true"
      style={{ flexShrink: 0, verticalAlign: "middle", display: "inline-block", ...style }}>
      <clipPath id={clip}><circle cx="7" cy="7" r="7" /></clipPath>
      <circle cx="7" cy="7" r="7" fill={fill} />
      {/* The same darker underside the buttons wear, drawn inside the disc so the letter never moves */}
      <g clipPath={`url(#${clip})`}>
        <circle cx="7" cy="7" r="7" fill="var(--t-key-bdr)" />
        <circle cx="7" cy="5" r="7" fill={fill} />
      </g>
      <path d={DISC_GLYPHS[letter]} fill="var(--t-accent-fg)"
        transform={`translate(${DISC_SHIFT[letter] ?? 0} ${DISC_DROP})`} />
    </svg>
  );
}

export function GroupTypeBadge({ type }) {
  const nb = type === "notebook";
  return (
    <LetterDisc
      letter={nb ? "N" : "D"}
      fill={nb ? "color-mix(in srgb, var(--t-plum) 75%, #000)" : "color-mix(in srgb, var(--t-blue) 75%, #000)"}
      style={{ marginLeft: 4 }}
    />
  );
}

const DECK_STATE = {
  deleted:  { letter: "D", fill: "var(--t-red-2)",  title: "Deck deleted" },
};

// The state of a whole deck's stats, shown as a colored disc beside its name
export function DeckStateBadge({ state }) {
  const s = DECK_STATE[state];
  if (!s) return null;
  return (
    <span title={s.title} style={{ display: "inline-flex", flexShrink: 0 }}>
      <LetterDisc letter={s.letter} fill={s.fill} />
    </span>
  );
}

const URL_PATTERN = /(https?:\/\/[^\s]+|www\.[^\s]+)/gi;

// Renders free text with any pasted links turned into clickable links
export function Linkify({ text }) {
  if (!text) return null;
  return (
    <>
      {text.split(URL_PATTERN).map((part, i) => {
        if (i % 2 === 0) return part;
        // Trailing punctuation reads as sentence punctuation, not as part of the link
        const trimmed = part.replace(/[.,;:!?)\]]+$/, "");
        const tail = part.slice(trimmed.length);
        return (
          <span key={i}>
            <a
              href={trimmed}
              className="t-inline-link"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                openLink(trimmed);
              }}>
              {trimmed}
            </a>
            {tail}
          </span>
        );
      })}
    </>
  );
}

// Full-info resource card, shared by Stats and the study page
const RESOURCE_SCOPES = [
  { key: "all", label: "All" },
  { key: "name", label: "Name" },
  { key: "resource_type", label: "Type" },
  { key: "notes", label: "Notes" },
];

// A page's empty card
export function EmptyState({ title, children }) {
  return (
    <div className="hp-empty-state t-empty-state">
      <div className="hp-empty-title">{title}</div>
      <div className="hp-empty-sub">{children}</div>
    </div>
  );
}

// Stands where a list would be when it couldn't be read, so it never looks deleted
export function LoadFailed({ what, onRetry }) {
  return (
    <EmptyState title={`Couldn't load your ${what}`}>
      Nothing was deleted.
      <span className="t-retry"><button onClick={onRetry}>Try Again</button></span>
    </EmptyState>
  );
}

// The page's create button drawn inline in empty-state copy
export function AddGlyph({ family }) {
  return <span className={`t-add-glyph t-add-glyph--${family}`} role="img" aria-label="plus">+</span>;
}

// Matches SQLite NOCASE ordering
export const nocase = (str) => (str ?? "").replace(/[A-Z]/g, c => c.toLowerCase());

// Decks before notebooks, then by name like the backend orders them
export const byGroupOrder = (a, b) => (a.group_type ?? "deck").localeCompare(b.group_type ?? "deck")
    || (nocase(a.name) < nocase(b.name) ? -1 : nocase(a.name) > nocase(b.name) ? 1 : 0);

export const resourceMatches = (r, query, scopes) => {
  const q = query.trim().toLowerCase();
  const keys = scopes.has("all") ? ["name", "resource_type", "notes", "url"] : [...scopes];
  return !q || keys.some(k => (r[k] || "").toLowerCase().includes(q));
};

// Search box plus field pills, where All stands alone and clearing every field falls back to it
export function ResourceSearch({ query, setQuery, scopes, setScopes, count, children }) {
  const toggle = (key) => setScopes(prev => {
    if (key === "all") return new Set(["all"]);
    const next = new Set(prev);
    next.delete("all");
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next.size === 0 ? new Set(["all"]) : next;
  });
  // A short list on a phone is quicker to scan than to search
  if (IS_MOBILE && count <= 5 && !query) return children ? <div className="todo-filters res-search">{children}</div> : null;
  return (
    <div className="todo-filters res-search">
      <input type={IS_MOBILE ? "search" : "text"} className="todo-search-input" placeholder="Search resources..."
        value={query} onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Escape") setQuery(""); }} />
      <div className="todo-filter-seg">
        {RESOURCE_SCOPES.map(s => (
          <button key={s.key} className={scopes.has(s.key) ? "active" : ""} onClick={() => toggle(s.key)}>{s.label}</button>
        ))}
      </div>
      {children}
    </div>
  );
}

const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

// A name whose arrow is tied to its last letter, so the two always share a line
export function LinkedName({ name, className, children }) {
  const text = cutText(name ?? "").trimEnd();
  if (!children || !text) return <><span className={className}>{text}</span>{children}</>;
  const letters = graphemes ? Array.from(graphemes.segment(text), s => s.segment) : Array.from(text);
  const last = letters[letters.length - 1];
  return (
    <>
      <span className={className}>{text.slice(0, -last.length)}</span>
      <span className="t-name-end"><span className={className}>{last}</span>{children}</span>
    </>
  );
}

// A resource's type after its name, dropping to the next line only when it doesn't fit
export function ResourceType({ type }) {
  return <><span className="st-resource-card-gap"> </span><span className="st-resource-card-type">{type}</span></>;
}

export function ResourceCard({ res }) {
  const openResource = () => res.url && openLink(res.url);
  return (
    <div className="st-resource-card" onClick={IS_MOBILE && res.url ? (e) => { if (!e.target.closest("a")) openResource(); } : undefined}>
      <div className="st-resource-card-head">
        <LinkedName name={res.name} className="st-resource-card-name">
          {res.url && <span className="t-open-arrow st-resource-card-url" onClick={IS_MOBILE ? undefined : openResource}><Glyph c="↗" /></span>}
        </LinkedName>
        {res.resource_type && <ResourceType type={res.resource_type} />}
      </div>
      {res.notes && <div className="st-resource-card-notes"><Linkify text={res.notes} /></div>}
    </div>
  );
}

// One striped bar for an entry's resources, decks and notebooks, where the family shows in
// the stripe alone and the arrow appears only while the item is still reachable. A tagged
// notebook page rides along as a small number, and the arrow then opens straight to it
export function ItemBar({ name, family, url, onOpen, pageNumber = null, dead = false }) {
  const clickable = !!url || !!onOpen;
  const open = (e) => {
    e.stopPropagation();
    if (url) openLink(url);
    else onOpen?.();
  };
  return (
    <div className={`st-item-bar st-item-bar--${family}${dead ? " st-item-bar--dead" : ""}`} onClick={IS_MOBILE && clickable ? open : undefined}>
      {IS_MOBILE ? (
        <span className="m-item-line">
          <LinkedName name={name} className="st-item-bar-name">
            {clickable && <span className="t-open-arrow st-item-bar-arrow"><Glyph c="↗" /></span>}
          </LinkedName>
          {pageNumber != null && <> <span className="nbtag-badge">p.{pageNumber}</span></>}
        </span>
      ) : (
        <>
          <span className="st-item-bar-name">{name}</span>
          {clickable && <span className="t-open-arrow st-item-bar-arrow" onClick={open}><Glyph c="↗" /></span>}
          {pageNumber != null && <span className="nbtag-badge">p.{pageNumber}</span>}
        </>
      )}
    </div>
  );
}

// Closes an inline menu on any click outside its picker, and on opening picks which edge it
// hangs from. It grows left from the trigger's right edge unless that would run it past the left
// of the window or of the pane it sits in, then it grows right instead
function useInlineMenu(open, setOpen, wrapRef, width = 264) {
  const [fromLeft, setFromLeft] = useState(false);
  useMenuInView(open, wrapRef);
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!open || !wrap) return;
    let bound = 8;
    for (let p = wrap.parentElement; p && p !== document.body; p = p.parentElement) {
      if (getComputedStyle(p).overflowX !== "visible") { bound = Math.max(bound, p.getBoundingClientRect().left); break; }
    }
    const r = wrap.getBoundingClientRect();
    setFromLeft(r.right - Math.max(width, r.width) < bound);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- measured once each time the menu opens
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the ref and the setter are stable
  }, [open]);
  return fromLeft ? " unit-picker-menu--left" : "";
}

const MENU_GAP = 6;
const MENU_EDGE = 8;
const MENU_FLOOR = 14;

// Pins a picker menu to its trigger with fixed coordinates so it renders over any container.
// It hangs from the trigger's right edge (or left with growRight), opens down unless there is
// more room above, and closes on any click outside both the trigger and the menu
export function useFloatingMenu(open, onClose, wrapRef, { width = 264, matchWidth = false, growRight = false, preferUp = false, shiftUp = false } = {}) {
  const menuRef = useRef(null);
  const dirRef = useRef(null);
  if (IS_MOBILE) menuRef.close = onClose;

  useLayoutEffect(() => {
    if (!open) { dirRef.current = null; return; }
    if (IS_MOBILE) return;
    const place = () => {
      const wrap = wrapRef.current, menu = menuRef.current;
      if (!wrap || !menu) return;
      const r = wrap.getBoundingClientRect();
      const vw = window.innerWidth, vh = window.innerHeight;
      const w = Math.min(matchWidth ? Math.max(width, r.width) : width, vw - MENU_EDGE * 2);
      let left = growRight ? r.left : r.right - w;
      if (left < MENU_EDGE) left = r.left;
      if (left + w > vw - MENU_EDGE) left = r.right - w;
      left = Math.min(Math.max(left, MENU_EDGE), vw - MENU_EDGE - w);
      // On a page the navbar is the top edge, over a popup it is the window
      const navBottom = wrap.closest(".hp-overlay, .app-nav") ? 0 : document.querySelector(".app-nav")?.getBoundingClientRect().bottom ?? 0;
      const ceil = navBottom + MENU_EDGE;
      const below = vh - r.bottom - MENU_GAP - MENU_FLOOR;
      const above = r.top - MENU_GAP - ceil;
      if (dirRef.current == null) {
        const h = menu.scrollHeight;
        dirRef.current = preferUp
          ? (h <= above || above >= below ? "up" : "down")
          : (h <= below || (shiftUp ? h > above : below >= above) ? "down" : "up");
      }
      const up = dirRef.current === "up";
      let top = r.bottom + MENU_GAP;
      let maxHeight = Math.max(up ? above : below, 80);
      // With shiftUp, a menu that outgrows its side slides past its button to stay whole
      if (shiftUp) {
        Object.assign(menu.style, { top: `${top}px`, bottom: "auto", maxHeight: "none" });
        const floor = vh - MENU_FLOOR, h = menu.offsetHeight;
        // Past that edge it scrolls away with its button
        top = up
          ? Math.max(r.top - MENU_GAP - h, Math.min(ceil, r.top))
          : Math.min(top, Math.max(ceil, floor - h));
        maxHeight = floor - Math.max(top, ceil);
      }
      const pinTop = shiftUp || !up;
      Object.assign(menu.style, {
        left: `${left}px`,
        width: `${w}px`,
        top: pinTop ? `${top}px` : "auto",
        bottom: pinTop ? "auto" : `${vh - r.top + MENU_GAP}px`,
        maxHeight: `${maxHeight}px`,
      });
      // The part that reaches the navbar goes under it
      const hidden = navBottom - menu.getBoundingClientRect().top;
      menu.style.clipPath = navBottom && hidden > 0 ? `inset(${hidden}px -40px -40px)` : "";
    };
    place();
    const ro = new ResizeObserver(place);
    if (menuRef.current) ro.observe(menuRef.current);
    // A menu held to a max height never resizes itself, so rows that come and go are watched too
    const mo = shiftUp && menuRef.current ? new MutationObserver(place) : null;
    mo?.observe(menuRef.current, { childList: true, subtree: true });
    if (wrapRef.current) ro.observe(wrapRef.current);
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      ro.disconnect();
      mo?.disconnect();
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- placement options are fixed per menu and read on open
  }, [open]);

  useEffect(() => {
    if (!open || IS_MOBILE) return;
    const onDoc = (e) => {
      if (wrapRef.current?.contains(e.target) || menuRef.current?.contains(e.target)) return;
      onClose();
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- every caller's onClose only clears state or reads a ref
  }, [open]);

  return menuRef;
}

// Wraps an inline menu in a bottom sheet on phones and leaves it as is on desktop
export function asSheet(menu, onClose, title) {
  if (!IS_MOBILE) return menu;
  return <MobileSheet onClose={onClose} title={title} className="m-sheet--picker">{menu}</MobileSheet>;
}

// Renders a floating picker menu at the page level so no scrolling container clips it
export function FloatingMenu({ menuRef, className, title, children }) {
  if (IS_MOBILE) return <MobileSheet menuRef={menuRef} onClose={() => menuRef.close?.()} className={className} title={title}>{children}</MobileSheet>;
  return createPortal(<div ref={menuRef} className={className}>{children}</div>, document.body);
}

// Picker for tagging one page of a notebook on a logged todo, shared by the three logging
// flows. Pages are numbered by the same order the notebook shows them, so the number a user
// picks is the number they see. Empty page_id means no tag
export function NotebookPageTag({ notebookId, pageId, onChange }) {
  const [pages, setPages] = useState([]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapRef = useRef(null);

  useEffect(() => {
    let alive = true;
    loggedInvoke("get_pages", { notebookId })
      .then(rows => { if (alive) setPages(rows); })
      .catch(e => logError("get_pages", e));
    return () => { alive = false; };
  }, [notebookId]);

  const side = useInlineMenu(open && !IS_MOBILE, setOpen, wrapRef);
  const closeSheet = () => { setOpen(false); setQuery(""); };

  const idx = pages.findIndex(p => p.id === pageId);
  const current = idx !== -1 ? pages[idx] : null;
  const q = query.trim().toLowerCase();
  const filtered = q ? pages.filter(p => (p.title || "").toLowerCase().includes(q)) : pages;

  return (
    <div className="unit-picker" ref={wrapRef}>
      <div className="unit-picker-control">
        <button type="button" className={`unit-picker-select${current ? " has-unit" : ""}`}
          onClick={() => setOpen(o => !o)}>
          <span className="unit-picker-select-label">
            {current ? `p.${idx + 1} ${current.title || "Untitled"}` : "Tag a page"}
          </span>
          {current
            ? <span className="unit-picker-clear" title="Clear page"
                onClick={(e) => { e.stopPropagation(); onChange(null); }}>×</span>
            : <span className="unit-picker-caret"><Caret open={open} menu /></span>}
        </button>
      </div>

      {open && asSheet(
        <div className={`unit-picker-menu${side}`}>
          {pages.length > (IS_MOBILE ? 8 : 1) && (
            <input type={IS_MOBILE ? "search" : "text"} className="unit-picker-search" autoFocus={!IS_MOBILE} placeholder="Find a page..."
              value={query} onChange={e => setQuery(e.target.value)} />
          )}
          <div className="unit-picker-list">
            {filtered.length === 0 && <div className="unit-picker-hint">No pages.</div>}
            {filtered.map(p => (
              <div key={p.id} className={`unit-picker-row${p.id === pageId ? " active" : ""}`}>
                <button type="button" className={`unit-picker-opt${p.id === pageId ? " active" : ""}`}
                  onClick={() => { onChange(p.id); setOpen(false); setQuery(""); }}>
                  <span className="unit-picker-count">p.{pages.indexOf(p) + 1}</span>
                  <span className="unit-picker-optname">{p.title || "Untitled"}</span>
                </button>
              </div>
            ))}
          </div>
        </div>,
        closeSheet,
        "Tag a page",
      )}
    </div>
  );
}

// Single-choice dropdown that wears the same chrome as the unit and page pickers, so every menu
// in the app matches instead of falling back to a native select. Pass a flat `options` list or
// named `groups`, each option being { value, label }. `emptyOption` adds a leading row for the
// unselected choice, and the trigger falls back to `placeholder` when nothing is picked
export function SelectMenu({
  value, onChange, options, groups, placeholder = "Select...", emptyOption,
  searchThreshold = 1, searchPlaceholder = "Search...", dropUp = false, floating = false,
  emptyHint = "Nothing to pick", className = "", sheetTitle,
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapRef = useRef(null);

  const groupList = groups ?? (options ? [{ label: null, options }] : []);
  const allOptions = groupList.flatMap(g => g.options);
  const selected = allOptions.find(o => o.value === value) || null;
  const atEmpty = emptyOption && value === emptyOption.value;

  const float = floating || IS_MOBILE;
  const side = useInlineMenu(open && !float, setOpen, wrapRef);
  // A floating menu renders at the page level so a long list can run past a small popup
  const menuRef = useFloatingMenu(open && float, () => setOpen(false), wrapRef, { matchWidth: true, preferUp: dropUp });
  const showSearch = allOptions.length > (IS_MOBILE ? Math.max(searchThreshold, 8) : searchThreshold);

  const q = query.trim().toLowerCase();
  const shownGroups = q
    ? groupList
        .map(g => ({ ...g, options: g.options.filter(o => String(o.label).toLowerCase().includes(q)) }))
        .filter(g => g.options.length > 0)
    : groupList;

  const choose = (v) => { onChange(v); setOpen(false); setQuery(""); };
  const triggerLabel = selected ? selected.label : (emptyOption ? emptyOption.label : placeholder);

  return (
    <div className={`unit-picker${className ? " " + className : ""}`} ref={wrapRef}>
      <div className="unit-picker-control">
        <button type="button" className={`unit-picker-select${selected ? " has-unit" : ""}`}
          onClick={() => setOpen(o => !o)}>
          <span className="unit-picker-select-label">{triggerLabel}</span>
          <span className="unit-picker-caret"><Caret open={open} menu /></span>
        </button>
      </div>

      {open && (
        float ? (
          <FloatingMenu menuRef={menuRef} className={IS_MOBILE ? "unit-picker-menu select-menu floating-menu m-sheet--pick" : "unit-picker-menu select-menu floating-menu"}
            title={IS_MOBILE ? sheetTitle ?? (placeholder.startsWith("Select a") ? placeholder.replace("...", "") : undefined) : undefined}>
          {showSearch && (
            <input type={IS_MOBILE ? "search" : "text"} className="unit-picker-search" autoFocus={!IS_MOBILE} placeholder={searchPlaceholder}
              value={query} onChange={e => setQuery(e.target.value)} />
          )}
          <div className="unit-picker-list">
            {emptyOption && !q && (
              <div className={`unit-picker-row${atEmpty ? " active" : ""}`}>
                <button type="button" className={`unit-picker-opt${atEmpty ? " active" : ""}`}
                  onClick={() => choose(emptyOption.value)}>
                  <span className="unit-picker-optname">{emptyOption.label}</span>
                </button>
              </div>
            )}
            {shownGroups.map((g, gi) => (
              <div key={g.label ?? gi} className="unit-picker-optgroup">
                {g.label != null && <div className="unit-picker-grouphead">{g.label}</div>}
                {g.options.map(o => (
                  <div key={o.value} className={`unit-picker-row${o.value === value ? " active" : ""}`}>
                    <button type="button" className={`unit-picker-opt${o.value === value ? " active" : ""}`}
                      onClick={() => choose(o.value)}>
                      <span className="unit-picker-optname">{o.label}</span>
                    </button>
                  </div>
                ))}
              </div>
            ))}
            {allOptions.length === 0 && <div className="unit-picker-hint">{emptyHint}</div>}
            {allOptions.length > 0 && shownGroups.length === 0 && <div className="unit-picker-hint">No matches.</div>}
          </div>
          </FloatingMenu>
        ) : (
          <div className={`unit-picker-menu select-menu${side}${dropUp ? " unit-picker-menu--up" : ""}`}>
          {showSearch && (
            <input type="text" className="unit-picker-search" autoFocus placeholder={searchPlaceholder}
              value={query} onChange={e => setQuery(e.target.value)} />
          )}
          <div className="unit-picker-list">
            {emptyOption && !q && (
              <div className={`unit-picker-row${atEmpty ? " active" : ""}`}>
                <button type="button" className={`unit-picker-opt${atEmpty ? " active" : ""}`}
                  onClick={() => choose(emptyOption.value)}>
                  <span className="unit-picker-optname">{emptyOption.label}</span>
                </button>
              </div>
            )}
            {shownGroups.map((g, gi) => (
              <div key={g.label ?? gi} className="unit-picker-optgroup">
                {g.label != null && <div className="unit-picker-grouphead">{g.label}</div>}
                {g.options.map(o => (
                  <div key={o.value} className={`unit-picker-row${o.value === value ? " active" : ""}`}>
                    <button type="button" className={`unit-picker-opt${o.value === value ? " active" : ""}`}
                      onClick={() => choose(o.value)}>
                      <span className="unit-picker-optname">{o.label}</span>
                    </button>
                  </div>
                ))}
              </div>
            ))}
            {allOptions.length === 0 && <div className="unit-picker-hint">{emptyHint}</div>}
            {allOptions.length > 0 && shownGroups.length === 0 && <div className="unit-picker-hint">No matches.</div>}
          </div>
          </div>
        )
      )}
    </div>
  );
}

// A button that opens a floating list of actions, running the one picked
export function ActionMenu({ label, actions, disabled = false, className = "", width = 180, dropUp = false, askTitle }) {
  const [open, setOpen] = useState(false);
  // An action with confirm text asks it in a popup first
  const [asking, setAsking] = useState(null);
  const close = () => setOpen(false);
  const wrapRef = useRef(null);
  const menuRef = useFloatingMenu(open, close, wrapRef, { width, preferUp: dropUp });
  return (
    <span ref={wrapRef} style={{ display: "inline-flex" }}>
      <button type="button" className={className} disabled={disabled} onClick={() => { setOpen(o => !o); }}>
        {label} <span className="unit-picker-caret" style={{ color: "inherit" }}><Caret open={open} menu /></span>
      </button>
      {open && !disabled && (
        <FloatingMenu menuRef={menuRef} className={IS_MOBILE ? "unit-picker-menu select-menu floating-menu m-sheet--pick" : "unit-picker-menu select-menu floating-menu"} title={IS_MOBILE ? label : undefined}>
          <div className="unit-picker-list">
            {actions.map(a => (
              <div key={a.key} className="unit-picker-row">
                <button type="button" className={"unit-picker-opt"} disabled={a.disabled} title={a.title}
                  onClick={() => {
                    close();
                    if (a.confirm) { once(() => setAsking(a)); return; }
                    a.onPick();
                  }}>
                  <span className="unit-picker-optname">{a.label}</span>
                  {IS_MOBILE && a.disabled && a.title && <span className="m-opt-note">{a.title}</span>}
                </button>
              </div>
            ))}
          </div>
        </FloatingMenu>
      )}
      {asking && <AskPopup title={askTitle} danger={asking.danger} onYes={() => { setAsking(null); asking.onPick(); }} onNo={() => setAsking(null)}>{asking.confirm}</AskPopup>}
    </span>
  );
}

// Full-screen blocker for operations that must not be interrupted, sitting under the toast
// layer so error toasts stay readable
export function BusyOverlay({ title, note }) {
  return (
    <div className="busy-overlay">
      <div className="busy-overlay-card">
        <div className="busy-spinner" />
        <div className="busy-overlay-title">{title}</div>
        {note && <div className="busy-overlay-note">{note}</div>}
      </div>
    </div>
  );
}

const WAITS = { date: "Moving to today's date...", import: "Importing your deck..." };

export function WaitOverlay({ what }) {
  return <BusyOverlay title={WAITS[what]} note="Keep Toast open until this finishes." />;
}

// Shows the wait message only when the work takes long enough to notice
export async function whileWaiting(show, what, work) {
  const timer = setTimeout(() => show(what), 500);
  try { return await work(); } finally {
    clearTimeout(timer);
    show(null);
  }
}

// The round add button in a landing header and its create popup, where the parent owns the
// open state so this and the other header buttons can cancel each other
export function CreateMenu({ open, onToggle, value, onChange, onCreate, title, placeholder }) {
  // On phones the sheet registers its own back step
  useMobileBack(open && !IS_MOBILE, onToggle);
  return (
    <span className="t-add-wrap">
      <button className={`t-add-btn${open ? " open" : ""}`} title={title} aria-label={title}
        onClick={onToggle}>+</button>
      {open && IS_MOBILE && (
        <RenameSheet title={title} value={value} onChange={onChange} onSave={onCreate} onCancel={onToggle} action="Create" placeholder={placeholder} />
      )}
      {open && !IS_MOBILE && (
        <div className="t-add-menu">
          <div className="t-add-menu-title">{title}</div>
          <input autoFocus maxLength={NAME_MAX} value={value} placeholder={placeholder}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") onCreate(); if (e.key === "Escape") onToggle(); }} />
          <div className="t-add-menu-actions">
            <button className="primary" onClick={onCreate}>+ Create</button>
            <button onClick={onToggle}>Cancel</button>
          </div>
        </div>
      )}
    </span>
  );
}

export function CardMenu({ items, glyph = "⋯", label = "Card actions", tone, title }) {
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(null);
  const close = () => setOpen(false);
  return (
    <span className={`card-menu${tone ? " card-menu--" + tone : ""}`}>
      <button className="card-menu-btn" aria-label={label}
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}>{glyph}</button>
      {open && (
        <MobileSheet onClose={close} title={title} className={`m-sheet--actions${tone ? " card-menu--" + tone : ""}`}>
          {items.filter(Boolean).map((it) => {
            return (
              <button key={it.label} className={`card-menu-item${it.danger ? " danger" : ""}`}
                disabled={it.disabled}
                onClick={(e) => {
                  e.stopPropagation();
                  close();
                  if (it.confirm) { once(() => setAsking(it)); return; }
                  it.onClick();
                }}>
                <span>{it.label}</span>
                {(it.disabled ? it.note : it.hint) && <span className="m-opt-note">{it.disabled ? it.note : it.hint}</span>}
              </button>
            );
          })}
        </MobileSheet>
      )}
      {asking && <AskPopup title={title} danger={asking.danger} onYes={() => { setAsking(null); asking.onClick(); }} onNo={() => setAsking(null)}>{asking.confirm}</AskPopup>}
    </span>
  );
}

export function HdrInfo({ items }) {
  const list = items.filter(Boolean);
  if (list.length === 0) return null;
  if (!IS_MOBILE) return <span className="hdr-context">{list.join(" · ")}</span>;
  return <HdrInfoPop list={list} />;
}

function HdrInfoPop({ list }) {
  const [open, setOpen] = useState(false);
  useMobileBack(open, () => setOpen(false));
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const away = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  return (
    <span className="hdr-info" ref={ref}>
      <button className="hdr-btn hdr-info-btn" aria-label="Details" onClick={() => setOpen((o) => !o)}>
        <span className="hdr-btn-ico" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14">
            <circle cx="12" cy="5" r="2.4" />
            <rect x="9.6" y="9.5" width="4.8" height="11.5" rx="1.2" />
          </svg>
        </span>
      </button>
      {open && <span className="hdr-info-pop">{list.join(", ")}</span>}
    </span>
  );
}

export function HdrBtn({ className, label, icon, onClick, children }) {
  if (!IS_MOBILE) return <button className={className} onClick={onClick}>{children}</button>;
  return (
    <button className={`${className ? className + " " : ""}hdr-btn`} aria-label={label} onClick={onClick}>
      <span className="hdr-btn-ico" aria-hidden="true">{icon}</span>
    </button>
  );
}


// The one Yes/No pair every confirm in the app uses, so spacing and colours never drift
// Drags a bottom panel taller from its handle, where moves under 4px stay a click
export function startHeightDrag(e, { startHeight, min, max, movedRef, onMove, onEnd }) {
    const startY = e.clientY;
    let moved = false;
    movedRef.current = false;
    const heightAt = (ev) => Math.min(max, Math.max(min, startHeight + (startY - ev.clientY)));
    const move = (ev) => {
        if (!moved && Math.abs(ev.clientY - startY) < 4) return;
        moved = true;
        movedRef.current = true;
        onMove(heightAt(ev));
    };
    const up = (ev) => {
        document.removeEventListener("mousemove", move);
        document.removeEventListener("mouseup", up);
        onEnd?.(heightAt(ev), moved);
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
    e.preventDefault();
}

// The scrolling part of a popup, so its button bar below stays in view. Phones pin the bar itself
export const PopupBody = ({ children }) => IS_MOBILE ? children : <div className="hp-popup-body">{children}</div>;

// A question over the whole page, a sheet on phones, with the item's name as its title
export function AskPopup({ title, children, danger = false, ok = false, onYes, onNo, onCancel }) {
  // Backing out never answers, so it cancels where a question offers that
  const back = onCancel ?? onNo;
  useMobileBack(true, back);
  const boxRef = useRef(null);
  // Focus leaves the field or button behind, so Enter can't press it again
  useEffect(() => { boxRef.current?.focus(); }, []);
  return createPortal(
    <div className="hp-overlay ask-overlay" onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") back(); }}>
      <div className="hp-popup ask-popup" ref={boxRef} tabIndex={-1} role="alertdialog">
        {IS_MOBILE && <SheetGrab onClose={back} />}
        <PopupBody>
          <div className="hp-popup-title">{title}</div>
          <div className="ask-text">{children}</div>
        </PopupBody>
        <div className="hp-popup-actions">
          <button type="button" className={danger ? "danger" : "primary"} onClick={onYes}>{ok ? "OK" : "Yes"}</button>
          {!ok && <button type="button" onClick={onNo}>No</button>}
          {onCancel && <button type="button" onClick={onCancel}>Cancel</button>}
        </div>
      </div>
    </div>,
    document.body);
}

// "3 cards" or "1 card"
export const countOf = (n, one, many = one + "s") => `${n.toLocaleString()} ${n === 1 ? one : many}`;
export const Count = ({ n, one, many }) => <b className="t-count">{countOf(n, one, many)}</b>;

// A red button that asks in a popup named after the item before it runs
export function ConfirmDelete({ onConfirm, label = "Delete", name, ask, disabled = false, title, className = "danger", glyph = null }) {
  const [asking, setAsking] = useState(false);
  return (
    <>
      <button type="button" className={className} disabled={disabled} title={title}
        aria-label={glyph ? label : undefined}
        onClick={(e) => { e.stopPropagation(); once(() => setAsking(true)); }}>{glyph ?? label}</button>
      {asking && <AskPopup title={name} danger onYes={() => { setAsking(false); onConfirm(); }} onNo={() => setAsking(false)}>{ask}</AskPopup>}
    </>
  );
}

// Scrolls a landing card that was just made into view once the list shows it
export function useRevealNew() {
  const wanted = useRef(null);
  useEffect(() => {
    if (wanted.current == null) return;
    const card = document.querySelector(`[data-item="${wanted.current}"]`);
    if (!card) return;
    wanted.current = null;
    card.scrollIntoView({ block: "center" });
  });
  return (id) => { wanted.current = id; };
}

// Phone rename: the same form sheet as the create and edit sheets
export function RenameSheet({ title, value, onChange, onSave, onCancel, action = "Save", placeholder }) {
  return (
    <MobileSheet title={title} className="m-sheet--form" onClose={onCancel}>
      <div className="m-rename">
        <div className="plan-form-sublabel">Name</div>
        <input maxLength={NAME_MAX} value={value} autoFocus placeholder={placeholder} onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") onSave(); }} />
        <div className="m-rename-actions">
          <button className="primary" onClick={onSave}>{action}</button>
          <button onClick={onCancel}>Cancel</button>
        </div>
      </div>
    </MobileSheet>
  );
}

// A filter pick: a field-like button that opens a list, or a sheet on phones
export function FilterDropdown({ label, active, groups, value, onSelect, className, sheetTitle }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  // The rows whose names were opened or closed by hand
  const [unfolded, setUnfolded] = useState({});
  const ref = useRef(null);
  useEffect(() => {
    if (!open || IS_MOBILE) return;
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);
  const close = () => { setOpen(false); setSearch(""); setUnfolded({}); };

  const q = search.trim().toLowerCase();
  // A row starts open when one of its names is picked, and while a search is on
  const isUnfolded = (it) => unfolded[it.value] ?? (!!q || it.names.some(n => n.value === value));
  // Match the label or any alternate spelling it carries
  const matches = (it) => it.label.toLowerCase().includes(q) || (it.alt ?? []).some(a => a.includes(q));
  const shownGroups = groups
    .map(g => ({ ...g, items: q ? g.items.filter(it => it.value !== "all" && matches(it)) : g.items }))
    .filter(g => g.items.length > 0);
  const total = groups.reduce((n, g) => n + g.items.filter(it => it.value !== "all").length, 0);

  return (
    <div className={`st-dd${className ? " " + className : ""}`} ref={ref}>
      <button className={`st-dd-btn${active ? " active" : ""}`} onClick={() => open ? close() : setOpen(true)}>
        <span className="st-dd-label">{label}</span>
        <span className="st-dd-caret"><Caret open={open} menu /></span>
      </button>
      {open && asSheet(
        <div className="st-dd-pop"><div className="st-dd-menu">
          {total > (IS_MOBILE ? 8 : 1) && (
            <input type={IS_MOBILE ? "search" : undefined} className="st-dd-search" placeholder="Search..." value={search} onChange={e => setSearch(e.target.value)} />
          )}
          {shownGroups.map((g, gi) => (
            <div key={gi} className="st-dd-group">
              {g.title && <div className="st-dd-head">{g.title}</div>}
              {g.items.map(it => it.names ? (
                <div key={it.value} className="st-dd-nest">
                  <div className={`st-dd-nestrow${value === it.value ? " active" : ""}`}>
                    <button className="st-dd-opt" title={it.label} onClick={() => { onSelect(it.value); close(); }}>{it.label}</button>
                    <button className="st-dd-fold" aria-expanded={isUnfolded(it)}
                      onClick={() => { const next = !isUnfolded(it); setUnfolded(u => ({ ...u, [it.value]: next })); }}>
                      {it.names.length} names <Caret open={isUnfolded(it)} />
                    </button>
                  </div>
                  {isUnfolded(it) && it.names.map(n => (
                    <button key={n.value} className={`st-dd-opt st-dd-opt--name${value === n.value ? " active" : ""}`} title={n.label}
                      onClick={() => { onSelect(n.value); close(); }}><span>{n.label}</span> only</button>
                  ))}
                </div>
              ) : (
                <button key={it.value}
                  className={`st-dd-opt${it.dead ? " dead" : ""}${value === it.value ? " active" : ""}`} title={it.label}
                  onClick={() => { onSelect(it.value); close(); }}>{it.label}</button>
              ))}
            </div>
          ))}
          {shownGroups.length === 0 && <div className="st-dd-hint">No matches.</div>}
        </div></div>,
        close, sheetTitle,
      )}
    </div>
  );
}

// The archived marker on a session row
export function ArchivedBadge() {
  return <LetterDisc letter="A" fill="var(--t-text-3)" />;
}
