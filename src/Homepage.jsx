import { useState, useEffect, useRef } from "react";
import { loggedInvoke, logError } from "./logger";
import { once } from "./once";
import { openLink } from "./links";
import { MAX_MINUTES, MIN_DATE, NAME_MAX, capMinutes, cleanName, dateProblem } from "./limits";
import { getVersion } from "@tauri-apps/api/app";

import { CardFace } from "./Decks/CardFace";
import { useCardLayoutState } from "./Decks/cardLayout";
import { ResourceCard, ResourceSearch, resourceMatches, GroupTypeBadge, Tip, NotebookPageTag, SelectMenu, ConfirmDelete, fmtTime, LoadFailed, LinkedName, nocase, byGroupOrder, asSheet, PopupBody } from "./UIUtils";
import { getAutocorrect, setAutocorrect, REFRESH_HOURS, hourLabel, getAutoRefresh, setAutoRefresh, getRefreshHour, setRefreshHour, getWeekStart, setWeekStart, getDateFirst, setDateFirst, getCardAutoplay, setCardAutoplay, getToastSteps, setToastSteps, TOAST_STEPS_EVENT, TOAST_LEVEL_TITLES, toastLevelOf } from "./daySettings";
import { computeCategory, maskToCategories, usePlanCategories, CategoryPicker, CategoryPills, ItemCategories, todoDays, useCategoryChanges, deckKey, deckKeyOf, useLastPlan } from "./Plans/PlanUtils";
import { IS_MOBILE } from "./platform";
import Glyph from "./mobile/Glyph";
import DueLine, { StudiedLine } from "./DueLine";
import { SkipPopup, SkipNote, dueCaption, unskipDeck } from "./SkipDeck";
import AttachDrop from "./mobile/AttachDrop";
import CardFoot from "./mobile/CardFoot";
import { unitFact } from "./mobile/unitFact";
import { cutText } from "./mobile/cutText";
import { useMobileBack } from "./mobile/backStack";
import { SheetGrab } from "./mobile/Sheet";
import UnitPicker from "./UnitPicker";
import { resolveUnitPair, dropBlankPreset } from "./unitPair";
import { NavBack, NavActions, NavTitle, NAV_ICONS } from "./NavSlots";
import "./Homepage.css";

// Shared pill helpers

function GroupPill({ group, onClick }) {
    const colorClass = group.group_type === "notebook" ? "pill-plum" : "pill-blue";
    return (
        <span
            className={`pill ${colorClass}${onClick ? " pill-clickable" : ""}`}
            onClick={onClick}
        >
            <span className={IS_MOBILE ? "m-pill-name" : "t-pill-name"} title={IS_MOBILE ? undefined : group.name}>{group.name}</span>
            {group.page_number != null && <span className="nbtag-badge">p.{group.page_number}</span>}
            <GroupTypeBadge type={group.group_type} />
        </span>
    );
}

// The pairs of (group id, page id) the backend takes, built from the notebooks a log selected
// and any page tagged on them
function groupPagesFor(allGroups, selectedGroupIds, pageByGroup) {
    return selectedGroupIds
        .map(id => allGroups.find(g => g.id === id))
        .filter(g => g && g.group_type === "notebook" && pageByGroup[g.id] != null)
        .map(g => [g.id, pageByGroup[g.id]]);
}

