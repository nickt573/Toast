import { useState, useEffect, useRef } from "react";
import { loggedInvoke, logError } from "./logger";
import { once } from "./once";
import { AskPopup, Count, asSheet, useMenuInView } from "./UIUtils";
import { IS_MOBILE } from "./platform";
import { capAmount } from "./unitPair";
import { UNIT_NAME_MAX, cleanName } from "./limits";
import Caret from "./Caret";

const NO_WORDS = { name: "", plural: "" };
const cleanWords = (w) => ({ name: cleanName(w.name), plural: cleanName(w.plural) });

const WordsHead = () => (
  <div className="unit-picker-words unit-picker-wordshead"><span>Singular</span><span>Plural</span></div>
);

// A name beside its plural, where a blank plural shows the name it falls back to
function WordFields({ words, onChange, onEnter, onBlur, placeholder, autoFocus }) {
  const field = (key, rest) => (
    <input className="unit-picker-field" maxLength={UNIT_NAME_MAX} value={words[key]} aria-label={key === "name" ? "Singular" : "Plural"}
      onChange={e => onChange({ ...words, [key]: e.target.value })} onBlur={onBlur}
      onKeyDown={e => { if (e.key === "Enter") onEnter(e); }} {...rest} />
  );
  return <>{field("name", { placeholder, autoFocus })}{field("plural", { placeholder: words.name.trim() || "Plural" })}</>;
}

