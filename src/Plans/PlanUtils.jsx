import { useState, useEffect, useReducer, useRef, useId } from "react";
import { weekOrder } from "../daySettings";
import { loggedInvoke, logError } from "../logger";
import { once } from "../once";
import { AskPopup, Count, FloatingMenu, useFloatingMenu } from "../UIUtils";
import DiscLetter from "../DiscLetter";
import CatDisc from "../mobile/CatDisc";
import { IS_MOBILE } from "../platform";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Rainbow categories muted to fit the cozy theme, each working as a white-text fill and as
// colored text on a light tint, with reading red kept off the deeper resource red
export const CATEGORIES = [
    { label: "Reading",    bit: 1,  color: "#C0392B" },  // red
    { label: "Writing",    bit: 2,  color: "#C2702A" },  // orange
    { label: "Speaking",   bit: 4,  color: "#B08A1F" },  // dark gold, a pale yellow wasn't legible
    { label: "Listening",  bit: 8,  color: "#4A8C5E" },  // green
    { label: "Vocabulary", bit: 16, color: "#3E6E96" },  // blue
    { label: "Grammar",    bit: 32, color: "#7A5E8A" },  // purple
    { label: "Culture",    bit: 64, color: "#8A6E55" },  // brown
];

// The built-in bits only, what carries over when a todo is copied from another plan
export const BUILTIN_CATEGORY_MASK = CATEGORIES.reduce((m, c) => m | c.bit, 0);
export const CUSTOM_CATEGORY_BITS = [128, 256];
const ALL_CATEGORY_BITS = [...CATEGORIES.map(c => c.bit), ...CUSTOM_CATEGORY_BITS];
export const CATEGORY_NAME_MAX = 12;

export const CATEGORY_SWATCHES = [
    ...CATEGORIES.map(c => c.color),
    "#A8485A", "#C0567F", "#B5553C", "#6B8A3A", "#2E7D7A", "#3E8AB0", "#4F5D9A", "#9A4E7E", "#5E6B73",
];

const planCats = new Map();
const catListeners = new Set();
const catChangeListeners = new Set();

export function useCategoryChanges(fn) {
    const ref = useRef(fn);
    ref.current = fn;
    useEffect(() => {
        const call = () => ref.current();
        catChangeListeners.add(call);
        return () => catChangeListeners.delete(call);
    }, []);
}

function mergePlanCategories(rows) {
    return rows.map(r => {
        const base = CATEGORIES.find(c => c.bit === r.bit);
        const defaultColor = base?.color ?? null;
        return { label: r.label, bit: r.bit, color: r.color ?? defaultColor ?? "#888888", defaultColor, custom: r.custom };
    });
}

export async function reloadPlanCategories(planId) {
    if (planId == null) return CATEGORIES;
    try {
        const cats = mergePlanCategories(await loggedInvoke("get_plan_categories", { planId }));
        planCats.set(planId, cats);
        catListeners.forEach(fn => fn());
        return cats;
    } catch (e) { logError("catch", e); return planCats.get(planId) ?? CATEGORIES; }
}

export function forgetPlanCategories(...planIds) {
    planIds.forEach(id => planCats.delete(id));
}

// How a deck is named in a plan's deck categories, old stat rows have no id
export const deckKey = (groupId) => `o:${groupId}`;
export const deckKeyOf = (row) => (row.origin_group_id != null ? deckKey(row.origin_group_id) : `n:${row.group_name}`);

const STORED_DECK_CATS = "stats-deck-cats:";
function storedDeckCatKeys() {
    try { return Object.keys(localStorage).filter(k => k.startsWith(STORED_DECK_CATS)); } catch { return []; }
}

// Older versions kept deck categories outside the database, this moves them in once
export async function importStoredDeckCats() {
    const keys = storedDeckCatKeys();
    for (const key of keys) {
        let masks = null;
        try { masks = JSON.parse(localStorage.getItem(key)); } catch { /* unreadable, dropped below */ }
        if (masks && typeof masks === "object" && !Array.isArray(masks)) {
            try { await loggedInvoke("import_deck_categories", { planId: Number(key.slice(STORED_DECK_CATS.length)), masks }); }
            catch (e) { logError("import_deck_categories", e); continue; }
        }
        localStorage.removeItem(key);
    }
    if (keys.length > 0) catChangeListeners.forEach(f => f());
}

