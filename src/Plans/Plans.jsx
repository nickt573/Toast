import { useState, useEffect, useRef } from "react";
import { loggedInvoke, logError } from "../logger";
import { once } from "../once";
import { openLink } from "../links";
import { NAME_MAX, UNIT_NAME_MAX, capWhole, capOrder, cleanName } from "../limits";

import Todos from "./Todos";
import UnitPicker from "../UnitPicker";
import { PLANS_CHANGED_EVENT, dropStudyTimers } from "../Homepage";
import { computeFrequency, computeCategory, maskToArray, maskToCategories, BUILTIN_CATEGORY_MASK, FrequencyPicker, CategoryPicker, ItemCategories, useCategoryChanges, usePlanCategories, reloadPlanCategories, forgetPlanCategories, deckKey, useLastPlan } from "./PlanUtils";
import { useRevealNew, Tip, AskPopup, ConfirmDelete, Count, GroupTypeBadge, SelectMenu, ActionMenu, Linkify, ResourceSearch, resourceMatches, byGroupOrder, EmptyState, LoadFailed, AddGlyph, CardMenu, sheetOnMobile, RenameSheet, LinkedName, ResourceType, FilterDropdown, PopupBody } from "../UIUtils";
import { NavBack, NavActions, NAV_ICONS } from "../NavSlots";
import { weekOrder } from "../daySettings";
import { IS_MOBILE } from "../platform";
import Glyph from "../mobile/Glyph";
import Caret from "../Caret";
import DueLine from "../DueLine";
import { SkipPopup, SkipNote, dueCaption, unskipDeck } from "../SkipDeck";
import CardFoot from "../mobile/CardFoot";
import { cutText } from "../mobile/cutText";
import { useMobileBack } from "../mobile/backStack";
import { SheetGrab } from "../mobile/Sheet";
import "./Plans.css";

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const activeOnDay = (todo, day) => (todo.frequency & (1 << day)) !== 0;

// Matches the backend's ORDER BY name COLLATE NOCASE
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

// Disabled plans sink to the bottom of the list, alphabetical among themselves
const byLiveThenName = (a, b) => (a.is_disabled ? 1 : 0) - (b.is_disabled ? 1 : 0) || byName(a, b);

// The round add button on a section's header line, kept from toggling the section it sits on
function SectionAdd({ family, title, onClick, disabled = false }) {
    return (
        <button className={`plan-section-add plan-section-add--${family}`} title={title} aria-label={title}
            disabled={disabled}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); onClick(); }}>+</button>
    );
}

// Highest daily max a deck can be set to.
const MAX_DAILY = 9999;

const cleanMax = (value, setToast) =>
    capWhole(value, MAX_DAILY, `A daily max can be at most ${MAX_DAILY.toLocaleString()}.`, setToast);

// The categories a deck's time counts for in this plan, any number of them
function DeckCategoryField({ planId, categoryMap, setCategoryMap }) {
    return (
        <div className="plan-srs-settings-cats">
            <CategoryPicker categoryMap={categoryMap} planId={planId} label="Categories" labelClassName="plan-form-sublabel"
                onChange={(bit) => setCategoryMap(m => ({ ...m, [bit]: !m[bit] }))} />
        </div>
    );
}

const ADVANCE_ASK = <>Every unpaused card moves <b>one day</b> closer to due, then the queue fills up to the max. Advance?</>;
const CRAM_ASK = "Every card in this deck leaves cram. Clear Cram?";
const UNLINK_ASK = "Its due cards leave the queue. The deck, its cards and its stats are kept. Unlink?";
const RESOURCE_ASK = "The resource will be deleted. Its past stats are kept. Delete?";

// What deleting a plan takes with it
const planAsk = ({ todos = 0, resources = 0 } = {}) => (
    <>
        The plan{todos > 0 && resources > 0 ? ", its " : todos + resources > 0 ? " and its " : ""}
        {todos > 0 && <Count n={todos} one="todo" />}{todos > 0 && resources > 0 && " and "}
        {resources > 0 && <Count n={resources} one="resource" />} will be deleted. Its decks, notebooks and past stats are kept. Delete?
    </>
);

// A category deleted while a deck form was open drops out of what it saves
const knownMask = (categoryMap, cats) => computeCategory(categoryMap) & cats.reduce((m, c) => m | c.bit, 0);

// Deck row