// Amount field plus a unit chooser, where a unit is a name with any number of alternates and
// you step through them to pick the one shown, and each plan keeps its own units
export default function UnitPicker({ planId, value, variantId, onChange, setToast, onUnitsChanged, autoFocusValue = false, unitOnly = false }) {
  const warn = (msg) => setToast ? setToast(msg, "warn") : setErr(msg);
  // Reload the picker's own list, then let the parent refresh anything showing unit names so
  // a rename, merge or delete lands in the stat table and graph at once
  const reload = async () => { const u = await load(); onUnitsChanged?.(); return u; };
  const [units, setUnits] = useState([]);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState("list");   // list, create, or the group id being edited
  const [draft, setDraft] = useState([NO_WORDS]); // names while creating, the first is primary
  const [adding, setAdding] = useState(NO_WORDS); // new alternate name while editing a unit
  const [wordEdits, setWordEdits] = useState({}); // in-progress names and plurals, keyed by variant id
  const [merging, setMerging] = useState(false);
  const [mergeSel, setMergeSel] = useState([]); // group ids to merge in pick order, first is main
  const [pendingDel, setPendingDel] = useState(null); // the delete awaiting confirmation
  const [search, setSearch] = useState(""); // filters the list by any of a unit's names
  const [err, setErr] = useState("");
  const wrapRef = useRef(null);

  const load = async () => {
    if (planId == null) { setUnits([]); return []; }
    try { const u = await loggedInvoke("get_units", { planId }); setUnits(u); return u; }
    catch (e) { logError("catch", e); return units; }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- load reads only planId
  useEffect(() => { load(); }, [planId]);

  useMenuInView(open, wrapRef);
  useEffect(() => {
    if (!open || IS_MOBILE) return;
    // Leaving a name's field saves it, so it is left before the menu goes
    const onDoc = (e) => { if (wrapRef.current && !wrapRef.current.contains(e.target)) { document.activeElement?.blur?.(); closeMenu(); } };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const closeMenu = () => { setOpen(false); setView("list"); setErr(""); setAdding(NO_WORDS); setWordEdits({}); setMerging(false); setMergeSel([]); setSearch(""); };
  const backToList = () => { setView("list"); setErr(""); setAdding(NO_WORDS); setWordEdits({}); setPendingDel(null); };
  // Editing a unit is done rather than saved or discarded, so leaving only checks for blanks
  const wordsOf = (v) => wordEdits[v.id] ?? { name: v.name, plural: v.plural ?? "" };
  const finishEdit = () => {
    if (editUnit && editUnit.variants.some(v => !cleanName(wordsOf(v).name))) {
      warn("A name can't be empty."); return;
    }
    backToList();
  };
  const startMerge = () => { setMerging(true); setMergeSel([]); setErr(""); };
  const cancelMerge = () => { setMerging(false); setMergeSel([]); };
  const toggleMerge = (groupId) => setMergeSel(sel => sel.includes(groupId) ? sel.filter(g => g !== groupId) : [...sel, groupId]);

  // The list matches on every name a unit has, main or alternate, though only the main shows
  const q = search.trim().toLowerCase();
  const shownUnits = q ? units.filter(u => u.variants.some(v => `${v.name}\n${v.plural ?? ""}`.toLowerCase().includes(q))) : units;

  const selUnit = units.find(u => u.variants.some(v => v.id === variantId)) || null;
  const selVariant = selUnit ? selUnit.variants.find(v => v.id === variantId) : null;
  const editUnit = typeof view === "number" ? units.find(u => u.id === view) : null;

  const pick = (vid) => onChange({ value, variantId: vid });
  const typeAmount = (typed) => {
    const { value: v, error } = capAmount(typed);
    if (error) warn(error);
    onChange({ value: v, variantId });
  };
  const clearUnit = (e) => { e?.stopPropagation(); onChange({ value, variantId: null }); };

  const cycle = (dir) => {
    if (!selUnit || selUnit.variants.length < 2) return;
    const vs = selUnit.variants;
    const i = vs.findIndex(v => v.id === variantId);
    pick(vs[(i + dir + vs.length) % vs.length].id);
  };

  const errorFor = (e, fallback) => {
    const s = String(e);
    if (s.includes("already exists")) return "This plan already has a unit with that name.";
    if (s.includes("at least one")) return "A unit needs at least one name.";
    return fallback;
  };

  const addDraftName = () => {
    const words = cleanWords(adding);
    if (!words.name) { warn("Enter a name to add."); return; }
    setDraft(d => [...d, words]);
    setAdding(NO_WORDS);
  };

  const submitCreate = () => once(async () => {
    // On phones an alternate name still in its box counts, since Save sits right under it
    const names = [...draft, ...(adding.name.trim() ? [adding] : [])].map(cleanWords);
    // Every field must hold a name, so a blank one warns and stops rather than being dropped
    if (names.some(w => !w.name)) { warn("Enter a name for the unit."); return; }
    try {
      const groupId = await loggedInvoke("create_unit", { planId, names });
      await reload();
      onChange({ value, variantId: groupId }); // the primary name's id names the group
      setDraft([NO_WORDS]); closeMenu();
    } catch (e) { logError("catch", e); setErr(errorFor(e, "Couldn't create that unit.")); }
  });

  const saveWords = async (v) => {
    const words = cleanWords(wordsOf(v));
    if (!words.name) { warn("A name can't be empty."); return; }
    if (words.name === v.name && words.plural === (v.plural ?? "")) return;
    try { await loggedInvoke("rename_variant", { id: v.id, words }); await reload(); }
    catch (e) { logError("catch", e); setWordEdits(m => ({ ...m, [v.id]: undefined })); warn(errorFor(e, "Couldn't rename that name.")); }
  };

  const addVariant = (groupId) => once(async () => {
    const words = cleanWords(adding);
    if (!words.name) { warn("Enter a name to add."); return; }
    try { await loggedInvoke("add_variant", { groupId, words }); setAdding(NO_WORDS); await reload(); }
    catch (e) { logError("catch", e); setErr(errorFor(e, "Couldn't add that name.")); }
  });

  const makeMain = (id) => once(async () => {
    try { await loggedInvoke("set_main_variant", { id }); await reload(); }
    catch (e) { logError("catch", e); setErr("Couldn't change the main name."); }
  });

  // Deleting a name or unit that entries chose clears it off them, so it asks first when the
  // count is above zero, while an unused one goes straight away
  const askDeleteVariant = (v) => v.uses > 0
    ? once(() => setPendingDel({ kind: "variant", id: v.id, name: v.name, uses: v.uses }))
    : doDeleteVariant(v.id);
  const askDeleteUnit = (u) => {
    const uses = u.variants.reduce((s, v) => s + v.uses, 0);
    once(() => setPendingDel({ kind: "unit", id: u.id, name: u.variants[0].name, uses }));
  };
  const confirmPendingDelete = async () => {
    const p = pendingDel;
    setPendingDel(null);
    if (p.kind === "variant") await doDeleteVariant(p.id);
    else await doDeleteUnit(p.id);
  };

  const doDeleteVariant = (id) => once(async () => {
    try {
      await loggedInvoke("delete_variant", { id });
      if (variantId === id) onChange({ value, variantId: null });
      await reload();
    } catch (e) { logError("catch", e); setErr(errorFor(e, "Couldn't delete that name.")); }
  });

  const doDeleteUnit = (groupId) => once(async () => {
    try {
      await loggedInvoke("delete_unit", { groupId });
      if (selUnit && selUnit.id === groupId) onChange({ value, variantId: null });
      await reload();
      backToList();
    } catch (e) { logError("catch", e); setErr(errorFor(e, "Couldn't delete that unit.")); }
  });

  // The first unit picked is the main and the rest fold into it as alternates, while entries
  // keep the name they logged, now counting under the main
  const submitMerge = () => once(async () => {
    if (mergeSel.length < 2) return;
    const [main, ...rest] = mergeSel;
    try {
      for (const from of rest) await loggedInvoke("merge_units", { fromGroup: from, intoGroup: main });
      // The chosen name keeps its id through a merge, so the selection stays valid and still
      // shows the exact spelling picked, now grouped under the main
      await reload();
      cancelMerge();
    } catch (e) { logError("catch", e); setErr("Couldn't merge those units."); }
  });

  return (
    <div className="unit-picker" ref={wrapRef}>
      {!unitOnly && <input
        type="text" inputMode="decimal"
        value={value}
        autoFocus={autoFocusValue}
        // Only a positive decimal or a fraction of two is allowed through, and phones only edit a fraction that is already there
        onChange={e => {
          const v = e.target.value.replaceAll(",", ".");
          if (IS_MOBILE && v.includes("/") && !String(value).includes("/")) return;
          if (v === "" || /^\d*\.?\d*(\/\d*\.?\d*)?$/.test(v)) typeAmount(v);
        }}
        placeholder="0"
        className="unit-picker-value"
      />}

      <div className="unit-picker-control">
        {selVariant && selUnit.variants.length > 1 && (
          <button type="button" className="unit-picker-arrow" title="Previous name" onClick={() => cycle(-1)}>‹</button>
        )}
        <button type="button" className={`unit-picker-select${selVariant ? " has-unit" : ""}`}
          onClick={() => { setOpen(o => !o); setView("list"); setErr(""); }}>
          <span className="unit-picker-select-label">{selVariant ? selVariant.name : "No unit"}</span>
          {selVariant
            ? <span className="unit-picker-clear" title="Clear unit" onClick={clearUnit}>×</span>
            : <span className="unit-picker-caret"><Caret open={open} menu /></span>}
        </button>
        {selVariant && selUnit.variants.length > 1 && (
          <button type="button" className="unit-picker-arrow" title="Next name" onClick={() => cycle(1)}>›</button>
        )}
      </div>

      {open && asSheet(
        <div className={`unit-picker-menu${unitOnly ? " unit-picker-menu--left" : ""}${view === "list" ? "" : " unit-picker-menu--words"}`}>
          {view === "list" && (
            <>
              {units.length > 0 && (
                <input type={IS_MOBILE ? "search" : "text"} className="unit-picker-search" placeholder="Search units..." value={search}
                  onChange={e => setSearch(e.target.value)} />
              )}
              <div className="unit-picker-list">
                {!merging && !q && (
                  <div className="unit-picker-row">
                    <button type="button" className={`unit-picker-opt${variantId === null ? " active" : ""}`}
                      onClick={() => { onChange({ value, variantId: null }); closeMenu(); }}>
                      No unit
                    </button>
                  </div>
                )}
                {shownUnits.map(u => {
                  const mi = mergeSel.indexOf(u.id);
                  const selected = merging ? mi >= 0 : (selUnit && selUnit.id === u.id);
                  return (
                    <div key={u.id} className={`unit-picker-row${selected ? " active" : ""}`}>
                      <button type="button" className="unit-picker-opt"
                        onClick={() => merging ? toggleMerge(u.id) : (pick(u.variants[0].id), closeMenu())}>
                        {merging && mi >= 0 && <span className="unit-picker-tag">{mi === 0 ? "main" : mi + 1}</span>}
                        <span className="unit-picker-optname">{u.variants[0].name}</span>
                        {u.variants.length > 1 && <span className="unit-picker-count">+{u.variants.length - 1}</span>}
                      </button>
                      {!merging && (
                        <button type="button" className="st-btn-sm" onClick={() => { setView(u.id); setErr(""); setAdding(NO_WORDS); setWordEdits({}); }}>Edit</button>
                      )}
                    </div>
                  );
                })}
                {units.length === 0 && <div className="unit-picker-hint">No units yet.</div>}
                {units.length > 0 && shownUnits.length === 0 && <div className="unit-picker-hint">No matches.</div>}
              </div>
              {err && <div className="unit-picker-err">{err}</div>}
              {merging ? (
                <div className="unit-picker-actions col">
                  <div className="unit-picker-actionrow">
                    <button type="button" className="primary" disabled={mergeSel.length < 2} onClick={submitMerge}>Merge ({mergeSel.length})</button>
                    <button type="button" onClick={cancelMerge}>Cancel</button>
                  </div>
                </div>
              ) : (
                <div className="unit-picker-actions">
                  <button type="button" className="primary" onClick={() => { setDraft([NO_WORDS]); setAdding(NO_WORDS); setView("create"); setErr(""); }}>+ Add Unit</button>
                  {units.length >= 2 && <button type="button" onClick={startMerge}>Merge</button>}
                </div>
              )}
            </>
          )}

          {view === "create" && (
            <>
              <div className={`unit-picker-form${!IS_MOBILE && draft.length === 1 ? " unit-picker-form--bare" : ""}`}>
                <div className="unit-picker-form-title">New Unit</div>
                <WordsHead />
                {draft.map((words, i) => (
                  <div key={i} className={`unit-picker-fieldrow unit-picker-words${i === 0 ? " is-main" : ""}`} title={i === 0 ? "The name shown by default" : undefined}>
                    <WordFields words={words} autoFocus={i === 0} placeholder={i === 0 ? "e.g. chapter" : "Alternate name"}
                      onChange={w => setDraft(d => d.map((x, j) => j === i ? w : x))} onEnter={submitCreate} />
                    <span className="unit-picker-tail">
                    {i !== 0 && (
                      <button type="button" className="unit-picker-swap" title="Make main"
                        onClick={() => setDraft(d => { const a = [...d]; const [x] = a.splice(i, 1); a.unshift(x); return a; })}>⇅</button>
                    )}
                    {draft.length > 1 && (
                      <button type="button" className="unit-picker-del" title="Remove"
                        onClick={() => setDraft(d => d.filter((_, j) => j !== i))}>×</button>
                    )}
                    </span>
                  </div>
                ))}
                {IS_MOBILE ? (
                  <div className="unit-picker-fieldrow unit-picker-words">
                    <WordFields words={adding} placeholder="Alternate name" onChange={setAdding} onEnter={addDraftName} />
                    <button type="button" className="primary" onClick={addDraftName}>+ Add</button>
                  </div>
                ) : <button type="button" className="st-btn-sm unit-picker-addalt" onClick={() => setDraft(d => [...d, NO_WORDS])}>+ Add Alternate Name</button>}
                {err && <div className="unit-picker-err">{err}</div>}
              </div>
              <div className="unit-picker-actions">
                <button type="button" className="primary" onClick={submitCreate}>Save</button>
                <button type="button" onClick={backToList}>Cancel</button>
              </div>
            </>
          )}

          {editUnit && (
            <>
              <div className="unit-picker-form">
                <div className="unit-picker-form-title">Edit Unit</div>
                <WordsHead />
                {editUnit.variants.map((v, i) => (
                  <div key={v.id} className={`unit-picker-fieldrow unit-picker-words${i === 0 ? " is-main" : ""}`} title={i === 0 ? "The name shown by default" : undefined}>
                    <WordFields words={wordsOf(v)} onChange={w => setWordEdits(m => ({ ...m, [v.id]: w }))}
                      onBlur={() => saveWords(v)} onEnter={e => e.target.blur()} />
                    <span className="unit-picker-tail">
                    {i !== 0 && (
                      <button type="button" className="unit-picker-swap" title="Make main" onClick={() => makeMain(v.id)}>⇅</button>
                    )}
                    {editUnit.variants.length > 1 && (
                      <button type="button" className="unit-picker-del" title="Delete name" onClick={() => askDeleteVariant(v)}>×</button>
                    )}
                    </span>
                  </div>
                ))}
                <div className="unit-picker-fieldrow unit-picker-words">
                  <WordFields words={adding} placeholder="Alternate name" onChange={setAdding} onEnter={() => addVariant(editUnit.id)} />
                  <button type="button" className="primary" onClick={() => addVariant(editUnit.id)}>+ Add</button>
                </div>
                {err && <div className="unit-picker-err">{err}</div>}
              </div>
              <div className="unit-picker-actions">
                <button type="button" className="primary" onClick={finishEdit}>Done</button>
                <button type="button" className="danger" onClick={() => askDeleteUnit(editUnit)}>Delete</button>
              </div>
              {pendingDel && (
                <AskPopup title={pendingDel.name} danger onYes={confirmPendingDelete} onNo={() => setPendingDel(null)}>
                  {pendingDel.kind === "variant"
                    ? <><Count n={pendingDel.uses} one="logged entry" many="logged entries" /> will move to the main name, <b>{editUnit.variants.find(v => v.id !== pendingDel.id)?.name}</b>. Delete?</>
                    : pendingDel.uses > 0
                      ? <>The unit will be deleted, and its amount cleared from <Count n={pendingDel.uses} one="logged entry" many="logged entries" />. Delete?</>
                      : "The unit will be deleted. No logged entry uses it. Delete?"}
                </AskPopup>
              )}
            </>
          )}
        </div>,
        closeMenu, view === "list" ? "Units" : undefined,
      )}
    </div>
  );
}