// After a pull every plan is new, so choices still waiting to move go
export function forgetAllDeckCats() {
    storedDeckCatKeys().forEach(k => localStorage.removeItem(k));
}

export function usePlanCategories(planId) {
    const [, bump] = useReducer(x => x + 1, 0);
    useEffect(() => { catListeners.add(bump); return () => catListeners.delete(bump); }, []);
    useEffect(() => { if (planId != null && !planCats.has(planId)) reloadPlanCategories(planId); }, [planId]);
    return (planId != null && planCats.get(planId)) || CATEGORIES;
}

// The plan opened last on Home, Plans or Stats, which Stats starts on
const LAST_PLAN_KEY = "stats-last-plan";
export const getLastPlan = () => {
  try { return Number(localStorage.getItem(LAST_PLAN_KEY)); } catch { return null; }
};
export function useLastPlan(planId) {
  useEffect(() => {
    if (planId == null) return;
    try { localStorage.setItem(LAST_PLAN_KEY, String(planId)); } catch { /* storage unavailable */ }
  }, [planId]);
}

export function categoryColorMap(cats) {
    return Object.fromEntries(cats.map(c => [c.label, c.color]));
}

// Frequency helpers

export function computeFrequency(frequency) {
    let mask = 0;
    for (let i = 0; i < 7; i++) {
        if (frequency[i]) mask |= (1 << i);
    }
    return mask;
}

export function maskToArray(mask) {
    return Array.from({ length: 7 }, (_, i) => (mask & (1 << i)) !== 0);
}

// Category helpers

export function computeCategory(categoryArray) {
    let mask = 0;
    for (const bit of ALL_CATEGORY_BITS) {
        if (categoryArray[bit]) mask |= bit;
    }
    return mask;
}

export function maskToCategories(mask) {
    const result = {};
    for (const bit of ALL_CATEGORY_BITS) {
        result[bit] = (mask & bit) !== 0;
    }
    return result;
}

// Rebuilds a mask from a stat's category labels
export function categoryStringToMask(catStr, cats = CATEGORIES) {
    if (!catStr) return 0;
    const names = catStr.split(",").map(s => s.trim());
    let mask = 0;
    for (const { label, bit } of cats) {
        if (names.includes(label)) mask |= bit;
    }
    return mask;
}

// Shared components, where both pickers render the picker pill control from App.css

export function FrequencyPicker({ frequency, onChange }) {
    return (
        <div className={IS_MOBILE ? "picker-days" : undefined} style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
            {weekOrder().map(i => (
                <label key={DAYS[i]} className={`picker-pill${frequency[i] ? " active-accent" : ""}`}>
                    <input
                        type="checkbox"
                        checked={frequency[i]}
                        onChange={() => onChange(i)}
                        style={{ margin: 0 }}
                    />
                    {DAYS[i]}
                </label>
            ))}
        </div>
    );
}

// Every plan category as a lettered circle under the title, the card's own lit and the rest grey, phones only
export function CategoryDiscs({ mask, planId, hideIfNone = false }) {
    const cats = usePlanCategories(planId);
    if (cats.length === 0 || (hideIfNone && !cats.some(({ bit }) => mask & bit))) return null;
    return <span className="m-cat-row">{cats.map(({ label, bit, color }) => <CatDisc key={bit} label={label} color={color} off={!(mask & bit)} />)}</span>;
}

// A todo's or deck's categories: circles under the title on phones (a deck with none shows none), the labelled Categories section under the name on desktop
export function ItemCategories({ mask, planId, deck = false }) {
    const any = usePlanCategories(planId).some(({ bit }) => mask & bit);
    if (IS_MOBILE) return <CategoryDiscs mask={mask} planId={planId} hideIfNone={deck} />;
    if (!any) return null;
    return (
        <div className="todo-section">
            <div className="todo-section-label">Categories</div>
            <div className="todo-section-pills">
                <CategoryPills mask={mask} planId={planId} />
            </div>
        </div>
    );
}

// A todo's weekdays in week order, with every day spelled out unless everyDay names it
export function todoDays(frequency, everyDay) {
    if ((frequency & 127) === 127 && everyDay) return everyDay;
    return weekOrder().filter(i => (frequency & (1 << i)) !== 0).map(i => DAYS[i]).join(" · ");
}

