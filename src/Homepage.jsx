import { useState, useEffect, useRef } from "react";
import { loggedInvoke, logError } from "./logger";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getVersion } from "@tauri-apps/api/app";

import { CardFace, renderAnkiHtml, stripAudioTags } from "./Decks/CardFace";
import { ResourceCard, GroupTypeBadge, Tip, NotebookPageTag } from "./UIUtils";
import { computeCategory, maskToCategories, categoryStringToMask, CategoryPicker, CategoryPills } from "./Plans/PlanUtils";
import UnitPicker from "./UnitPicker";
import { resolveUnitPair } from "./unitPair";
import "./Homepage.css";

// Shared pill helpers

function GroupPill({ group, onClick }) {
    const colorClass = group.group_type === "notebook" ? "pill-plum" : "pill-blue";
    return (
        <span
            className={`pill ${colorClass}${onClick ? " pill-clickable" : ""}`}
            onClick={onClick}
        >
            {group.name}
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

function ResourcePill({ resource }) {
    return (
        <span
            className={`pill pill-clay${resource.url ? " pill-clickable" : ""}`}
            onClick={() => resource.url && openUrl(resource.url.startsWith("http") ? resource.url : `https://${resource.url}`)}
        >
            {resource.name}{resource.url && <span style={{ opacity: 0.55, marginLeft: 2, fontSize: 9 }}>↗</span>}
        </span>
    );
}

const DEFAULT_CATEGORY = () => ({ 1: false, 2: false, 4: false, 8: false, 16: false, 32: false, 64: false });

// Study Timer, module-level so timers survive navigation, with elapsed time in localStorage
// so closing the app pauses each timer and it restores on relaunch

export const TIMER_STORE_KEY = "toast-study-timers";

function loadStudyTimers() {
    try {
        const stored = JSON.parse(localStorage.getItem(TIMER_STORE_KEY)) || {};
        const timers = {};
        Object.entries(stored).forEach(([planId, ms]) => {
            timers[planId] = { accumulatedMs: ms, runningSince: null };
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
        const ms = timerElapsedMs(planId);
        if (ms > 0) out[planId] = ms;
    });
    try { localStorage.setItem(TIMER_STORE_KEY, JSON.stringify(out)); } catch { /* storage full or unavailable */ }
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

function resetStudyTimer(planId) {
    studyTimers[planId] = { accumulatedMs: 0, runningSince: null };
    syncTimerPersistence();
}

// Todo time is always whole minutes
function timerMinutesRounded(planId) {
    return Math.round(timerElapsedMs(planId) / 60000);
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
    const totalSec = Math.floor(elapsedMs / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const display = h > 0
        ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
        : `${m}:${String(s).padStart(2, "0")}`;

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

function SimilarFace({ item, side }) {
    const imported = item[`imported_${side}`];
    return (
        <div className={`hp-similar-face-${side}`}>
            {imported && (
                <div dangerouslySetInnerHTML={{ __html: renderAnkiHtml(stripAudioTags(imported)) }} />
            )}
            {item[side] && (
                <div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", marginTop: imported ? 6 : 0 }}>{item[side]}</div>
            )}
        </div>
    );
}

function SimilarNavigator({ items, frontCount = 0, groupType }) {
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
                    <>
                        <SimilarFace item={item} side="front" />
                        <div className="hp-similar-divider" />
                        <SimilarFace item={item} side="back" />
                    </>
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

function TodoCompletePopup({ todo, todoGroups, todoResources, planResources, allGroups, onConfirm, onCancel, onNavigateToGroup, setToast, initialTime = 0 }) {
    const [text, setText] = useState(todo.text);
    const [timeSpent, setTimeSpent] = useState(initialTime);
    const [numValue, setNumValue] = useState("");
    const [variantId, setVariantId] = useState(null);
    const [details, setDetails] = useState("");
    const [categoryMap, setCategoryMap] = useState(() => maskToCategories(todo.category ?? 64));
    const [selectedResourceIds, setSelectedResourceIds] = useState(() => todoResources.map(r => r.id));
    const [selectedGroupIds, setSelectedGroupIds] = useState(() => todoGroups.map(g => g.id));
    const [pageByGroup, setPageByGroup] = useState({});

    function toggleResource(id) {
        setSelectedResourceIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
    }
    function toggleGroup(id) {
        setSelectedGroupIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
    }
    function toggleCategory(bit) {
        setCategoryMap(prev => ({ ...prev, [bit]: !prev[bit] }));
    }

    return (
        <div className="hp-overlay">
            <div className="hp-popup">
                <div className="hp-popup-title">Complete Todo</div>

                <div>
                    <div className="hp-popup-label">What did you do?</div>
                    <input value={text} onChange={(e) => setText(e.target.value)}
                        placeholder="e.g. Read extra grammar notes"
                        style={{ width: "100%" }} />
                </div>

                <div>
                    <div className="hp-popup-label">Categories</div>
                    <CategoryPicker categoryMap={categoryMap} onChange={toggleCategory} />
                </div>

                {planResources.length > 0 && (
                    <div>
                        <div className="hp-popup-label">Resources</div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            {planResources.map(r => (
                                <label key={r.id} className={`picker-pill${selectedResourceIds.includes(r.id) ? " active-resource" : ""}`}>
                                    <input type="checkbox" checked={selectedResourceIds.includes(r.id)}
                                        onChange={() => toggleResource(r.id)} style={{ margin: 0 }} />
                                    <span className="picker-pill-name">{r.name}</span>
                                </label>
                            ))}
                        </div>
                    </div>
                )}

                {allGroups.length > 0 && (
                    <div>
                        <div className="hp-popup-label">Decks / Notebooks</div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            {allGroups.map(g => (
                                <label key={g.id} className={`picker-pill${selectedGroupIds.includes(g.id) ? (g.group_type === "notebook" ? " active-notebook" : " active-deck") : ""}`}>
                                    <input type="checkbox" checked={selectedGroupIds.includes(g.id)}
                                        onChange={() => toggleGroup(g.id)} style={{ margin: 0 }} />
                                    <span className="picker-pill-name">{g.name}</span>
                                    <GroupTypeBadge type={g.group_type} />
                                </label>
                            ))}
                        </div>
                    </div>
                )}

                <NotebookPagesPicker allGroups={allGroups} selectedGroupIds={selectedGroupIds}
                    pageByGroup={pageByGroup}
                    onChange={(gid, pid) => setPageByGroup(prev => ({ ...prev, [gid]: pid }))} />

                <div>
                    <div className="hp-popup-label">Time spent (minutes)</div>
                    <input type="number" min={1} step={1} value={timeSpent}
                        onChange={(e) => setTimeSpent(e.target.value)} placeholder="0"
                        style={{ width: "100%" }} />
                </div>

                <div>
                    <div className="hp-popup-label">Units (optional)</div>
                    <UnitPicker value={numValue} variantId={variantId} setToast={setToast}
                        onChange={({ value, variantId }) => { setNumValue(value); setVariantId(variantId); }} />
                </div>

                <div>
                    <div className="hp-popup-label">Details (optional)</div>
                    <textarea value={details} onChange={(e) => setDetails(e.target.value)}
                        placeholder="Any extra notes about what you did" rows={3}
                        style={{ width: "100%", fontFamily: "inherit" }} />
                </div>

                <div className="hp-popup-actions">
                    <button onClick={onCancel}>Cancel</button>
                    <button
                        className="primary"
                        onClick={() => onConfirm(
                            Math.round(parseFloat(timeSpent) || 0),
                            numValue,
                            variantId,
                            details !== "" ? details : null,
                            selectedResourceIds,
                            selectedGroupIds,
                            computeCategory(categoryMap),
                            text,
                            groupPagesFor(allGroups, selectedGroupIds, pageByGroup),
                        )}>
                        Done
                    </button>
                </div>
            </div>
        </div>
    );
}

// Free Todo Popup

function FreeTodoPopup({ planId, planResources, allGroups, todos = [], onConfirm, onCancel, setToast, initialTime = 0 }) {
    const [mode, setMode] = useState(todos.length > 0 ? "choose" : "form");
    const [text, setText] = useState("");
    const [timeSpent, setTimeSpent] = useState(initialTime);
    const [numValue, setNumValue] = useState("");
    const [variantId, setVariantId] = useState(null);
    const [details, setDetails] = useState("");
    const [selectedGroupIds, setSelectedGroupIds] = useState([]);
    const [selectedResourceIds, setSelectedResourceIds] = useState([]);
    const [pageByGroup, setPageByGroup] = useState({});
    const [categoryMap, setCategoryMap] = useState(DEFAULT_CATEGORY());
    const [today, setToday] = useState("");
    const [date, setDate] = useState("");
    const [search, setSearch] = useState("");

    useEffect(() => {
        loggedInvoke("get_current_date")
            .then(d => { setToday(d); setDate(d); })
            .catch(e => logError("catch", e));
    }, []);

    function toggleGroup(id) {
        setSelectedGroupIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
    }
    function toggleResource(id) {
        setSelectedResourceIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
    }
    function toggleCategory(bit) {
        setCategoryMap(prev => ({ ...prev, [bit]: !prev[bit] }));
    }

    function startBlank() {
        setText("");
        setCategoryMap(DEFAULT_CATEGORY());
        setSelectedGroupIds([]);
        setSelectedResourceIds([]);
        setPageByGroup({});
        setMode("form");
    }

    // Autofill only, the logged stat never stores the todo's id
    async function pickTodo(todo) {
        setText(todo.text);
        setCategoryMap(maskToCategories(todo.category ?? 64));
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
        if (!text.trim()) { setToast("Please enter a todo name.", "warn"); return; }
        const category = computeCategory(categoryMap);
        await onConfirm({
            text: text.trim(),
            category,
            details: details || null,
            timeSpent: Math.round(parseFloat(timeSpent) || 0),
            numValue,
            variantId,
            groupIds: selectedGroupIds,
            groupPages: groupPagesFor(allGroups, selectedGroupIds, pageByGroup),
            resourceIds: selectedResourceIds,
            date: date && date !== today ? date : null,
        });
    }

    if (mode === "choose") {
        const q = search.trim().toLowerCase();
        const shownTodos = q ? todos.filter(t => (t.text || "").toLowerCase().includes(q)) : todos;
        return (
            <div className="hp-overlay">
                {/* Keyed per mode, reusing the scrolled node skews the short prescreen */}
                <div className="hp-popup" key="choose">
                    <div className="hp-popup-head">
                        <button onClick={onCancel}>Cancel</button>
                        <div className="hp-popup-title">Log Extra Activity</div>
                    </div>
                    <button className="primary" onClick={startBlank}>+ Create My Own</button>
                    <div>
                        <div className="hp-popup-label">Or choose an existing todo</div>
                        <input value={search} onChange={(e) => setSearch(e.target.value)}
                            placeholder="Search todos"
                            style={{ width: "100%", marginBottom: 8 }} />
                        <div className="hp-free-todo-list">
                            {shownTodos.map(t => (
                                <button key={t.id} className="hp-free-todo-option" title={t.text} onClick={() => pickTodo(t)}>
                                    <span className="hp-free-todo-text">{t.text}</span>
                                    <CategoryPills mask={t.category ?? 64} small />
                                </button>
                            ))}
                        </div>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="hp-overlay">
            <div className="hp-popup" key="form">
                <div className="hp-popup-head">
                    {todos.length > 0
                        ? <button onClick={() => setMode("choose")}>← Back</button>
                        : <button onClick={onCancel}>Cancel</button>}
                    <div className="hp-popup-title">Log Extra Activity</div>
                </div>

                <div>
                    <div className="hp-popup-label">Date</div>
                    <input type="date" value={date} max={today}
                        onChange={(e) => setDate(e.target.value > today ? today : e.target.value)}
                        style={{ width: "100%" }} />
                </div>

                <div>
                    <div className="hp-popup-label">What did you do?</div>
                    <input value={text} onChange={(e) => setText(e.target.value)}
                        placeholder="e.g. Read extra grammar notes"
                        style={{ width: "100%" }} />
                </div>

                <div>
                    <div className="hp-popup-label">Categories</div>
                    <CategoryPicker categoryMap={categoryMap} onChange={toggleCategory} />
                </div>

                {planResources.length > 0 && (
                    <div>
                        <div className="hp-popup-label">Resources</div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            {planResources.map(r => (
                                <label key={r.id} className={`picker-pill${selectedResourceIds.includes(r.id) ? " active-resource" : ""}`}>
                                    <input type="checkbox" checked={selectedResourceIds.includes(r.id)}
                                        onChange={() => toggleResource(r.id)} style={{ margin: 0 }} />
                                    <span className="picker-pill-name">{r.name}</span>
                                </label>
                            ))}
                        </div>
                    </div>
                )}

                {allGroups.length > 0 && (
                    <div>
                        <div className="hp-popup-label">Decks / Notebooks</div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            {allGroups.map(g => (
                                <label key={g.id} className={`picker-pill${selectedGroupIds.includes(g.id) ? (g.group_type === "notebook" ? " active-notebook" : " active-deck") : ""}`}>
                                    <input type="checkbox" checked={selectedGroupIds.includes(g.id)}
                                        onChange={() => toggleGroup(g.id)} style={{ margin: 0 }} />
                                    <span className="picker-pill-name">{g.name}</span>
                                    <GroupTypeBadge type={g.group_type} />
                                </label>
                            ))}
                        </div>
                    </div>
                )}

                <NotebookPagesPicker allGroups={allGroups} selectedGroupIds={selectedGroupIds}
                    pageByGroup={pageByGroup}
                    onChange={(gid, pid) => setPageByGroup(prev => ({ ...prev, [gid]: pid }))} />

                <div>
                    <div className="hp-popup-label">Time spent (minutes)</div>
                    <input type="number" min={1} step={1} value={timeSpent}
                        onChange={(e) => setTimeSpent(e.target.value)} placeholder="0"
                        style={{ width: "100%" }} />
                </div>

                <div>
                    <div className="hp-popup-label">Units (optional)</div>
                    <UnitPicker value={numValue} variantId={variantId} setToast={setToast}
                        onChange={({ value, variantId }) => { setNumValue(value); setVariantId(variantId); }} />
                </div>

                <div>
                    <div className="hp-popup-label">Details (optional)</div>
                    <textarea value={details} onChange={(e) => setDetails(e.target.value)}
                        placeholder="Any extra notes about what you did"
                        rows={3}
                        style={{ width: "100%", fontFamily: "inherit" }} />
                </div>

                <div className="hp-popup-actions">
                    <button className="primary" onClick={submit}>Log</button>
                </div>
            </div>
        </div>
    );
}

// SRS Study Session

function StudySession({ group, onBack, setToast }) {
    const [card, setCard] = useState(null);
    const [flipped, setFlipped] = useState(false);
    const [workspace, setWorkspace] = useState("");
    const [similarItems, setSimilarItems] = useState({ front: [], back: [] });
    const [isLeech, setIsLeech] = useState(false);
    const [newCount, setNewCount] = useState(0);
    const [reviewCount, setReviewCount] = useState(0);
    const [cramCount, setCramCount] = useState(0);
    const [done, setDone] = useState(false);
    const lastShownId = useRef(null);
    // Deck time already logged today, so the timer resumes from it
    const [baselineMin, setBaselineMin] = useState(0);
    const [paused, setPaused] = useState(false);
    const [timerShown, setTimerShown] = useState(true);
    const [, setTick] = useState(0);
    // Set when the user pauses by hand, so returning to the window doesn't auto-resume
    const pausedByUser = useRef(false);
    // Drops re-entrant grades so a double-press can't grade the same card twice
    const grading = useRef(false);
    const isCard = group.group_type === "deck";
    // A card served from the cram pool always has is_due false, since the due pool would
    // have caught any due card first, so the flag alone marks a cram turn
    const isCramTurn = !!card && card.is_due === false;
    // The count pill for the current card keeps its colour, the rest grey out
    const currentType = isCramTurn ? "cram" : card && card.tier > 0 ? "review" : "new";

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
            setCard(next);
            setFlipped(false);
            setWorkspace("");
            setSimilarItems({ front: [], back: [] });
            setIsLeech(false);
        } catch (e) { logError("catch", e); setToast("Failed to fetch next item.", "error"); }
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

    async function handleFlip() {
        if (!isCard) throw new Error("Attempted Notebook SRS");
        const itemId = card?.id;
        if (!itemId) return;
        autoResume();
        setFlipped(true);
        try {
            const similar = await loggedInvoke("get_similar_cards", { itemId });
            setSimilarItems(similar);
        } catch (e) { logError("catch", e); }
        try {
            setIsLeech(await loggedInvoke("is_card_leech", { cardId: itemId }));
        } catch (e) { logError("catch", e); }
    }

    async function handleGrade(grade) {
        if (!isCard) throw new Error("Attempted Notebook SRS");
        const itemId = card?.id;
        if (!itemId || grading.current) return;
        autoResume();
        grading.current = true;
        try {
            await loggedInvoke("grade_item", { itemId, grade });
            await fetchNext();
        } catch (e) { logError("catch", e); setToast("Failed to grade card", "error"); }
        finally { grading.current = false; }
    }

    // On a cram turn keep loops the card back in, otherwise it leaves the cram pool
    async function handleCramGrade(keep) {
        if (!isCard) throw new Error("Attempted Notebook SRS");
        const cardId = card?.id;
        if (!cardId || grading.current) return;
        autoResume();
        grading.current = true;
        try {
            await loggedInvoke("grade_cram", { cardId, keep });
            await fetchNext();
        } catch (e) { logError("catch", e); setToast("Failed to grade card", "error"); }
        finally { grading.current = false; }
    }

    // Steps the card out of rotation rather than grading it, and the freed slot refills
    // from the same track, or the session is simply one card shorter
    async function handleSwap() {
        if (!isCard) throw new Error("Attempted Notebook SRS");
        const cardId = card?.id;
        if (!cardId || grading.current) return;
        autoResume();
        grading.current = true;
        try {
            const replaced = await loggedInvoke("swap_card", { cardId });
            await fetchNext();
            setToast(replaced ? "Card swapped, replacement found." : "Card swapped, no eligible replacement.");
        } catch (e) { logError("catch", e); setToast("Failed to swap card.", "error"); }
        finally { grading.current = false; }
    }

    async function handleBack() {
        await flushDeckTime();
        onBack();
    }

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
            else if (!pausedByUser.current) resumeDeckTimer();
        };
        document.addEventListener("visibilitychange", onVisibility);
        return () => {
            clearInterval(interval);
            document.removeEventListener("visibilitychange", onVisibility);
            stopDeckTimer();
        };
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
                <div className="detail-title-band detail-title-band--deck">
                    <button className="quiet" onClick={handleBack}>← Back</button>
                    <div className="detail-title detail-title--deck">{group.name}</div>
                </div>
                <div className="hp-session">
                <div className="hp-session-inner">
                    <div className="hp-done">
                        <div className="hp-done-title">All done for today!</div>
                        <div className="hp-done-sub">Come back tomorrow for more.</div>
                    </div>
                </div>
                </div>
            </div>
        );
    }

    return (
        <div className="hp-detail-root">
            <div className="detail-title-band detail-title-band--deck">
                <button className="quiet" onClick={handleBack}>← Back</button>
                <div className="detail-title detail-title--deck">{group.name}</div>
            </div>
            <div className="hp-session">
            <div className="hp-session-inner">
                <div className="hp-session-status">
                    <div className="hp-session-counts">
                        <span className="pill pill-new" style={{ opacity: currentType === "new" ? 1 : 0.4 }}>New: {newCount}</span>
                        <span className="pill pill-review" style={{ opacity: currentType === "review" ? 1 : 0.4 }}>Review: {reviewCount}</span>
                        {cramCount > 0 && <span className="pill pill-cram" style={{ opacity: currentType === "cram" ? 1 : 0.4 }}>Cram: {cramCount}</span>}
                    </div>
                    {timer}
                </div>

                <div className="hp-card-box">
                    {isCard && card && <CardFace card={card} showBack={flipped} />}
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
                            <Tip text={isLeech
                                ? `This card is a leech, meaning its last eight reviews were all Nope or Rough. Rating it Fine or Easy clears this. Swapping pauses it and brings in another card that's ready to go, and it stays paused until you unpause it in the deck. It is recommended that you Swap a leech card.`
                                : `Pause this card and bring in another one that's ready to go (due "ASAP"). Useful when the card is well-known and you would like a more challenging replacement. The paused card stays paused until you unpause it in the deck. If this card is overdue or there are no eligible replacements, a replacement card will not be found.`} />
                        </span>
                    </div>
                )}

                {flipped && (
                    <SimilarNavigator
                        items={[...similarItems.front, ...similarItems.back]}
                        frontCount={similarItems.front.length}
                        groupType={group.group_type}
                    />
                )}
            </div>
            </div>
        </div>
    );
}

// Plan Study Page

function PlanStudyPage({ plan, onBack, onStartSession, onNavigateToGroup, setToast }) {
    const [todos, setTodos] = useState([]);
    const [allTodos, setAllTodos] = useState([]);
    const [srsGroups, setSrsGroups] = useState([]);
    const [completingTodo, setCompletingTodo] = useState(null);
    const [completingTodoLinks, setCompletingTodoLinks] = useState({ groups: [], resources: [] });
    const [todoLinks, setTodoLinks] = useState({});
    const [dueCounts, setDueCounts] = useState({});
    const [showFreeTodo, setShowFreeTodo] = useState(false);
    const [planResources, setPlanResources] = useState([]);
    const [allGroups, setAllGroups] = useState([]);
    const [extraTodos, setExtraTodos] = useState([]);
    const [showResources, setShowResources] = useState(false);
    const [studiedToday, setStudiedToday] = useState({ newCards: 0, reviews: 0 });
    const [studiedDeckIds, setStudiedDeckIds] = useState(() => new Set());
    const [streakInfo, setStreakInfo] = useState(null);

    function navigateFromPlan(group, origin, pageId = null) {
        onNavigateToGroup(group, {
            ...origin,
            menu: "home",
            label: plan.name,
            homeContext: { plan },
        }, pageId);
    }

    useEffect(() => { loadData(); }, [plan.id]);

    useEffect(() => {
        async function loadCounts() {
            const entries = await Promise.all(
                srsGroups.map(async ([group]) => {
                    const [[newDue, reviewDue, cramDue], allPaused] = await Promise.all([
                        loggedInvoke("count_due_items", { groupId: group.id }),
                        loggedInvoke("is_all_paused", { groupId: group.id }),
                    ]);
                    return [group.id, { newDue, reviewDue, cramDue, allPaused }];
                })
            );
            setDueCounts(Object.fromEntries(entries));
        }
        loadCounts();
    }, [srsGroups]);

    async function loadData() {
        try {
            const [t, srs, r, g, stats, gStats, today, streak] = await Promise.all([
                loggedInvoke("get_todos", { planId: plan.id }),
                loggedInvoke("get_plan_srs_groups", { planId: plan.id }),
                loggedInvoke("get_resources", { planId: plan.id }),
                loggedInvoke("get_groups"),
                loggedInvoke("get_todo_stats", { planId: plan.id }),
                loggedInvoke("get_group_stats", { planId: plan.id }),
                loggedInvoke("get_current_date"),
                loggedInvoke("get_plan_streak", { planId: plan.id }),
            ]);
            setStreakInfo(streak);
            // Today's gradings, archived rows left out to match what the streak counts
            const todayRows = gStats.filter(s => s.date === today && !s.is_archived);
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
            setTodos(enabled);
            setAllTodos(t);
            setSrsGroups(srs.filter(([group]) => group.group_type === "deck"));
            setPlanResources(r);
            setAllGroups(g);
            // Free-logged activities for today, shown checked off in their own section
            setExtraTodos(stats.filter(s => s.todo_id == null && s.date === today));

            const links = {};
            await Promise.all(enabled.map(async (todo) => {
                const [tg, tr] = await Promise.all([
                    loggedInvoke("get_todo_groups", { todoId: todo.id }),
                    loggedInvoke("get_todo_resources", { todoId: todo.id }),
                ]);
                links[todo.id] = { groups: tg, resources: tr };
            }));
            setTodoLinks(links);
        } catch (e) { logError("catch", e); setToast("Failed to load plan data.", "error"); }
    }

    async function handleTodoSkip(todo) {
        try {
            await loggedInvoke("set_todo_skipped", { todoId: todo.id, skipped: !todo.is_skipped });
            await loadData();
        } catch (e) { logError("catch", e); setToast("Failed to skip todo.", "error"); }
    }

    async function handleDeckPause(group, allPaused) {
        try {
            await loggedInvoke(allPaused ? "unpause_all" : "pause_all", { groupId: group.id });
            await loadData();
        } catch (e) { logError("catch", e); setToast(allPaused ? "Failed to unpause cards." : "Failed to pause cards.", "error"); }
    }

    async function handleUncheckExtra(stat) {
        setExtraTodos(prev => prev.filter(s => s.id !== stat.id));
        try { await loggedInvoke("delete_todo_stat", { id: stat.id }); }
        catch (e) { logError("catch", e); setToast("Failed to remove extra activity.", "error"); await loadData(); }
    }

    async function handleTodoCheck(todo) {
        if (todo.is_done) {
            try { await loggedInvoke("uncomplete_todo", { todoId: todo.id }); await loadData(); }
            catch (e) { logError("catch", e); setToast("Failed to uncomplete todo.", "error"); }
        } else {
            try {
                const [g, r] = await Promise.all([
                    loggedInvoke("get_todo_groups", { todoId: todo.id }),
                    loggedInvoke("get_todo_resources", { todoId: todo.id }),
                ]);
                pauseStudyTimer(plan.id);
                setCompletingTodoLinks({ groups: g, resources: r });
                setCompletingTodo(todo);
            } catch (e) { logError("catch", e); setToast("Failed to load todo links.", "error"); }
        }
    }

    async function confirmComplete(timeSpent, numValue, variantId, details, resourceIds, groupIds, category, text, groupPages) {
        if (!completingTodo) return;
        if (!text?.trim()) { setToast("Please enter a todo name.", "warn"); return; }
        if (!category || category === 0) { setToast("Select at least one category.", "warn"); return; }
        if (timeSpent <= 0) { setToast("Please log at least 1 minute.", "warn"); return; }
        const unit = resolveUnitPair(numValue, variantId);
        if (unit.error) { setToast(unit.error, "warn"); return; }
        try {
            await loggedInvoke("complete_todo", {
                todoId: completingTodo.id,
                timeSpentMinutes: timeSpent,
                numValue: unit.numValue,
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
        } catch (e) { logError("catch", e); setToast("Failed to complete todo.", "error"); }
    }

    async function confirmFreeTodo({ text, category, details, timeSpent, numValue, variantId, groupIds, groupPages, resourceIds, date }) {
        if (!category || category === 0) { setToast("Select at least one category.", "warn"); return; }
        if (timeSpent <= 0) { setToast("Please log at least 1 minute.", "warn"); return; }
        const unit = resolveUnitPair(numValue, variantId);
        if (unit.error) { setToast(unit.error, "warn"); return; }
        try {
            await loggedInvoke("log_free_todo", {
                planId: plan.id, text, category, details,
                timeSpentMinutes: timeSpent, numValue: unit.numValue, variantId: unit.variantId, groupIds, groupPages, resourceIds, date,
            });
            setShowFreeTodo(false);
            resetStudyTimer(plan.id);
            setToast("Done!");
            await loadData();
        } catch (e) {
            logError("catch", e);
            const future = String(e).includes("future");
            setToast(future ? "Can't log activity for a future date." : "Failed to log activity.", future ? "warn" : "error");
        }
    }

    const atRisk = streakInfo && streakInfo.streak > 0 && !streakInfo.studied_today;

    return (
        <div className="hp-detail-root">
            <div className="detail-title-band detail-title-band--plan">
                <button className="quiet" onClick={onBack}>← Back</button>
                <div className="detail-title detail-title--plan">{plan.name}</div>
                {streakInfo?.streak > 0 && (
                    <span className={`hp-streak-badge${atRisk ? " at-risk" : ""}`}>
                        {streakInfo.streak}d{atRisk ? " !" : ""}
                    </span>
                )}
            </div>
            <div className="hp-root">
            <div className="hp-plan-page">
                <div className="hp-panel-group">
                {/* Todos */}
                <div className="hp-section-panel">
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                        <span className="hp-section-label hp-section-label--todos" style={{ marginBottom: 0, flex: 1 }}>Todos</span>
                        <StudyTimer planId={plan.id} />
                        <button className="hp-extra-add" title="Log extra activity"
                            onClick={() => { pauseStudyTimer(plan.id); setShowFreeTodo(true); }}>+</button>
                    </div>
                    {todos.length === 0 && (
                        <div className="empty-bubble">No todos today.</div>
                    )}
                    {todos.map(todo => {
                        const links = todoLinks[todo.id] ?? { groups: [], resources: [] };
                        return (
                            <div key={todo.id} className={`hp-todo-row${todo.is_done ? " done" : ""}${todo.is_skipped ? " skipped" : ""}`}>
                                <div className="hp-todo-head">
                                    <div className={`hp-todo-text${todo.is_done ? " done" : ""}`}>
                                        <input type="checkbox" checked={todo.is_done}
                                            disabled={todo.is_skipped}
                                            onChange={() => handleTodoCheck(todo)}
                                            className="hp-todo-check"
                                            style={{ cursor: todo.is_skipped ? "default" : "pointer" }} />
                                        {todo.text}
                                    </div>
                                    {!todo.is_done && (
                                        <button className="hp-todo-skip" onClick={() => handleTodoSkip(todo)}>
                                            {todo.is_skipped ? "Unskip" : "Skip"}
                                        </button>
                                    )}
                                </div>
                                <div className="todo-section">
                                    <div className="todo-section-label">Categories</div>
                                    <div className="todo-section-pills">
                                        <CategoryPills mask={todo.category} />
                                    </div>
                                </div>
                                {(links.groups.length > 0 || links.resources.length > 0) && (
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
                            </div>
                        );
                    })}

                    {/* Extra Todos share the Todos panel, set apart by spacing above rather than a divider */}
                    {extraTodos.length > 0 && (
                        <>
                        <span className="hp-section-label hp-section-label--extra hp-section-label--extra-inline">Extra Todos</span>
                        {extraTodos.map(ex => {
                            const resources = [...ex.resources].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
                            const groups = [...ex.groups].sort((a, b) =>
                                (a.group_type === "notebook" ? 1 : 0) - (b.group_type === "notebook" ? 1 : 0)
                                || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
                            return (
                                <div key={ex.id} className="hp-todo-row done">
                                    <div className="hp-todo-head">
                                        <div className="hp-todo-text done">
                                            <input type="checkbox" checked
                                                onChange={() => handleUncheckExtra(ex)}
                                                className="hp-todo-check"
                                                style={{ cursor: "pointer" }} />
                                            {ex.text}
                                        </div>
                                    </div>
                                    <div className="todo-section">
                                        <div className="todo-section-label">Categories</div>
                                        <div className="todo-section-pills">
                                            <CategoryPills mask={categoryStringToMask(ex.category)} />
                                        </div>
                                    </div>
                                    {(resources.length > 0 || groups.length > 0) && (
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
                                    )}
                                </div>
                            );
                        })}
                        </>
                    )}

                    {/* Resources, collapsed by default */}
                    {planResources.length > 0 && (
                        <div className="hp-resources">
                            <span className="hp-resources-toggle" onClick={() => setShowResources(s => !s)}>
                                Resources <span className="t-caret">{showResources ? "▾" : "▸"}</span>
                            </span>
                            {showResources && (
                                <div className="hp-resources-list">
                                    {planResources.map(r => <ResourceCard key={r.id} res={r} />)}
                                </div>
                            )}
                        </div>
                    )}
                </div>

                {/* Study */}
                <div className="hp-section-panel">
                    <div style={{ display: "flex", alignItems: "center", marginBottom: 4 }}>
                        <span className="hp-section-label hp-section-label--decks" style={{ marginBottom: 0, flex: 1 }}>Decks</span>
                        {(srsGroups.length > 0 || studiedToday.newCards > 0 || studiedToday.reviews > 0) && (
                            <span className="hp-studied-today">
                                <span className="hp-studied-label">Studied today</span>
                                <span className="hp-deck-new">New: {studiedToday.newCards}</span>
                                <span className="hp-deck-review">Review: {studiedToday.reviews}</span>
                            </span>
                        )}
                    </div>
                    {srsGroups.length === 0 && (
                        <div className="empty-bubble">No decks linked for study.</div>
                    )}
                    {srsGroups.map(([group]) => {
                        const counts = dueCounts[group.id] || { newDue: 0, reviewDue: 0, cramDue: 0, allPaused: false };
                        const { newDue, reviewDue, cramDue, allPaused } = counts;
                        const hasDue = newDue > 0 || reviewDue > 0 || cramDue > 0;
                        // Nothing due and nothing studied today reads as idle, not a green completion
                        const doneToday = studiedDeckIds.has(group.id);
                        return (
                            <div
                                key={group.id}
                                onClick={() => hasDue && onStartSession(group)}
                                className={`hp-deck-row${!hasDue && doneToday ? " hp-deck-row--empty" : ""}${!hasDue && !doneToday ? " hp-deck-row--idle" : ""}`}
                            >
                                <div className="hp-deck-name-wrap">
                                    {!hasDue && doneToday && <span className="hp-deck-check" />}
                                    <span className="hp-deck-name">{group.name}</span>
                                </div>
                                {hasDue &&
                                    <span className="hp-deck-counts">
                                        {/* Dimmed at zero the way the session header does it, so none
                                            ever slides into another's place */}
                                        <span className="hp-deck-new" style={{ opacity: newDue > 0 ? 1 : 0.45 }}>New: {newDue}</span>
                                        <span className="hp-deck-review" style={{ opacity: reviewDue > 0 ? 1 : 0.45 }}>Review: {reviewDue}</span>
                                        {cramDue > 0 && <span className="hp-deck-cram">Cram: {cramDue}</span>}
                                    </span>
                                }
                                <button className="hp-deck-pause"
                                    onClick={(e) => { e.stopPropagation(); handleDeckPause(group, allPaused); }}>
                                    {allPaused ? "Unpause All" : "Pause All"}
                                </button>
                            </div>
                        );
                    })}
                </div>
                </div>

                {completingTodo && (
                    <TodoCompletePopup
                        todo={completingTodo}
                        todoGroups={completingTodoLinks.groups}
                        todoResources={completingTodoLinks.resources}
                        planResources={planResources}
                        allGroups={allGroups}
                        onConfirm={confirmComplete}
                        onCancel={() => { setCompletingTodo(null); setCompletingTodoLinks({ groups: [], resources: [] }); }}
                        onNavigateToGroup={navigateFromPlan}
                        setToast={setToast}
                        initialTime={timerMinutesRounded(plan.id)}
                    />
                )}

                {showFreeTodo && (
                    <FreeTodoPopup
                        planId={plan.id}
                        planResources={planResources}
                        allGroups={allGroups}
                        todos={allTodos}
                        onConfirm={confirmFreeTodo}
                        onCancel={() => setShowFreeTodo(false)}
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

export default function Homepage({ setToast, onNavigateToGroup, returnContext, onConsumeReturnContext, refreshDayCount, onRefreshDay, onOpenHelp, firstLaunch, homeSignal }) {
    const [plans, setPlans] = useState([]);
    const [hasDisabledPlans, setHasDisabledPlans] = useState(false);
    const [view, setView] = useState(VIEW_HOME);
    const [activePlan, setActivePlan] = useState(null);
    const [activeGroup, setActiveGroup] = useState(null);
    const [planCounts, setPlanCounts] = useState({});
    const [displayDate, setDisplayDate] = useState("");
    const [version, setVersion] = useState("");
    const [dayStale, setDayStale] = useState(false);

    function loadDisplayDate() {
        loggedInvoke("get_current_date").then(ds => {
            const [y, m, d] = ds.split('-').map(Number);
            setDisplayDate(new Date(y, m - 1, d).toLocaleDateString("en-US", {
                weekday: "long", month: "long", day: "numeric"
            }));
        }).catch(e => logError("catch", e));
        loggedInvoke("is_day_stale").then(setDayStale).catch(e => logError("catch", e));
    }

    useEffect(() => {
        loadDisplayDate();
        loadPlans();
        getVersion().then(setVersion).catch(e => logError("getVersion", e));
    }, []);

    useEffect(() => {
        if (view === VIEW_HOME) {
            loggedInvoke("is_day_stale").then(setDayStale).catch(e => logError("catch", e));
        }
    }, [view]);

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
        if (returnContext?.plan) {
            setActivePlan(returnContext.plan);
            setView(VIEW_PLAN);
            onConsumeReturnContext();
        }
    }, [returnContext]);

    useEffect(() => {
        if (refreshDayCount > 0) {
            loadPlans();
            loadDisplayDate();
        }
    }, [refreshDayCount]);

    async function loadPlans() {
        try {
            const all = await loggedInvoke("get_plans");
            const p = all.filter(plan => !plan.is_disabled);
            setPlans(p);
            setHasDisabledPlans(p.length === 0 && all.length > 0);

            const counts = {};
            await Promise.all(p.map(async (plan) => {
                const [todos, srs, streakInfo] = await Promise.all([
                    loggedInvoke("get_todos", { planId: plan.id }),
                    loggedInvoke("get_plan_srs_groups", { planId: plan.id }),
                    loggedInvoke("get_plan_streak", { planId: plan.id }),
                ]);
                const dueTodos = todos.filter(t => !t.is_disabled && !t.is_done);
                // OR the categories still waiting so the card can show what kind of work is due
                const todoCategories = dueTodos.reduce((m, t) => m | (t.category ?? 0), 0);
                const deckDue = await Promise.all(
                    srs
                        .filter(([group]) => group.group_type === "deck")
                        .map(async ([group]) => {
                            const [n, r, c] = await loggedInvoke("count_due_items", { groupId: group.id });
                            return { n, r, c };
                        })
                );
                const newDue = deckDue.reduce((a, b) => a + b.n, 0);
                const reviewDue = deckDue.reduce((a, b) => a + b.r, 0);
                const cramDue = deckDue.reduce((a, b) => a + b.c, 0);
                counts[plan.id] = {
                    todos: dueTodos.length,
                    cards: newDue + reviewDue + cramDue,
                    newDue, reviewDue, cramDue, todoCategories,
                    streakInfo,
                };
            }));
            setPlanCounts(counts);
        } catch (e) { logError("catch", e); setToast("Failed to load plans.", "error"); }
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
                onStartSession={(group) => { setActiveGroup(group); setView(VIEW_SESSION); }}
                onNavigateToGroup={onNavigateToGroup}
                setToast={setToast}
            />
        );
    }

    return (
        <div className="hp-root">
            <div className="hp-home">
                <div className="hp-greeting-row">
                    <div>
                        <div className="hp-greeting">{firstLaunch ? "Welcome!" : "Welcome back"}</div>
                        <div className="hp-date">{displayDate}</div>
                    </div>
                    {onRefreshDay && (
                        <button className={`hp-refresh-day${dayStale ? " stale" : ""}`} onClick={onRefreshDay}>
                            <svg className="hp-refresh-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                                <path d="M21 3v5h-5" />
                            </svg>
                            Refresh Date
                        </button>
                    )}
                </div>

                {plans.length === 0 ? (
                    <div className="hp-empty-state">
                        <div className="hp-empty-icon">
                            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                <rect x="3" y="3" width="18" height="18" rx="2"/>
                                <path d="M3 9h18M9 21V9"/>
                            </svg>
                        </div>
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
                            const atRisk = streakInfo && streakInfo.streak > 0 && !streakInfo.studied_today;
                            const hasDue = counts && (counts.todos > 0 || counts.cards > 0);
                            // Nothing due but nothing studied, so the streak is still at risk
                            const idle = !!counts && !hasDue && streakInfo && !streakInfo.studied_today;
                            // Requires counts so a plan doesn't flash done while loading
                            const isDone = !!counts && !hasDue && !idle;
                            return (
                                <div
                                    key={plan.id}
                                    className={`hp-plan-card${hasDue || idle ? " has-due" : ""}${isDone ? " is-done" : ""}`}
                                    onClick={() => { setActivePlan(plan); setView(VIEW_PLAN); }}
                                >
                                    <div className="hp-plan-card-top">
                                        <div className="hp-plan-name-row">
                                            {isDone && <span className="hp-plan-check" />}
                                            <div className="hp-plan-name">{plan.name}</div>
                                        </div>
                                        {streakInfo?.streak > 0 && (
                                            <span className={`hp-streak-badge${atRisk ? " at-risk" : ""}`}>
                                                {streakInfo.streak}d{atRisk ? " !" : ""}
                                            </span>
                                        )}
                                    </div>
                                    <div className="hp-plan-card-stats">
                                        <div className="hp-plan-stat-box">
                                            <div className="hp-plan-stat-body">
                                                <span className={`hp-stat-num ${isDone ? "hp-stat-num--zero" : "hp-stat-num--todos"}`}>{counts?.todos ?? 0}</span>
                                                <span className="hp-stat-lbl">{(counts?.todos ?? 0) == 1 ? "todo due" : "todos due"}</span>
                                            </div>
                                            <div className="hp-plan-detail">
                                                <CategoryPills mask={counts?.todoCategories ?? 0} abbrev showAll dotSize={23} />
                                            </div>
                                        </div>
                                        <div className="hp-plan-stat-divider" />
                                        <div className="hp-plan-stat-box">
                                            <div className="hp-plan-stat-body">
                                                <span className={`hp-stat-num ${isDone ? "hp-stat-num--zero" : "hp-stat-num--decks"}`}>{counts?.cards ?? 0}</span>
                                                <span className="hp-stat-lbl">{(counts?.cards ?? 0) == 1 ? "card due" : "cards due"}</span>
                                            </div>
                                            <div className="hp-plan-detail">
                                                <span className={`hp-plan-mini hp-plan-mini--new${counts?.newDue > 0 ? "" : " is-zero"}`}>New: {counts?.newDue ?? 0}</span>
                                                <span className={`hp-plan-mini hp-plan-mini--review${counts?.reviewDue > 0 ? "" : " is-zero"}`}>Review: {counts?.reviewDue ?? 0}</span>
                                                {counts?.cramDue > 0 && <span className="hp-plan-mini hp-plan-mini--cram">Cram: {counts.cramDue}</span>}
                                            </div>
                                        </div>
                                    </div>
                                    {idle && (
                                        <div className="hp-plan-idle-note">
                                            Nothing due today. Log an extra activity to {streakInfo.streak > 0 ? "keep" : "start"} your streak.
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
            {onOpenHelp && (
                <button className="hp-help-btn" onClick={onOpenHelp} title="How Toast works">?</button>
            )}
            {version && <div className="hp-version">Toast v{version}</div>}
        </div>
    );
}