function SrsGroupRow({ group, scheduler, planId, category, onClamp, onClampMax, onAdvance, onClearCram, onRemove, loadData, srsGroups, setToast, onNavigateToGroup }) {
    const [editing, setEditing] = useState(false);
    useMobileBack(editing, cancelEdit);
    const [maxNew, setMaxNew] = useState(String(scheduler.max_new));
    const [maxReview, setMaxReview] = useState(String(scheduler.max_review));
    const [canOverflow, setCanOverflow] = useState(scheduler.can_overflow);
    const [categoryMap, setCategoryMap] = useState({});
    const cats = usePlanCategories(planId);
    const [dueCount, setDueCount] = useState([0, 0, 0]);
    const [studied, setStudied] = useState([0, 0, 0]);

    function startEdit() {
        setCategoryMap(maskToCategories(category));
        setEditing(true);
    }

    // Cancel drops the draft so the next Edit starts from what is saved
    function cancelEdit() {
        setMaxNew(String(scheduler.max_new));
        setMaxReview(String(scheduler.max_review));
        setCanOverflow(scheduler.can_overflow);
        setEditing(false);
    }

    const [skipping, setSkipping] = useState(false);
    const toggleSkip = () => once(async () => {
        if (!scheduler.skip_from) { setSkipping(true); return; }
        try {
            await unskipDeck(group.id);
            setToast("Deck unskipped.");
            await loadData();
        } catch (e) { logError("catch", e); setToast("Couldn't unskip that deck.", "error"); }
    });

    // What saving would cut from today's queue, set while the question is up
    const [cut, setCut] = useState(null);

    const typedScheduler = () => ({
        group_id: group.id,
        max_new: Number(maxNew || 0),
        max_review: Number(maxReview || 0),
        can_overflow: canOverflow,
    });

    const saveSettings = () => once(async () => {
        try {
            const [[[newNow, reviewNow], [newAfter, reviewAfter]], [, , cram]] = await Promise.all([
                loggedInvoke("preview_scheduler", { scheduler: typedScheduler() }),
                loggedInvoke("count_due_items", { groupId: group.id }),
            ]);
            // The total reads like the row's, cram included
            const now = newNow + reviewNow + cram, after = newAfter + reviewAfter + cram;
            if (after < now) return setCut({ label: "Total due", after, now });
            if (newAfter < newNow) return setCut({ label: "New due", after: newAfter, now: newNow });
            if (reviewAfter < reviewNow) return setCut({ label: "Review due", after: reviewAfter, now: reviewNow });
        } catch (e) {
            logError("catch", e);
            setToast("Couldn't save those deck settings.", "error");
            return;
        }
        await commitSettings();
    });

    async function commitSettings() {
        setCut(null);
        try {
            await loggedInvoke("update_scheduler", {
                scheduler: typedScheduler(),
                planId,
                category: knownMask(categoryMap, cats),
            });
            loadData();
            setEditing(false);
            setToast("Deck settings saved.")
        } catch (e) {
            logError("catch", e);
            setToast("Couldn't save those deck settings.", "error");
        }
    }

    useEffect(() => {
        async function loadDueCount() {
            try {
                const [count, studiedToday] = await Promise.all([
                    loggedInvoke("count_due_items", { groupId: group.id }),
                    loggedInvoke("get_studied_today", { groupId: group.id }),
                ]);
                setDueCount(count);
                setStudied(studiedToday);
            } catch (e) { logError("loadDueCount", e); }
        }
        loadDueCount();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- each row is keyed by its deck id
    }, [srsGroups]);

    return (
        <div className={`plan-srs-row${!IS_MOBILE && editing ? " editing" : ""}`}>
            <div className="plan-srs-name-wrap">
                <LinkedName name={group.name} className="plan-srs-name">
                    {onNavigateToGroup && (
                        <span className="t-open-arrow" title={`Open ${group.name}`}
                            onClick={() => onNavigateToGroup(group, { menu: "plans", label: "Plans" })}>
                            <Glyph c="↗" />
                        </span>
                    )}
                </LinkedName>
                {IS_MOBILE && (
                    <CardMenu tone="deck" title={group.name} items={[
                        { label: "Trim Queue", hint: "Sets the due queue to the max, minus cards done today", onClick: onClamp },
                        { label: "Fill Queue", hint: "Sets the due queue to the full max and drops overdue cards past it", onClick: onClampMax },
                        { label: "Advance", hint: "Moves every unpaused card one day forward, then fills the queue", confirm: ADVANCE_ASK, onClick: onAdvance },
                        { label: "Clear Cram", hint: "Takes every card out of cram", confirm: CRAM_ASK, onClick: onClearCram },
                        scheduler.skip_from
                            ? { label: "Unskip", hint: "Brings the deck back exactly as it is now", onClick: toggleSkip }
                            : { label: "Skip", hint: "Keeps the deck as is for a certain amount of time", onClick: toggleSkip },
                        { label: "Edit", onClick: startEdit },
                        { label: "Unlink", danger: true, confirm: UNLINK_ASK, onClick: onRemove },
                    ]} />
                )}
                <SkipNote scheduler={scheduler} />
            </div>
            {skipping && <SkipPopup group={group} studied={studied[0] + studied[1] > 0} setToast={setToast}
                onSkipped={loadData} onClose={() => setSkipping(false)} />}
            {!IS_MOBILE && !editing && (
                <div className="plan-srs-actions">
                    {/* The queue tools, picked and run straight from the Queue menu, mauve only here via plan-srs-apply */}
                    <ActionMenu label="Queue" className="primary apply plan-srs-apply" width={150} dropUp askTitle={group.name} actions={[
                        { key: "trim", label: "Trim", onPick: onClamp },
                        { key: "fill", label: "Fill", onPick: onClampMax },
                        { key: "advance", label: "Advance", confirm: ADVANCE_ASK, onPick: onAdvance },
                        { key: "clear_cram", label: "Clear Cram", confirm: CRAM_ASK, onPick: onClearCram },
                        { key: "skip", label: scheduler.skip_from ? "Unskip" : "Skip", onPick: toggleSkip },
                    ]} />
                    <button onClick={startEdit}>Edit</button>
                    <ConfirmDelete label="Unlink" name={group.name} ask={UNLINK_ASK} onConfirm={onRemove} />
                    <span className="plan-srs-queue-tip">
                        <Tip text={<>
                            <div><b>Trim:</b> sets the due queue to the max minus cards already studied today.</div>
                            <div style={{ marginTop: 4 }}><b>Fill:</b> sets the due queue to the full max, ignoring cards already studied today. Overdue cards past the max leave the queue.</div>
                            <div style={{ marginTop: 4 }}><b>Advance:</b> moves every unpaused card one day closer to being due, then fills up to the max.</div>
                            <div style={{ marginTop: 4 }}><b>Clear Cram:</b> takes every card in this deck out of cram.</div>
                            <div style={{ marginTop: 4 }}><b>Skip:</b> keeps the deck as is for a certain amount of time.</div>
                        </>} />
                    </span>
                </div>
            )}
            {(IS_MOBILE || !editing) && <ItemCategories mask={category} planId={planId} deck />}
            {(IS_MOBILE || !editing) && (
                <div className="plan-srs-queue-line">
                <div className="plan-srs-counts">
                    {!IS_MOBILE && <div className="todo-section-label t-due-caption">{dueCaption(scheduler)}</div>}
                    <DueLine due={dueCount} maxes={[scheduler.max_new, scheduler.max_review, null]}
                        studied={IS_MOBILE ? undefined : studied} />
                </div>
                </div>
            )}
            {IS_MOBILE && studied[0] + studied[1] > 0 && <CardFoot lead="Studied" facts={[[studied[0], "new", "new"], [studied[1], "review", "review"]]} />}
            {editing && sheetOnMobile(
                <div className="plan-srs-settings">
                    <DeckCategoryField planId={planId} categoryMap={categoryMap} setCategoryMap={setCategoryMap} />
                    <label className="plan-srs-settings-label">
                        Max New
                        <input type="number" min={0} max={MAX_DAILY} step={1} value={maxNew} placeholder="0"
                            onChange={(e) => setMaxNew(cleanMax(e.target.value, setToast))}
                            onKeyDown={(e) => { if (e.key === "Enter") saveSettings(); }}
                            className="plan-srs-settings-input" />
                    </label>
                    <label className="plan-srs-settings-label">
                        Max Review
                        <input type="number" min={0} max={MAX_DAILY} step={1} value={maxReview} placeholder="0"
                            onChange={(e) => setMaxReview(cleanMax(e.target.value, setToast))}
                            onKeyDown={(e) => { if (e.key === "Enter") saveSettings(); }}
                            className="plan-srs-settings-input" />
                    </label>
                    <label className="plan-srs-settings-label">
                        <input type="checkbox" checked={canOverflow}
                            onChange={(e) => setCanOverflow(e.target.checked)} />
                        Overflow
                        <Tip title="Maxes and Overflow" text={<>
                            <div>Changing a max sets that queue to the new max minus the cards already done today, so lowering it can unschedule cards.</div>
                            <div style={{ marginTop: 4 }}>When enabled, leftover cards that weren't studied today carry over to tomorrow without counting towards tomorrow's scheduled maximum. When disabled, the total due cards tomorrow will not exceed the set max.</div>

                        </>} />
                    </label>
                    <span className="plan-srs-edit-actions">
                        <button className="primary" onClick={saveSettings}>Save</button>
                        <button onClick={cancelEdit}>Cancel</button>
                    </span>
                </div>,
                { title: "Edit Deck", className: "m-sheet--form m-sheet--maxes", onClose: cancelEdit }
            )}
            {cut && (
                <AskPopup title={group.name} onYes={() => once(commitSettings)} onNo={() => setCut(null)}>
                    {cut.label} will be set to <b>{cut.after.toLocaleString()}</b>, down from <b>{cut.now.toLocaleString()}</b>. Save?
                </AskPopup>
            )}
        </div>
    );
}

// Deck section

