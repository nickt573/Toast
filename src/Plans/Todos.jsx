import { useState, useEffect, useRef } from "react";
import { loggedInvoke, logError } from "../logger";
import { once } from "../once";
import { openLink } from "../links";
import { NAME_MAX, capOrder, cleanName } from "../limits";
import { computeFrequency, maskToArray, computeCategory, maskToCategories, FrequencyPicker, CategoryPicker, ItemCategories, todoDays } from "./PlanUtils";
import { ConfirmDelete, GroupTypeBadge, CardMenu, sheetOnMobile, showWhole } from "../UIUtils";
import UnitPicker from "../UnitPicker";
import { IS_MOBILE } from "../platform";
import Glyph from "../mobile/Glyph";
import { useMobileBack } from "../mobile/backStack";
import AttachDrop from "../mobile/AttachDrop";
import { cutText } from "../mobile/cutText";

const TODO_ASK = "The todo will be deleted. Its past stats are kept. Delete?";

export default function Todos({ todo, dimmed, setToast, refresh, onNavigateToGroup, planResources, allGroups, todoCount }) {
    const [editing, setEditing] = useState(false);
    useMobileBack(editing, cancelEdit);
    const [text, setText] = useState(todo.text);
    const [orderNum, setOrderNum] = useState(todo.position ?? "");
    const [frequency, setFrequency] = useState(() => maskToArray(todo.frequency ?? 127));
    const [categoryMap, setCategoryMap] = useState(() => maskToCategories(todo.category ?? 64));
    const [variantId, setVariantId] = useState(todo.variant_id ?? null);
    const [linkedGroups, setLinkedGroups] = useState([]);
    const [linkedResources, setLinkedResources] = useState([]);
    const [selectedGroupIds, setSelectedGroupIds] = useState([]);
    const [selectedResourceIds, setSelectedResourceIds] = useState([]);

    // Reload whenever the plan's resources/groups change so linked pills update live, no leave/return needed.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reloads only when the plan's lists change, reading editing fresh
    useEffect(() => { loadLinks(editing); }, [planResources, allGroups]);

    // The backend clamps and shifts order numbers, show the value it settled on
    useEffect(() => { setOrderNum(todo.position ?? ""); }, [todo.position]);

    // A deleted category clears its bit on the server, so the form follows instead of saving it back
    const savedCategory = useRef(todo.category);
    useEffect(() => {
        const gone = (savedCategory.current ?? 0) & ~(todo.category ?? 64);
        savedCategory.current = todo.category;
        setCategoryMap(prev => editing
            ? Object.fromEntries(Object.entries(prev).filter(([bit]) => !(gone & Number(bit))))
            : maskToCategories(todo.category ?? 64));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the saved mask, reading editing fresh
    }, [todo.category]);

    // keepDraft leaves an open edit's unsaved ticks, dropping only ones whose item is gone
    async function loadLinks(keepDraft = false) {
        try {
            const [g, r] = await Promise.all([
                loggedInvoke("get_todo_groups", { todoId: todo.id }),
                loggedInvoke("get_todo_resources", { todoId: todo.id }),
            ]);
            setLinkedGroups(g);
            setLinkedResources(r);
            if (keepDraft) {
                setSelectedGroupIds(prev => prev.filter(id => allGroups.some(x => x.id === id)));
                setSelectedResourceIds(prev => prev.filter(id => planResources.some(x => x.id === id)));
                return;
            }
            setSelectedGroupIds(g.map(g => g.id));
            setSelectedResourceIds(r.map(r => r.id));
        } catch (e) { logError("catch", e); }
    }

    // Cancel drops the draft so the next Edit starts from what is saved
    function cancelEdit() {
        setText(todo.text);
        setOrderNum(todo.position ?? "");
        setFrequency(maskToArray(todo.frequency ?? 127));
        setCategoryMap(maskToCategories(todo.category ?? 64));
        setVariantId(todo.variant_id ?? null);
        setSelectedGroupIds(linkedGroups.map(g => g.id));
        setSelectedResourceIds(linkedResources.map(r => r.id));
        setEditing(false);
    }

    function toggleFrequency(i) {
        setFrequency(prev => { const copy = [...prev]; copy[i] = !copy[i]; return copy; });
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

    const updateTodo = () => once(async () => {
        if (!cleanName(text)) { setToast("Enter a description for the todo.", "warn"); return; }
        const category = computeCategory(categoryMap);
        if (category === 0) { setToast("Select at least one category.", "warn"); return; }
        // A blank order keeps the todo where it is
        const order = orderNum === "" ? todo.position : Math.max(1, Number(orderNum));
        try {
            await loggedInvoke("update_todo", { todo: {
                id: todo.id, plan_id: todo.plan_id, text: text.trim(),
                is_done: todo.is_done, is_disabled: todo.is_disabled,
                frequency: computeFrequency(frequency), category, variant_id: variantId,
            }});
            await Promise.all([
                loggedInvoke("set_todo_groups", { todoId: todo.id, groupIds: selectedGroupIds }),
                loggedInvoke("set_todo_resources", { todoId: todo.id, resourceIds: selectedResourceIds }),
            ]);
            await loggedInvoke("set_todo_position", { todoId: todo.id, position: order });
            await loadLinks();
            await refresh();
            setToast("Todo updated.");
            setEditing(false);
        } catch (err) { logError("catch", err); setToast("Couldn't update that todo.", "error"); }
    });

    const deleteTodo = () => once(async () => {
        try {
            await loggedInvoke("delete_todo", { id: todo.id });
            await refresh();
            setToast("Todo deleted.");
        } catch (err) { logError("catch", err); setToast("Couldn't delete that todo.", "error"); }
    });

    const editButtons = (
        <div className="plan-todo-bar">
            <button className="primary" onClick={updateTodo}>Save</button>
            <button onClick={cancelEdit}>Cancel</button>
        </div>
    );

    const editSheet = editing && sheetOnMobile(
        <div className="plan-todo-edit" ref={IS_MOBILE ? undefined : showWhole}>
            <div className={IS_MOBILE ? undefined : "plan-todo-fields"} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div>
                    <div style={{ fontSize: 12, marginBottom: 4 }}>Order</div>
                    <input type="number" min="1" max={todoCount} step="1" value={orderNum}
                        onChange={(e) => setOrderNum(capOrder(e.target.value, todoCount, setToast))}
                        style={{ width: 70 }} />
                </div>

                <div>
                    <div style={{ fontSize: 12, marginBottom: 4 }}>Description</div>
                    <input maxLength={NAME_MAX} value={text} onChange={(e) => setText(e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Enter") updateTodo(); if (e.key === "Escape") cancelEdit(); }}
                        style={{ width: "100%", boxSizing: "border-box" }} />
                </div>

                <div>
                    <div style={{ fontSize: 12, marginBottom: 2 }}>Unit (optional)</div>
                    <UnitPicker planId={todo.plan_id} unitOnly variantId={variantId} setToast={setToast}
                        onChange={({ variantId }) => setVariantId(variantId)} />
                </div>

                <div>
                    <CategoryPicker label="Categories" labelStyle={{ fontSize: 12, marginBottom: 2 }} categoryMap={categoryMap} onChange={toggleCategory} planId={todo.plan_id} />
                </div>

                {planResources && planResources.length > 0 && (
                    <div>
                        <div style={{ fontSize: 12, marginBottom: 2 }}>Resources</div>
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

                {allGroups && allGroups.length > 0 && (
                    <div>
                        <div style={{ fontSize: 12, marginBottom: 2 }}>Decks / Notebooks</div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            {allGroups.map(g => {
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
                    <div style={{ fontSize: 12, marginBottom: 2 }}>Frequency</div>
                    <FrequencyPicker frequency={frequency} onChange={toggleFrequency} />
                </div>

                {IS_MOBILE && editButtons}
            </div>
            {!IS_MOBILE && editButtons}
        </div>,
        { title: "Edit Todo", className: "m-sheet--form", onClose: cancelEdit }
    );

    if (!editing || IS_MOBILE) {
        const days = todoDays(todo.frequency, IS_MOBILE ? "Every day" : undefined) || "No days";
        return (
            <div className="plan-todo-row" style={{ opacity: dimmed ? 0.5 : 1 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px" }}>
                    <div style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere", fontSize: "var(--t-item-name-size)", fontFamily: "var(--t-font-title)", fontWeight: 800, letterSpacing: "-0.01em", color: "var(--t-title)" }}>
                        {cutText(todo.text, 160)}
                    </div>

                    <div className={IS_MOBILE ? undefined : "plan-todo-actions"} style={{ display: "flex", gap: "8px", flexShrink: 0 }}>
                        {IS_MOBILE ? (
                            <CardMenu tone="todo" title={todo.text} items={[
                                { label: "Edit", onClick: () => setEditing(true) },
                                { label: "Delete", danger: true, confirm: TODO_ASK, onClick: deleteTodo },
                            ]} />
                        ) : (
                            <>
                                <button onClick={() => setEditing(true)}>Edit</button>
                                <ConfirmDelete name={todo.text} ask={TODO_ASK} onConfirm={deleteTodo} />
                            </>
                        )}
                    </div>
                </div>

                <ItemCategories mask={todo.category} planId={todo.plan_id} />
                {IS_MOBILE && (
                    <div className="todo-section-row">
                        {days && <div className="m-todo-days">{days}</div>}
                        <AttachDrop resources={linkedResources} groups={linkedGroups}
                            onResource={r => openLink(r.url)}
                            groupHandler={g => () => onNavigateToGroup(g, { menu: "plans", label: "Plans" })} />
                    </div>
                )}

                {!IS_MOBILE && (linkedGroups.length > 0 || linkedResources.length > 0) && (
                    <div className="todo-section">
                        <div className="todo-section-label">Resources / Decks / Notebooks</div>
                        <div className="todo-section-pills">
                            {linkedResources.map(r => (
                                <span key={r.id}
                                    onClick={() => r.url && openLink(r.url)}
                                    className={`pill pill-clay${r.url ? " pill-clickable" : ""}`}>
                                    <span className={IS_MOBILE ? "m-pill-name" : "t-pill-name"} title={IS_MOBILE ? undefined : r.name}>{r.name}</span>{r.url && <span style={{ opacity: 0.55, marginLeft: 2, fontSize: 9 }}><Glyph c="↗" /></span>}
                                </span>
                            ))}
                            {linkedGroups.map(g => (
                                <span key={g.id}
                                    onClick={() => onNavigateToGroup(g, { menu: "plans", label: "Plans" })}
                                    className={`pill ${g.group_type === "notebook" ? "pill-plum" : "pill-blue"} pill-clickable`}>
                                    <span className={IS_MOBILE ? "m-pill-name" : "t-pill-name"} title={IS_MOBILE ? undefined : g.name}>{g.name}</span>
                                    <GroupTypeBadge type={g.group_type} />
                                </span>
                            ))}
                        </div>
                    </div>
                )}

                {!IS_MOBILE && days && <div className="t-todo-days">{days}</div>}
                {IS_MOBILE && editSheet}
            </div>
        );
    }

    return editSheet;
}