// Solid colored category pills, matching the todo stats table header. With showAll the whole
// category set renders and the ones missing from the mask grey out, so a summary stays put
// while its unused or finished categories read as inactive
export function CategoryPills({ mask, labels, planId, style, small = false, abbrev = false, showAll = false, dotSize = 20 }) {
    const planCatsList = usePlanCategories(planId);
    const clipBase = "catdot" + useId().replace(/[^a-zA-Z0-9]/g, "");
    if (labels !== undefined) mask = categoryStringToMask(labels, planCatsList);
    const cats = showAll ? planCatsList : planCatsList.filter(({ bit }) => mask & bit);
    if (cats.length === 0) return null;
    // Phones show every category as the same 20px lettered circle
    const gap = IS_MOBILE || abbrev ? 4 : small ? 3 : 5;
    const disc = abbrev || IS_MOBILE;
    const size = IS_MOBILE ? 20 : abbrev ? dotSize : (small ? 16 : 20);
    const pill = ({ label, bit, color }) => {
        const active = (mask & bit) !== 0;
        const fill = active ? color : "var(--t-surface-2)";
        const fg = active ? "var(--t-btn-fg)" : "var(--t-silver)";
        return disc ? (
            <svg key={bit} width={size} height={size} viewBox="0 0 20 20"
                style={{ flexShrink: 0, display: "block" }}>
                <title>{label}</title>
                <clipPath id={clipBase + bit}><circle cx="10" cy="10" r="10" /></clipPath>
                <circle cx="10" cy="10" r="10" fill={fill} />
                {/* Only a lit category wears the 2px darker underside, drawn inside the disc so the letter keeps its place */}
                {active && (
                    <g clipPath={`url(#${clipBase + bit})`}>
                        <circle cx="10" cy="10" r="10" fill="var(--t-key-bdr)" />
                        <circle cx="10" cy={10 - 40 / size} r="10" fill={fill} />
                    </g>
                )}
                <DiscLetter label={label} fontSize="12" fill={fg} lift={IS_MOBILE && active ? 1 : 0} />
            </svg>
        ) : (
            <span key={bit} className={small ? undefined : "t-cat-pill"} style={{
                display: "inline-block", padding: small ? "0px 5px" : undefined, borderRadius: "var(--t-r-tab)",
                fontSize: small ? 8 : undefined, fontWeight: 600, background: fill, color: fg, whiteSpace: "nowrap",
                boxShadow: "var(--t-key-edge)",
            }}>
                {label}
            </span>
        );
    };
    return (
        <span style={{ display: "inline-flex", gap, flexWrap: "wrap", ...style }}>
            {cats.map(pill)}
        </span>
    );
}

const catErrorText = (e, fallback) => {
    const s = String(e);
    if (s.includes("already exists")) return "A category with that name already exists.";
    if (s.includes("too long")) return `Names can be at most ${CATEGORY_NAME_MAX} characters.`;
    if (s.includes("comma")) return "Names can't contain a comma.";
    if (s.includes("at most 2")) return "A plan can have 2 custom categories.";
    if (s.includes("only this category")) return "Some todos or entries have only this category. Give them another one first.";
    return fallback;
};

function Swatches({ value, onPick, defaultColor }) {
    const ref = useRef(null);
    // Opening on a row near the bottom scrolls the swatches into view instead of below the list
    useEffect(() => { ref.current?.scrollIntoView({ block: "nearest" }); }, []);
    return (
        <div className="cat-swatches" ref={ref}>
            {CATEGORY_SWATCHES.map(c => (
                <button key={c} type="button" title={c} className={`cat-swatch${value === c ? " active" : ""}`}
                    style={{ background: c }} onClick={() => onPick(c)} />
            ))}
            {defaultColor && value !== defaultColor && (
                <button type="button" className="st-btn-sm cat-swatch-reset" onClick={() => onPick(null)}>Reset</button>
            )}
        </div>
    );
}