function SrsSection({ planId, setToast, onNavigateToGroup, adding, onCloseAdd, onCanAddChange, onDecksChanged }) {
    const [srsGroups, setSrsGroups] = useState([]);
    const [unassigned, setUnassigned] = useState([]);
    const [selectedGroupId, setSelectedGroupId] = useState(null);
    const [maxNew, setMaxNew] = useState("20");
    const [maxReview, setMaxReview] = useState("50");
    const [canOverflow, setCanOverflow] = useState(false);
    const [deckCats, setDeckCats] = useState({});
    const [categoryMap, setCategoryMap] = useState({});
    const cats = usePlanCategories(planId);
    useMobileBack(adding, () => closeAdd());

    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadData reads only planId
    useEffect(() => { loadData(); }, [planId]);

    // Preload the deck's frozen scheduler so a relink keeps its old maxes, and a never-linked deck starts at the defaults
    useEffect(() => {
        if (!adding || !selectedGroupId) return;
        let stale = false;
        setMaxNew("20"); setMaxReview("50"); setCanOverflow(false);
        setCategoryMap(maskToCategories(deckCats[deckKey(selectedGroupId)] ?? 0));
        (async () => {
            try {
                const sched = await loggedInvoke("get_scheduler", { groupId: selectedGroupId });
                if (stale) return;
                setMaxNew(String(sched.max_new));
                setMaxReview(String(sched.max_review));
                setCanOverflow(sched.can_overflow);
            } catch { /* a deck that was never linked has no scheduler yet */ }
        })();
        return () => { stale = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a reload must not replace picks already made
    }, [adding, selectedGroupId]);

    const loadDeckCats = async () => setDeckCats(await loggedInvoke("get_deck_categories", { planId }));
    useCategoryChanges(() => loadDeckCats().catch(e => logError("loadDeckCats", e)));

    async function loadData() {
        try {
            const [srs, unass] = await Promise.all([
                loggedInvoke("get_plan_srs_groups", { planId }),
                loggedInvoke("get_unassigned_groups"),
                loadDeckCats(),
            ]);
            setSrsGroups(srs);
            setUnassigned(unass);
            onCanAddChange?.(unass.some(g => g.group_type === "deck"));
            setSelectedGroupId(unass.length > 0 ? unass[0].id : null);
        } catch (e) { logError("catch", e); setToast("Couldn't load the linked decks.", "error"); }
    }

    const addGroup = () => once(async () => {
        if (!selectedGroupId) { setToast("Select a deck.", "warn"); return; }
        try {
            await loggedInvoke("add_group_to_plan", {
                groupId: selectedGroupId,
                planId,
                scheduler: { group_id: selectedGroupId, max_new: Number(maxNew || 0), max_review: Number(maxReview || 0), can_overflow: canOverflow },
                category: knownMask(categoryMap, cats),
            });
            setToast("Deck linked to plan.");
            closeAdd();
            await loadData();
            onDecksChanged?.();
        } catch (e) { logError("catch", e); setToast("Couldn't link that deck.", "error"); }
    });

    function closeAdd() {
        setMaxNew("20"); setMaxReview("50"); setCanOverflow(false);
        setSelectedGroupId(unassigned.find(g => g.group_type === "deck")?.id ?? null);
        onCloseAdd();
    }

    const removeGroup = (groupId) => once(async () => {
        try {
            await loggedInvoke("remove_group_from_plan", { groupId });
            setToast("Deck unlinked, card progress kept.");
            await loadData();
            onDecksChanged?.();
        } catch (e) { logError("catch", e); setToast("Couldn't unlink that deck.", "error"); }
    });

    const clampGroup = (groupId) => once(async () => {
        try {
            await loggedInvoke("clamp_group", { groupId });
            setToast("Queue trimmed to today's remaining capacity.");
            await loadData();
        } catch (e) { logError("catch", e); setToast("Couldn't trim the queue.", "error"); }
    });

    const advanceGroup = (groupId) => once(async () => {
        try {
            await loggedInvoke("advance_group", { groupId });
            setToast("Deck advanced.");
            await loadData();
        } catch (e) { logError("catch", e); setToast("Couldn't advance that deck.", "error"); }
    });

    const clearCram = (groupId) => once(async () => {
        try {
            await loggedInvoke("clear_cram", { groupId });
            setToast("Cram cleared.");
            await loadData();
        } catch (e) { logError("catch", e); setToast("Couldn't clear cram.", "error"); }
    });

    const clampGroupMax = (groupId) => once(async () => {
        try {
            await loggedInvoke("max_clamp_group", { groupId });
            setToast("Queue set to max capacity.");
            await loadData();
        } catch (e) { logError("catch", e); setToast("Couldn't fill the queue.", "error"); }
    });

    return (
        <div>
            {srsGroups.length === 0 && (
                <div className="empty-bubble">No decks linked yet.</div>
            )}
            {srsGroups.map(([group, scheduler]) => (
                <SrsGroupRow key={group.id} group={group} scheduler={scheduler} planId={planId}
                    category={deckCats[deckKey(group.id)] ?? 0}
                    onClamp={() => clampGroup(group.id)}
                    onClampMax={() => clampGroupMax(group.id)}
                    onAdvance={() => advanceGroup(group.id)}
                    onClearCram={() => clearCram(group.id)}
                    onRemove={() => removeGroup(group.id)}
                    loadData={() => loadData()}
                    srsGroups={srsGroups}
                    setToast={setToast}
                    onNavigateToGroup={onNavigateToGroup} />
            ))}
            {adding && (
                <div className="hp-overlay">
                <div className="hp-popup">
                    {IS_MOBILE && <SheetGrab onClose={closeAdd} />}
                    <PopupBody>
                        <div className="hp-popup-title">Link Deck</div>
                        <SelectMenu value={selectedGroupId} className="plan-srs-link-select" floating
                            onChange={(v) => setSelectedGroupId(v)}
                            placeholder="Select a deck"
                            emptyHint="No decks to link"
                            options={unassigned.filter(g => g.group_type === "deck").map(g => ({ value: g.id, label: g.name }))} />
                        <DeckCategoryField planId={planId} categoryMap={categoryMap} setCategoryMap={setCategoryMap} />
                        <div className="plan-srs-settings-fields">
                            <label className="plan-srs-settings-label">
                                Max New
                                <input type="number" min={0} max={MAX_DAILY} step={1} value={maxNew} placeholder="0"
                                    onChange={(e) => setMaxNew(cleanMax(e.target.value, setToast))}
                                    className="plan-srs-settings-input" />
                            </label>
                            <label className="plan-srs-settings-label">
                                Max Review
                                <input type="number" min={0} max={MAX_DAILY} step={1} value={maxReview} placeholder="0"
                                    onChange={(e) => setMaxReview(cleanMax(e.target.value, setToast))}
                                    className="plan-srs-settings-input" />
                            </label>
                            <label className="plan-srs-settings-label">
                                <input type="checkbox" checked={canOverflow}
                                    onChange={(e) => setCanOverflow(e.target.checked)} />
                                Overflow
                                <Tip title="Overflow" text="When enabled, leftover cards that weren't studied today carry over to tomorrow without counting towards tomorrow's scheduled maximum. When disabled, the total due cards tomorrow will not exceed the set max." />
                            </label>
                        </div>
                    </PopupBody>
                    <div className="hp-popup-actions">
                        <button className="primary" onClick={addGroup}>Link</button>
                        <button onClick={closeAdd}>Cancel</button>
                    </div>
                </div>
                </div>
            )}
        </div>
    );
}

// Resources Section

function ResourcesSection({ planId, plans, setToast, onChanged, adding, onCloseAdd, addButton }) {
    useMobileBack(adding, () => closeAdd());
    const [resources, setResources] = useState([]);
    const [editingId, setEditingId] = useState(null);
    useMobileBack(editingId !== null, () => setEditingId(null));
    // Resources on every other plan, offered as autofill templates in the add form so one
    // can be copied into this plan from wherever it lives
    const [otherResources, setOtherResources] = useState([]);
    const [copyFrom, setCopyFrom] = useState("");

    const otherPlans = (plans ?? []).filter((p) => p.id !== planId);
    const [newName, setNewName] = useState("");
    const [newType, setNewType] = useState("");
    const [newUrl, setNewUrl] = useState("");
    const [newNotes, setNewNotes] = useState("");
    const [editName, setEditName] = useState("");
    const [editType, setEditType] = useState("");
    const [editUrl, setEditUrl] = useState("");
    const [editNotes, setEditNotes] = useState("");

    const [search, setSearch] = useState("");
    const [scopes, setScopes] = useState(() => new Set(["all"]));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadResources reads only planId
    useEffect(() => { loadResources(); setSearch(""); }, [planId]);

    const otherPlansKey = otherPlans.map((p) => p.id).join(",");
    useEffect(() => {
        if (!adding || otherPlans.length === 0) return;
        (async () => {
            try {
                const lists = await Promise.all(otherPlans.map((p) => loggedInvoke("get_resources", { planId: p.id })));
                setOtherResources(lists.flat());
            } catch (e) { logError("catch", e); }
        })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- otherPlansKey stands in for otherPlans
    }, [adding, planId, otherPlansKey]);

    async function loadResources() {
        try {
            const r = await loggedInvoke("get_resources", { planId });
            setResources(r);
        } catch (e) { logError("catch", e); setToast("Couldn't load the resources.", "error"); }
    }

    const createResource = () => once(async () => {
        if (!cleanName(newName)) { setToast("Enter a name for the resource.", "warn"); return; }
        try {
            await loggedInvoke("create_resource", {
                resource: {
                    plan_id: planId,
                    name: newName.trim(),
                    resource_type: newType.trim() || null,
                    url: newUrl.trim() || null,
                    notes: newNotes.trim() || null,
                }
            });
            closeAdd();
            setToast("Resource created.");
            await loadResources();
            onChanged?.();
        } catch (e) { logError("catch", e); setToast("Couldn't create that resource.", "error"); }
    });

    function startEdit(r) {
        setEditingId(r.id);
        setEditName(r.name);
        setEditType(r.resource_type ?? "");
        setEditUrl(r.url ?? "");
        setEditNotes(r.notes ?? "");
    }

    const saveEdit = (r) => once(async () => {
        if (!cleanName(editName)) { setToast("Enter a name for the resource.", "warn"); return; }
        try {
            await loggedInvoke("update_resource", {
                resource: {
                    id: r.id,
                    plan_id: r.plan_id,
                    name: editName.trim(),
                    resource_type: editType.trim() || null,
                    url: editUrl.trim() || null,
                    notes: editNotes.trim() || null,
                }
            });
            setEditingId(null);
            setToast("Resource updated.");
            await loadResources();
            onChanged?.();
        } catch (e) { logError("catch", e); setToast("Couldn't update that resource.", "error"); }
    });

    const deleteResource = (id) => once(async () => {
        try {
            await loggedInvoke("delete_resource", { id });
            setToast("Resource deleted.");
            await loadResources();
            onChanged?.();
        } catch (e) { logError("catch", e); setToast("Couldn't delete that resource.", "error"); }
    });

    function pickCopyFrom(value) {
        setCopyFrom(value);
        const src = otherResources.find((r) => r.id === Number(value));
        if (src) {
            setNewName(src.name);
            setNewType(src.resource_type ?? "");
            setNewUrl(src.url ?? "");
            setNewNotes(src.notes ?? "");
        } else {
            setNewName(""); setNewType(""); setNewUrl(""); setNewNotes("");
        }
    }

    function closeAdd() {
        onCloseAdd();
        setCopyFrom("");
        setNewName(""); setNewType(""); setNewUrl(""); setNewNotes("");
    }

    return (
        <div>
            {resources.length === 0 && (
                <div className="empty-bubble">No resources yet.</div>
            )}
            {resources.length > 0 && (
                <ResourceSearch query={search} setQuery={setSearch} scopes={scopes} setScopes={setScopes} count={IS_MOBILE ? resources.length : undefined}>{addButton}</ResourceSearch>
            )}
            {resources.length > 0 && !resources.some((r) => resourceMatches(r, search, scopes)) && (
                <div className="empty-bubble">No matching resources.</div>
            )}
            {resources.filter((r) => resourceMatches(r, search, scopes)).map((r) => (
                <div key={r.id} className={`plan-resource-row${!IS_MOBILE && editingId === r.id ? " editing" : ""}`}>
                    {editingId === r.id && sheetOnMobile(
                        <div className="plan-resource-edit-form">
                            <div className="plan-form-field">
                                <div className="plan-form-sublabel">Name</div>
                                <input maxLength={NAME_MAX} value={editName} onChange={(e) => setEditName(e.target.value)} placeholder="e.g. Duolingo, Genki I"
                                    onKeyDown={(e) => { if (e.key === "Enter") saveEdit(r); if (e.key === "Escape") setEditingId(null); }} />
                            </div>
                            <div className="plan-form-field">
                                <div className="plan-form-sublabel">Type</div>
                                <input maxLength={UNIT_NAME_MAX} value={editType} onChange={(e) => setEditType(e.target.value)} placeholder="e.g. book, website, video"
                                    onKeyDown={(e) => { if (e.key === "Enter") saveEdit(r); if (e.key === "Escape") setEditingId(null); }} />
                            </div>
                            <div className="plan-form-field">
                                <div className="plan-form-sublabel">URL (optional)</div>
                                <input value={editUrl} onChange={(e) => setEditUrl(e.target.value)}
                                    onKeyDown={(e) => { if (e.key === "Enter") saveEdit(r); if (e.key === "Escape") setEditingId(null); }} />
                            </div>
                            <div className="plan-form-field">
                                <div className="plan-form-sublabel">Notes (optional)</div>
                                <textarea value={editNotes} onChange={(e) => setEditNotes(e.target.value)} rows={2}
                                    style={{ fontFamily: "inherit", resize: "none" }} />
                            </div>
                            <div className="plan-resource-edit-actions">
                                <button className="primary" onClick={() => saveEdit(r)}>Save</button>
                                <button onClick={() => setEditingId(null)}>Cancel</button>
                            </div>
                        </div>,
                        { title: "Edit Resource", className: "m-sheet--form", onClose: () => setEditingId(null) }
                    )}
                    {(IS_MOBILE || editingId !== r.id) && (
                        <div className="plan-resource-view">
                            <div className="plan-resource-head">
                                <div className="plan-resource-heading">
                                    <LinkedName name={r.name} className="plan-resource-name">
                                        {r.url &&
                                            <a href={r.url} className="t-open-arrow plan-resource-url"
                                                onClick={(e) => { e.preventDefault(); openLink(r.url); }}>
                                                <Glyph c="↗" />
                                            </a>}
                                    </LinkedName>
                                    {r.resource_type && <ResourceType type={r.resource_type} />}
                                </div>
                                <div className="plan-resource-actions">
                                    {IS_MOBILE ? (
                                        <CardMenu tone="resource" title={r.name} items={[
                                            { label: "Edit", onClick: () => startEdit(r) },
                                            { label: "Delete", danger: true, confirm: RESOURCE_ASK, onClick: () => deleteResource(r.id) },
                                        ]} />
                                    ) : (
                                        <>
                                            <button onClick={() => startEdit(r)}>Edit</button>
                                            <ConfirmDelete name={r.name} ask={RESOURCE_ASK} onConfirm={() => deleteResource(r.id)} />
                                        </>
                                    )}
                                </div>
                            </div>
                            {r.notes && <div className="plan-resource-notes"><Linkify text={r.notes} /></div>}
                        </div>
                    )}
                </div>
            ))}
            {adding && (
                <div className="hp-overlay">
                <div className="hp-popup">
                    {IS_MOBILE && <SheetGrab onClose={closeAdd} />}
                    <PopupBody>
                        <div className="hp-popup-title">New Resource</div>
                        {otherResources.length > 0 && (
                            <div className="plan-resource-copyfrom">
                                <span>Copy from</span>
                                <SelectMenu value={copyFrom} onChange={(v) => pickCopyFrom(v)}
                                    placeholder="None (new)" sheetTitle="Copy from"
                                    emptyOption={{ value: "", label: "None (new)" }}
                                    groups={otherPlans
                                        .map((p) => ({
                                            label: p.name,
                                            options: otherResources.filter((r) => r.plan_id === p.id).map((r) => ({ value: r.id, label: r.name })),
                                        }))
                                        .filter((g) => g.options.length > 0)} />
                            </div>
                        )}
                        <div className="plan-form-field">
                            <div className="plan-form-sublabel">Name</div>
                            <input maxLength={NAME_MAX} value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="e.g. Duolingo, Genki I" autoFocus
                                onKeyDown={(e) => { if (e.key === "Enter") createResource(); if (e.key === "Escape") closeAdd(); }} />
                        </div>
                        <div className="plan-form-field">
                            <div className="plan-form-sublabel">Type</div>
                            <input maxLength={UNIT_NAME_MAX} value={newType} onChange={(e) => setNewType(e.target.value)} placeholder="e.g. book, website, video"
                                onKeyDown={(e) => { if (e.key === "Enter") createResource(); if (e.key === "Escape") closeAdd(); }} />
                        </div>
                        <div className="plan-form-field">
                            <div className="plan-form-sublabel">URL (optional)</div>
                            <input value={newUrl} onChange={(e) => setNewUrl(e.target.value)}
                                onKeyDown={(e) => { if (e.key === "Enter") createResource(); if (e.key === "Escape") closeAdd(); }} />
                        </div>
                        <div className="plan-form-field">
                            <div className="plan-form-sublabel">Notes (optional)</div>
                            <textarea value={newNotes} onChange={(e) => setNewNotes(e.target.value)} rows={2}
                                style={{ fontFamily: "inherit", resize: "none" }} />
                        </div>
                    </PopupBody>
                    <div className="hp-popup-actions">
                        <button className="primary" onClick={createResource}>{IS_MOBILE ? "Create" : "+ Create"}</button>
                        <button onClick={closeAdd}>Cancel</button>
                    </div>
                </div>
                </div>
            )}
        </div>
    );
}

// Todo Creator

function TodoCreator({ planId, nextOrder, plans, groups, planResources, setToast, onCreated, open, onClose }) {
    useMobileBack(open, () => close());
    const [text, setText] = useState("");
    const [orderNum, setOrderNum] = useState("");
    const [selectedGroupIds, setSelectedGroupIds] = useState([]);
    const [selectedResourceIds, setSelectedResourceIds] = useState([]);
    const [frequency, setFrequency] = useState([true, true, true, true, true, true, true]);
    const [categoryMap, setCategoryMap] = useState(maskToCategories(0));
    const [variantId, setVariantId] = useState(null);
    // Todos on every other plan, offered as autofill templates in the add form so one can
    // be copied into this plan from wherever it lives
    const [otherTodos, setOtherTodos] = useState([]);
    const [copyFrom, setCopyFrom] = useState("");

    const otherPlans = (plans ?? []).filter((p) => p.id !== planId);

    // The order follows the end of the list until typed in, so todos loading after opening still count
    const orderEditedRef = useRef(false);
    useEffect(() => { if (!open) orderEditedRef.current = false; }, [open]);
    useEffect(() => { if (open && !orderEditedRef.current) setOrderNum(String(nextOrder)); }, [open, nextOrder]);

    const otherPlansKey = otherPlans.map((p) => p.id).join(",");
    useEffect(() => {
        if (!open || otherPlans.length === 0) return;
        (async () => {
            try {
                const lists = await Promise.all(otherPlans.map((p) => loggedInvoke("get_todos", { planId: p.id })));
                setOtherTodos(lists.flat());
            } catch (e) { logError("catch", e); }
        })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- otherPlansKey stands in for otherPlans
    }, [open, planId, otherPlansKey]);

    function pickCopyFrom(value) {
        setCopyFrom(value);
        const src = otherTodos.find((t) => t.id === Number(value));
        if (src) {
            setText(src.text);
            setFrequency(maskToArray(src.frequency ?? 127));
            // Custom categories and units belong to the source plan, so neither carries over
            setCategoryMap(maskToCategories((src.category ?? 64) & BUILTIN_CATEGORY_MASK));
            setVariantId(null);
        } else {
            setText("");
            setFrequency([true, true, true, true, true, true, true]);
            setCategoryMap(maskToCategories(0));
            setVariantId(null);
        }
    }

    function toggleFrequency(i) {
        setFrequency(prev => { const c = [...prev]; c[i] = !c[i]; return c; });
    }
    function toggleCategory(bit) {
        setCategoryMap(prev => ({ ...prev, [bit]: !prev[bit] }));
    }
    function toggleGroup(id) {
        setSelectedGroupIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
    }
    function toggleResource(id) {
        setSelectedResourceIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
    }

    const submit = () => once(async () => {
        if (!cleanName(text)) { setToast("Enter a description for the todo.", "warn"); return; }
        const category = computeCategory(categoryMap);
        if (category === 0) { setToast("Select at least one category.", "warn"); return; }

        const todo = {
            plan_id: planId,
            text: text.trim(),
            category,
            frequency: computeFrequency(frequency),
            variant_id: variantId,
            group_ids: selectedGroupIds,
            resource_ids: selectedResourceIds,
            // A blank order puts it last
            position: orderNum === "" ? null : Math.max(1, Number(orderNum)),
        };

        try {
            await loggedInvoke("create_todo", { todo });
            setToast("Todo created.");
            close();
            onCreated();
        } catch (e) { logError("catch", e); setToast("Couldn't create that todo.", "error"); }
    });

    function close() {
        setText(""); setOrderNum(""); setSelectedGroupIds([]); setSelectedResourceIds([]);
        setFrequency([true, true, true, true, true, true, true]);
        setCategoryMap(maskToCategories(0));
        setVariantId(null);
        setCopyFrom("");
        onClose();
    }

    if (!open) return null;
    return (
        <div className="hp-overlay">
                <div className="hp-popup hp-popup--todo">
                    {IS_MOBILE && <SheetGrab onClose={close} />}
                    <PopupBody>
                        <div className="hp-popup-title">New Todo</div>
                        {otherTodos.length > 0 && (
                            <div className="plan-resource-copyfrom">
                                <span>Copy from</span>
                                <SelectMenu value={copyFrom} onChange={(v) => pickCopyFrom(v)}
                                    placeholder="None (new)" sheetTitle="Copy from"
                                    emptyOption={{ value: "", label: "None (new)" }}
                                    groups={otherPlans
                                        .map((p) => ({
                                            label: p.name,
                                            options: otherTodos.filter((t) => t.plan_id === p.id).map((t) => ({ value: t.id, label: t.text })),
                                        }))
                                        .filter((g) => g.options.length > 0)} />
                            </div>
                        )}
                        <div>
                            <div className="plan-form-sublabel">Order</div>
                            <input type="number" min="1" max={nextOrder} step="1" value={orderNum}
                                onChange={(e) => { orderEditedRef.current = true; setOrderNum(capOrder(e.target.value, nextOrder, setToast)); }}
                                style={{ width: 70 }} />
                        </div>
                        <div>
                            <div className="plan-form-sublabel">Description</div>
                            <input maxLength={NAME_MAX} value={text} onChange={(e) => setText(e.target.value)} autoFocus
                                onKeyDown={(e) => { if (e.key === "Enter") submit(); if (e.key === "Escape") close(); }}
                                style={{ width: "100%", boxSizing: "border-box" }} />
                        </div>

                        <div>
                            <div className="plan-form-sublabel">Unit (optional)</div>
                            <UnitPicker planId={planId} unitOnly variantId={variantId} setToast={setToast}
                                onChange={({ variantId }) => setVariantId(variantId)} />
                        </div>

                        <div>
                            <CategoryPicker label="Categories" labelClassName="plan-form-sublabel" categoryMap={categoryMap} onChange={toggleCategory} planId={planId} />
                        </div>

                        {planResources.length > 0 && (
                            <div>
                                <div className="plan-form-sublabel">Resources</div>
                                <div className="plan-pill-group">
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

                        {groups.length > 0 && (
                            <div>
                                <div className="plan-form-sublabel">Decks / Notebooks</div>
                                <div className="plan-pill-group">
                                    {groups.map(g => {
                                        const active = selectedGroupIds.includes(g.id);
                                        const fam = g.group_type === "notebook" ? " active-notebook" : " active-deck";
                                        return (
                                            <label key={g.id} className={`picker-pill${active ? fam : ""}`}>
                                                <input type="checkbox" checked={active}
                                                    onChange={() => toggleGroup(g.id)} style={{ margin: 0 }} />
                                                <span className="picker-pill-name">{g.name}</span>
                                                <GroupTypeBadge type={g.group_type} />
                                            </label>
                                        );
                                    })}
                                </div>
                            </div>
                        )}

                        <div>
                            <div className="plan-form-sublabel">Frequency</div>
                            <FrequencyPicker frequency={frequency} onChange={toggleFrequency} />
                        </div>
                    </PopupBody>
                    <div className="hp-popup-actions">
                        <button className="primary" onClick={submit}>{IS_MOBILE ? "Create" : "+ Create"}</button>
                        <button onClick={close}>Cancel</button>
                    </div>
                </div>
        </div>
    );
}

// Plans

export default function Plans({ setToast, onNavigateToGroup, returnContext, onConsumeReturnContext, returnTo, onReturnToOrigin, homeSignal }) {
    const [plans, setPlans] = useState([]);
    const [loading, setLoading] = useState(true);
    const [failed, setFailed] = useState(false);
    const [name, setName] = useState("");
    const [creating, setCreating] = useState(false);
    const [merging, setMerging] = useState(false);
    const [mergeFrom, setMergeFrom] = useState(null);
    const [mergeInto, setMergeInto] = useState(null);
    const [mergeName, setMergeName] = useState("");
    const [editingPlan, setEditingPlan] = useState(null);
    useLastPlan(editingPlan?.id);
    const [todos, setTodos] = useState([]);
    const [groups, setGroups] = useState([]);
    const [planResources, setPlanResources] = useState([]);
    const [editingId, setEditingId] = useState(null);
    useMobileBack(editingId !== null, () => setEditingId(null));
    const [editingName, setEditingName] = useState("");
    const [collapsed, setCollapsed] = useState({});
    const [summaries, setSummaries] = useState({});
    // null is the full week, a weekday index previews only that day's active todos
    const [weekDay, setWeekDay] = useState(null);
    // null is every category, a category bit previews only that category's todos
    const [catPick, setCatPick] = useState(null);
    // only hides todos off that day or category, all keeps them but dims them
    const [dayMode, setDayMode] = useState("all");
    const [todoSearch, setTodoSearch] = useState("");
    const planCats = usePlanCategories(editingPlan?.id);

    const toggleSection = (key) => setCollapsed(c => ({ ...c, [key]: !c[key] }));
    // Which section's add popup is open, opening one also expands its section
    const [addOpen, setAddOpen] = useState(null);
    const [canAddDeck, setCanAddDeck] = useState(true);
    // Why the link button is greyed, or its name
    const linkTitle = (disabled) => disabled ? "Enable this plan to link decks" : canAddDeck ? "Link deck"
        : groups.some((g) => g.group_type === "deck") ? "Every deck is already linked to a plan." : "You need to make a deck before you can link one.";
    const openAdd = (key) => { setCollapsed(c => ({ ...c, [key]: false })); setAddOpen(key); };
    const closeAdd = () => setAddOpen(null);
    useEffect(() => { setAddOpen(null); }, [editingPlan?.id]);

    // Re-clicking the Plans tab comes back to the plan list, compared against the count
    // this mount started on since the effect runs on mount too
    const signalAtMount = useRef(homeSignal);
    useEffect(() => {
        if (homeSignal !== signalAtMount.current) setEditingPlan(null);
    }, [homeSignal]);

    useEffect(() => {
        getPlans();
        loadSummaries();
        loggedInvoke("get_groups")
            .then((gs) => setGroups([...gs].sort(byGroupOrder)))
            .catch((err) => { logError("catch", err); setToast("Couldn't load your decks.", "error"); });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the loaders only call setters, so they run once on mount
    }, []);

    async function loadSummaries() {
        try {
            const rows = await loggedInvoke("get_plan_summaries");
            setSummaries(Object.fromEntries(rows.map(([id, todos, resources, decks]) => [id, { todos, resources, decks }])));
        } catch (err) { logError("catch", err); }
    }

    useEffect(() => {
        if (returnContext?.plan) {
            loadPlanData(returnContext.plan);
            onConsumeReturnContext();
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the consume callback only clears state
    }, [returnContext]);

    async function getPlans() {
        try { setPlans(await loggedInvoke("get_plans")); setFailed(false); }
        catch (err) { logError("catch", err); setFailed(true); }
        finally { setLoading(false); }
    }

    // The plan on screen, so a slow load for one opened earlier is dropped instead of shown
    const shownPlanId = useRef(null);

    async function loadPlanData(plan) {
        shownPlanId.current = plan.id;
        setEditingPlan(plan);
        setTodos([]);
        setPlanResources([]);
        setWeekDay(null);
        setCatPick(null);
        setDayMode("all");
        setTodoSearch("");
        try {
            const [t, r] = await Promise.all([
                loggedInvoke("get_todos", { planId: plan.id }),
                loggedInvoke("get_resources", { planId: plan.id }),
            ]);
            if (shownPlanId.current !== plan.id) return;
            setTodos(t);
            setPlanResources(r);
        } catch (err) { logError("catch", err); setToast("Couldn't load that plan.", "error"); }
    }

    async function refreshResources() {
        if (!editingPlan) return;
        const planId = editingPlan.id;
        try {
            const r = await loggedInvoke("get_resources", { planId });
            if (shownPlanId.current === planId) setPlanResources(r);
        } catch (e) { logError("catch", e); }
    }

    const confirmEdit = (id) => once(async () => {
        const trimmed = cleanName(editingName);
        if (!trimmed) { setEditingId(null); setToast("Enter a valid name.", "warn"); return; }
        try {
            await loggedInvoke("update_plan", { id, name: trimmed });
            window.dispatchEvent(new Event(PLANS_CHANGED_EVENT));
            setPlans((prev) => prev.map((p) => p.id === id ? { ...p, name: trimmed } : p).sort(byName));
            setToast("Plan updated.");
        } catch (e) { logError("catch", e); setToast("Couldn't update that plan.", "error"); }
        setEditingId(null);
    });

    const reveal = useRevealNew();
    const copyPlan = (plan) => once(async () => {
        const existing = new Set(plans.map((p) => p.name));
        let name = `${plan.name} (copy)`;
        let n = 2;
        while (existing.has(name)) { name = `${plan.name} (copy ${n})`; n++; }
        try {
            const copy = await loggedInvoke("copy_plan", { planId: plan.id, newName: name });
            reveal(copy.id);
            window.dispatchEvent(new Event(PLANS_CHANGED_EVENT));
            await Promise.all([getPlans(), loadSummaries()]);
            setToast(`${copy.name} created.`);
        } catch (e) { logError("catch", e); setToast("Couldn't copy that plan.", "error"); }
    });

    const deletePlan = (plan) => once(async () => {
        try {
            await loggedInvoke("delete_plan", { id: plan.id });
            dropStudyTimers(plan.id);
            setMergeFrom((id) => id === plan.id ? null : id);
            setMergeInto((id) => id === plan.id ? null : id);
            forgetPlanCategories(plan.id);
            window.dispatchEvent(new Event(PLANS_CHANGED_EVENT));
            await getPlans();
            if (editingPlan?.id === plan.id) setEditingPlan(null);
            setToast(`${plan.name} deleted.`);
        } catch (err) { logError("catch", err); setToast(`Couldn't delete ${plan.name}.`, "error"); }
    });

    // A plan with decks still owes reviews, so it can only be disabled once its decks are
    // unlinked, and re-enabling is always allowed
    const toggleDisabled = (plan) => once(async () => {
        const next = !plan.is_disabled;
        if (next && (summaries[plan.id]?.decks ?? 0) > 0) {
            setToast("Unlink this plan's decks before disabling it.", "warn");
            return;
        }
        try {
            await loggedInvoke("set_plan_disabled", { id: plan.id, disabled: next });
            setPlans((prev) => prev.map((p) => p.id === plan.id ? { ...p, is_disabled: next } : p));
            setEditingPlan((p) => p?.id === plan.id ? { ...p, is_disabled: next } : p);
            setToast(next ? `${plan.name} disabled.` : `${plan.name} enabled.`);
        } catch (e) { logError("catch", e); setToast("Couldn't update that plan.", "error"); }
    });

    const startMerge = () => {
        const sorted = [...plans].sort(byLiveThenName);
        setCreating(false);
        setMerging(true);
        setMergeFrom(sorted[0]?.id ?? null);
        setMergeInto(sorted[1]?.id ?? null);
        setMergeName("");
    };

    const confirmMerge = () => once(async () => {
        if (!mergeFrom || !mergeInto) { setToast("Select two plans.", "warn"); return; }
        if (mergeFrom === mergeInto) { setToast("Select two different plans.", "warn"); return; }
        if (!cleanName(mergeName)) { setToast("Enter a name for the merged plan.", "warn"); return; }
        try {
            await loggedInvoke("merge_plans", { fromId: mergeFrom, intoId: mergeInto, newName: mergeName.trim() });
            reveal(mergeInto);
            // Both plans may have had a timer running, and neither can be split back out of the merge
            dropStudyTimers(mergeFrom, mergeInto);
            forgetPlanCategories(mergeFrom);
            await reloadPlanCategories(mergeInto);
            window.dispatchEvent(new Event(PLANS_CHANGED_EVENT));
            await Promise.all([getPlans(), loadSummaries()]);
            setMerging(false);
            setToast(`Plans merged into ${mergeName.trim()}.`);
        } catch (e) {
            logError("catch", e);
            // A refusal the backend words for the user is shown as written, anything else stays generic
            const refusal = /^Invalid parameter name: (.+)$/s.exec(String(e));
            setToast(refusal ? refusal[1] : "Couldn't merge those plans.", "error");
        }
    });

    const createPlan = () => once(async () => {
        if (!cleanName(name)) { setToast("Enter a valid name.", "warn"); return; }
        try {
            reveal((await loggedInvoke("create_plan", { name: name.trim() })).id);
            window.dispatchEvent(new Event(PLANS_CHANGED_EVENT));
            await getPlans();
            setToast(`${name} created.`);
            setName("");
            setCreating(false);
        } catch (err) { logError("catch", err); setToast(`Couldn't create ${name}.`, "error"); }
    });

    // A deleted category leaves the todos with new masks, so the open plan reloads them
    useCategoryChanges(() => { if (editingPlan) getTodos(editingPlan.id); });

    async function getTodos(planId) {
        try {
            const t = await loggedInvoke("get_todos", { planId });
            if (shownPlanId.current === planId) setTodos(t);
        } catch (err) { logError("catch", err); setToast("Couldn't load the todos.", "error"); }
    }

    const navigateFromPlan = editingPlan
        ? (group, origin) => onNavigateToGroup(group, {
              ...origin,
              menu: "plans",
              label: editingPlan.name,
              plansContext: { plan: editingPlan },
          })
        : onNavigateToGroup;

    // A day or category preview hides todos outside it, or keeps them dimmed in all mode
    const catLabel = catPick === null ? null : (planCats.find((c) => c.bit === catPick)?.label ?? null);
    const catBit = catLabel === null ? null : catPick;
    const previewing = weekDay !== null || catBit !== null;
    const inPreview = (t) => (weekDay === null || activeOnDay(t, weekDay)) && (catBit === null || (t.category & catBit) !== 0);
    const dayTodos = !previewing || dayMode === "all" ? todos : todos.filter(inPreview);
    const todoQuery = todoSearch.trim().toLowerCase();
    const displayTodos = todoQuery ? dayTodos.filter((t) => (t.text || "").toLowerCase().includes(todoQuery)) : dayTodos;
    const totalTodos = plans.reduce((s, p) => s + (summaries[p.id]?.todos ?? 0), 0);
    const totalResources = plans.reduce((s, p) => s + (summaries[p.id]?.resources ?? 0), 0);
    const totalDecks = plans.reduce((s, p) => s + (summaries[p.id]?.decks ?? 0), 0);

    useMobileBack(!!editingPlan, returnTo ? onReturnToOrigin : () => { setEditingPlan(null); setPlanResources([]); loadSummaries(); });

    // The list row is kept current by toggles, while editingPlan can be a stale snapshot
    const livePlan = editingPlan ? (plans.find((p) => p.id === editingPlan.id) ?? editingPlan) : null;
    if (editingPlan) {
        const catFilter = (
            <FilterDropdown className="plan-cat-filter" sheetTitle="Category"
                label={catLabel ?? "All categories"} active={catBit !== null}
                value={catBit === null ? "all" : String(catBit)}
                groups={[{ items: [{ value: "all", label: "All categories" }, ...planCats.map((c) => ({ value: String(c.bit), label: c.label }))] }]}
                onSelect={(v) => setCatPick(v === "all" ? null : Number(v))} />
        );
        return (
            <div className="plans-root">
                {returnTo ? (
                    <NavBack onClick={onReturnToOrigin} title={editingPlan.name} to={returnTo.menu} />
                ) : (
                    <NavBack onClick={() => { setEditingPlan(null); setPlanResources([]); loadSummaries(); }} title={editingPlan.name} to="plans" />
                )}
                <NavActions stats={[
                    `${summaries[editingPlan.id]?.todos ?? 0} ${(summaries[editingPlan.id]?.todos ?? 0) === 1 ? "todo" : "todos"}`,
                    `${summaries[editingPlan.id]?.decks ?? 0} ${(summaries[editingPlan.id]?.decks ?? 0) === 1 ? "deck" : "decks"}`,
                    `${summaries[editingPlan.id]?.resources ?? 0} ${(summaries[editingPlan.id]?.resources ?? 0) === 1 ? "resource" : "resources"}`,
                ]} buttons={[livePlan.is_disabled
                    ? { label: "Enable this plan", icon: NAV_ICONS.eyeClosed, onClick: () => toggleDisabled(livePlan) }
                    : { label: (summaries[livePlan.id]?.decks ?? 0) > 0 ? "Unlink this plan's decks before disabling it" : "Disable this plan, hiding it from the homepage",
                        icon: NAV_ICONS.eye, disabled: (summaries[livePlan.id]?.decks ?? 0) > 0, onClick: () => toggleDisabled(livePlan) }]} />
                <div className="plans-scroll">
                    <div className="plan-builder-cols">
                        <div className="plan-section-panel">
                            <div className={`plan-col-label plan-col-label--todos plan-col-label--toggle${collapsed.todos ? " collapsed" : ""}`} onMouseDown={(e) => e.preventDefault()} onClick={() => toggleSection("todos")}>
                                Todos <span className="t-caret"><Caret open={!collapsed.todos} /></span>
                                {(IS_MOBILE || collapsed.todos || todos.length === 0) && (
                                    <SectionAdd family="todos" title="New todo" onClick={() => openAdd("todos")} />
                                )}
                            </div>
                            {!collapsed.todos && <>
                                {todos.length === 0 && <div className="empty-bubble">No todos yet.</div>}
                                {todos.length > 0 && (
                                    <div className="todo-filters">
                                        <input type={IS_MOBILE ? "search" : "text"} className="todo-search-input" placeholder="Search todos..."
                                            value={todoSearch} onChange={(e) => setTodoSearch(e.target.value)}
                                            onKeyDown={(e) => { if (e.key === "Escape") setTodoSearch(""); }} />
                                        {!IS_MOBILE && catFilter}
                                        <div className="todo-filter-seg">
                                            <button className={weekDay === null ? "active" : ""} onClick={() => setWeekDay(null)}>All</button>
                                            {weekOrder().map(i => (
                                                <button key={i} className={weekDay === i ? "active" : ""} onClick={() => setWeekDay(i)}>{DAY_LABELS[i]}</button>
                                            ))}
                                        </div>
                                        {IS_MOBILE && catFilter}
                                        <div className="todo-filter-seg">
                                            <button disabled={!previewing} className={previewing && dayMode === "all" ? "active" : ""} onClick={() => setDayMode("all")}>{IS_MOBILE ? "Show All" : "All"}</button>
                                            <button disabled={!previewing} className={previewing && dayMode === "only" ? "active" : ""} onClick={() => setDayMode("only")}>{IS_MOBILE ? "Active Only" : "Active"}</button>
                                        </div>
                                        {!IS_MOBILE && <SectionAdd family="todos" title="New todo" onClick={() => openAdd("todos")} />}
                                    </div>
                                )}
                                {todos.length > 0 && displayTodos.length === 0 && (
                                    <div className="empty-bubble">{todoQuery ? "No todos match your search." : `No ${catLabel ? `${catLabel} ` : ""}todos${weekDay !== null ? ` on ${DAY_NAMES[weekDay]}` : ""}.`}</div>
                                )}
                                {displayTodos.map(todo => (
                                    <Todos
                                        key={todo.id}
                                        todo={todo}
                                        dimmed={previewing && dayMode === "all" && !inPreview(todo)}
                                        setToast={setToast}
                                        refresh={() => { getTodos(editingPlan.id); loadSummaries(); }}
                                        onNavigateToGroup={navigateFromPlan}
                                        planResources={planResources}
                                        allGroups={groups}
                                        planName={editingPlan.name}
                                        todoCount={todos.length}
                                    />
                                ))}
                                <TodoCreator
                                    planId={editingPlan.id}
                                    nextOrder={todos.length + 1}
                                    plans={plans}
                                    groups={groups}
                                    planResources={planResources}
                                    setToast={setToast}
                                    onCreated={() => { getTodos(editingPlan.id); loadSummaries(); }}
                                    open={addOpen === "todos"}
                                    onClose={closeAdd}
                                />
                            </>}
                        </div>

                        <div className="plan-section-panel">
                            <div className="plan-col-label plan-col-label--srs plan-col-label--toggle" onMouseDown={(e) => e.preventDefault()} onClick={() => toggleSection("srs")}>
                                Decks <span className="t-caret"><Caret open={!collapsed.srs} /></span>
                                <SectionAdd family="srs" title={linkTitle(livePlan.is_disabled)} disabled={!canAddDeck || livePlan.is_disabled} onClick={() => openAdd("srs")} />
                            </div>
                            {!collapsed.srs && <SrsSection planId={editingPlan.id} setToast={setToast} onNavigateToGroup={navigateFromPlan}
                                adding={addOpen === "srs"} onCloseAdd={closeAdd} onCanAddChange={setCanAddDeck} onDecksChanged={loadSummaries} />}
                        </div>

                        <div className="plan-section-panel">
                            <div className={`plan-col-label plan-col-label--resources plan-col-label--toggle${collapsed.resources ? " collapsed" : ""}`} onMouseDown={(e) => e.preventDefault()} onClick={() => toggleSection("resources")}>
                                Resources <span className="t-caret"><Caret open={!collapsed.resources} /></span>
                                {(IS_MOBILE || collapsed.resources || planResources.length === 0) && (
                                    <SectionAdd family="resources" title="New resource" onClick={() => openAdd("resources")} />
                                )}
                            </div>
                            {!collapsed.resources && (
                                <ResourcesSection planId={editingPlan.id} plans={plans} setToast={setToast} onChanged={() => { refreshResources(); loadSummaries(); }}
                                    adding={addOpen === "resources"} onCloseAdd={closeAdd}
                                    addButton={IS_MOBILE ? null : <SectionAdd family="resources" title="New resource" onClick={() => openAdd("resources")} />} />
                            )}
                        </div>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="plans-root">
            <NavActions
                stats={plans.length > 0 ? [
                    `${plans.length} ${plans.length === 1 ? "plan" : "plans"}`,
                    `${totalTodos} ${totalTodos === 1 ? "todo" : "todos"}`,
                    `${totalDecks} ${totalDecks === 1 ? "deck" : "decks"}`,
                    `${totalResources} ${totalResources === 1 ? "resource" : "resources"}`,
                ] : null}
                buttons={[{ label: "Merge Plans", icon: NAV_ICONS.merge, onClick: startMerge, disabled: plans.length < 2 }]}
                create={{ form: { open: creating, onToggle: () => { setCreating((c) => !c); setMerging(false); }, title: "New Plan", placeholder: "New plan name...", value: name, onChange: setName, onCreate: createPlan } }} />
            {merging && sheetOnMobile(
                <div className="plan-merge-panel">
                    <div style={{ fontSize: 13, fontWeight: 500, color: "var(--t-text)" }}>Merge Plans</div>
                    <div className="plan-merge-row">
                        <SelectMenu value={mergeFrom} onChange={(v) => setMergeFrom(v)}
                            placeholder="Select a plan"
                            options={[...plans].sort(byLiveThenName).filter(p => p.id !== mergeInto).map(p => ({ value: p.id, label: p.name }))} />
                        <button type="button" className="primary t-merge-swap" title="Swap the two plans" aria-label="Swap the two plans"
                            onClick={() => { setMergeFrom(mergeInto); setMergeInto(mergeFrom); }}>{IS_MOBILE ? "⇅" : "⇄"}</button>
                        <SelectMenu value={mergeInto} onChange={(v) => setMergeInto(v)}
                            placeholder="Select a plan"
                            options={[...plans].sort(byLiveThenName).filter(p => p.id !== mergeFrom).map(p => ({ value: p.id, label: p.name }))} />
                    </div>
                    <input type="text" maxLength={NAME_MAX} className="t-merge-name" placeholder="New plan name..." value={mergeName}
                        onChange={(e) => setMergeName(e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Enter") confirmMerge(); if (e.key === "Escape") setMerging(false); }} />
                    <div className="t-panel-foot">
                        <div className="t-panel-note">
                            The two source plans will be deleted after their decks, todos, resources and logged history move into the new plan. The second plan's todos follow the first plan's, and any units and categories with the same name are combined.
                        </div>
                        <div className="t-panel-btns">
                            <button className="primary" onClick={confirmMerge}>Merge</button>
                            <button onClick={() => setMerging(false)}>Cancel</button>
                        </div>
                    </div>
                </div>,
              { title: "Merge Plans", className: "m-sheet--merge", onClose: () => setMerging(false) })}
            <div className="landing-body">
                {!loading && failed && <LoadFailed what="plans" onRetry={() => once(getPlans)} />}
                {!loading && !failed && plans.length === 0 && <EmptyState title="No plans yet">Press <AddGlyph family="plans" /> at the top right to create one.</EmptyState>}
                {[...plans].sort(byLiveThenName).map(plan => (
                    <div key={plan.id} data-item={plan.id} className={`landing-card landing-card--plan${plan.is_disabled ? " landing-card--disabled" : ""}`}
                        onClick={() => editingId !== plan.id && loadPlanData(plan)}>
                        <div className="landing-card-body">
                            {!IS_MOBILE && editingId === plan.id ? (
                                <input maxLength={NAME_MAX} value={editingName} autoFocus
                                    onClick={e => e.stopPropagation()}
                                    onChange={(e) => setEditingName(e.target.value)}
                                    onKeyDown={(e) => {
                                        if (e.key === "Enter") confirmEdit(plan.id);
                                        if (e.key === "Escape") setEditingId(null);
                                    }}
                                />
                            ) : (
                                <>
                                    <div className="landing-card-name">{cutText(plan.name)}</div>
                                    {IS_MOBILE && <CardFoot facts={[
                                        [summaries[plan.id]?.todos ?? 0, (summaries[plan.id]?.todos ?? 0) === 1 ? "todo" : "todos", "yellow"],
                                        [summaries[plan.id]?.decks ?? 0, (summaries[plan.id]?.decks ?? 0) === 1 ? "deck" : "decks", "blue"],
                                        [summaries[plan.id]?.resources ?? 0, (summaries[plan.id]?.resources ?? 0) === 1 ? "resource" : "resources", "clay"],
                                    ]} />}
                                    {!IS_MOBILE && (
                                    <div className="landing-card-stats">
                                        <span className="landing-stat landing-stat--todos"><b>{(summaries[plan.id]?.todos ?? 0).toLocaleString()}</b><span>{(summaries[plan.id]?.todos ?? 0) === 1 ? "todo" : "todos"}</span></span>
                                        <span className="landing-stat-divider" />
                                        <span className="landing-stat landing-stat--deck"><b>{(summaries[plan.id]?.decks ?? 0).toLocaleString()}</b><span>{(summaries[plan.id]?.decks ?? 0) === 1 ? "deck" : "decks"}</span></span>
                                        <span className="landing-stat-divider" />
                                        <span className="landing-stat landing-stat--resources"><b>{(summaries[plan.id]?.resources ?? 0).toLocaleString()}</b><span>{(summaries[plan.id]?.resources ?? 0) === 1 ? "resource" : "resources"}</span></span>
                                    </div>
                                    )}
                                </>
                            )}
                        </div>
                        <div className="landing-card-actions" onClick={e => e.stopPropagation()}>
                            {IS_MOBILE && editingId === plan.id && <RenameSheet title="Edit Plan" value={editingName} onChange={setEditingName}
                                onSave={() => confirmEdit(plan.id)} onCancel={() => setEditingId(null)} />}
                            {!IS_MOBILE && editingId === plan.id ? (
                                <>
                                    <button className="primary" onMouseDown={(e) => e.preventDefault()} onClick={() => confirmEdit(plan.id)}>Save</button>
                                    <button onMouseDown={(e) => e.preventDefault()} onClick={() => setEditingId(null)}>Cancel</button>
                                </>
                            ) : IS_MOBILE ? (
                                <CardMenu tone="plan" title={plan.name} items={[
                                    { label: "Edit", onClick: () => { setEditingId(plan.id); setEditingName(plan.name); } },
                                    { label: "Copy", onClick: () => copyPlan(plan) },
                                    { label: "Delete", danger: true, confirm: planAsk(summaries[plan.id]), onClick: () => deletePlan(plan) },
                                ]} />
                            ) : (
                                <>
                                    <button onClick={(e) => { e.stopPropagation(); setEditingId(plan.id); setEditingName(plan.name); }}>Edit</button>
                                    <button onClick={(e) => { e.stopPropagation(); copyPlan(plan); }}>Copy</button>
                                    <ConfirmDelete name={plan.name} ask={planAsk(summaries[plan.id])} onConfirm={() => deletePlan(plan)} />
                                </>
                            )}
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
}