// One row per selected notebook to tag a page on, shared by the complete and log-extra popups
function NotebookPagesPicker({ allGroups, selectedGroupIds, pageByGroup, onChange }) {
    const nbs = allGroups.filter(g => g.group_type === "notebook" && selectedGroupIds.includes(g.id));
    if (nbs.length === 0) return null;
    return (
        <div>
            <div className="hp-popup-label">Notebook pages (optional)</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {nbs.map(nb => (
                    <div key={nb.id} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span style={{ fontSize: 13, color: "var(--t-text-2)", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{nb.name}</span>
                        <NotebookPageTag notebookId={nb.id} pageId={pageByGroup[nb.id] ?? null}
                            onChange={pid => onChange(nb.id, pid)} />
                    </div>
                ))}
            </div>
        </div>
    );
}

function StatLinks({ stat, allGroups, navigateFromPlan }) {
    const resources = [...stat.resources].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    const groups = [...stat.groups].sort((a, b) =>
        (a.group_type === "notebook" ? 1 : 0) - (b.group_type === "notebook" ? 1 : 0)
        || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    if (resources.length === 0 && groups.length === 0) return null;
    return (
        <div className="todo-section">
            <div className="todo-section-label">Resources / Decks / Notebooks</div>
            <div className="todo-section-pills">
                {resources.map(r => (
                    <ResourcePill key={`r-${r.row_id}`} resource={r} />
                ))}
                {groups.map(g => {
                    const live = g.group_id != null ? allGroups.find(x => x.id === g.group_id) : null;
                    return (
                        <GroupPill key={`g-${g.row_id}`} group={g}
                            onClick={live ? () => navigateFromPlan(live, undefined, g.group_type === "notebook" ? g.page_id : null) : undefined} />
                    );
                })}
            </div>
        </div>
    );
}

// Checked todos show their logged entry until unchecked
function checklistRows(todos, todayStats) {
    const statFor = new Map(todayStats.filter(s => s.todo_id != null).map(s => [s.todo_id, s]));
    const live = todos
        .filter(t => (t.is_done && statFor.has(t.id)) || !t.is_disabled || t.is_skipped)
        .map(t => ({ ...t, stat: t.is_done ? statFor.get(t.id) ?? null : null }));
    const liveIds = new Set(todos.map(t => t.id));
    const orphans = todayStats
        .filter(s => s.todo_id != null && !liveIds.has(s.todo_id))
        .map(s => ({ id: `stat-${s.id}`, is_done: true, position: null, stat: s, orphan: true }));
    const name = (r) => nocase(r.stat ? r.stat.text : r.text);
    const pos = (r) => r.orphan ? r.stat.todo_position : r.position;
    return [...live, ...orphans].sort((a, b) =>
        (pos(a) == null) - (pos(b) == null)
        || (pos(a) ?? 0) - (pos(b) ?? 0)
        || (b.orphan ? 1 : 0) - (a.orphan ? 1 : 0)
        || (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0));
}

const openResourceUrl = (r) => openLink(r.url);

function ResourcePill({ resource }) {
    return (
        <span
            className={`pill pill-clay${resource.url ? " pill-clickable" : ""}`}
            onClick={() => resource.url && openLink(resource.url)}
        >
            <span className={IS_MOBILE ? "m-pill-name" : "t-pill-name"} title={IS_MOBILE ? undefined : resource.name}>{resource.name}</span>{resource.url && <span style={{ opacity: 0.55, marginLeft: 2, fontSize: 9 }}><Glyph c="↗" /></span>}
        </span>
    );
}

// Study Timer, module-level so timers survive navigation, with elapsed time in localStorage
// so closing the app pauses each timer and it restores on relaunch

const TIMER_STORE_KEY = "toast-study-timers";

function loadStudyTimers() {
    try {
        const stored = JSON.parse(localStorage.getItem(TIMER_STORE_KEY)) || {};
        const timers = {};
        // A hand-edited or corrupt value would show as NaN, so only real elapsed times load
        Object.entries(stored).forEach(([planId, saved]) => {
            // A phone also saves when a running timer started, so ending the app doesn't stop it
            const { ms, since } = typeof saved === "object" && saved ? saved : { ms: saved };
            const running = IS_MOBILE && Number.isFinite(since) && since <= Date.now();
            if (Number.isFinite(ms) && (ms > 0 || running)) timers[planId] = { accumulatedMs: Math.max(0, ms), runningSince: running ? since : null };
        });
        return timers;
    } catch { return {}; }
}

const studyTimers = loadStudyTimers();
let timerPersistInterval = null;

function getStudyTimer(planId) {
    if (!studyTimers[planId]) studyTimers[planId] = { accumulatedMs: 0, runningSince: null };
    return studyTimers[planId];
}

function timerElapsedMs(planId) {
    const t = getStudyTimer(planId);
    return t.accumulatedMs + (t.runningSince ? Date.now() - t.runningSince : 0);
}

function persistStudyTimers() {
    const out = {};
    Object.keys(studyTimers).forEach(planId => {
        const { accumulatedMs, runningSince } = studyTimers[planId];
        if (IS_MOBILE && runningSince) { out[planId] = { ms: accumulatedMs, since: runningSince }; return; }
        const ms = timerElapsedMs(planId);
        if (ms > 0) out[planId] = ms;
    });
    try { localStorage.setItem(TIMER_STORE_KEY, JSON.stringify(out)); } catch { /* storage full or unavailable */ }
}

if (IS_MOBILE) {
    document.addEventListener("visibilitychange", () => { if (document.hidden) persistStudyTimers(); });
}

// Persist on every action and on a heartbeat while running so a closed app loses at most a few seconds.
function syncTimerPersistence() {
    persistStudyTimers();
    const anyRunning = Object.values(studyTimers).some(t => t.runningSince !== null);
    if (anyRunning && !timerPersistInterval) {
        timerPersistInterval = setInterval(persistStudyTimers, 5000);
    } else if (!anyRunning && timerPersistInterval) {
        clearInterval(timerPersistInterval);
        timerPersistInterval = null;
    }
}

function startStudyTimer(planId) {
    const t = getStudyTimer(planId);
    if (!t.runningSince) t.runningSince = Date.now();
    syncTimerPersistence();
}

function pauseStudyTimer(planId) {
    const t = getStudyTimer(planId);
    if (t.runningSince) {
        t.accumulatedMs += Date.now() - t.runningSince;
        t.runningSince = null;
    }
    syncTimerPersistence();
}

// A merged or deleted plan's timer has nowhere to log, so it goes
export function dropStudyTimers(...planIds) {
    planIds.forEach(id => { delete studyTimers[id]; });
    syncTimerPersistence();
}

// A pull replaces every plan, so no timer may carry over onto the new ones
export function dropAllStudyTimers() {
    dropStudyTimers(...Object.keys(studyTimers));
}

function resetStudyTimer(planId) {
    studyTimers[planId] = { accumulatedMs: 0, runningSince: null };
    syncTimerPersistence();
}

// Todo time is always whole minutes
function timerMinutesRounded(planId) {
    return Math.min(MAX_MINUTES, Math.round(timerElapsedMs(planId) / 60000));
}

function formatTimer(elapsedMs) {
    const totalSec = Math.floor(elapsedMs / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    return h > 0
        ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
        : `${m}:${String(s).padStart(2, "0")}`;
}

function StudyTimer({ planId }) {
    const [, setTick] = useState(0);
    const running = getStudyTimer(planId).runningSince !== null;

    useEffect(() => {
        if (!running) return;
        const interval = setInterval(() => setTick(t => t + 1), 500);
        return () => clearInterval(interval);
    }, [running, planId]);

    function toggle() {
        if (running) pauseStudyTimer(planId);
        else startStudyTimer(planId);
        setTick(t => t + 1);
    }

    function clear() {
        resetStudyTimer(planId);
        setTick(t => t + 1);
    }

    const elapsedMs = timerElapsedMs(planId);
    const display = formatTimer(elapsedMs);

    // A stopped timer with accumulated time is paused rather than fresh, so it reads Resume
    const paused = !running && elapsedMs > 0;
    const toggleClass = running ? "hp-timer-btn--pause" : paused ? "hp-timer-btn--resume" : "hp-timer-btn--start";

    return (
        <div className="hp-timer">
            <span className={`hp-timer-display${running ? " running" : ""}`}>{display}</span>
            <button className={`hp-timer-btn ${toggleClass}`} onClick={toggle}>
                {running ? "Pause" : paused ? "Resume" : "Start"}
            </button>
            <button className="hp-timer-btn hp-timer-btn--clear" onClick={clear}>Clear</button>
        </div>
    );
}

export const PLANS_CHANGED_EVENT = "toast-plans-changed";

let headerTimerPlanId = null;
let timerBarPos = null;

export function HeaderStudyTimer({ excludePlanId }) {
    const [plans, setPlans] = useState([]);
    const [, setTick] = useState(0);
    const [pos, setPos] = useState(timerBarPos);
    const barRef = useRef(null);

    function startDrag(e) {
        if (e.button !== 0 || !barRef.current) return;
        const rect = barRef.current.getBoundingClientRect();
        const dx = e.clientX - rect.left, dy = e.clientY - rect.top;
        const move = (ev) => {
            const x = Math.min(Math.max(ev.clientX - dx, 0), Math.max(window.innerWidth - rect.width, 0));
            const y = Math.min(Math.max(ev.clientY - dy, 0), Math.max(window.innerHeight - rect.height, 0));
            // Anchored by the right edge so a width change never moves the arrow
            timerBarPos = { right: window.innerWidth - x - rect.width, y };
            setPos(timerBarPos);
        };
        const up = () => {
            window.removeEventListener("mousemove", move);
            window.removeEventListener("mouseup", up);
        };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
        e.preventDefault();
    }

    useEffect(() => {
        const load = () => loggedInvoke("get_plans").then(setPlans).catch((e) => logError("get_plans", e));
        load();
        window.addEventListener(PLANS_CHANGED_EVENT, load);
        return () => window.removeEventListener(PLANS_CHANGED_EVENT, load);
    }, []);

    const active = plans.filter((p) => p.id !== excludePlanId && timerElapsedMs(p.id) > 0);
    const current = active.find((p) => p.id === headerTimerPlanId) ?? active[0] ?? null;
    const running = current ? getStudyTimer(current.id).runningSince !== null : false;

    useEffect(() => {
        if (!running) return;
        const interval = setInterval(() => setTick((t) => t + 1), 500);
        return () => clearInterval(interval);
    }, [running, current?.id]);

    if (!current) return null;

    const step = (dir) => {
        const i = active.indexOf(current);
        headerTimerPlanId = active[(i + dir + active.length) % active.length].id;
        setTick((t) => t + 1);
    };

    function toggle() {
        headerTimerPlanId = current.id;
        if (running) pauseStudyTimer(current.id);
        else startStudyTimer(current.id);
        setTick((t) => t + 1);
    }

    function clear() {
        resetStudyTimer(current.id);
        setTick((t) => t + 1);
    }

    return (
        <div className="app-timer-bar" ref={barRef}
            style={pos ? { top: pos.y, right: pos.right } : undefined}>
            <span className="st-find-grip" onMouseDown={startDrag} title="Drag to move" aria-hidden="true">
                <svg width="10" height="16" viewBox="0 0 10 16">
                    <g fill="currentColor">
                        <circle cx="3" cy="4" r="1.2" /><circle cx="7" cy="4" r="1.2" />
                        <circle cx="3" cy="8" r="1.2" /><circle cx="7" cy="8" r="1.2" />
                        <circle cx="3" cy="12" r="1.2" /><circle cx="7" cy="12" r="1.2" />
                    </g>
                </svg>
            </span>
            <div className="app-timer-body">
                <div className="app-timer-plan-cell" />
                <span className={`app-timer-display${running ? " running" : ""}`}>{formatTimer(timerElapsedMs(current.id))}</span>
                <div className="app-timer-btns">
                    <span className="app-timer-plan" title={current.name}>{current.name}</span>
                    <button className={`hp-timer-btn ${running ? "hp-timer-btn--pause" : "hp-timer-btn--resume"}`} onClick={toggle}>
                        {running ? "Pause" : "Resume"}
                    </button>
                    <button className="hp-timer-btn hp-timer-btn--clear" onClick={clear}>Clear</button>
                </div>
                {active.length > 1 && <button className="app-timer-arrow" aria-label="Next plan timer" onClick={() => step(1)}>›</button>}
            </div>
        </div>
    );
}

// Module-level so nav/close can flush it before the study view unmounts
let deckTimer = null; // { groupId, activeMs, runningSince, savedMs }

function startDeckTimer(groupId) {
    deckTimer = { groupId, activeMs: 0, runningSince: Date.now(), savedMs: 0 };
}

function deckTimerActiveMs() {
    if (!deckTimer) return 0;
    return deckTimer.activeMs + (deckTimer.runningSince ? Date.now() - deckTimer.runningSince : 0);
}

function pauseDeckTimer() {
    if (deckTimer?.runningSince) {
        deckTimer.activeMs += Date.now() - deckTimer.runningSince;
        deckTimer.runningSince = null;
    }
}

function resumeDeckTimer() {
    if (deckTimer && !deckTimer.runningSince) deckTimer.runningSince = Date.now();
}

export async function flushDeckTime() {
    if (!deckTimer) return;
    const active = deckTimerActiveMs();
    const delta = (active - deckTimer.savedMs) / 60000;
    if (delta <= 0.001) return;
    deckTimer.savedMs = active;
    try { await loggedInvoke("add_group_time", { groupId: deckTimer.groupId, minutes: delta }); }
    catch (e) { logError("catch", e); }
}

function stopDeckTimer() {
    pauseDeckTimer();
    flushDeckTime();
    deckTimer = null;
}

// Grade Buttons

function GradeButtons({ onGrade, onCramGrade, isCram, card }) {
    // Rendering without a card would throw and unmount the whole app
    if (!card) return null;

    // A cram turn has two plain choices, no tier, ease or sequence change and no interval
    if (isCram) {
        return (
            <div className="hp-grade-bar">
                <button onClick={() => onCramGrade(true)} className="hp-grade-btn hp-grade-omt">
                    <span>One More Time</span>
                </button>
                <button onClick={() => onCramGrade(false)} className="hp-grade-btn hp-grade-gotit">
                    <span>Got It</span>
                </button>
            </div>
        );
    }

    const gradeDeltas = card.tier > 0 ? [
        { label: "Nope",  tierDelta: -2, grade: 0, cls: "hp-grade-nope",  easeDelta: -0.12 },
        { label: "Rough", tierDelta: -1, grade: 1, cls: "hp-grade-rough", easeDelta: -0.08 },
        { label: "Fine",  tierDelta:  1, grade: 2, cls: "hp-grade-fine",  easeDelta: -0.08, easeFloorZero: true },
        { label: "Easy",  tierDelta:  1, grade: 3, cls: "hp-grade-easy",  easeDelta:  0.10 },
    ] : [
        { label: "One More Time", tierDelta: -1, grade: 4, cls: "hp-grade-omt",   easeDelta: 0 },
        { label: "Got It",        tierDelta:  1, grade: 5, cls: "hp-grade-gotit", easeDelta: 0 },
    ];

    function calcNextSequence(tierDelta, easeDelta, easeFloorZero) {
        if (!card) return null;
        const newTier = Math.min(10, Math.max(card.tier === 0 ? 0 : 1, card.tier + tierDelta));
        // Fine never pushes ease below 0 or deepens an already-negative ease
        const easeFloor = easeFloorZero ? Math.min(0, card.ease) : -0.35;
        const newEase = Math.max(easeFloor, Math.min(0.35, card.ease + easeDelta));
        if (newTier === 0) return { base: 0, span: 0 };
        const raw = Math.pow(2, newTier - 1) * (1 + newEase);
        // Mirror the backend's fuzz so the preview shows a range, not a false exact day
        return { base: Math.round(raw), span: Math.round(raw * 0.15) };
    }

    return (
        <div className="hp-grade-bar">
            {gradeDeltas.map(({ label, tierDelta, grade, cls, easeDelta, easeFloorZero }) => {
                const nextSeq = calcNextSequence(tierDelta, easeDelta, easeFloorZero);
                return (
                    <button key={grade} onClick={() => onGrade(grade)} className={`hp-grade-btn ${cls}`}>
                        <span>{label}</span>
                        {nextSeq !== null && (
                            <span className="hp-grade-btn-interval">
                                {nextSeq.base === 0
                                    ? "Again"
                                    : nextSeq.span > 0
                                        ? `${Math.max(1, nextSeq.base - nextSeq.span)}-${nextSeq.base + nextSeq.span}d`
                                        : `${nextSeq.base}d`}
                            </span>
                        )}
                    </button>
                );
            })}
        </div>
    );
}

// Similar Items Navigator

function SimilarNavigator({ items, frontCount = 0, groupType, layout }) {
    const [idx, setIdx] = useState(0);
    if (!items || items.length === 0) return null;
    const item = items[idx];
    const matchSide = idx < frontCount ? "front" : "back";

    return (
        <div className="hp-similar">
            <div className="hp-similar-hdr">
                <span>Similar</span>
                <span style={{ color: "var(--t-text-3)", fontWeight: 400, textTransform: "none", letterSpacing: 0 }}>
                    {idx + 1} / {items.length}
                </span>
                <span className={`pill pill-${matchSide === "front" ? "plum" : "pink"}`} style={{ textTransform: "lowercase", fontSize: 10 }}>
                    {matchSide}
                </span>
            </div>
            <div className="hp-similar-content">
                {groupType === "deck" ? (
                    <CardFace key={item.id} card={item} showBack layout={layout} />
                ) : (
                    <>
                        <div className="hp-similar-front">{item.title}</div>
                        {item.description && <div className="hp-similar-back">{item.description}</div>}
                    </>
                )}
            </div>
            <div className="hp-similar-nav">
                <button onClick={() => setIdx(i => (i - 1 + items.length) % items.length)}>‹</button>
                <button onClick={() => setIdx(i => (i + 1) % items.length)}>›</button>
            </div>
        </div>
    );
}

// Todo Complete Popup

// A logged line whose resource or deck was deleted since, which can be removed but not re-added
const isDeadResource = (r, planResources) => r.resource_id == null || !planResources.some(p => p.id === r.resource_id);
const isDeadGroup = (g, allGroups) => g.group_id == null || !allGroups.some(a => a.id === g.group_id);
// The backend's orders, so deleted lines slot in without moving the live ones
const byResourceOrder = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

// With a stat it edits that logged entry instead, prefilled from it, with an Unstudy action
// The fields both entry popups share, where resources and groups arrive ordered and may hold deleted rows
function EntryFields({ planId, f, timeHint = null, resources, groups, allGroups, onRemoveDead, setToast }) {
    const toggle = (set) => (id) => set(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
    const toggleResource = toggle(f.setSelectedResourceIds);
    const toggleGroup = toggle(f.setSelectedGroupIds);
    return (
        <>
            <div>
                <div className="hp-popup-label">Description</div>
                <input maxLength={NAME_MAX} value={f.text} onChange={(e) => f.setText(e.target.value)}
                    placeholder="e.g. Read extra grammar notes"
                    style={{ width: "100%" }} />
            </div>

            <div>
                <div className="hp-popup-label">Time (minutes)</div>
                <input type="number" min={1} max={MAX_MINUTES} step={1} value={f.timeSpent}
                    onChange={(e) => f.setTimeSpent(capMinutes(e.target.value, setToast))} placeholder="0"
                    style={{ width: "100%" }} />
                {timeHint}
            </div>

            <div>
                <div className="hp-popup-label">Units (optional)</div>
                <UnitPicker planId={planId} value={f.numValue} variantId={f.variantId} setToast={setToast}
                    onChange={({ value, variantId }) => { f.setNumValue(value); f.setVariantId(variantId); }} />
            </div>

            <div>
                <CategoryPicker label="Categories" labelClassName="hp-popup-label" categoryMap={f.categoryMap}
                    onChange={(bit) => f.setCategoryMap(prev => ({ ...prev, [bit]: !prev[bit] }))} planId={planId} />
            </div>

            {resources.length > 0 && (
                <div>
                    <div className="hp-popup-label">Resources</div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {resources.map(r => r.dead ? (
                            <label key={`r${r.dead.row_id}`} className="picker-pill active-resource pill-dead">
                                <input type="checkbox" checked onChange={() => onRemoveDead(`r${r.dead.row_id}`)} style={{ margin: 0 }} />
                                <span className="picker-pill-name">{r.name}</span>
                            </label>
                        ) : (
                            <label key={r.id} className={`picker-pill${f.selectedResourceIds.includes(r.id) ? " active-resource" : ""}`}>
                                <input type="checkbox" checked={f.selectedResourceIds.includes(r.id)}
                                    onChange={() => toggleResource(r.id)} style={{ margin: 0 }} />
                                <span className="picker-pill-name">{r.name}</span>
                            </label>
                        ))}
                    </div>
                </div>
            )}

            {groups.length > 0 && (
                <div>
                    <div className="hp-popup-label">Decks / Notebooks</div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {groups.map(g => g.dead ? (
                            <label key={`g${g.dead.row_id}`} className={`picker-pill ${g.group_type === "notebook" ? "active-notebook" : "active-deck"} pill-dead`}>
                                <input type="checkbox" checked onChange={() => onRemoveDead(`g${g.dead.row_id}`)} style={{ margin: 0 }} />
                                <span className="picker-pill-name">{g.name}</span>
                                {g.group_type && <GroupTypeBadge type={g.group_type} />}
                            </label>
                        ) : (
                            <label key={g.id} className={`picker-pill${f.selectedGroupIds.includes(g.id) ? (g.group_type === "notebook" ? " active-notebook" : " active-deck") : ""}`}>
                                <input type="checkbox" checked={f.selectedGroupIds.includes(g.id)}
                                    onChange={() => toggleGroup(g.id)} style={{ margin: 0 }} />
                                <span className="picker-pill-name">{g.name}</span>
                                <GroupTypeBadge type={g.group_type} />
                            </label>
                        ))}
                    </div>
                </div>
            )}

            <NotebookPagesPicker allGroups={allGroups} selectedGroupIds={f.selectedGroupIds}
                pageByGroup={f.pageByGroup}
                onChange={(gid, pid) => f.setPageByGroup(prev => ({ ...prev, [gid]: pid }))} />
        </>
    );
}

function DetailsField({ details, setDetails }) {
    return (
        <div>
            <div className="hp-popup-label">Details (optional)</div>
            <textarea value={details} onChange={(e) => setDetails(e.target.value)}
                placeholder="Any extra notes about what you did" rows={3}
                style={{ width: "100%", fontFamily: "inherit" }} />
        </div>
    );
}

function TodoCompletePopup({ todo, stat = null, todoGroups = [], todoResources = [], planResources, allGroups, onConfirm, onCancel, onUnstudy, setToast, initialTime = 0 }) {
    useMobileBack(true, onCancel);
    const planId = stat ? stat.plan_id : todo.plan_id;
    usePlanCategories(planId);
    const [text, setText] = useState(stat ? stat.text : todo.text);
    const [timeSpent, setTimeSpent] = useState(stat ? Math.max(Math.round(stat.time_spent_minutes), Math.min(MAX_MINUTES, Math.round(stat.time_spent_minutes) + initialTime)) : initialTime || "");
    const [numValue, setNumValue] = useState(stat ? (stat.num_fraction ?? stat.num_value ?? "") : "");
    const presetId = stat ? null : (todo.unit_label ? todo.variant_id : null);
    const [variantId, setVariantId] = useState(stat ? (stat.variant_id ?? null) : presetId);
    const [details, setDetails] = useState(stat ? (stat.details ?? "") : "");
    const [categoryMap, setCategoryMap] = useState(() => maskToCategories(stat ? stat.category_mask : (todo.category ?? 64)));
    const [selectedResourceIds, setSelectedResourceIds] = useState(() => stat
        ? stat.resources.filter(r => !isDeadResource(r, planResources)).map(r => r.resource_id)
        : todoResources.map(r => r.id));
    const [selectedGroupIds, setSelectedGroupIds] = useState(() => stat
        ? stat.groups.filter(g => !isDeadGroup(g, allGroups)).map(g => g.group_id)
        : todoGroups.map(g => g.id));
    const deadResources = stat ? stat.resources.filter(r => isDeadResource(r, planResources)) : [];
    const deadGroups = stat ? stat.groups.filter(g => isDeadGroup(g, allGroups)) : [];
    const [removedDeadRows, setRemovedDeadRows] = useState([]);
    const removeDead = (rowKey) => setRemovedDeadRows(prev => [...prev, rowKey]);
    const keptDeadResources = deadResources.filter(r => !removedDeadRows.includes(`r${r.row_id}`));
    const keptDeadGroups = deadGroups.filter(g => !removedDeadRows.includes(`g${g.row_id}`));
    const [pageByGroup, setPageByGroup] = useState(() => stat
        ? Object.fromEntries(stat.groups.filter(g => g.group_type === "notebook" && g.group_id != null).map(g => [g.group_id, g.page_id ?? null]))
        : {});

    const f = { text, setText, timeSpent, setTimeSpent, numValue, setNumValue, variantId, setVariantId, categoryMap, setCategoryMap,
        selectedResourceIds, setSelectedResourceIds, selectedGroupIds, setSelectedGroupIds, pageByGroup, setPageByGroup };

    return (
        <div className="hp-overlay">
            <div className="hp-popup hp-popup--todo">
                {IS_MOBILE && <SheetGrab onClose={onCancel} />}
                <PopupBody>
                    <div className="hp-popup-title">{stat ? "Edit Entry" : "Complete Todo"}</div>

                    <EntryFields planId={planId} f={f} allGroups={allGroups} onRemoveDead={removeDead} setToast={setToast}
                        timeHint={stat && initialTime > 0 && (
                            <div className="hp-popup-hint">+ {initialTime} {initialTime === 1 ? "minute" : "minutes"} added</div>
                        )}
                        resources={[...planResources, ...keptDeadResources.map(d => ({ dead: d, name: d.name }))].sort(byResourceOrder)}
                        groups={[...allGroups, ...keptDeadGroups.map(d => ({ dead: d, name: d.name, group_type: d.group_type }))].sort(byGroupOrder)} />

                    {(deadResources.length > 0 || deadGroups.length > 0) && (
                        <div className="hp-popup-hint" style={{ marginTop: 0 }}>
                            Resources, decks, and notebooks that have been deleted can be removed here, but they cannot be added back.
                        </div>
                    )}

                    <DetailsField details={details} setDetails={setDetails} />
                </PopupBody>
                <div className="hp-popup-actions">
                    {stat && (
                        <span style={{ marginRight: "auto" }}>
                            <ConfirmDelete label="Unstudy" name={stat.text ?? todo.text} ask="What you logged for this today will be deleted. Unstudy?" onConfirm={onUnstudy} />
                        </span>
                    )}
                    <button
                        className="primary"
                        onClick={() => onConfirm(
                            Math.round(parseFloat(timeSpent) || 0),
                            numValue,
                            dropBlankPreset(numValue, variantId, presetId),
                            details !== "" ? details : null,
                            selectedResourceIds,
                            selectedGroupIds,
                            computeCategory(categoryMap),
                            text,
                            groupPagesFor(allGroups, selectedGroupIds, pageByGroup),
                            {
                                resources: deadResources.filter(r => !keptDeadResources.includes(r)).map(r => r.row_id),
                                groups: deadGroups.filter(g => !keptDeadGroups.includes(g)).map(g => g.row_id),
                            },
                        )}>
                        {stat ? "Save" : "Done"}
                    </button>
                    <button onClick={onCancel}>Cancel</button>
                </div>
            </div>
        </div>
    );
}

// Free Todo Popup

function FreeTodoPopup({ planId, planResources, allGroups, todos = [], onConfirm, onCancel, setToast, initialTime = 0 }) {
    useMobileBack(true, onCancel);
    const [mode, setMode] = useState(todos.length > 0 ? "choose" : "form");
    const [text, setText] = useState("");
    const [timeSpent, setTimeSpent] = useState(initialTime || "");
    const [numValue, setNumValue] = useState("");
    const [variantId, setVariantId] = useState(null);
    const [presetId, setPresetId] = useState(null);
    const [picked, setPicked] = useState(null);
    const [details, setDetails] = useState("");
    const [selectedGroupIds, setSelectedGroupIds] = useState([]);
    const [selectedResourceIds, setSelectedResourceIds] = useState([]);
    const [pageByGroup, setPageByGroup] = useState({});
    const [categoryMap, setCategoryMap] = useState(maskToCategories(0));
    const [today, setToday] = useState("");
    const [date, setDate] = useState("");
    const [search, setSearch] = useState("");

    useEffect(() => {
        loggedInvoke("get_current_date")
            .then(d => { setToday(d); setDate(d); })
            .catch(e => logError("catch", e));
    }, []);

    const f = { text, setText, timeSpent, setTimeSpent, numValue, setNumValue, variantId, setVariantId, categoryMap, setCategoryMap,
        selectedResourceIds, setSelectedResourceIds, selectedGroupIds, setSelectedGroupIds, pageByGroup, setPageByGroup };

    function startBlank() {
        setPicked(null);
        setText("");
        setCategoryMap(maskToCategories(0));
        setSelectedGroupIds([]);
        setSelectedResourceIds([]);
        setPageByGroup({});
        setVariantId(null);
        setPresetId(null);
        setMode("form");
    }

    async function pickTodo(todo) {
        setPicked(todo);
        setText(todo.text);
        setCategoryMap(maskToCategories(todo.category ?? 64));
        const preset = todo.unit_label ? todo.variant_id : null;
        setVariantId(preset);
        setPresetId(preset);
        try {
            const [g, r] = await Promise.all([
                loggedInvoke("get_todo_groups", { todoId: todo.id }),
                loggedInvoke("get_todo_resources", { todoId: todo.id }),
            ]);
            setSelectedGroupIds(g.map(x => x.id));
            setSelectedResourceIds(r.map(x => x.id));
        } catch (e) { logError("catch", e); }
        setMode("form");
    }

    async function submit() {
        if (!cleanName(text)) { setToast("Enter a description for the todo.", "warn"); return; }
        const badDate = date && dateProblem(date, today);
        if (badDate) { setToast(badDate, "warn"); return; }
        const category = computeCategory(categoryMap);
        await onConfirm({
            text: text.trim(),
            category,
            details: details || null,
            timeSpent: Math.round(parseFloat(timeSpent) || 0),
            numValue,
            variantId: dropBlankPreset(numValue, variantId, presetId),
            groupIds: selectedGroupIds,
            groupPages: groupPagesFor(allGroups, selectedGroupIds, pageByGroup),
            resourceIds: selectedResourceIds,
            date: date || today,
            isToday: !date || date === today,
            // Logging today's open todo checks it off, and once it is done another log is an extra
            todoId: picked && !picked.is_done && !picked.is_disabled ? picked.id : null,
        });
    }

    if (mode === "choose") {
        const q = search.trim().toLowerCase();
        const shownTodos = q ? todos.filter(t => (t.text || "").toLowerCase().includes(q)) : todos;
        return (
            <div className="hp-overlay">
                {/* Keyed per mode, reusing the scrolled node skews the short prescreen */}
                <div className="hp-popup hp-popup--todo" key="choose">
                    {IS_MOBILE && <SheetGrab onClose={onCancel} />}
                    <PopupBody>
                        <div className="hp-popup-head">
                            <div className="hp-popup-title">Log Extra Activity</div>
                        </div>
                        <button className="primary" onClick={startBlank}>{IS_MOBILE ? "Create New" : "+ Create New"}</button>
                        <div>
                            <div className="hp-popup-label">Or choose an existing todo</div>
                            <input type={IS_MOBILE ? "search" : undefined} className="todo-search-input" value={search} onChange={(e) => setSearch(e.target.value)}
                                onKeyDown={(e) => { if (e.key === "Escape") setSearch(""); }}
                                placeholder="Search todos..."
                                style={{ width: "100%", marginBottom: 8 }} />
                            <div className="hp-free-todo-list">
                                {shownTodos.map(t => (
                                    <button key={t.id} className="hp-free-todo-option" title={t.text} onClick={() => pickTodo(t)}>
                                        <span className="hp-free-todo-text">{t.text}</span>
                                        <CategoryPills mask={t.category ?? 64} planId={planId} small showAll={IS_MOBILE} />
                                    </button>
                                ))}
                                {shownTodos.length === 0 && <div className="empty-bubble">No todos match your search.</div>}
                            </div>
                        </div>
                    </PopupBody>
                    <div className="hp-popup-actions">
                        <button onClick={onCancel}>Cancel</button>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="hp-overlay">
            <div className="hp-popup hp-popup--todo" key="form">
                {IS_MOBILE && <SheetGrab onClose={onCancel} />}
                <PopupBody>
                    <div className="hp-popup-head">
                        {todos.length > 0 && <button onClick={() => setMode("choose")}>← Back</button>}
                        <div className="hp-popup-title">Log Extra Activity</div>
                    </div>

                    <div>
                        <div className="hp-popup-label">Date</div>
                        <input type="date" value={date} min={MIN_DATE} max={today}
                            onChange={(e) => setDate(e.target.value)}
                            onBlur={() => { if (date > today) setDate(today); }}
                            style={{ width: "100%" }} />
                    </div>

                    <EntryFields planId={planId} f={f} allGroups={allGroups} setToast={setToast}
                        resources={planResources} groups={[...allGroups].sort(byGroupOrder)} />

                    <DetailsField details={details} setDetails={setDetails} />
                </PopupBody>
                <div className="hp-popup-actions">
                    <button className="primary" onClick={submit}>Done</button>
                    <button onClick={onCancel}>Cancel</button>
                </div>
            </div>
        </div>
    );
}

// SRS Study Session

const UndoArrow = () => (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M9 4 4 9l5 5M4.5 9H14a5.5 5.5 0 0 1 0 11h-4" />
    </svg>
);

function StudySession({ group, onBack, setToast }) {
    const [cardAutoplay] = useState(getCardAutoplay);
    const { layout: cardLayout, ready: layoutReady } = useCardLayoutState(group.id);
    // Counts every card shown, so even the same card shown twice in a row mounts fresh and autoplays
    const [shownCount, setShownCount] = useState(0);
    const [card, setCard] = useState(null);
    const [flipped, setFlipped] = useState(false);
    const [workspace, setWorkspace] = useState("");
    const [similarItems, setSimilarItems] = useState({ front: [], back: [] });
    const [isLeech, setIsLeech] = useState(false);
    const [newCount, setNewCount] = useState(0);
    const [reviewCount, setReviewCount] = useState(0);
    const [cramCount, setCramCount] = useState(0);
    const [done, setDone] = useState(false);
    const doneRef = useRef(false);
    doneRef.current = done;
    const lastShownId = useRef(null);
    // Deck time already logged today, so the timer resumes from it
    const [baselineMin, setBaselineMin] = useState(0);
    const [paused, setPaused] = useState(false);
    const [timerShown, setTimerShown] = useState(true);
    const [, setTick] = useState(0);
    // Set when the user pauses by hand, so returning to the window doesn't auto-resume
    const pausedByUser = useRef(false);
    const isCard = group.group_type === "deck";
    // A cram serving always carries is_due false, so the flag alone marks a cram turn
    const isCramTurn = !!card && card.is_due === false;
    // The count pill for the current card keeps its colour, the rest grey out
    const currentType = isCramTurn ? "cram" : card && card.tier > 0 ? "review" : "new";
    // A due card still in cram lights both its review and cram pills
    const alsoCram = !!card && card.is_due && card.is_cram;

    function showCard(next) {
        setCard(next);
        setShownCount(c => c + 1);
        setFlipped(false);
        setWorkspace("");
        setSimilarItems({ front: [], back: [] });
        setIsLeech(false);
    }

    async function fetchNext() {
        try {
            const counts = await loggedInvoke("count_due_items", { groupId: group.id });
            // Always exclude the last card, since the backend repeats it only when it is
            // the sole card left, so this never ends the session early
            const next = await loggedInvoke("get_next_due_card", {
                groupId: group.id,
                excludeId: lastShownId.current,
            });
            setNewCount(counts[0]);
            setReviewCount(counts[1]);
            setCramCount(counts[2]);
            if (!next) { setDone(true); return; }
            lastShownId.current = next.id;
            showCard(next);
        } catch (e) { logError("catch", e); setToast("Couldn't load the next card.", "error"); }
    }

    // Any card action wakes the timer, even one the user paused by hand
    function autoResume() {
        if (deckTimer && !deckTimer.runningSince) {
            resumeDeckTimer();
            pausedByUser.current = false;
            setPaused(false);
            setTick(t => t + 1);
        }
    }

    function toggleTimer() {
        if (deckTimer?.runningSince) {
            pauseDeckTimer();
            pausedByUser.current = true;
            setPaused(true);
        } else {
            resumeDeckTimer();
            pausedByUser.current = false;
            setPaused(false);
        }
        setTick(t => t + 1);
    }

    // The last rating or swap with the card as it was shown, a swap keeping what came before it
    const [lastAction, setLastAction] = useState(null);

    const handleUndo = () => once(async () => {
        if (!lastAction) return;
        const { undo, card: undone, isSwap, before = null } = lastAction;
        try {
            await loggedInvoke(isSwap ? "undo_swap" : "undo_rating", { undo });
        } catch (e) { logError("catch", e); setToast(`Couldn't undo the last ${isSwap ? "swap" : "rating"}.`, "error"); return; }
        if (isSwap) setToast("The swap was undone and the card is back in the queue.");
        setLastAction(before);
        lastShownId.current = undone.id;
        setDone(false);
        autoResume();
        showCard(undone);
        try {
            const counts = await loggedInvoke("count_due_items", { groupId: group.id });
            setNewCount(counts[0]);
            setReviewCount(counts[1]);
            setCramCount(counts[2]);
        } catch (e) { logError("catch", e); }
    });

    // The card on screen, so lookups for a card already graded don't land on the next one
    const shownCardId = useRef(null);
    shownCardId.current = card?.id ?? null;

    // Undo covers a slip, so flips and ratings hold nothing back once they are done
    const handleFlip = () => once(() => {
        if (!isCard) throw new Error("Attempted Notebook SRS");
        if (!card?.id) return;
        autoResume();
        setFlipped(true);
        loadBackFacts(card.id);
    }, 0);

    async function loadBackFacts(itemId) {
        try {
            const similar = await loggedInvoke("get_similar_cards", { itemId });
            if (shownCardId.current === itemId) setSimilarItems(similar);
        } catch (e) { logError("catch", e); }
        try {
            const leech = await loggedInvoke("is_card_leech", { cardId: itemId });
            if (shownCardId.current === itemId) setIsLeech(leech);
        } catch (e) { logError("catch", e); }
    }

    const handleGrade = (grade) => once(async () => {
        if (!isCard) throw new Error("Attempted Notebook SRS");
        const itemId = card?.id;
        if (!itemId) return;
        autoResume();
        try {
            const undo = await loggedInvoke("grade_item", { itemId, grade });
            setLastAction({ undo, card });
            await fetchNext();
        } catch (e) { logError("catch", e); setToast("Couldn't save that rating.", "error"); }
    }, 0);

    // On a cram turn keep loops the card back in, otherwise it leaves the cram pool
    const handleCramGrade = (keep) => once(async () => {
        if (!isCard) throw new Error("Attempted Notebook SRS");
        const cardId = card?.id;
        if (!cardId) return;
        autoResume();
        try {
            const undo = await loggedInvoke("grade_cram", { cardId, keep });
            setLastAction({ undo, card });
            await fetchNext();
        } catch (e) { logError("catch", e); setToast("Couldn't save that rating.", "error"); }
    }, 0);

    // Steps the card out of rotation rather than grading it, and the freed slot refills
    // from the same track, or the session is simply one card shorter
    const handleSwap = () => once(async () => {
        if (!isCard) throw new Error("Attempted Notebook SRS");
        const cardId = card?.id;
        if (!cardId) return;
        autoResume();
        try {
            const undo = await loggedInvoke("swap_card", { cardId });
            setLastAction({ undo, card, isSwap: true, before: lastAction });
            await fetchNext();
            setToast(undo.pulled.length > 0 ? "Card paused and replaced with another one." : "Card paused, but there was no other card to replace it with.");
        } catch (e) { logError("catch", e); setToast("Couldn't swap that card.", "error"); }
    });

    const handleBack = () => once(async () => {
        await flushDeckTime();
        onBack();
    });
    useMobileBack(true, handleBack);

    useEffect(() => {
        if (!IS_MOBILE) return;
        document.documentElement.classList.add("t-focus");
        return () => document.documentElement.classList.remove("t-focus");
    }, []);

    useEffect(() => {
        fetchNext();
        loggedInvoke("get_group_time_today", { groupId: group.id })
            .then(min => setBaselineMin(min || 0))
            .catch(e => logError("catch", e));
        startDeckTimer(group.id);
        // Autosave, so a crash or an unclean close still keeps most of the session
        const interval = setInterval(flushDeckTime, 10000);
        const onVisibility = () => {
            if (document.hidden) { pauseDeckTimer(); flushDeckTime(); }
            else if (!pausedByUser.current && !doneRef.current) resumeDeckTimer();
        };
        document.addEventListener("visibilitychange", onVisibility);
        return () => {
            clearInterval(interval);
            document.removeEventListener("visibilitychange", onVisibility);
            stopDeckTimer();
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a session remounts per deck, so its timers and first fetch start once
    }, []);

    // Repaint the running total every half second while the timer is live
    useEffect(() => {
        if (paused) return;
        const id = setInterval(() => setTick(t => t + 1), 500);
        return () => clearInterval(id);
    }, [paused]);

    // WKWebView sometimes drops the repaint after a full card swap, so force a flush
    useEffect(() => {
        if (!card) return;
        const el = document.querySelector(".hp-session");
        if (!el) return;
        el.style.opacity = "0.999";
        const id = requestAnimationFrame(() => { el.style.opacity = ""; });
        return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the repaint fix runs per card or flip only
    }, [card?.id, flipped]);

    useEffect(() => {
        function onKey(e) {
            if (e.repeat) return;
            if (e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT" || e.target.isContentEditable) return;
            if (e.key === " " && !flipped) { e.preventDefault(); handleFlip(); return; }
            if (flipped && card) {
                if (isCramTurn) {
                    const cramMap = { "1": true, "2": true, "3": false, "4": false };
                    if (cramMap[e.key] !== undefined) handleCramGrade(cramMap[e.key]);
                    return;
                }
                const gradeMap = card.tier > 0
                    ? { "1": 0, "2": 1, "3": 2, "4": 3 }
                    : { "1": 4, "2": 4, "3": 5, "4": 5 };
                if (gradeMap[e.key] !== undefined) handleGrade(gradeMap[e.key]);
            }
        }
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the grade handlers read only card, flipped and isCramTurn
    }, [flipped, card, isCramTurn]);

    useEffect(() => {
        if (done) { pauseDeckTimer(); setPaused(true); flushDeckTime(); }
    }, [done]);

    const totalSec = Math.floor(baselineMin * 60 + deckTimerActiveMs() / 1000);
    const th = Math.floor(totalSec / 3600);
    const tm = Math.floor((totalSec % 3600) / 60);
    const ts = totalSec % 60;
    const timerDisplay = th > 0
        ? `${th}:${String(tm).padStart(2, "0")}:${String(ts).padStart(2, "0")}`
        : `${tm}:${String(ts).padStart(2, "0")}`;
    const timer = (
        <div className="hp-timer" title="Time spent studying this deck today">
            {timerShown && <span className={`hp-timer-display${!paused ? " running" : ""}`}>{timerDisplay}</span>}
            <button
                className={`hp-timer-btn ${paused ? "hp-timer-btn--resume" : "hp-timer-btn--pause"}`}
                onClick={toggleTimer}>
                {paused ? "Resume" : "Pause"}
            </button>
            <button className="hp-timer-btn" onClick={() => setTimerShown(s => !s)}>
                {timerShown ? "Hide" : "Show"}
            </button>
        </div>
    );

    if (done) {
        return (
            <div className="hp-detail-root">
                <NavBack onClick={handleBack} title={group.name} to="home" />
                <div className="hp-session">
                <div className="hp-session-inner">
                    <div className="hp-done">
                        <div className="hp-done-title">All done for today!</div>
                        <div className="hp-done-sub">Come back tomorrow for more.</div>
                        {lastAction && <button className="hp-undo-btn" onClick={handleUndo} title="Undo last action" aria-label="Undo last action"><UndoArrow /></button>}
                    </div>
                </div>
                </div>
            </div>
        );
    }

    return (
        <div className="hp-detail-root">
            <NavBack onClick={handleBack} title={group.name} to="home" />
            <div className="hp-session">
            <div className="hp-session-inner">
                <div className="hp-session-status">
                    <div className="hp-session-counts">
                        <span className="pill pill-new" style={{ opacity: currentType === "new" ? 1 : 0.4, boxShadow: currentType === "new" ? undefined : "none" }}>{newCount.toLocaleString()} new</span>
                        <span className="pill pill-review" style={{ opacity: currentType === "review" ? 1 : 0.4, boxShadow: currentType === "review" ? undefined : "none" }}>{reviewCount.toLocaleString()} review</span>
                        <span className="pill pill-cram" style={{ opacity: currentType === "cram" || alsoCram ? 1 : 0.4, boxShadow: currentType === "cram" || alsoCram ? undefined : "none" }}>{cramCount.toLocaleString()} cram</span>
                    </div>
                    <button className="hp-undo-btn" disabled={!lastAction} onClick={handleUndo} title="Undo last action" aria-label="Undo last action"><UndoArrow /></button>
                    {timer}
                </div>

                <div className="hp-card-box"
                    onClick={IS_MOBILE ? (e) => { if (!flipped && !e.target.closest("button, a, audio, video")) handleFlip(); } : undefined}>
                    {isCard && card && <CardFace key={shownCount} card={card} showBack={flipped} autoplay={cardAutoplay && layoutReady} layout={cardLayout} />}
                </div>

                <textarea
                    className="hp-workspace"
                    value={workspace}
                    onChange={(e) => setWorkspace(e.target.value)}
                    placeholder="Workspace to write your answer or practice"
                    rows={3}
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                />

                {!flipped ? (
                    <button className="hp-flip-btn" onClick={handleFlip}>Flip</button>
                ) : (
                    <GradeButtons onGrade={handleGrade} onCramGrade={handleCramGrade} isCram={isCramTurn} card={card} />
                )}

                {flipped && !isCramTurn && (
                    <div className="hp-swap-row">
                        <span />
                        <button className={`hp-swap-btn${isLeech ? " hp-swap-btn--leech" : ""}`} onClick={handleSwap}>
                            {isLeech ? "Swap Leech" : "Swap"}
                        </button>
                        <span className="hp-swap-tip">
                            <Tip title={isLeech ? "Swap Leech" : "Swap"} text={isLeech
                                ? `This card is a leech, meaning its last six reviews were all Nope or Rough. Rating it Fine or Easy clears this. Swapping pauses it and brings in another card that's ready to go, and it stays paused until you unpause it in the deck. It is recommended that you Swap a leech card.`
                                : `Pause this card and bring in another one that's ready to go (due "ASAP"). Useful when the card is well-known and you would like a more challenging replacement. The paused card stays paused until you unpause it in the deck. If the deck is already at its daily max or there are no eligible replacements, a replacement card will not be found.`} />
                        </span>
                    </div>
                )}

                {flipped && (
                    <SimilarNavigator
                        items={[...similarItems.front, ...similarItems.back]}
                        frontCount={similarItems.front.length}
                        groupType={group.group_type}
                        layout={cardLayout}
                    />
                )}
            </div>
            </div>
        </div>
    );
}

// Plan Study Page

// A desktop card's top right: today's time with what it covered under it
function Corner({ time, idle, title, children }) {
    return (
        <span className="hp-corner">
            {time && <span className={`hp-corner-time${idle ? " idle" : ""}`}>{time}</span>}
            {children && <span className="hp-corner-facts" title={title}>{children}</span>}
        </span>
    );
}

// A plan's time today over its streak, amber until today's study keeps it
function PlanCorner({ streakInfo, todayMins }) {
    const streak = streakInfo?.streak ?? 0;
    return (
        <Corner time={fmtTime(todayMins > 0 ? todayMins : 0)} idle={!(todayMins > 0)}>
            <b className={streakInfo?.studied_today ? "hp-corner-green" : "hp-corner-amber"}>{streak.toLocaleString()}</b> day streak
        </Corner>
    );
}

// Toast browns with the minutes studied today, each level after fresh bread starting at a step from settings
const TOAST_LEVELS = [
    "/bread.png", "/light_toast.png", "/med_toast.png", "/burnt.png",
].map((img, i) => ({ title: TOAST_LEVEL_TITLES[i], img }));

function PlanToastReport({ streakInfo, todayMins }) {
    const [steps, setSteps] = useState(getToastSteps);
    useEffect(() => {
        const onChange = () => setSteps(getToastSteps());
        window.addEventListener(TOAST_STEPS_EVENT, onChange);
        return () => window.removeEventListener(TOAST_STEPS_EVENT, onChange);
    }, []);
    if (!streakInfo) return null;
    const studied = streakInfo.studied_today;
    const streak = streakInfo.streak ?? 0;
    const mins = todayMins > 0 ? Math.round(todayMins) : 0;
    const level = TOAST_LEVELS[toastLevelOf(mins, steps)];
    return (
        <div className={`hp-toast-report${studied ? "" : " waiting"}`}>
            <div className="hp-toast-lead">
                <div className="hp-toast-disc">
                    <img className="hp-toast-slice" src={level.img} alt="" draggable={false} />
                </div>
            </div>
            <div className="hp-toast-sub">
                <b className={todayMins > 0 ? undefined : "idle"}>{fmtTime(todayMins > 0 ? todayMins : 0)}</b> studied today{streak > 0 && <>,{" "}<span title={`Longest streak: ${(streakInfo.longest ?? streak).toLocaleString()} ${(streakInfo.longest ?? streak) === 1 ? "day" : "days"}`}><b>{streak.toLocaleString()}</b> day streak</span></>}
            </div>
        </div>
    );
}

// A logged todo's time, with the amount studied under it when one was logged
function DoneTime({ mins, stat }) {
    if (!(mins > 0)) return null;
    const [fact] = unitFact(stat);
    return (
        <Corner time={fmtTime(mins)} title={fact ? `Studied ${fact[0]} ${fact[1]}`.trim() : undefined}>
            {fact && <><span className="t-studied-lead">Studied</span><b className="hp-corner-unit">{fact[0]}</b>{fact[1] && ` ${fact[1]}`}</>}
        </Corner>
    );
}

// A desktop plan card's line is a deck's due line with its todos in place of the total
function PlanCardStats({ counts }) {
    const todos = counts?.todos ?? 0;
    return (
        <DueLine due={[counts?.newDue ?? 0, counts?.reviewDue ?? 0, counts?.cramDue ?? 0]} headKey={String(todos)} head={<>
            <span className="t-due-total t-due-todos">{todos.toLocaleString()}</span>
            <span className="t-due-label">{todos === 1 ? "todo" : "todos"}</span>
        </>} />
    );
}

// Desktop labels a deck's counts like a todo's sections
function DeckCounts({ newDue, reviewDue, cramDue, caption = "Due Today" }) {
    return (
        <div className="hp-deck-counts">
            {!IS_MOBILE && <div className="todo-section-label t-due-caption">{caption}</div>}
            <DueLine due={[newDue, reviewDue, cramDue]} />
        </div>
    );
}

// Phones end a deck card with its day, new and review apart
function DeckFoot({ mins, row }) {
    return <CardFoot lead="Studied" time={fmtTime(mins > 0 ? mins : 0)} idle={!(mins > 0)}
        facts={[[row?.num_new ?? 0, "new", "new"], [row ? row.num_promote + row.num_demote : 0, "review", "review"]]} />;
}

// Phones end a logged todo with its amount and time
function TodoFoot({ mins, stat }) {
    return <CardFoot lead="Studied" time={fmtTime(mins > 0 ? mins : 0)} idle={!(mins > 0)} facts={unitFact(stat)} />;
}

// What was studied in a deck today, in the corner a logged todo keeps its unit and time
function DeckStudied({ mins, row }) {
    return (
        <Corner time={mins > 0 ? fmtTime(mins) : null}>
            <StudiedLine studied={[row?.num_new ?? 0, row ? row.num_promote + row.num_demote : 0]} />
        </Corner>
    );
}

function PlanStudyPage({ plan, onBack, onStartSession, onNavigateToGroup, onNavigateToPlan, setToast }) {
    useMobileBack(true, onBack);
    const [todos, setTodos] = useState([]);
    const [allTodos, setAllTodos] = useState([]);
    const [srsGroups, setSrsGroups] = useState([]);
    const [completingTodo, setCompletingTodo] = useState(null);
    // The checked row being edited: { stat, kind: "todo" | "extra" | "orphan", row, timerMins }
    const [editingEntry, setEditingEntry] = useState(null);
    const [completingTodoLinks, setCompletingTodoLinks] = useState({ groups: [], resources: [] });
    const [todoLinks, setTodoLinks] = useState({});
    const [dueCounts, setDueCounts] = useState({});
    const [skippingDeck, setSkippingDeck] = useState(null);
    const [showFreeTodo, setShowFreeTodo] = useState(false);
    const [planResources, setPlanResources] = useState([]);
    const [allGroups, setAllGroups] = useState([]);
    const [extraTodos, setExtraTodos] = useState([]);
    const [doneMins, setDoneMins] = useState({ todos: {}, decks: {} });
    const [resourceSearch, setResourceSearch] = useState("");
    const [resourceScopes, setResourceScopes] = useState(() => new Set(["all"]));
    const [studiedToday, setStudiedToday] = useState({ newCards: 0, reviews: 0 });
    const [studiedDeckIds, setStudiedDeckIds] = useState(() => new Set());
    const [todayDeckRows, setTodayDeckRows] = useState([]);
    const [deckCats, setDeckCats] = useState({});
    const [streakInfo, setStreakInfo] = useState(null);
    const [todayMins, setTodayMins] = useState(0);

    function navigateFromPlan(group, origin, pageId = null) {
        onNavigateToGroup(group, {
            ...origin,
            menu: "home",
            label: plan.name,
            homeContext: { plan },
        }, pageId);
    }

    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadData reads only plan.id
    useEffect(() => { loadData(); }, [plan.id]);
    useCategoryChanges(() => loadData());

    useEffect(() => {
        async function loadCounts() {
            const entries = await Promise.all(
                srsGroups.map(async ([group]) => {
                    const [newDue, reviewDue, cramDue] = await loggedInvoke("count_due_items", { groupId: group.id });
                    return [group.id, { newDue, reviewDue, cramDue }];
                })
            );
            setDueCounts(Object.fromEntries(entries));
        }
        loadCounts().catch(e => logError("loadCounts", e));
    }, [srsGroups]);

    async function loadData() {
        try {
            const [t, srs, r, g, stats, gStats, today, streak, masks] = await Promise.all([
                loggedInvoke("get_todos", { planId: plan.id }),
                loggedInvoke("get_plan_srs_groups", { planId: plan.id }),
                loggedInvoke("get_resources", { planId: plan.id }),
                loggedInvoke("get_groups"),
                loggedInvoke("get_todo_stats", { planId: plan.id }),
                loggedInvoke("get_group_stats", { planId: plan.id }),
                loggedInvoke("get_current_date"),
                loggedInvoke("get_plan_streak", { planId: plan.id }),
                loggedInvoke("get_deck_categories", { planId: plan.id }),
            ]);
            setStreakInfo(streak);
            setDeckCats(masks);
            const todayRows = gStats.filter(s => s.date === today);
            setTodayMins(todayRows.reduce((n, s) => n + s.time_spent_minutes, 0)
                + stats.filter(s => s.date === today).reduce((n, s) => n + s.time_spent_minutes, 0));
            setStudiedToday({
                newCards: todayRows.reduce((n, s) => n + s.num_new, 0),
                reviews: todayRows.reduce((n, s) => n + s.num_promote + s.num_demote, 0),
            });
            // Decks with real gradings logged today, so a checked-off deck means work done, not just nothing due
            setStudiedDeckIds(new Set(
                todayRows.filter(s => s.group_id != null && s.num_new + s.num_promote + s.num_demote > 0)
                    .map(s => s.group_id)
            ));
            // Skipped todos are disabled but stay visible, greyed out
            const enabled = t.filter(todo => !todo.is_disabled || todo.is_skipped);
            setTodos(checklistRows(t, stats.filter(s => s.date === today)));
            setAllTodos(t);
            setSrsGroups(srs.filter(([group]) => group.group_type === "deck"));
            setPlanResources(r);
            setAllGroups(g);
            // Free-logged activities for today, shown checked off in their own section
            setExtraTodos(stats.filter(s => s.todo_id == null && s.date === today));
            const sumBy = (rows, key) => rows.reduce((m, s) => {
                if (s[key] != null) m[s[key]] = (m[s[key]] ?? 0) + s.time_spent_minutes;
                return m;
            }, {});
            setDoneMins({ todos: sumBy(stats.filter(s => s.date === today), "todo_id"), decks: sumBy(todayRows, "group_id") });
            setTodayDeckRows(todayRows);

            const links = {};
            await Promise.all(enabled.map(async (todo) => {
                const [tg, tr] = await Promise.all([
                    loggedInvoke("get_todo_groups", { todoId: todo.id }),
                    loggedInvoke("get_todo_resources", { todoId: todo.id }),
                ]);
                links[todo.id] = { groups: tg, resources: tr };
            }));
            setTodoLinks(links);
        } catch (e) { logError("catch", e); setToast("Couldn't load that plan.", "error"); }
    }

    const handleDeckSkip = (group, scheduler) => once(async () => {
        if (!scheduler.skip_from) { setSkippingDeck(group); return; }
        try {
            await unskipDeck(group.id);
            await loadData();
        } catch (e) { logError("catch", e); setToast("Couldn't unskip that deck.", "error"); }
    });

    const handleTodoSkip = (todo) => once(async () => {
        try {
            await loggedInvoke("set_todo_skipped", { todoId: todo.id, skipped: !todo.is_skipped });
            await loadData();
        } catch (e) { logError("catch", e); setToast("Couldn't skip that todo.", "error"); }
    });

    async function handleUncheckExtra(stat) {
        setExtraTodos(prev => prev.filter(s => s.id !== stat.id));
        try { await loggedInvoke("delete_todo_stat", { id: stat.id }); }
        catch (e) { logError("catch", e); setToast("Couldn't remove that extra activity.", "error"); }
        await loadData();
    }

    async function handleUncheckOrphan(row) {
        setTodos(prev => prev.filter(r => r.id !== row.id));
        try { await loggedInvoke("delete_todo_stat", { id: row.stat.id }); }
        catch (e) { logError("catch", e); setToast("Couldn't unstudy that todo.", "error"); }
        await loadData();
    }

    // A popup pauses the plan timer, and Cancel picks it back up if it was running
    const resumeOnCancel = useRef(false);
    function pauseForPopup() {
        resumeOnCancel.current = getStudyTimer(plan.id).runningSince !== null;
        pauseStudyTimer(plan.id);
    }
    function resumeAfterCancel() {
        if (resumeOnCancel.current) startStudyTimer(plan.id);
        resumeOnCancel.current = false;
    }

    function openEntryEdit(stat, kind, row) {
        pauseForPopup();
        setEditingEntry({ stat, kind, row, timerMins: timerMinutesRounded(plan.id) });
    }

    const handleTodoCheck = (todo) => once(async () => {
        if (todo.orphan) { openEntryEdit(todo.stat, "orphan", todo); return; }
        if (todo.is_done && todo.stat) { openEntryEdit(todo.stat, "todo", todo); return; }
        if (todo.is_done) {
            try { await loggedInvoke("uncomplete_todo", { todoId: todo.id }); await loadData(); }
            catch (e) { logError("catch", e); setToast("Couldn't unstudy that todo.", "error"); }
        } else {
            try {
                const [g, r] = await Promise.all([
                    loggedInvoke("get_todo_groups", { todoId: todo.id }),
                    loggedInvoke("get_todo_resources", { todoId: todo.id }),
                ]);
                pauseForPopup();
                setCompletingTodoLinks({ groups: g, resources: r });
                setCompletingTodo(todo);
            } catch (e) { logError("catch", e); setToast("Couldn't load that todo's links.", "error"); }
        }
    });

    const confirmComplete = (timeSpent, numValue, variantId, details, resourceIds, groupIds, category, text, groupPages) => once(async () => {
        if (!completingTodo) return;
        if (!cleanName(text)) { setToast("Enter a description for the todo.", "warn"); return; }
        if (!category || category === 0) { setToast("Select at least one category.", "warn"); return; }
        if (timeSpent <= 0) { setToast("Log at least 1 minute.", "warn"); return; }
        const unit = resolveUnitPair(numValue, variantId);
        if (unit.error) { setToast(unit.error, "warn"); return; }
        try {
            await loggedInvoke("complete_todo", {
                todoId: completingTodo.id,
                timeSpentMinutes: timeSpent,
                numValue: unit.numValue,
                numFraction: unit.numFraction,
                variantId: unit.variantId,
                details,
                resourceIds,
                groupIds,
                groupPages,
                category,
                text: text.trim(),
            });
            setCompletingTodo(null);
            setCompletingTodoLinks({ groups: [], resources: [] });
            resetStudyTimer(plan.id);
            setToast("Done!");
            await loadData();
        } catch (e) { logError("catch", e); setToast("Couldn't complete that todo.", "error"); }
    });

    const saveEntryEdit = (timeSpent, numValue, variantId, details, resourceIds, groupIds, category, text, groupPages, removedDead) => once(async () => {
        if (!editingEntry) return;
        const s = editingEntry.stat;
        if (!cleanName(text)) { setToast("Enter a description for the todo.", "warn"); return; }
        if (!category || category === 0) { setToast("Select at least one category.", "warn"); return; }
        if (timeSpent <= 0) { setToast("Log at least 1 minute.", "warn"); return; }
        const unit = resolveUnitPair(numValue, variantId);
        if (unit.error) { setToast(unit.error, "warn"); return; }
        // Live lines are diffed by row id like the stats editor, and deleted ones leave only when removed
        const liveGroups = s.groups.filter(g => !isDeadGroup(g, allGroups));
        const liveResources = s.resources.filter(r => !isDeadResource(r, planResources));
        const keptGroups = liveGroups.filter(g => groupIds.includes(g.group_id));
        const keptGroupIds = new Set(keptGroups.map(g => g.group_id));
        const keptResourceIds = new Set(liveResources.filter(r => resourceIds.includes(r.resource_id)).map(r => r.resource_id));
        const addGroupIds = groupIds.filter(id => !keptGroupIds.has(id));
        const pageFor = new Map(groupPages);
        const keptPageUpdates = keptGroups
            .filter(g => g.group_type === "notebook" && (pageFor.get(g.group_id) ?? null) !== (g.page_id ?? null))
            .map(g => [g.row_id, pageFor.get(g.group_id) ?? null]);
        try {
            await loggedInvoke("update_todo_stat", {
                id: s.id,
                date: s.date,
                text: text.trim(),
                category,
                details,
                timeSpentMinutes: timeSpent,
                numValue: unit.numValue,
                numFraction: unit.numFraction,
                variantId: unit.variantId,
                removeGroupRowIds: [...liveGroups.filter(g => !groupIds.includes(g.group_id)).map(g => g.row_id), ...removedDead.groups],
                removeResourceRowIds: [...liveResources.filter(r => !resourceIds.includes(r.resource_id)).map(r => r.row_id), ...removedDead.resources],
                addGroupIds,
                addGroupPages: groupPages.filter(([gid]) => addGroupIds.includes(gid)),
                addResourceIds: resourceIds.filter(id => !keptResourceIds.has(id)),
            });
            for (const [rowId, pageId] of keptPageUpdates) {
                await loggedInvoke("set_todo_stat_group_page", { rowId, pageId });
            }
            setEditingEntry(null);
            resetStudyTimer(plan.id);
            setToast("Entry updated.");
            await loadData();
        } catch (e) { logError("catch", e); setToast("Couldn't update that entry.", "error"); }
    });

    const unstudyEntry = () => once(async () => {
        if (!editingEntry) return;
        const { stat, kind, row } = editingEntry;
        setEditingEntry(null);
        resumeAfterCancel();
        if (kind === "extra") { await handleUncheckExtra(stat); return; }
        if (kind === "orphan") { await handleUncheckOrphan(row); return; }
        try { await loggedInvoke("uncomplete_todo", { todoId: row.id }); await loadData(); }
        catch (e) { logError("catch", e); setToast("Couldn't unstudy that todo.", "error"); }
    });

    const confirmFreeTodo = ({ text, category, details, timeSpent, numValue, variantId, groupIds, groupPages, resourceIds, date, isToday, todoId }) => once(async () => {
        if (!category || category === 0) { setToast("Select at least one category.", "warn"); return; }
        if (timeSpent <= 0) { setToast("Log at least 1 minute.", "warn"); return; }
        const unit = resolveUnitPair(numValue, variantId);
        if (unit.error) { setToast(unit.error, "warn"); return; }
        try {
            const entry = {
                text, category, details, timeSpentMinutes: timeSpent, numValue: unit.numValue, numFraction: unit.numFraction,
                variantId: unit.variantId, groupIds, groupPages, resourceIds,
            };
            if (todoId != null && isToday) await loggedInvoke("complete_todo", { todoId, ...entry });
            else await loggedInvoke("log_free_todo", { planId: plan.id, date, ...entry });
            setShowFreeTodo(false);
            // The timer ran today, so a log for another day leaves it alone
            if (isToday) resetStudyTimer(plan.id);
            else resumeAfterCancel();
            setToast("Done!");
            await loadData();
        } catch (e) {
            logError("catch", e);
            const future = String(e).includes("future");
            setToast(future ? "Couldn't log that activity for a future date." : "Couldn't log that activity.", future ? "warn" : "error");
        }
    });

    // A linked deck's card, skippable only before any study today
    function renderLiveDeck([group, scheduler]) {
        // Until its counts arrive a deck keeps its plain look, so it never flashes idle
        const loaded = group.id in dueCounts;
        const counts = dueCounts[group.id] || { newDue: 0, reviewDue: 0, cramDue: 0 };
        const { newDue, reviewDue, cramDue } = counts;
        const row = todayDeckRows.find(s => s.group_id === group.id);
        // Locked cram already counts as 0 from the backend
        const hasDue = newDue > 0 || reviewDue > 0 || cramDue > 0;
        // Nothing due and nothing studied today reads as idle, not a green completion
        const doneToday = studiedDeckIds.has(group.id);
        const skipped = scheduler.is_skipped;
        const finished = !skipped && !hasDue && doneToday;
        // The studied count takes Skip's place, since a half studied queue would refill when the deck wakes
        const studied = !!row || doneMins.decks[group.id] > 0;
        const category = deckCats[deckKey(group.id)] ?? 0;
        const skipButton = !studied && (
            <button className="hp-todo-skip hp-deck-skip" onClick={(e) => { e.stopPropagation(); handleDeckSkip(group, scheduler); }}>
                {scheduler.skip_from ? "Unskip" : "Skip"}
            </button>
        );
        return (
            <div
                key={group.id}
                onClick={() => hasDue && !skipped && onStartSession(group)}
                className={`hp-deck-row${loaded && finished ? " hp-deck-row--empty" : ""}${skipped || (loaded && !hasDue && !doneToday) ? " hp-deck-row--idle" : ""}`}
            >
                <div className="hp-deck-name-wrap">
                    {IS_MOBILE && skipButton}
                    {!hasDue && doneToday && <span className="hp-deck-check" />}
                    <LinkedName name={group.name} className="hp-deck-name">
                        <span className="t-open-arrow" title={`Open ${group.name}`}
                            onClick={(e) => { e.stopPropagation(); navigateFromPlan(group); }}>
                            <Glyph c="↗" />
                        </span>
                    </LinkedName>
                    <SkipNote scheduler={scheduler} />
                </div>
                {!IS_MOBILE && skipButton}
                <ItemCategories mask={category} planId={plan.id} deck />
                <DeckCounts newDue={newDue} reviewDue={reviewDue} cramDue={cramDue} caption={dueCaption(scheduler)} />
                {studied && (IS_MOBILE ? <DeckFoot mins={doneMins.decks[group.id]} row={row} /> : <DeckStudied mins={doneMins.decks[group.id]} row={row} />)}
            </div>
        );
    }

    // A removed or deleted deck studied today, shown like a linked one with nothing due
    function renderFauxDeck(s) {
        const live = s.group_id != null && allGroups.find(g => g.id === s.group_id);
        const category = deckCats[deckKeyOf(s)] ?? 0;
        return (
            <div key={`removed-${s.id}`} className="hp-deck-row hp-deck-row--empty">
                <div className="hp-deck-name-wrap">
                    <span className="hp-deck-check" />
                    <LinkedName name={s.group_name} className="hp-deck-name">
                        {live && (
                            <span className="t-open-arrow" title={`Open ${live.name}`}
                                onClick={(e) => { e.stopPropagation(); navigateFromPlan(live); }}>
                                <Glyph c="↗" />
                            </span>
                        )}
                    </LinkedName>
                </div>
                <ItemCategories mask={category} planId={plan.id} deck />
                {/* Out of the plan nothing is due */}
                <DeckCounts newDue={0} reviewDue={0} cramDue={0} />
                {IS_MOBILE ? <DeckFoot mins={s.time_spent_minutes} row={s} /> : <DeckStudied mins={s.time_spent_minutes} row={s} />}
                <div className="hp-deck-gone-note">
                    {live ? "This deck has been unlinked from this plan." : "This deck has been deleted."}
                </div>
            </div>
        );
    }

    // Removed and deleted decks studied today stay in the name order they held while linked
    const fauxRows = todayDeckRows.filter(s => s.group_id == null || !srsGroups.some(([g]) => g.id === s.group_id));
    const deckCards = [
        ...srsGroups.map(live => ({ name: live[0].name, live })),
        ...fauxRows.map(stat => ({ name: stat.group_name, stat })),
    ].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

    return (
        <div className="hp-detail-root">
            <NavBack onClick={onBack} title={plan.name} to="home" />
            <NavActions buttons={[{ label: "Edit this plan", icon: NAV_ICONS.edit,
                onClick: () => onNavigateToPlan(plan, { menu: "home", label: plan.name, homeContext: { plan } }) }]} />
            <div className="hp-root">
            <div className="hp-plan-page">
                <PlanToastReport streakInfo={streakInfo} todayMins={todayMins} />
                {skippingDeck && <SkipPopup group={skippingDeck} studied={studiedDeckIds.has(skippingDeck.id)} setToast={setToast}
                    onSkipped={loadData} onClose={() => setSkippingDeck(null)} />}
                <div className="hp-panel-group">
                {/* Todos */}
                <div className="hp-section-panel">
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                        <span className="hp-section-label hp-section-label--todos" style={{ marginBottom: 0, flex: 1 }}>Todos</span>
                        <StudyTimer planId={plan.id} />
                        <button className="hp-extra-add" title="Log extra activity"
                            onClick={() => { pauseForPopup(); setShowFreeTodo(true); }}>+</button>
                    </div>
                    {todos.length === 0 && (
                        <div className="empty-bubble">No todos today.</div>
                    )}
                    {todos.map(todo => {
                        const links = todoLinks[todo.id] ?? { groups: [], resources: [] };
                        const stat = todo.stat;
                        const days = todoDays(todo.frequency ?? 0, IS_MOBILE ? "Every day" : undefined);
                        return (
                            <div key={todo.id} className={`hp-todo-row${todo.is_done ? " done" : ""}${todo.is_skipped ? " skipped" : ""}`}>
                                <div className="hp-todo-head">
                                    <div className={`hp-todo-text${todo.is_done ? " done" : ""}`}>
                                        <input type="checkbox" checked={todo.is_done}
                                            disabled={todo.is_skipped}
                                            onChange={() => handleTodoCheck(todo)}
                                            className="hp-todo-check"
                                            style={{ cursor: todo.is_skipped ? "default" : "pointer" }} />
                                        {IS_MOBILE ? (
                                            <span className="m-todo-name">
                                                {!todo.is_done && <button className="hp-todo-skip" onClick={() => handleTodoSkip(todo)}>{todo.is_skipped ? "Unskip" : "Skip"}</button>}
                                                {cutText(stat ? stat.text : todo.text, 160)}
                                            </span>
                                        ) : (stat ? stat.text : todo.text)}
                                    </div>
                                    {!todo.is_done && !IS_MOBILE && (
                                        <button className="hp-todo-skip" onClick={() => handleTodoSkip(todo)}>
                                            {todo.is_skipped ? "Unskip" : "Skip"}
                                        </button>
                                    )}
                                </div>
                                <ItemCategories mask={stat ? stat.category_mask : todo.category} planId={plan.id} />
                                {IS_MOBILE && (
                                    <div className="todo-section-row">
                                        {days && <div className="m-todo-days">{days}</div>}
                                        {!stat && !todo.is_done && <AttachDrop resources={links.resources} groups={links.groups}
                                            onResource={openResourceUrl} groupHandler={g => () => navigateFromPlan(g)} />}
                                    </div>
                                )}
                                {IS_MOBILE && todo.is_done && <TodoFoot mins={doneMins.todos[stat?.todo_id ?? todo.id]} stat={stat} />}
                                {stat ? !IS_MOBILE && <StatLinks stat={stat} allGroups={allGroups} navigateFromPlan={navigateFromPlan} /> : !IS_MOBILE && (links.groups.length > 0 || links.resources.length > 0) && (
                                    <div className="todo-section">
                                        <div className="todo-section-label">Resources / Decks / Notebooks</div>
                                        <div className="todo-section-pills">
                                            {links.resources.map(r => (
                                                <ResourcePill key={r.id} resource={r} />
                                            ))}
                                            {links.groups.map(g => (
                                                <GroupPill key={g.id} group={g} onClick={() => navigateFromPlan(g)} />
                                            ))}
                                        </div>
                                    </div>
                                )}
                                {!IS_MOBILE && days && <div className="t-todo-days">{days}</div>}
                                {todo.is_done && !IS_MOBILE && <DoneTime mins={doneMins.todos[stat?.todo_id ?? todo.id]} stat={stat} />}
                            </div>
                        );
                    })}

                    {/* Extra Todos share the Todos panel, set apart by spacing above rather than a divider */}
                    {extraTodos.length > 0 && (
                        <>
                        <span className="hp-section-label hp-section-label--extra hp-section-label--extra-inline">Extra Todos</span>
                        {extraTodos.map(ex => {
                            return (
                                <div key={ex.id} className="hp-todo-row done">
                                    <div className="hp-todo-head">
                                        <div className="hp-todo-text done">
                                            <input type="checkbox" checked
                                                onChange={() => openEntryEdit(ex, "extra", ex)}
                                                className="hp-todo-check"
                                                style={{ cursor: "pointer" }} />
                                            {IS_MOBILE ? <span className="m-todo-name">{cutText(ex.text, 160)}</span> : ex.text}
                                        </div>
                                    </div>
                                    <ItemCategories mask={ex.category_mask} planId={plan.id} />
                                    {IS_MOBILE ? <TodoFoot mins={ex.time_spent_minutes} stat={ex} />
                                        : <StatLinks stat={ex} allGroups={allGroups} navigateFromPlan={navigateFromPlan} />}
                                    {!IS_MOBILE && <DoneTime mins={ex.time_spent_minutes} stat={ex} />}
                                </div>
                            );
                        })}
                        </>
                    )}

                </div>

                {/* Study */}
                <div className="hp-section-panel">
                    <div style={{ display: "flex", alignItems: "center", marginBottom: 4 }}>
                        <span className="hp-section-label hp-section-label--decks" style={{ marginBottom: 0, flex: 1 }}>Decks</span>
                        {(srsGroups.length > 0 || studiedToday.newCards > 0 || studiedToday.reviews > 0) && (
                            <span className="hp-studied-today">
                                <span className="hp-studied-label">Total studied</span>
                                <span className="hp-deck-new">{studiedToday.newCards.toLocaleString()} new</span>
                                <span className="hp-deck-review">{studiedToday.reviews.toLocaleString()} review</span>
                            </span>
                        )}
                    </div>
                    {deckCards.length === 0 && (
                        <div className="empty-bubble">No decks linked for study.</div>
                    )}
                    {deckCards.map(card => card.stat ? renderFauxDeck(card.stat) : renderLiveDeck(card.live))}
                </div>

                {/* Resources */}
                {planResources.length > 0 && (
                    <div className="hp-section-panel">
                        <span className="hp-section-label hp-section-label--resources">Resources</span>
                        <ResourceSearch query={resourceSearch} setQuery={setResourceSearch} scopes={resourceScopes} setScopes={setResourceScopes} count={IS_MOBILE ? planResources.length : undefined} />
                        <div className="hp-resources-list">
                            {planResources.filter(r => resourceMatches(r, resourceSearch, resourceScopes)).map(r => <ResourceCard key={r.id} res={r} />)}
                            {!planResources.some(r => resourceMatches(r, resourceSearch, resourceScopes)) && <div className="empty-bubble">No matching resources.</div>}
                        </div>
                    </div>
                )}
                </div>

                {completingTodo && (
                    <TodoCompletePopup
                        todo={completingTodo}
                        todoGroups={completingTodoLinks.groups}
                        todoResources={completingTodoLinks.resources}
                        planResources={planResources}
                        allGroups={allGroups}
                        onConfirm={confirmComplete}
                        onCancel={() => { setCompletingTodo(null); setCompletingTodoLinks({ groups: [], resources: [] }); resumeAfterCancel(); }}
                        onNavigateToGroup={navigateFromPlan}
                        setToast={setToast}
                        initialTime={timerMinutesRounded(plan.id)}
                    />
                )}
                {editingEntry && (
                    <TodoCompletePopup
                        key={editingEntry.stat.id}
                        stat={editingEntry.stat}
                        planResources={planResources}
                        allGroups={allGroups}
                        onConfirm={saveEntryEdit}
                        onCancel={() => { setEditingEntry(null); resumeAfterCancel(); }}
                        onUnstudy={unstudyEntry}
                        onNavigateToGroup={navigateFromPlan}
                        setToast={setToast}
                        initialTime={editingEntry.timerMins}
                    />
                )}

                {showFreeTodo && (
                    <FreeTodoPopup
                        planId={plan.id}
                        planResources={planResources}
                        allGroups={allGroups}
                        todos={allTodos}
                        onConfirm={confirmFreeTodo}
                        onCancel={() => { setShowFreeTodo(false); resumeAfterCancel(); }}
                        setToast={setToast}
                        initialTime={timerMinutesRounded(plan.id)}
                    />
                )}
            </div>
            </div>
        </div>
    );
}

// Homepage

const VIEW_HOME    = "home";
const VIEW_PLAN    = "plan";
const VIEW_SESSION = "session";

// The cog in the corner, holding this device's choice of when the date rolls over on open
function SettingsMenu({ setToast, version }) {
    const [open, setOpen] = useState(false);
    const [auto, setAuto] = useState(getAutoRefresh);
    const [hour, setHour] = useState(getRefreshHour);
    const [weekStart, setWeekStartState] = useState(getWeekStart);
    const [dateFirst, setDateFirstState] = useState(getDateFirst);
    const [autoplay, setAutoplay] = useState(getCardAutoplay);
    const [autocorrect, setAutocorrectState] = useState(getAutocorrect);
    const [steps, setSteps] = useState(() => getToastSteps().map(String));
    const wrapRef = useRef(null);

    // A step that is blank, not whole, or out of order snaps back to the saved value with a warning
    const commitStep = (i) => {
        const next = getToastSteps().map((m, j) => (j === i ? Number(steps[i]) : m));
        if (setToastSteps(next)) return;
        setSteps(getToastSteps().map(String));
        setToast("Toast levels need whole minutes, each higher than the one before.", "warn");
    };

    useEffect(() => {
        if (!open || IS_MOBILE) return;
        // A toast level saves when its box is left, so it is left before the menu goes
        const onDoc = (e) => { if (wrapRef.current && !wrapRef.current.contains(e.target)) { document.activeElement?.blur?.(); setOpen(false); } };
        document.addEventListener("mousedown", onDoc);
        return () => document.removeEventListener("mousedown", onDoc);
    }, [open]);

    return (
        <div className="hp-settings" ref={wrapRef}>
            {open && asSheet(
                <div className="hp-settings-menu">
                    <div className="hp-settings-title">Settings</div>
                    <label className="hp-settings-check">
                        <input type="checkbox" checked={auto}
                            onChange={(e) => { setAuto(e.target.checked); setAutoRefresh(e.target.checked); }} />
                        Refresh the date automatically when Toast opens
                    </label>
                    <div className={`hp-settings-row${auto ? "" : " off"}`}>
                        <span className="hp-settings-label">Starting at</span>
                        <SelectMenu value={hour} sheetTitle="Starting at" dropUp searchThreshold={REFRESH_HOURS.length}
                            onChange={(v) => { setHour(v); setRefreshHour(v); }}
                            options={REFRESH_HOURS.map(h => ({ value: h, label: hourLabel(h) }))} />
                        <Tip title="Starting at" text={`Opening Toast before this time keeps yesterday's date, and the ${IS_MOBILE ? "refresh arrow on Home" : "Refresh Date button"} glows so you can refresh it yourself.`} />
                    </div>
                    <div className="hp-settings-row">
                        <span className="hp-settings-label">Week starts on</span>
                        <SelectMenu value={weekStart} sheetTitle="Week starts on" dropUp searchThreshold={2}
                            onChange={(v) => { setWeekStartState(v); setWeekStart(v); }}
                            options={[{ value: 0, label: "Sunday" }, { value: 1, label: "Monday" }]} />
                    </div>
                    <div className="hp-settings-row">
                        <span className="hp-settings-label">Dates read</span>
                        <SelectMenu value={dateFirst} sheetTitle="Dates read" dropUp searchThreshold={2}
                            onChange={(v) => { setDateFirstState(v); setDateFirst(v); }}
                            options={[{ value: false, label: "Month-day-year" }, { value: true, label: "Day-month-year" }]} />
                    </div>
                    <label className="hp-settings-check">
                        <input type="checkbox" checked={autoplay}
                            onChange={(e) => { setAutoplay(e.target.checked); setCardAutoplay(e.target.checked); }} />
                        Play card audio automatically while studying
                    </label>
                    {IS_MOBILE && (
                        <label className="hp-settings-check">
                            <input type="checkbox" checked={autocorrect}
                                onChange={(e) => { setAutocorrectState(e.target.checked); setAutocorrect(e.target.checked); }} />
                            Autocorrect words while typing
                        </label>
                    )}
                    <div className="hp-settings-subtitle">Toast levels</div>
                    {TOAST_LEVELS.slice(1).map((l, i) => (
                        <div key={l.title} className="hp-settings-row">
                            <span className="hp-settings-label">{l.title} at</span>
                            <input type="number" min={1} step={1} className="hp-settings-step" value={steps[i]}
                                onChange={(e) => setSteps(s => s.map((v, j) => (j === i ? e.target.value : v)))}
                                onBlur={() => commitStep(i)}
                                onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
                            <span>minutes studied</span>
                        </div>
                    ))}
                    {IS_MOBILE && version && <div className="hp-settings-version">Toast v{version}</div>}
                </div>,
                () => setOpen(false),
            )}
            <button className={`hp-corner-btn${open ? " open" : ""}`} onClick={() => setOpen(o => !o)} title="Settings" aria-label="Settings">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="3" />
                    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                </svg>
            </button>
        </div>
    );
}

export default function Homepage({ setToast, onNavigateToGroup, onNavigateToPlan, returnContext, onConsumeReturnContext, refreshDayCount, onRefreshDay, onOpenHelp, firstLaunch, homeSignal, onActivePlanChange }) {
    const [plans, setPlans] = useState([]);
    const [hasDisabledPlans, setHasDisabledPlans] = useState(false);
    const [failed, setFailed] = useState(false);
    const [view, setView] = useState(VIEW_HOME);
    const [activePlan, setActivePlan] = useState(null);
    const [activeGroup, setActiveGroup] = useState(null);
    const [planCounts, setPlanCounts] = useState({});
    const [displayDate, setDisplayDate] = useState("");
    const [version, setVersion] = useState("");
    const [dayStale, setDayStale] = useState(false);

    // eslint-disable-next-line react-hooks/exhaustive-deps -- the callback is a stable state setter
    useEffect(() => { onActivePlanChange?.(activePlan?.id ?? null); }, [activePlan?.id]);
    useLastPlan(activePlan?.id);

    function loadDisplayDate() {
        loggedInvoke("get_current_date").then(ds => {
            const [y, m, d] = ds.split('-').map(Number);
            setDisplayDate(new Date(y, m - 1, d).toLocaleDateString("en-US", {
                weekday: "long", month: "long", day: "numeric"
            }));
        }).catch(e => logError("catch", e));
        checkStale();
    }

    function checkStale() {
        loggedInvoke("is_day_stale").then(setDayStale).catch(e => logError("catch", e));
    }

    // Left open past midnight, the button notices without waiting for a page change
    useEffect(() => {
        const t = setInterval(checkStale, 60000);
        window.addEventListener("focus", checkStale);
        return () => { clearInterval(t); window.removeEventListener("focus", checkStale); };
    }, []);

    useEffect(() => {
        loadDisplayDate();
        loadPlans();
        getVersion().then(setVersion).catch(e => logError("getVersion", e));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the loaders only call setters, so they run once on mount
    }, []);

    useEffect(() => {
        if (view === VIEW_HOME) checkStale();
    }, [view]);

    useEffect(() => {
        if (!IS_MOBILE) return;
        const onVisible = () => {
            if (!document.hidden) checkStale();
        };
        document.addEventListener("visibilitychange", onVisible);
        return () => document.removeEventListener("visibilitychange", onVisible);
    }, []);

    // Re-clicking the Home tab drops back to the dashboard from anywhere, compared against
    // the count this mount started on since the effect runs on mount too
    const signalAtMount = useRef(homeSignal);
    useEffect(() => {
        if (homeSignal === signalAtMount.current) return;
        setView(VIEW_HOME);
        setActivePlan(null);
        setActiveGroup(null);
        loadPlans();

    }, [homeSignal]);

    useEffect(() => {
        if (!returnContext?.plan) return;
        // The plan may have been renamed, disabled or deleted since it was left
        loggedInvoke("get_plans").then((all) => {
            const plan = all.find((p) => p.id === returnContext.plan.id && !p.is_disabled);
            if (plan) { setActivePlan(plan); setView(VIEW_PLAN); }
        }).catch((e) => logError("get_plans", e)).finally(onConsumeReturnContext);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the consume callback only clears state
    }, [returnContext]);

    useEffect(() => {
        if (refreshDayCount > 0) {
            loadPlans();
            loadDisplayDate();
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the loaders only call setters
    }, [refreshDayCount]);

    useCategoryChanges(() => loadPlans());

    async function loadPlans() {
        try {
            const all = await loggedInvoke("get_plans");
            const p = all.filter(plan => !plan.is_disabled);
            setPlans(p);
            setHasDisabledPlans(p.length === 0 && all.length > 0);
            setFailed(false);

            const counts = {};
            await Promise.all(p.map(async (plan) => {
                const [todos, srs, streakInfo, gStats, tStats, today, deckCats] = await Promise.all([
                    loggedInvoke("get_todos", { planId: plan.id }),
                    loggedInvoke("get_plan_srs_groups", { planId: plan.id }),
                    loggedInvoke("get_plan_streak", { planId: plan.id }),
                    loggedInvoke("get_group_stats", { planId: plan.id }),
                    loggedInvoke("get_todo_stats", { planId: plan.id }),
                    loggedInvoke("get_current_date"),
                    loggedInvoke("get_deck_categories", { planId: plan.id }),
                ]);
                const todayMins = [...gStats, ...tStats].filter(s => s.date === today)
                    .reduce((n, s) => n + s.time_spent_minutes, 0);
                const dueTodos = todos.filter(t => !t.is_disabled && !t.is_done);
                const deckDue = await Promise.all(
                    // A skipped deck's queue stays out of the plan's total for today
                    srs
                        .filter(([group, scheduler]) => group.group_type === "deck" && !scheduler.is_skipped)
                        .map(async ([group]) => {
                            const [n, r, c] = await loggedInvoke("count_due_items", { groupId: group.id });
                            return { n, r, c, category: deckCats[deckKey(group.id)] ?? 0 };
                        })
                );
                const sum = (k) => deckDue.reduce((a, b) => a + b[k], 0);
                const newDue = sum("n"), reviewDue = sum("r"), cramDue = sum("c");
                // Every category a todo or a deck still has work waiting in
                const dueCategories = [...dueTodos, ...deckDue.filter(d => d.n + d.r + d.c > 0)]
                    .reduce((m, d) => m | (d.category ?? 0), 0);
                counts[plan.id] = {
                    todos: dueTodos.length,
                    cards: newDue + reviewDue + cramDue,
                    newDue, reviewDue, cramDue, dueCategories,
                    streakInfo, todayMins,
                    isEmpty: todos.length === 0 && srs.length === 0,
                };
            }));
            setPlanCounts(counts);
        } catch (e) { logError("catch", e); setFailed(true); }
    }

    if (view === VIEW_SESSION && activeGroup) {
        return (
            <StudySession
                group={activeGroup}
                onBack={() => { setView(VIEW_PLAN); setActiveGroup(null); }}
                setToast={setToast}
            />
        );
    }

    if (view === VIEW_PLAN && activePlan) {
        return (
            <PlanStudyPage
                plan={activePlan}
                onBack={async () => { setView(VIEW_HOME); setActivePlan(null); await loadPlans(); }}
                // The session counts its own time, so the plan's timer stops until resumed by hand
                onStartSession={(group) => { pauseStudyTimer(activePlan.id); setActiveGroup(group); setView(VIEW_SESSION); }}
                onNavigateToGroup={onNavigateToGroup}
                onNavigateToPlan={onNavigateToPlan}
                setToast={setToast}
            />
        );
    }

    return (
        <div className="hp-root">
            <div className="hp-home">
                <div className="hp-greeting-row">
                    {IS_MOBILE ? (
                        <>
                            <NavTitle title={displayDate} />
                            <div className="hp-greeting">{firstLaunch ? "Welcome!" : "Welcome back"}</div>
                        </>
                    ) : (
                    <div>
                        <div className="hp-greeting">{firstLaunch ? "Welcome!" : "Welcome back"}</div>
                        <div className="hp-date">{displayDate}</div>
                    </div>
                    )}
                    {!IS_MOBILE && onRefreshDay && (
                        <button className={`hp-refresh-day${dayStale ? " stale" : ""}`} onClick={onRefreshDay}>
                            <svg className="hp-refresh-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                                <path d="M21 3v5h-5" />
                            </svg>
                            Refresh Date
                        </button>
                    )}
                </div>

                {failed ? <LoadFailed what="plans" onRetry={() => once(loadPlans)} /> : plans.length === 0 ? (
                    <div className="hp-empty-state">
                        <div className="hp-empty-title">{hasDisabledPlans ? "No plans" : "No plans yet"}</div>
                        <div className="hp-empty-sub">
                            {hasDisabledPlans
                                ? <>Head to <strong>Plans</strong> to create a new study plan or enable an old one.</>
                                : <>Head to <strong>Plans</strong> to create your first study plan.</>}
                        </div>
                    </div>
                ) : (
                    <div>
                        {plans.map(plan => {
                            const counts = planCounts[plan.id];
                            const streakInfo = counts?.streakInfo;
                            const hasDue = counts && (counts.todos > 0 || counts.cards > 0);
                            // Nothing due but nothing studied, so the streak is still at risk
                            const idle = !!counts && !hasDue && streakInfo && !streakInfo.studied_today;
                            // Requires counts so a plan doesn't flash done while loading
                            const isDone = !!counts && !hasDue && !idle;
                            // Every plan category, lit when something in it is due, under the title
                            const cats = (
                                <div className="hp-plan-cats">
                                    <CategoryPills mask={counts?.dueCategories ?? 0} planId={plan.id} abbrev showAll dotSize={23} />
                                </div>
                            );
                            return (
                                <div
                                    key={plan.id}
                                    className={`hp-plan-card${hasDue || idle ? " has-due" : ""}${isDone ? " is-done" : ""}`}
                                    onClick={() => { setActivePlan(plan); setView(VIEW_PLAN); }}
                                >
                                    <div className="hp-plan-card-top">
                                        <div className="hp-plan-name-row">
                                            {isDone && <span className="hp-plan-check" />}
                                            <div className="hp-plan-name">{cutText(plan.name)}</div>
                                        </div>
                                    </div>
                                    {!IS_MOBILE && counts && <PlanCorner streakInfo={streakInfo} todayMins={counts.todayMins} />}
                                    {IS_MOBILE && cats}
                                    {IS_MOBILE ? (
                                        <>
                                            <div className={`m-plan-due${isDone ? " is-done" : ""}`}>
                                                <span className="m-plan-due-todos"><b>{(counts?.todos ?? 0).toLocaleString()}</b> {(counts?.todos ?? 0) === 1 ? "todo" : "todos"} due</span>
                                                <span className="m-plan-due-cards"><b>{(counts?.cards ?? 0).toLocaleString()}</b> {(counts?.cards ?? 0) === 1 ? "card" : "cards"} due</span>
                                            </div>
                                            <CardFoot time={fmtTime(counts?.todayMins > 0 ? counts.todayMins : 0)} idle={!(counts?.todayMins > 0)}
                                                facts={[[streakInfo?.streak ?? 0, "day streak", streakInfo && !streakInfo.studied_today ? "amber" : "green"]]}
                                                note={idle && (
                                                    <span className="m-idle-tip" onClick={(e) => e.stopPropagation()}>
                                                        <Tip glyph="!" className="m-info-btn--alert" title={counts.isEmpty ? "This plan is empty" : "Nothing due today"}
                                                            text={counts.isEmpty ? "Add todos and decks to it in Plans." : `Log an extra activity to ${streakInfo.streak > 0 ? "keep" : "start"} your streak.`} />
                                                    </span>
                                                )} />
                                        </>
                                    ) : (
                                        <>
                                            {cats}
                                            <PlanCardStats counts={counts} />
                                        </>
                                    )}
                                    {idle && !IS_MOBILE && (
                                        <div className="hp-plan-idle-note">
                                            {counts.isEmpty
                                                ? "This plan is empty. Add todos and decks to it in Plans."
                                                : `Nothing due today. Log an extra activity to ${streakInfo.streak > 0 ? "keep" : "start"} your streak.`}
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
            {IS_MOBILE ? (
                <NavActions extra={<>
                    {onRefreshDay && (
                        <button className={`t-summary-btn hp-refresh-round${dayStale ? " stale" : ""}`} onClick={onRefreshDay} aria-label="Refresh date">
                            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M20 11a8 8 0 1 0-.9 4.5" />
                                <polyline points="20 4 20 11 13 11" />
                            </svg>
                        </button>
                    )}
                    {onOpenHelp && <button className="t-summary-btn m-help-btn" onClick={onOpenHelp} aria-label="How Toast works">?</button>}
                    <SettingsMenu setToast={setToast} version={version} />
                </>} />
            ) : <SettingsMenu setToast={setToast} />}
            <div className="hp-footer-right">
                {!IS_MOBILE && version && <span className="hp-version">Toast v{version}</span>}
                {!IS_MOBILE && onOpenHelp && (
                    <button className="hp-corner-btn" onClick={onOpenHelp} title="How Toast works">?</button>
                )}
            </div>
        </div>
    );
}