function CategoryEditor({ planId, cats, categoryMap, onChange, onClose, anchorRef }) {
    const [draft, setDraft] = useState(() => cats.map(c => ({ ...c, key: c.bit })));
    const [removed, setRemoved] = useState([]);
    const [colorFor, setColorFor] = useState(null);
    const [pendingDel, setPendingDel] = useState(null);
    const [err, setErr] = useState("");
    const [saving, setSaving] = useState(false);
    const newKey = useRef(0);
    const dirtyRef = useRef(false);
    // A click outside only closes the panel when nothing is waiting to be saved
    const menuRef = useFloatingMenu(true, () => { if (!dirtyRef.current) onClose(); }, anchorRef, { growRight: true, shiftUp: true });

    const shade = d => d.color ?? d.defaultColor ?? "#888888";
    const original = bit => cats.find(c => c.bit === bit);
    const dirty = removed.length > 0 || draft.some(d => {
        if (d.bit == null) return true;
        const o = original(d.bit);
        return !o || d.label !== o.label || shade(d) !== o.color;
    });
    dirtyRef.current = dirty;

    const freeSlots = CUSTOM_CATEGORY_BITS.length - draft.filter(d => d.custom).length;
    const unusedSwatch = CATEGORY_SWATCHES.slice(CATEGORIES.length).find(c => !draft.some(x => shade(x) === c)) ?? CATEGORY_SWATCHES[CATEGORIES.length];
    const patch = (key, fields) => setDraft(ds => ds.map(d => d.key === key ? { ...d, ...fields } : d));

    const addDraft = () => {
        const key = `new${newKey.current++}`;
        setDraft(ds => [...ds, { key, bit: null, label: "", color: unusedSwatch, defaultColor: null, custom: true }]);
        setColorFor(key);
        setErr("");
    };
    const askDelete = async (d) => {
        setErr("");
        if (d.bit == null) { setDraft(ds => ds.filter(x => x.key !== d.key)); return; }
        try {
            const usage = await loggedInvoke("get_category_usage", { planId, bit: d.bit });
            if (usage.orphaned > 0) { setErr(catErrorText("only this category", "")); return; }
            const logs = usage.todos + usage.entries;
            const uses = logs + usage.decks > 0 && (
                <>
                    {logs > 0 && <Count n={logs} one="todo or entry" many="todos and entries" />}
                    {logs > 0 && usage.decks > 0 && " and "}
                    {usage.decks > 0 && <Count n={usage.decks} one="deck" />}
                </>
            );
            setPendingDel({ ...d, uses });
        } catch (e) { logError("catch", e); setErr("Couldn't check that category."); }
    };
    const confirmDelete = () => {
        const d = pendingDel;
        setPendingDel(null);
        setDraft(ds => ds.filter(x => x.key !== d.key));
        setRemoved(r => [...r, d.bit]);
    };

    // Names are checked here first so a bad one stops the save before anything is written
    const nameProblem = () => {
        const seen = new Set();
        for (const d of draft) {
            const name = d.label.trim();
            if (!name) return "Enter a name for every category.";
            if (name.length > CATEGORY_NAME_MAX) return catErrorText("too long", "");
            if (name.includes(",")) return catErrorText("comma", "");
            const lower = name.toLowerCase();
            if (lower === "other" || seen.has(lower)) return catErrorText("already exists", "");
            seen.add(lower);
        }
        return null;
    };

    const save = () => once(async () => {
        if (!dirty) { onClose(); return; }
        const problem = nameProblem();
        if (problem) { setErr(problem); return; }
        setErr("");
        setSaving(true);
        const want = {};
        let step = "Couldn't save those changes.";
        let failed = null;
        try {
            for (const bit of removed) {
                step = "Couldn't delete that category.";
                await loggedInvoke("delete_category", { planId, bit });
                want[bit] = false;
            }
            // All renames go together, so two categories can trade names
            const renames = draft.filter(d => d.bit != null && d.custom && d.label.trim() !== original(d.bit).label)
                .map(d => [d.bit, d.label.trim()]);
            if (renames.length) {
                step = "Couldn't rename that category.";
                await loggedInvoke("rename_categories", { planId, renames });
            }
            for (const d of draft.filter(d => d.bit != null)) {
                const o = original(d.bit);
                if (shade(d) !== o.color) {
                    step = "Couldn't change that color.";
                    await loggedInvoke("set_category_color", { planId, bit: d.bit, color: d.custom ? shade(d) : d.color });
                }
            }
            for (const d of draft.filter(d => d.bit == null)) {
                step = "Couldn't create that category.";
                const bit = await loggedInvoke("create_category", { planId, name: d.label.trim(), color: shade(d) });
                if (bit != null) want[bit] = true;
            }
        } catch (e) {
            logError("catch", e);
            failed = catErrorText(e, step);
        }
        const fresh = await reloadPlanCategories(planId);
        catChangeListeners.forEach(f => f());
        Object.entries(want).forEach(([bit, on]) => { if (!!categoryMap[bit] !== on) onChange(Number(bit)); });
        setSaving(false);
        if (!failed) { onClose(); return; }
        // Whatever did save stays, and the panel restarts from it with the error shown
        setDraft(fresh.map(c => ({ ...c, key: c.bit })));
        setRemoved([]);
        setColorFor(null);
        setErr(failed);
    });

    return (
        <FloatingMenu menuRef={menuRef} className="unit-picker-menu floating-menu cat-editor">
            <div className="unit-picker-form">
                <div className="unit-picker-form-title">Categories</div>
                {draft.map(d => (
                    <div key={d.key} className="cat-editor-item">
                        <div className="unit-picker-fieldrow">
                            <button type="button" className="cat-editor-dot" title="Change color" style={{ background: shade(d) }}
                                onClick={() => setColorFor(k => k === d.key ? null : d.key)} />
                            {d.custom ? (
                                <input className="unit-picker-field" maxLength={CATEGORY_NAME_MAX} value={d.label}
                                    placeholder="Category name" autoFocus={d.bit == null}
                                    onChange={e => patch(d.key, { label: e.target.value })} />
                            ) : (
                                <span className="cat-editor-name">{d.label}</span>
                            )}
                            {d.custom && (
                                <button type="button" className="unit-picker-del" title="Delete category" onClick={() => askDelete(d)}>×</button>
                            )}
                        </div>
                        {colorFor === d.key && (
                            <Swatches value={shade(d)} defaultColor={d.defaultColor}
                                onPick={col => patch(d.key, { color: d.custom ? (col ?? d.color) : col })} />
                        )}
                    </div>
                ))}
                {freeSlots > 0 && (
                    <button type="button" className="st-btn-sm unit-picker-addalt" onClick={addDraft}>+ Add Category</button>
                )}
            </div>
            {err && <div className="unit-picker-err">{err}</div>}
            {pendingDel && (
                <AskPopup title={pendingDel.label} danger onYes={confirmDelete} onNo={() => setPendingDel(null)}>
                    {pendingDel.uses
                        ? <>The category will be taken off {pendingDel.uses}, past stats included. Delete?</>
                        : "The category will be deleted. Nothing uses it. Delete?"}
                </AskPopup>
            )}
            {(
                <div className="unit-picker-actions">
                    <button type="button" className="primary" disabled={saving} onClick={save}>Done</button>
                    <button type="button" onClick={onClose}>Cancel</button>
                </div>
            )}
        </FloatingMenu>
    );
}

export function CategoryPicker({ categoryMap, onChange, planId, label, labelClassName, labelStyle }) {
    const cats = usePlanCategories(planId);
    const [editing, setEditing] = useState(false);
    const wrapRef = useRef(null);
    return (
        <div ref={wrapRef}>
            <div className={labelClassName} style={{ display: "flex", alignItems: "center", gap: 4, ...labelStyle }}>
                {label}
                {planId != null && (
                    <button type="button" className="cat-picker-edit" title="Edit categories" aria-label="Edit categories"
                        onClick={() => setEditing(e => !e)}>
                        <svg width="11" height="11" viewBox="0 0 16 16" aria-hidden="true"><path d="M11.3 1.7a1.6 1.6 0 0 1 2.3 0l.7.7a1.6 1.6 0 0 1 0 2.3L5.6 13.4 1.5 14.5l1.1-4.1z" fill="currentColor" /></svg>
                        Edit
                    </button>
                )}
            </div>
            <div className={`cat-picker${IS_MOBILE ? " picker-wrap" : ""}`} style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                {cats.map(({ label, bit, color }) => {
                    const active = !!categoryMap[bit];
                    // Category colors are per-item, so the active state stays inline
                    const style = active
                        ? { borderColor: color, background: color, color: "var(--t-btn-fg)" }
                        : undefined;
                    return (
                        <label key={bit} className={`picker-pill${active ? " active-category" : ""}`} style={style}>
                            <input
                                type="checkbox"
                                checked={active}
                                onChange={() => onChange(bit)}
                                style={{ margin: 0 }}
                            />
                            <span className="picker-pill-name">{label}</span>
                        </label>
                    );
                })}
            </div>
            {editing && (
                <CategoryEditor planId={planId} cats={cats} categoryMap={categoryMap} onChange={onChange}
                    anchorRef={wrapRef} onClose={() => setEditing(false)} />
            )}
        </div>
    );
}

export const CATEGORY_COLOR_BY_LABEL = Object.fromEntries(CATEGORIES.map(c => [c.label, c.color]));
