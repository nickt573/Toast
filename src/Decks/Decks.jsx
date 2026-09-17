import { useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { loggedInvoke, logError } from "../logger";
import { open } from "@tauri-apps/plugin-dialog";
import { CardFace, AudioPlayer, renderAnkiHtml, stripHtml, normalizeSearchText, stripAudioTags, extractRawAudioSrcs } from "./CardFace";

// Audio tags are stripped from Anki fields since asset audio never plays on Linux WebKitGTK
// and its controls just render an error, so AudioPlayer stands in
function UploadedHtmlField({ html }) {
  const srcs = extractRawAudioSrcs(html);
  return (
    <>
      <div className="dk-field-uploaded" dangerouslySetInnerHTML={{ __html: renderAnkiHtml(stripAudioTags(html)) }} />
      {srcs.map((src, i) => (
        <AudioPlayer key={i} path={src} style={{ justifyContent: "flex-start", marginTop: 6 }} />
      ))}
    </>
  );
}
import { Tip, ConfirmDelete, CreateMenu, SelectMenu } from "../UIUtils";
import "./Decks.css";

const VIEW_DECKS = "decks";
const VIEW_CARDS = "cards";

async function pickFile(extensions) {
  try {
    const path = await open({ multiple: false, filters: [{ name: "File", extensions }] });
    return path ?? null;
  } catch { return null; }
}

function emptyNewCard(groupId) {
  return { group_id: groupId, front: "", back: "", show_similar: true, is_uploaded: false, support: "", imported_front: null, imported_back: null, imported_support: null, front_image: null, back_image: null, front_audio: null, back_audio: null };
}

const parseFile = (file) => {
  if (!file) return "";
  return file.split(/[\\/]/).pop();
};

// A file picker is muted while empty and deepens once it holds something
const fileFieldClass = (file) => `input-readonly${file ? " has-file" : ""}`;

// Matches the backend's ORDER BY name COLLATE NOCASE
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

// Mirrors PRIORITY_CEIL in the backend, sequences below this are prioritized
const PRIORITY_CEIL = -50000;

// Describes what the field contains rather than its type name, since it holds files
const mediaNote = (media) => `contains ${media.join(" and ")} content`;

// Anki field-mapping row, where field names are unreliable so real sample values are what
// you map against
function AnkiFieldRow({ field, index, totalNotes, front, back, support, onToggle }) {
  const [at, setAt] = useState(0);
  const samples = field.samples;
  const sample = samples[at];
  const step = (delta) => setAt((prev) => (prev + delta + samples.length) % samples.length);

  return (
    <div className={`dk-anki-row${index % 2 === 1 ? " dk-anki-row--alt" : ""}`}>
      <div className="dk-anki-field-info">
        <div className="dk-anki-field-name">
          {field.name}
          <span className="dk-anki-field-count">
            {field.note_count === 0
              ? "empty on every card"
              : `on ${field.note_count} of ${totalNotes} cards`}
          </span>
        </div>
        {sample && (
          <div className="dk-anki-sample">
            <span className="dk-anki-sample-label">preview:</span>
            {samples.length > 1 && (
              <span className="dk-anki-pager">
                <button type="button" className="dk-anki-arrow" onClick={() => step(-1)} title="Previous example">‹</button>
                <span className="dk-anki-sample-pos">{at + 1}/{samples.length}</span>
                <button type="button" className="dk-anki-arrow" onClick={() => step(1)} title="Next example">›</button>
              </span>
            )}
            <span className="dk-anki-sample-quote" title={sample.text || mediaNote(sample.media)}>
              {sample.text && <span className="dk-anki-sample-text">{sample.text}</span>}
              {sample.media.length > 0 && (
                <em className="dk-anki-sample-media">{mediaNote(sample.media)}</em>
              )}
            </span>
          </div>
        )}
      </div>
      <label className="dk-anki-check">
        <input type="checkbox" checked={front} onChange={() => onToggle("front")} />
      </label>
      <label className="dk-anki-check">
        <input type="checkbox" checked={back} onChange={() => onToggle("back")} />
      </label>
      <label className="dk-anki-check dk-anki-check--support">
        <input type="checkbox" checked={support} onChange={() => onToggle("support")} />
      </label>
    </div>
  );
}

// Deck List

function DeckList({ setToast, onOpenDeck }) {
  const [decks, setDecks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [plans, setPlans] = useState([]);
  const [cardCounts, setCardCounts] = useState({});
  const [srsSummaries, setSrsSummaries] = useState({});
  const [newName, setNewName] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [editingName, setEditingName] = useState("");
  const [ankiPending, setAnkiPending] = useState(null);
  const [ankiFrontFields, setAnkiFrontFields] = useState([]);
  const [ankiBackFields, setAnkiBackFields] = useState([]);
  const [ankiSupportFields, setAnkiSupportFields] = useState([]);
  const [ankiCreateFlipped, setAnkiCreateFlipped] = useState(false);
  const [ankiShowSimilar, setAnkiShowSimilar] = useState(false);
  const [merging, setMerging] = useState(false);
  const [mergeDeckA, setMergeDeckA] = useState(null);
  const [mergeDeckB, setMergeDeckB] = useState(null);
  const [mergeName, setMergeName] = useState("");
  const [mergeReset, setMergeReset] = useState(false);
  const [mergeArchive, setMergeArchive] = useState(false);
  const [mergeAppend, setMergeAppend] = useState(false);
  const [duplicatingId, setDuplicatingId] = useState(null);
  const [creating, setCreating] = useState(false);

  const loadSrsSummaries = () =>
    loggedInvoke("get_deck_srs_summaries")
      .then(rows => setSrsSummaries(Object.fromEntries(
        rows.map(([id, newTotal, reviewTotal]) => [id, { newTotal, reviewTotal }])
      )))
      .catch(e => logError("catch", e));

  useEffect(() => {
    loggedInvoke("get_decks").then(setDecks).catch(e => logError("catch", e)).finally(() => setLoading(false));
    loggedInvoke("get_plans").then(setPlans).catch(e => logError("catch", e));
    loggedInvoke("get_deck_card_counts")
      .then(rows => setCardCounts(Object.fromEntries(rows)))
      .catch(e => logError("catch", e));
    loadSrsSummaries();
  }, []);

  const createDeck = async () => {
    const name = newName.trim();
    if (!name) { setToast("Please enter a valid name.", "warn"); return; }
    try {
      const deck = await loggedInvoke("create_deck", { name });
      setDecks((prev) => [...prev, deck].sort(byName));
      setToast(`${deck.name} successfully created.`);
      setNewName("");
      setCreating(false);
    } catch (e) { logError("catch", e); setToast("Unable to create new deck.", "error"); }
  };

  const pickAnkiFile = async () => {
    const path = await pickFile(["apkg"]);
    if (!path) return;
    try {
      const { fields, total_notes } = await loggedInvoke("peek_anki_fields", { path });
      setMerging(false);
      setCreating(false);
      setAnkiPending({ path, fields, noteCount: total_notes });
      setAnkiFrontFields(fields.length > 0 ? [fields[0].name] : []);
      setAnkiBackFields(fields.length > 1 ? [fields[1].name] : []);
      setAnkiSupportFields([]);
      setAnkiCreateFlipped(false);
      setAnkiShowSimilar(false);
    } catch (e) { logError("catch", e); setToast(`Failed to read deck: ${e}`, "error"); }
  };

  const confirmAnkiImport = async () => {
    if (!ankiPending) return;
    if (ankiFrontFields.length === 0) { setToast("Please select at least one front field.", "warn"); return; }
    if (ankiBackFields.length === 0) { setToast("Please select at least one back field.", "warn"); return; }
    // Fields land on the card in the order listed here, not the order they were ticked
    const inListOrder = (picked) => ankiPending.fields.map((f) => f.name).filter((n) => picked.includes(n));
    try {
      const result = await loggedInvoke("import_anki_deck", {
        path: ankiPending.path,
        frontFields: inListOrder(ankiFrontFields),
        backFields: inListOrder(ankiBackFields),
        supportFields: inListOrder(ankiSupportFields),
        createFlipped: ankiCreateFlipped,
        showSimilar: ankiShowSimilar,
      });
      await loggedInvoke("cleanup_orphaned_media");
      const [updatedDecks, counts] = await Promise.all([
        loggedInvoke("get_decks"),
        loggedInvoke("get_deck_card_counts"),
        loadSrsSummaries(),
      ]);
      setDecks(updatedDecks);
      setCardCounts(Object.fromEntries(counts));
      // This deck did not bundle every file it points to, so say so instead of leaving gaps
      const gaps = [];
      if (result.missing_audio) gaps.push(`${result.missing_audio} audio`);
      if (result.missing_images) gaps.push(`${result.missing_images} image`);
      if (gaps.length) {
        setToast(`Imported ${result.card_count} cards. ${gaps.join(" and ")} files were missing from this deck and skipped.`, "warn");
      } else {
        setToast(`Imported ${result.card_count} cards successfully.`);
      }
    } catch (e) { logError("catch", e); setToast(`Import failed: ${e}`, "error"); }
    finally { setAnkiPending(null); }
  };

  const startEdit = (deck, e) => { e.stopPropagation(); setEditingId(deck.id); setEditingName(deck.name); };

  const confirmEdit = async (id) => {
    const name = editingName.trim();
    if (!name) { setEditingId(null); setToast("Please enter a valid name.", "warn"); return; }
    try {
      await loggedInvoke("update_deck", { deck: { id, name, group_type: "deck" } });
      setDecks((d) => d.map((dk) => dk.id === id ? { ...dk, name } : dk).sort(byName));
      setToast(`${editingName} successfully updated.`);
    } catch (e) { logError("catch", e); setToast(`Failed to update ${editingName}`, "error"); }
    setEditingId(null);
  };

  const deleteDeck = async (id) => {
    const target = decks.find((d) => d.id === id);
    try {
      await loggedInvoke("delete_deck", { id });
      setDecks((d) => d.filter((dk) => dk.id !== id));
      setToast(`${target?.name ?? "Deck"} successfully deleted.`);
    } catch (e) { logError("catch", e); setToast(`Failed to delete ${target?.name ?? "Deck"}.`, "error"); }
  };

  // The name with a copy suffix, bumping a counter until it is free
  const uniqueCopyName = (base) => {
    const existing = new Set(decks.map((d) => d.name));
    let name = `${base} (copy)`;
    let n = 2;
    while (existing.has(name)) { name = `${base} (copy ${n})`; n++; }
    return name;
  };

  const duplicateDeck = async (deck, reset) => {
    setDuplicatingId(null);
    try {
      const copy = await loggedInvoke("duplicate_deck", { deckId: deck.id, newName: uniqueCopyName(deck.name), reset });
      const [updatedDecks, counts] = await Promise.all([
        loggedInvoke("get_decks"),
        loggedInvoke("get_deck_card_counts"),
        loadSrsSummaries(),
      ]);
      setDecks(updatedDecks);
      setCardCounts(Object.fromEntries(counts));
      setToast(`${copy.name} created.`);
    } catch (e) { logError("catch", e); setToast("Failed to duplicate deck.", "error"); }
  };

  const startMerge = () => {
    setAnkiPending(null);
    setCreating(false);
    setMerging(true);
    setMergeDeckA(decks.length > 0 ? decks[0].id : null);
    setMergeDeckB(decks.length > 1 ? decks[1].id : null);
    setMergeName("");
    setMergeReset(false);
    setMergeArchive(false);
    setMergeAppend(false);
  };

  const confirmMerge = async () => {
    if (!mergeDeckA || !mergeDeckB) { setToast("Please select two decks.", "warn"); return; }
    if (mergeDeckA === mergeDeckB) { setToast("Please select two different decks.", "warn"); return; }
    if (!mergeName.trim()) { setToast("Please enter a name for the merged deck.", "warn"); return; }
    try {
      // archiveSources only matters with a reset, since without one the merge moves the
      // sources' study onto the new deck and archives them regardless
      const newDeck = await loggedInvoke("merge_decks", {
        deckAId: mergeDeckA,
        deckBId: mergeDeckB,
        archiveSources: mergeReset && mergeArchive,
        newName: mergeName.trim(),
        reset: mergeReset,
        append: mergeAppend,
      });
      const [updatedDecks, counts] = await Promise.all([
        loggedInvoke("get_decks"),
        loggedInvoke("get_deck_card_counts"),
        loadSrsSummaries(),
      ]);
      setDecks(updatedDecks);
      setCardCounts(Object.fromEntries(counts));
      setToast(`Decks merged into ${newDeck.name}.`);
      setMerging(false);
    } catch (e) { logError("catch", e); setToast("Failed to merge decks.", "error"); }
  };

  const totalCards = decks.reduce((s, d) => s + (cardCounts[d.id] ?? 0), 0);

  return (
    <>
      <div className="landing-hdr landing-hdr--deck">
        <h2>Decks</h2>
        {decks.length > 0 && (
          <span className="hdr-context">
            {decks.length} {decks.length === 1 ? "deck" : "decks"} · {totalCards.toLocaleString()} {totalCards === 1 ? "card" : "cards"}
          </span>
        )}
        <button onClick={pickAnkiFile}>Import Anki</button>
        <button onClick={startMerge} disabled={decks.length < 2}>Merge Decks</button>
        <CreateMenu open={creating}
          onToggle={() => { setCreating((c) => !c); setMerging(false); setAnkiPending(null); }}
          value={newName} onChange={setNewName} onCreate={createDeck}
          title="New Deck" placeholder="New deck name..." />
      </div>

      {merging && (
        <div className="dk-merge-panel">
          <div style={{ fontSize: 13, fontWeight: 500, color: "var(--t-text)" }}>Merge two decks</div>
          <div className="dk-merge-row">
            <SelectMenu value={mergeDeckA} onChange={(v) => setMergeDeckA(v)}
              placeholder="Select a deck"
              options={decks.filter(d => d.id !== mergeDeckB).map(d => ({ value: d.id, label: d.name }))} />
            <button type="button" className="dk-merge-swap" title="Swap the two decks" aria-label="Swap the two decks"
              onClick={() => { setMergeDeckA(mergeDeckB); setMergeDeckB(mergeDeckA); }}>⇄</button>
            <SelectMenu value={mergeDeckB} onChange={(v) => setMergeDeckB(v)}
              placeholder="Select a deck"
              options={decks.filter(d => d.id !== mergeDeckA).map(d => ({ value: d.id, label: d.name }))} />
          </div>
          <input type="text" placeholder="New deck name..." value={mergeName}
            onChange={(e) => setMergeName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") confirmMerge(); if (e.key === "Escape") setMerging(false); }} />
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--t-text-2)" }}>
            <span>Card order</span>
            <SelectMenu value={mergeAppend} onChange={(v) => setMergeAppend(v)}
              className="dk-order-select"
              options={[
                { value: false, label: "Alternate between decks" },
                { value: true, label: "Append the second deck" },
              ]} />
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, cursor: "pointer", color: "var(--t-text-2)" }}>
            <input type="checkbox" checked={mergeReset} onChange={(e) => setMergeReset(e.target.checked)} />
            Reset progress on merged cards
          </label>
          {mergeReset && (
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, cursor: "pointer", color: "var(--t-text-2)" }}>
              <input type="checkbox" checked={mergeArchive} onChange={(e) => setMergeArchive(e.target.checked)} />
              Archive the source decks' stats
            </label>
          )}
          <div style={{ fontSize: 11, color: "var(--t-text-3)", fontStyle: "italic" }}>
          The two source decks will be deleted after their cards move into the new deck. {mergeAppend
            ? "The second deck's cards follow the first deck's cards."
            : "Cards alternate between the two decks."} If either deck is linked to a plan, that link will be removed. {mergeReset
            ? "The new deck starts with an empty stats table, and the sources keep their stats unless you archive them."
            : "Past stats move to the new deck, and each plan keeps its own portion. The sources are archived so nothing is counted twice."}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="primary" onClick={confirmMerge}>Merge</button>
            <button onClick={() => setMerging(false)}>Cancel</button>
          </div>
        </div>
      )}

      {ankiPending && (
        <div className="dk-merge-panel">
          <div style={{ fontSize: 13, fontWeight: 500, color: "var(--t-text)" }}>Map fields</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <div className="dk-anki-head" style={{ fontSize: 11, color: "var(--t-label)", paddingBottom: 4, borderBottom: "1px solid var(--t-blue-bdr)" }}>
              <span style={{ flex: 1 }}>Field</span>
              <span style={{ width: 50, textAlign: "center" }}>Front</span>
              <span style={{ width: 50, textAlign: "center" }}>Back</span>
              <span style={{ width: 56, textAlign: "center", display: "inline-flex", justifyContent: "center", alignItems: "center", gap: 2 }}>
                Support
                <Tip text="Support fields are shown after flipping a card but stay out of similar-card matching. Map example sentences, mnemonics, or notes here to keep the similar cards panel clean. Flipped copies keep the same support. Fields mapped here can't be edited after import, but you can always add your own notes alongside them." />
              </span>
            </div>
            <div className="dk-anki-field-scroll">
              {ankiPending.fields.map((f, i) => (
                <AnkiFieldRow
                  key={f.name}
                  field={f}
                  index={i}
                  totalNotes={ankiPending.noteCount}
                  front={ankiFrontFields.includes(f.name)}
                  back={ankiBackFields.includes(f.name)}
                  support={ankiSupportFields.includes(f.name)}
                  onToggle={(which) => {
                    const setter = { front: setAnkiFrontFields, back: setAnkiBackFields, support: setAnkiSupportFields }[which];
                    setter(prev => prev.includes(f.name) ? prev.filter(x => x !== f.name) : [...prev, f.name]);
                  }}
                />
              ))}
            </div>
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, cursor: "pointer", color: "var(--t-text-2)" }}>
            <input type="checkbox" checked={ankiShowSimilar} onChange={(e) => setAnkiShowSimilar(e.target.checked)} />
            {/* The gap from text to tip matches the new card checks */}
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              Show similar on all
              <Tip text="When on, similar cards from this deck appear in the panel while you study this card. Matches use terms separated by commas or semicolons and ignore anything in parentheses." />
            </span>
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, cursor: "pointer", color: "var(--t-text-2)" }}>
            <input type="checkbox" checked={ankiCreateFlipped} onChange={(e) => setAnkiCreateFlipped(e.target.checked)} />
            Create flipped copies
          </label>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="primary" onClick={confirmAnkiImport}>Import</button>
            <button onClick={() => setAnkiPending(null)}>Cancel</button>
          </div>
          <div style={{ fontSize: 11, color: "var(--t-text-3)", fontStyle: "italic" }}>
            Cards may not appear exactly one-to-one as in Anki.
          </div>
        </div>
      )}

      <div className="dk-list">
        {!loading && decks.length === 0 && <div className="landing-empty">No decks yet. Create one above.</div>}
        {decks.map((deck) => (
          <div className="landing-card landing-card--deck" key={deck.id} onClick={() => onOpenDeck(deck)}>
            <div className="landing-card-body">
              {editingId === deck.id ? (
                <input className="dk-deck-name-input" value={editingName} autoFocus
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setEditingName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") confirmEdit(deck.id); if (e.key === "Escape") setEditingId(null); }}
                  onBlur={() => confirmEdit(deck.id)} />
              ) : (
                <>
                  <span className="landing-card-name">{deck.name}</span>
                  <div className="landing-card-stats">
                    <span className="landing-stat landing-stat--card">
                      <b>{cardCounts[deck.id] ?? 0}</b>
                      <span>{(cardCounts[deck.id] ?? 0) === 1 ? "card" : "cards"}</span>
                    </span>
                    <span className="landing-stat-divider" />
                    <span className="landing-stat landing-stat--new">
                      <b>{srsSummaries[deck.id]?.newTotal ?? 0}</b>
                      <span>new</span>
                    </span>
                    <span className="landing-stat-divider" />
                    <span className="landing-stat landing-stat--review">
                      <b>{srsSummaries[deck.id]?.reviewTotal ?? 0}</b>
                      <span>review</span>
                    </span>
                  </div>
                </>
              )}
            </div>
            <div className="landing-card-actions" onClick={(e) => e.stopPropagation()}>
              {editingId === deck.id ? (
                <>
                  <button className="primary" onMouseDown={(e) => e.preventDefault()} onClick={() => confirmEdit(deck.id)}>Save</button>
                  <button onMouseDown={(e) => e.preventDefault()} onClick={() => setEditingId(null)}>Cancel</button>
                </>
              ) : duplicatingId === deck.id ? (
                <>
                  <button onClick={() => duplicateDeck(deck, true)} title="Copy the cards but reset all SRS progress">Fresh</button>
                  <button onClick={() => duplicateDeck(deck, false)} title="Copy the cards and keep their SRS progress">Clone</button>
                  <button className="quiet" onClick={() => setDuplicatingId(null)}>Cancel</button>
                </>
              ) : (
                <>
                  <button onClick={(e) => startEdit(deck, e)}>Edit</button>
                  <button onClick={(e) => { e.stopPropagation(); setDuplicatingId(deck.id); }}>Duplicate</button>
                  <ConfirmDelete onConfirm={() => deleteDeck(deck.id)} small />
                </>
              )}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

// Card Editor

export function CardEditor({ setToast, card, onSaved, onDeleted, onRescheduled, onCardReset, inPlan, logVersion, onBack = null }) {
  const [form, setForm] = useState(() => card ? {
    ...card,
    support: card.support ?? "",
    front_image: card.front_image ?? null,
    back_image: card.back_image ?? null,
    front_audio: card.front_audio ?? null,
    back_audio: card.back_audio ?? null,
  } : null);
  const [previewing, setPreviewing] = useState(false);
  const [previewFlipped, setPreviewFlipped] = useState(false);
  const [cardLog, setCardLog] = useState([]);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const paneRef = useRef(null);
  const scrollTopRef = useRef(0);
  const prevCardIdRef = useRef(null);
  const formRef = useRef(null);
  const baselineRef = useRef(null);
  const skipAutoSaveRef = useRef(false);
  formRef.current = form;

  // The content fields update_card persists, normalized like the form
  const snapshotCard = (c) => ({
    front: c.front,
    back: c.back,
    support: c.support ?? "",
    front_image: c.front_image ?? null,
    back_image: c.back_image ?? null,
    front_audio: c.front_audio ?? null,
    back_audio: c.back_audio ?? null,
    show_similar: c.show_similar,
    is_paused: c.is_paused,
  });

  const autoSave = async (target) => {
    const f = formRef.current;
    const base = baselineRef.current;
    if (!f || !base || !target || f.id !== target.id || skipAutoSaveRef.current) return;
    const snap = snapshotCard(f);
    if (Object.keys(base).every((k) => snap[k] === base[k])) return;
    // An emptied front or back is silently dropped and the stored card stays intact
    if (!f.is_uploaded && (!f.front.trim() || !f.back.trim())) return;
    try {
      const fresh = await loggedInvoke("update_card", { card: { ...f, support: f.support || null, front_image: f.front_image || null, back_image: f.back_image || null, front_audio: f.front_audio || null, back_audio: f.back_audio || null } });
      baselineRef.current = snapshotCard(fresh);
      // Media paths are regenerated server-side, so the form must adopt them or the next
      // diff re-saves the files
      setForm((prev) => prev && prev.id === fresh.id ? { ...prev, front_image: fresh.front_image, back_image: fresh.back_image, front_audio: fresh.front_audio, back_audio: fresh.back_audio } : prev);
      onSaved(fresh);
    } catch (e) { logError("catch", e); setToast("Failed to save card changes.", "error"); }
  };

  useEffect(() => {
    setConfirmingReset(false);
    if (!card) { setForm(null); setPreviewing(false); setPreviewFlipped(false); setCardLog([]); return; }
    setForm({
      ...card,
      support: card.support ?? "",
      front_image: card.front_image ?? null,
      back_image: card.back_image ?? null,
      front_audio: card.front_audio ?? null,
      back_audio: card.back_audio ?? null,
    });
    baselineRef.current = snapshotCard(card);
    skipAutoSaveRef.current = false;
    return () => { autoSave(card); };
  }, [card?.id]);

  // logVersion reloads the log after a deck action wipes it
  useEffect(() => {
    if (!card) return;
    let cancelled = false;
    loggedInvoke("get_card_grade_log", { cardId: card.id })
      .then((log) => { if (!cancelled) setCardLog(log); })
      .catch((e) => { logError("get_card_grade_log", e); if (!cancelled) setCardLog([]); });
    return () => { cancelled = true; };
  }, [card?.id, logVersion]);

  // Debounced autosave while editing, so changes survive even if the app closes before
  // the card-switch autosave gets a chance to run
  useEffect(() => {
    if (!form) return;
    const t = setTimeout(() => autoSave(card), 1200);
    return () => clearTimeout(t);
  }, [form]);

  useEffect(() => {
    if (!card || !form || card.id !== form.id) return;
    setForm(f => ({ ...f, is_paused: card.is_paused }));
  }, [card?.is_paused]);

  useEffect(() => {
    if (!card || !form || card.id !== form.id) return;
    setForm(f => ({ ...f, show_similar: card.show_similar }));
  }, [card?.show_similar]);

  useLayoutEffect(() => {
    if (!paneRef.current) return;
    if (prevCardIdRef.current !== (form?.id ?? null)) {
      paneRef.current.scrollTop = 0;
      scrollTopRef.current = 0;
      prevCardIdRef.current = form?.id ?? null;
    } else {
      paneRef.current.scrollTop = scrollTopRef.current;
    }
  });

  if (!form) return <div className="dk-editor-none">Select a card to edit.</div>;

  const set = (key, val) => setForm((f) => ({ ...f, [key]: val }));

  const pickFrontImage = async () => { const p = await pickFile(["png","jpg","jpeg","gif","webp"]); if (p) set("front_image", p); };
  const pickBackImage  = async () => { const p = await pickFile(["png","jpg","jpeg","gif","webp"]); if (p) set("back_image", p); };
  const pickFrontAudio = async () => { const p = await pickFile(["mp3","wav","ogg","m4a"]); if (p) set("front_audio", p); };
  const pickBackAudio  = async () => { const p = await pickFile(["mp3","wav","ogg","m4a"]); if (p) set("back_audio", p); };

  const deleteCard = async () => {
    skipAutoSaveRef.current = true;
    try {
      await loggedInvoke("delete_card", { id: form.id });
      onDeleted(form.id);
      setToast("Card successfully deleted.");
    } catch (e) { skipAutoSaveRef.current = false; logError("catch", e); setToast("Failed to delete card.", "error"); }
  };

  const resetCard = async () => {
    try {
      const updated = await loggedInvoke("reset_card", { cardId: form.id });
      const normalized = {
        ...updated,
        support: updated.support ?? "",
        front_image: updated.front_image ?? null,
        back_image: updated.back_image ?? null,
        front_audio: updated.front_audio ?? null,
        back_audio: updated.back_audio ?? null,
      };
      setForm(normalized);
      baselineRef.current = snapshotCard(normalized);
      setCardLog([]);
      onRescheduled(updated);
      onCardReset?.();
      setToast("Card reset to a fresh Tier 1 review.");
    } catch (e) { logError("catch", e); setToast("Failed to reset card.", "error"); }
  };

  const markForReview = async () => {
    try {
      const updated = await loggedInvoke("mark_for_review", { cardId: form.id });
      setToast("Card marked for study.");
      onRescheduled(updated);
    } catch (e) { logError("catch", e); setToast("Failed to mark card for review.", "error"); }
  };

  const givePriority = async () => {
    try {
      const updated = await loggedInvoke("prioritize_card", { cardId: form.id });
      setToast("Card given priority.");
      onRescheduled(updated);
    } catch (e) { logError("catch", e); setToast("Failed to give card priority.", "error"); }
  };

  const handlePaneScroll = (e) => { scrollTopRef.current = e.currentTarget.scrollTop; };

  const cardLogSummary = cardLog.length > 0 ? (() => {
    const retentionTotal = cardLog.filter(e => e.old_tier != 0).length;
    const correct = cardLog.filter(e => (e.grade >= 2 && e.old_tier != 0)).length;
    const isReview = cardLog.some(e => e.old_tier != 0);
    const retention = Math.round((correct / retentionTotal) * 100);
    const last = cardLog[0]?.graded_at;
    return (
      <div className="dk-card-log">
        <span>
          {form.tier === 0 ? <span className="dk-log-new">New</span> : <span className="dk-log-review">Review</span>}
          {` · Review retention: ${isReview ? retention + "%" : "N/A"}`}
          {isReview && (retentionTotal === 1 ? ` · Reviewed ${retentionTotal} time` : ` · Reviewed ${retentionTotal} times`)}
          {form.tier >= 1 && ` · Tier ${form.tier}`}
        </span>
        {last && <span className="dk-log-last">Last seen: {last}</span>}
      </div>
    );
  })() : (
    <div className="dk-card-log">
      <span>
        {form.tier === 0 ? <span className="dk-log-new">New</span> : <span className="dk-log-review">Review</span>}
        {form.tier >= 1 && ` · Tier ${form.tier}`}
      </span>
      <span className="dk-log-last">Unseen</span>
    </div>
  );

  if (previewing) {
    return (
      <div className="dk-editor-pane dk-editor-pane--preview" ref={paneRef} onScroll={handlePaneScroll}>
        <div className="dk-editor-topbar">
          {onBack && <button className="quiet" onClick={onBack}>← Back</button>}
          <button className="quiet" onClick={() => setPreviewing(false)}>Edit</button>
          {form.is_uploaded && <span className="dk-uploaded-badge">Anki Import</span>}
          <button style={{ marginLeft: "auto" }} onClick={() => setPreviewFlipped((f) => !f)}>
            {previewFlipped ? "Show Front" : "Show All"}
          </button>
        </div>
        <div className="dk-preview">
          <div className="dk-preview-label">{previewFlipped ? "Front + Back + Support" : "Front"}</div>
          <div className="dk-preview-card">
            <CardFace card={form} showBack={previewFlipped} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="dk-editor-pane" ref={paneRef} onScroll={handlePaneScroll}>
      <div className="dk-editor-topbar">
        {onBack && <button className="quiet" onClick={onBack}>← Back</button>}
        <button onClick={() => { setPreviewing(true); setPreviewFlipped(false); }}>Preview</button>
        {form.is_uploaded && <span className="dk-uploaded-badge">Anki Import</span>}
      </div>

      {form.imported_front && (
        <div className="dk-field">
          <label>Anki Front <span style={{ fontWeight: 400, textTransform: "none", fontSize: 11, color: "var(--t-text-3)" }}>(read-only)</span></label>
          <UploadedHtmlField html={form.imported_front} />
        </div>
      )}

      <div className="dk-field">
        <label>{form.imported_front ? "Your Front" : "Front"} {form.imported_front && <span style={{ fontWeight: 400, textTransform: "none", fontSize: 11, color: "var(--t-text-3)" }}>(optional, shown with the Anki front)</span>}</label>
        <textarea rows={3} value={form.front} onChange={(e) => set("front", e.target.value)} />
      </div>

      <div className="dk-field">
        <label>Front Image</label>
        <div className="dk-file-row">
          <input type="text" className={fileFieldClass(form.front_image)} value={parseFile(form.front_image ?? "")} readOnly placeholder="No file selected" />
          <button onClick={pickFrontImage}>Browse</button>
          {form.front_image && <button onClick={() => set("front_image", null)}>Clear</button>}
        </div>
      </div>

      <div className="dk-field">
        <label>Front Audio</label>
        <div className="dk-file-row">
          <input type="text" className={fileFieldClass(form.front_audio)} value={parseFile(form.front_audio ?? "")} readOnly placeholder="No file selected" />
          <button onClick={pickFrontAudio}>Browse</button>
          {form.front_audio && <button onClick={() => set("front_audio", null)}>Clear</button>}
        </div>
        {form.front_audio && <AudioPlayer path={form.front_audio} style={{ alignSelf: "flex-start" }} />}
      </div>

      <div className="dk-field-divider" />

      {form.imported_back && (
        <div className="dk-field">
          <label>Anki Back <span style={{ fontWeight: 400, textTransform: "none", fontSize: 11, color: "var(--t-text-3)" }}>(read-only)</span></label>
          <UploadedHtmlField html={form.imported_back} />
        </div>
      )}

      <div className="dk-field">
        <label>{form.imported_back ? "Your Back" : "Back"} {form.imported_back && <span style={{ fontWeight: 400, textTransform: "none", fontSize: 11, color: "var(--t-text-3)" }}>(optional, shown with the Anki back)</span>}</label>
        <textarea rows={3} value={form.back} onChange={(e) => set("back", e.target.value)} />
      </div>

      <div className="dk-field">
        <label>Back Image</label>
        <div className="dk-file-row">
          <input type="text" className={fileFieldClass(form.back_image)} value={parseFile(form.back_image ?? "")} readOnly placeholder="No file selected" />
          <button onClick={pickBackImage}>Browse</button>
          {form.back_image && <button onClick={() => set("back_image", null)}>Clear</button>}
        </div>
      </div>

      <div className="dk-field">
        <label>Back Audio</label>
        <div className="dk-file-row">
          <input type="text" className={fileFieldClass(form.back_audio)} value={parseFile(form.back_audio ?? "")} readOnly placeholder="No file selected" />
          <button onClick={pickBackAudio}>Browse</button>
          {form.back_audio && <button onClick={() => set("back_audio", null)}>Clear</button>}
        </div>
        {form.back_audio && <AudioPlayer path={form.back_audio} style={{ alignSelf: "flex-start" }} />}
      </div>

      <div className="dk-field-divider" />

      {form.imported_support && (
        <div className="dk-field">
          <label>Anki Support <span style={{ fontWeight: 400, textTransform: "none", fontSize: 11, color: "var(--t-text-3)" }}>(read-only)</span></label>
          <UploadedHtmlField html={form.imported_support} />
        </div>
      )}

      <div className="dk-field">
        <label>{form.imported_support ? "Your Support" : "Support"} <span style={{ fontWeight: 400, textTransform: "none", fontSize: 11, color: "var(--t-text-3)" }}>{form.imported_support ? "(optional, shown with the Anki support)" : "(optional, shown after flip)"}</span></label>
        <textarea rows={2} value={form.support} onChange={(e) => set("support", e.target.value)}/>
      </div>

      <div className="dk-field-divider" />

      <div className="dk-field-row dk-field-checks">
        <div className="dk-new-card-check">
          <input type="checkbox" id="ce_show_similar" checked={form.show_similar} onChange={(e) => set("show_similar", e.target.checked)} />
          <label htmlFor="ce_show_similar">Show similar</label>
          <Tip text="When on, similar cards from this deck appear in the panel while you study this card. Matches use terms separated by commas or semicolons and ignore anything in parentheses." />
        </div>
        <div className="dk-new-card-check">
          <input type="checkbox" id="ce_paused" checked={form.is_paused} onChange={(e) => set("is_paused", e.target.checked)} />
          <label htmlFor="ce_paused">Pause</label>
          <Tip text="Paused cards are skipped during SRS study sessions and do not update their due countdown until unpaused. Pausing a due card will cause a replacement card to be scheduled in its place." />
        </div>
      </div>

      {cardLogSummary}

      <div className="dk-editor-actions">
        <ConfirmDelete onConfirm={deleteCard} />
        {form.tier > 0 && (
          <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
            {confirmingReset ? (
              <span style={{ display: "inline-flex", gap: 4, alignItems: "center", whiteSpace: "nowrap", flexShrink: 0 }}>
                <button className="btn-green" onClick={() => { resetCard(); setConfirmingReset(false); }}>Yes</button>
                <button className="quiet" onClick={() => setConfirmingReset(false)}>No</button>
              </span>
            ) : (
              <button className="btn-green" onClick={() => setConfirmingReset(true)}>Reset to Tier 1</button>
            )}
            <Tip text="Resets this card to Tier 1 review and clears its own grade history and retention. The card returns to the review pool tomorrow." />
          </div>
        )}
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 12 }}>
          {inPlan && (
            <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
              <button className="btn-amber" onClick={markForReview}>
                Make Due
              </button>
              <Tip text="Makes this card due right now, on top of your daily quota, and puts it ahead of every other card in the due queue. The most recently marked card comes first." />
            </div>
          )}
          <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
            <button className="btn-blue" onClick={givePriority}>
              Give Priority
            </button>
            <Tip text="Gives this card priority for your next study session over the other cards in the waiting queue by moving up its due date. Priority follows a first-in-first-out structure." />
          </div>
        </div>
      </div>
    </div>
  );
}

// New Card Form

export function NewCardForm({ setToast, groupId, onCreated, deckSelector = null, topSlot = null }) {
  const blank = () => emptyNewCard(groupId);
  const [form, setForm] = useState(blank);
  const [createFlipped, setCreateFlipped] = useState(false);
  const [flipMedia, setFlipMedia] = useState(false);
  const [priorityAdd, setPriorityAdd] = useState(false);
  const [flipPriorityAdd, setFlipPriorityAdd] = useState(false);
  const set = (key, val) => setForm((f) => ({ ...f, [key]: val }));

  useEffect(() => { set("group_id", groupId); }, [groupId]);

  const pickFrontImage = async () => { const p = await pickFile(["png","jpg","jpeg","gif","webp"]); if (p) set("front_image", p); };
  const pickBackImage  = async () => { const p = await pickFile(["png","jpg","jpeg","gif","webp"]); if (p) set("back_image", p); };
  const pickFrontAudio = async () => { const p = await pickFile(["mp3","wav","ogg","m4a"]); if (p) set("front_audio", p); };
  const pickBackAudio  = async () => { const p = await pickFile(["mp3","wav","ogg","m4a"]); if (p) set("back_audio", p); };

  const submit = async () => {
    if (!form.group_id) { setToast("Please select a deck.", "warn"); return; }
    if (!form.front.trim() || !form.back.trim()) { setToast("Please enter a valid front and back side.", "warn"); return; }
    const payload = {
      ...form,
      support: form.support || null,
      front_image: form.front_image || null,
      back_image:  form.back_image  || null,
      front_audio: form.front_audio || null,
      back_audio:  form.back_audio  || null,
    };
    try {
      const card = await loggedInvoke("create_card", { card: payload });
      if (priorityAdd) {
        onCreated(await loggedInvoke("prioritize_card", { cardId: card.id }));
      } else {
        onCreated(card);
      }
      setToast("Card successfully created.");
      if (createFlipped) {
        const flipped = {
          ...payload,
          front: payload.back,
          back:  payload.front,
          ...(flipMedia ? {
            front_image: payload.back_image,  back_image:  payload.front_image,
            front_audio: payload.back_audio,  back_audio:  payload.front_audio,
          } : {}),
        };
        const flippedCard = await loggedInvoke("create_card", { card: flipped });
        if (flipPriorityAdd) {
          onCreated(await loggedInvoke("prioritize_card", { cardId: flippedCard.id }));
        } else {
          onCreated(flippedCard);
        }
      }
      setForm(blank());
      setCreateFlipped(false);
      setFlipMedia(false);
      setPriorityAdd(false);
      setFlipPriorityAdd(false);
    } catch (e) { logError("catch", e); setToast("Failed to create card.", "error"); }
  };

  return (
    <div className="dk-new-card">
      {topSlot}
      {deckSelector}
      <div className="dk-new-card-row"><label>Front</label><textarea rows={2} value={form.front} onChange={(e) => set("front", e.target.value)} /></div>
      <div className="dk-new-card-row">
        <label>Front Image</label>
        <input type="text" className={fileFieldClass(form.front_image)} value={parseFile(form.front_image ?? "")} readOnly placeholder="No file selected" style={{ flex: 1 }} />
        <button onClick={pickFrontImage}>Browse</button>
        {form.front_image && <button onClick={() => set("front_image", null)}>Clear</button>}
      </div>
      <div className="dk-new-card-row">
        <label>Front Audio</label>
        <input type="text" className={fileFieldClass(form.front_audio)} value={parseFile(form.front_audio ?? "")} readOnly placeholder="No file selected" style={{ flex: 1 }} />
        <button onClick={pickFrontAudio}>Browse</button>
        {form.front_audio && <button onClick={() => set("front_audio", null)}>Clear</button>}
      </div>
      <div className="dk-new-card-row"><label>Back</label><textarea rows={2} value={form.back} onChange={(e) => set("back", e.target.value)} /></div>
      <div className="dk-new-card-row">
        <label>Back Image</label>
        <input type="text" className={fileFieldClass(form.back_image)} value={parseFile(form.back_image ?? "")} readOnly placeholder="No file selected" style={{ flex: 1 }} />
        <button onClick={pickBackImage}>Browse</button>
        {form.back_image && <button onClick={() => set("back_image", null)}>Clear</button>}
      </div>
      <div className="dk-new-card-row">
        <label>Back Audio</label>
        <input type="text" className={fileFieldClass(form.back_audio)} value={parseFile(form.back_audio ?? "")} readOnly placeholder="No file selected" style={{ flex: 1 }} />
        <button onClick={pickBackAudio}>Browse</button>
        {form.back_audio && <button onClick={() => set("back_audio", null)}>Clear</button>}
      </div>
      <div className="dk-new-card-row">
        <label>Support <Tip text="Support fields are shown after flipping a card but stay out of similar-card matching. Map example sentences, mnemonics, or notes here to keep the similar cards panel clean. Flipped copies keep the same support." /></label>
        <textarea rows={2} value={form.support} onChange={(e) => set("support", e.target.value)} />
      </div>
      <div className="dk-new-card-row dk-new-card-actions">
        <div className="dk-new-card-checks">
          <div className="dk-new-card-checkrow">
            <div className="dk-new-card-check">
              <input type="checkbox" id="nc_show_similar" checked={form.show_similar} onChange={(e) => set("show_similar", e.target.checked)} />
              <label htmlFor="nc_show_similar">Show similar</label>
              <Tip text="When on, similar cards from this deck appear in the panel while you study this card. Matches use terms separated by commas or semicolons and ignore anything in parentheses." />
            </div>
            <div className="dk-new-card-check">
              <input type="checkbox" id="nc_priority" checked={priorityAdd} onChange={(e) => setPriorityAdd(e.target.checked)} />
              <label htmlFor="nc_priority">Priority add</label>
              <Tip text="Gives this card priority for your next study session so it won't get buried behind existing cards in the queue." />
            </div>
            <div className="dk-new-card-check">
              <input type="checkbox" id="nc_flipped" checked={createFlipped} onChange={(e) => { setCreateFlipped(e.target.checked); if (!e.target.checked) { setFlipMedia(false); setFlipPriorityAdd(false); } }} />
              <label htmlFor="nc_flipped">Create flipped copy</label>
            </div>
          </div>
          <div className="dk-new-card-checkrow">
            <div className={`dk-new-card-check${createFlipped ? "" : " disabled"}`}>
              <input type="checkbox" id="nc_flip_priority" checked={flipPriorityAdd} disabled={!createFlipped} onChange={(e) => setFlipPriorityAdd(e.target.checked)} />
              <label htmlFor="nc_flip_priority">Priority add copy</label>
              <Tip text="Gives the flipped copy card priority for your next study session so it won't get buried behind existing cards in the queue." />
            </div>
            <div className={`dk-new-card-check${createFlipped ? "" : " disabled"}`}>
              <input type="checkbox" id="nc_flip_media" checked={flipMedia} disabled={!createFlipped} onChange={(e) => setFlipMedia(e.target.checked)} />
              <label htmlFor="nc_flip_media">Flip media</label>
              <Tip text="Flip the front image and audio with the back image and audio on the flipped copy of this card. By default the media is not flipped." />
            </div>
          </div>
        </div>
        <button className="primary" onClick={submit}>+ Add Card</button>
      </div>
    </div>
  );
}

// Card Search Form

export function CardSearchForm({ cards, onSelect, selectedId, inPlan = false, query, setQuery, scopeMain, setScopeMain, scopeSupport, setScopeSupport, topSlot = null }) {
  const toggleScope = (which) => {
    if (which === "main") { if (scopeMain && !scopeSupport) return; setScopeMain(v => !v); }
    else { if (scopeSupport && !scopeMain) return; setScopeSupport(v => !v); }
  };

  const results = useMemo(() => {
    if (!query.trim()) return cards;
    const q = normalizeSearchText(query).toLowerCase();
    return cards.filter((c) => {
      const fields = [];
      if (scopeMain) {
        fields.push(
          normalizeSearchText(c.front),
          normalizeSearchText(c.back),
          stripHtml(c.imported_front ?? ""),
          stripHtml(c.imported_back ?? ""),
        );
      }
      if (scopeSupport) {
        fields.push(
          normalizeSearchText(c.support ?? ""),
          stripHtml(c.imported_support ?? ""),
        );
      }
      return fields.some((t) => t.toLowerCase().includes(q));
    });
  }, [cards, query, scopeMain, scopeSupport]);

  const CAP = 200;
  const shown = results.slice(0, CAP);

  return (
    <div className="dk-new-card dk-card-search">
      {topSlot}
      <div className="dk-search-row">
        <input type="text" className="dk-search-input" placeholder="Search cards..." value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Escape") setQuery(""); }} />
        <div className="dk-search-scope">
          <button className={`dk-scope-btn${scopeMain ? " active" : ""}`}
            onClick={() => toggleScope("main")} title="Search the front and back of cards">Front / Back</button>
          <button className={`dk-scope-btn${scopeSupport ? " active" : ""}`}
            onClick={() => toggleScope("support")} title="Search the support field of cards">Support</button>
        </div>
      </div>
      {results.length === 0 ? (
        <div className="dk-table-empty">
          {cards.length === 0 ? "No cards yet, create some first!" : "No cards match your search."}
        </div>
      ) : (
        <div className="dk-card-search-box">
          <table className="dk-card-table dk-card-search-table">
            <colgroup><col /><col /><col className="dk-col-due" /><col className="dk-col-paused" /></colgroup>
            <thead>
              <tr><th>Front</th><th>Back</th><th>Due</th><th>Paused</th></tr>
            </thead>
            <tbody>
              {shown.map((card, i) => {
                const front = [stripHtml(card.imported_front ?? ""), card.front].filter(Boolean).join(" · ");
                const back = [stripHtml(card.imported_back ?? ""), card.back].filter(Boolean).join(" · ");
                return (
                  <tr key={card.id}
                    className={[
                      i % 2 === 1 ? "dk-even" : "",
                      card.id === selectedId ? "selected" : "",
                      card.is_due && inPlan ? (card.tier === 0 ? "is-new-due" : "is-review-due") : "",
                    ].filter(Boolean).join(" ")}
                    onClick={() => onSelect(card.id)}>
                    <td><div className="dk-cell-clamp">{front}</div></td>
                    <td><div className="dk-cell-clamp">{back}</div></td>
                    <td>
                      <div className="dk-due-cell">
                        {(card.sequence < PRIORITY_CEIL || (card.is_cram && inPlan)) && (
                          <span className="dk-due-marks dk-due-marks--ghost" aria-hidden="true">
                            {card.sequence < PRIORITY_CEIL && <span className="dk-priority-star">★</span>}
                            {card.is_cram && inPlan && <span className="dk-cram-mark">↻</span>}
                          </span>
                        )}
                        <span>
                          {card.sequence > 0
                            ? `${card.sequence}d`
                            : card.is_due && inPlan
                              ? <span className={card.is_overdue === true ? "dk-overdue" : undefined}
                                  title={card.is_overdue === true ? "Carried over from an earlier day" : undefined}>Today</span>
                              : "ASAP"}
                        </span>
                        {(card.sequence < PRIORITY_CEIL || (card.is_cram && inPlan)) && (
                          <span className="dk-due-marks">
                            {card.sequence < PRIORITY_CEIL && <span className="dk-priority-star" title="Prioritized">★</span>}
                            {card.is_cram && inPlan && <span className="dk-cram-mark" title="Cram">↻</span>}
                          </span>
                        )}
                      </div>
                    </td>
                    <td>{card.is_paused ? "Yes" : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {results.length > CAP && (
        <div className="dk-card-search-more">Showing the first {CAP} matches, refine your search to narrow them.</div>
      )}
    </div>
  );
}

// Deck Actions Dropdown

function DeckActions({ onPauseAll, onUnpauseAll, onAllShowSimilar, onAllHideSimilar, onResetRequest, planName, onGoToPlan }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return;
    function handle(e) { if (!ref.current?.contains(e.target)) setOpen(false); }
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, [open]);

  function act(fn) { fn(); setOpen(false); }

  return (
    <div style={{ position: "relative" }} ref={ref}>
      <button className="dk-actions-trigger" onClick={() => setOpen(o => !o)} title="Deck actions" aria-label="Deck actions">⋯</button>
      {open && (
        <div className="dk-actions-menu">
          {planName && (
            <button className="dk-menu-item dk-menu-item--go" onClick={() => act(onGoToPlan)}>Go to Plan<span className="t-open-arrow">↗</span></button>
          )}
          <button className="dk-menu-item" onClick={() => act(onPauseAll)}>Pause All</button>
          <button className="dk-menu-item" onClick={() => act(onUnpauseAll)}>Unpause All</button>
          <button className="dk-menu-item" onClick={() => act(onAllShowSimilar)}>Show similar all</button>
          <button className="dk-menu-item" onClick={() => act(onAllHideSimilar)}>Hide similar all</button>
          <button className="dk-menu-item danger" onClick={() => act(onResetRequest)}>Reset Progress...</button>
        </div>
      )}
    </div>
  );
}

// Card View

function CardView({ setToast, deck, onBack, returnTo, onReturnToOrigin, onNavigateToPlan }) {
  const [cards, setCards] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [search, setSearch] = useState("");
  // Which fields the text search matches, and at least one stays on at all times
  const [scopeMain, setScopeMain] = useState(true);
  const [scopeSupport, setScopeSupport] = useState(true);
  const [filter, setFilter] = useState("all");
  const [sort, setSort] = useState("id");
  const [sortDir, setSortDir] = useState("asc");
  const [plans, setPlans] = useState([]);
  const [confirmReset, setConfirmReset] = useState(false);
  const [dateSince, setDateSince] = useState("");
  const [dateUntil, setDateUntil] = useState("");
  const [today, setToday] = useState(null);
  const [lastSeenMap, setLastSeenMap] = useState({});
  const [retentionMap, setRetentionMap] = useState({});
  const [leechSet, setLeechSet] = useState(() => new Set());
  // Bumped when a deck action wipes grade logs, so the editor refetches
  const [logVersion, setLogVersion] = useState(0);
  const [creatorOpen, setCreatorOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  // Dragged panel height remembered while this deck view is open, null meaning the default
  const [creatorHeight, setCreatorHeight] = useState(null);
  const tablePaneRef = useRef(null);
  const toggleRowRef = useRef(null);
  const dragMovedRef = useRef(false);
  const tableScrollRef = useRef(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewHeight, setViewHeight] = useState(0);

  // Matches the fixed td height in Decks.css so the row window math stays exact
  const ROW_H = 51;

  // Below this height a released drag snaps the panel closed
  const CREATOR_CLOSE_PX = 60;

  // The toggle row doubles as a drag handle, clicks still toggle and drags resize
  const startCreatorDrag = (e) => {
    if (e.button !== 0) return;
    const pane = tablePaneRef.current;
    const toggle = toggleRowRef.current;
    if (!pane || !toggle) return;
    // The top limit sits just under the table header, or the search bar when there is none
    const topEdge = (pane.querySelector(".dk-table-head") ?? pane.querySelector(".dk-table-search")).getBoundingClientRect().bottom;
    const maxHeight = pane.getBoundingClientRect().bottom - topEdge - toggle.offsetHeight;
    const startHeight = pane.querySelector(".dk-new-card-dark")?.offsetHeight ?? 0;
    const startY = e.clientY;
    let moved = false;
    dragMovedRef.current = false;

    const heightAt = (ev) => Math.min(maxHeight, Math.max(0, startHeight + (startY - ev.clientY)));
    const onMove = (ev) => {
      if (!moved && Math.abs(ev.clientY - startY) < 4) return;
      moved = true;
      dragMovedRef.current = true;
      const h = heightAt(ev);
      if (h > 0) setCreatorOpen(true);
      setCreatorHeight(h);
    };
    const onUp = (ev) => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      if (!moved) return;
      if (heightAt(ev) < CREATOR_CLOSE_PX) {
        setCreatorOpen(false);
        // Keep the pre-drag height so reopening restores it rather than a sliver
        setCreatorHeight(startHeight >= CREATOR_CLOSE_PX ? startHeight : null);
      }
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    e.preventDefault();
  };

  const toggleCreator = () => {
    if (dragMovedRef.current) { dragMovedRef.current = false; return; }
    setCreatorOpen((o) => !o);
  };

  // First open sizes the panel to fit the form without scrolling, capped at the drag limit
  useLayoutEffect(() => {
    if (!creatorOpen || creatorHeight != null) return;
    const pane = tablePaneRef.current;
    const toggle = toggleRowRef.current;
    const panel = pane?.querySelector(".dk-new-card-dark");
    if (!pane || !toggle || !panel) return;
    const topEdge = (pane.querySelector(".dk-table-head") ?? pane.querySelector(".dk-table-search")).getBoundingClientRect().bottom;
    const maxHeight = pane.getBoundingClientRect().bottom - topEdge - toggle.offsetHeight;
    setCreatorHeight(Math.min(panel.scrollHeight, maxHeight));
  }, [creatorOpen, creatorHeight]);

  useEffect(() => {
    loggedInvoke("get_cards", { deckId: deck.id })
      .then((c) => { setCards(c); if (c.length > 0) setSelectedId(c[0].id); })
      .catch(e => logError("catch", e));
    loggedInvoke("get_plans").then(setPlans).catch(e => logError("catch", e));
    loggedInvoke("get_current_date").then(setToday).catch(e => logError("catch", e));
    loggedInvoke("get_card_last_seen_dates", { deckId: deck.id })
      .then(pairs => setLastSeenMap(Object.fromEntries(pairs)))
      .catch(e => logError("catch", e));
    loggedInvoke("get_card_retention_rates", { deckId: deck.id })
      .then(pairs => setRetentionMap(Object.fromEntries(pairs)))
      .catch(e => logError("catch", e));
    loggedInvoke("get_deck_leech_ids", { deckId: deck.id })
      .then(ids => setLeechSet(new Set(ids)))
      .catch(e => logError("catch", e));
  }, [deck.id]);

  const planName = deck.plan_id ? (plans.find((p) => p.id === deck.plan_id)?.name ?? null) : null;

  const pauseAll = async () => {
    try {
      await loggedInvoke("pause_all", { groupId: deck.id });
      const fresh = await loggedInvoke("get_cards", { deckId: deck.id });
      setCards(fresh);
      setToast("All cards paused.");
    } catch (e) { logError("catch", e); setToast("Failed to pause cards.", "error"); }
  };

  const unpauseAll = async () => {
    try {
      await loggedInvoke("unpause_all", { groupId: deck.id });
      const fresh = await loggedInvoke("get_cards", { deckId: deck.id });
      setCards(fresh);
      setToast("All cards unpaused.");
    } catch (e) { logError("catch", e); setToast("Failed to unpause cards.", "error"); }
  };

  const setAllShowSimilar = async (showSimilar) => {
    try {
      await loggedInvoke("set_all_show_similar", { groupId: deck.id, showSimilar });
      setCards((prev) => prev.map((c) => ({ ...c, show_similar: showSimilar })));
      setToast(showSimilar ? "All cards set to show similar." : "All cards set to hide similar.");
    } catch (e) { logError("catch", e); setToast("Failed to update cards.", "error"); }
  };

  const resetDeck = async (archivePrevious) => {
    try {
      await loggedInvoke("reset_deck", { groupId: deck.id });
      if (archivePrevious) await loggedInvoke("archive_deck_stats", { groupId: deck.id });
      const updated = await loggedInvoke("get_cards", { deckId: deck.id });
      setCards(updated);
      // A reset wipes the grade logs, so the last-seen filter and editor log reload too
      const pairs = await loggedInvoke("get_card_last_seen_dates", { deckId: deck.id });
      setLastSeenMap(Object.fromEntries(pairs));
      const rates = await loggedInvoke("get_card_retention_rates", { deckId: deck.id });
      setRetentionMap(Object.fromEntries(rates));
      setLeechSet(new Set(await loggedInvoke("get_deck_leech_ids", { deckId: deck.id })));
      setLogVersion((v) => v + 1);
      setToast(archivePrevious ? "Deck progress reset and old stats archived." : "Deck progress reset.");
      setConfirmReset(false);
    } catch (e) { logError("catch", e); setToast("Failed to reset deck.", "error"); }
  };

  // Turning a scope off is blocked when it's the last one selected
  const toggleScope = (which) => {
    if (which === "main") { if (scopeMain && !scopeSupport) return; setScopeMain(v => !v); }
    else { if (scopeSupport && !scopeMain) return; setScopeSupport(v => !v); }
  };

  const filtered = useMemo(() => {
    let result = cards.filter((c) => {
      if (!search.trim()) return true;
      const q = normalizeSearchText(search).toLowerCase();
      const fields = [];
      if (scopeMain) {
        fields.push(
          normalizeSearchText(c.front),
          normalizeSearchText(c.back),
          stripHtml(c.imported_front ?? ""),
          stripHtml(c.imported_back ?? ""),
        );
      }
      if (scopeSupport) {
        fields.push(
          normalizeSearchText(c.support ?? ""),
          stripHtml(c.imported_support ?? ""),
        );
      }
      return fields.some((t) => t.toLowerCase().includes(q));
    });

    if (filter === "paused") result = result.filter(c => c.is_paused);
    else if (filter === "unpaused") result = result.filter(c => !c.is_paused);
    else if (filter === "due") result = deck.plan_id ? result.filter(c => c.is_due) : [];
    else if (filter === "overdue") result = deck.plan_id ? result.filter(c => c.is_overdue === true) : [];
    else if (filter === "cram") result = deck.plan_id ? result.filter(c => c.is_cram) : [];
    else if (filter === "new") result = result.filter(c => c.tier == 0);
    else if (filter === "review") result = result.filter(c => c.tier != 0);
    else if (filter === "leech") result = result.filter(c => leechSet.has(c.id));
    else if (filter === "custom") result = result.filter(c => !c.is_uploaded);
    else if (filter === "uploaded") result = result.filter(c => c.is_uploaded);

    if (dateSince) result = result.filter(c => lastSeenMap[c.id] && lastSeenMap[c.id] >= dateSince);
    if (dateUntil) result = result.filter(c => lastSeenMap[c.id] && lastSeenMap[c.id] <= dateUntil);

    if (sort === "sequence") result = [...result].sort((a, b) => sortDir === "asc" ? a.sequence - b.sequence : b.sequence - a.sequence);
    // Tier only means something once a card has left the new pile, so like retention it drops
    // every still-new card and leaves only the ones that actually sit on a tier
    else if (sort === "tier") {
      result = result.filter(c => c.tier >= 1);
      result = [...result].sort((a, b) => sortDir === "asc" ? a.tier - b.tier : b.tier - a.tier);
    }
    // Retention doubles as a filter, dropping any card with no rate so the list is only ever
    // cards that actually have a retention to compare
    else if (sort === "retention") {
      result = result.filter(c => retentionMap[c.id] != null);
      result = [...result].sort((a, b) => sortDir === "asc"
        ? retentionMap[a.id] - retentionMap[b.id]
        : retentionMap[b.id] - retentionMap[a.id]);
    }
    // otherwise trust the backend ordering, which keeps the merged-deck zipper order
    else if (sortDir === "desc") result = [...result].reverse();

    return result;
  }, [cards, search, scopeMain, scopeSupport, filter, dateSince, dateUntil, lastSeenMap, retentionMap, leechSet, sort, sortDir, deck.plan_id]);

  const SORTS = [
    { key: "id",        label: "Created"   },
    { key: "sequence",  label: "Due"       },
    { key: "retention", label: "Retention" },
    { key: "tier",      label: "Tier"      },
  ];
  const sortLabel = SORTS.find(s => s.key === sort)?.label ?? "Created";
  // The field pill steps through the orders, always landing ascending on a fresh field
  const cycleSort = () => {
    const i = SORTS.findIndex(s => s.key === sort);
    setSort(SORTS[(i + 1) % SORTS.length].key);
    setSortDir("asc");
  };

  // Only rows near the viewport render, with spacer rows holding the scroll height
  useLayoutEffect(() => {
    const el = tableScrollRef.current;
    if (!el) return;
    const measure = () => setViewHeight(el.clientHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [filtered.length > 0]);

  const OVERSCAN = 10;
  const winStart = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const winEnd = Math.min(filtered.length, Math.ceil((scrollTop + (viewHeight || 600)) / ROW_H) + OVERSCAN);
  const spacerStyle = (px) => ({ height: px, padding: 0, border: "none", background: "transparent" });

  const selectedCard = cards.find((c) => c.id === selectedId) ?? null;
  const handleCreated = (card) => { setCards((prev) => [...prev, card]); setSelectedId(card.id); };
  const handleSaved = async (updated) => {
    const old = cards.find(c => c.id === updated.id);
    if (old?.is_paused !== updated.is_paused) {
      const fresh = await loggedInvoke("get_cards", { deckId: deck.id });
      setCards(fresh);
    } else {
      setCards((prev) => prev.map((c) => c.id === updated.id ? updated : c));
    }
  };
  const handleDeleted = async (id) => {
    const fresh = await loggedInvoke("get_cards", { deckId: deck.id });
    setCards(fresh);
    setSelectedId(fresh.length > 0 ? fresh[0].id : null);
  };
  const handleRescheduled = (updated) => {
    setCards((prev) => prev.map((c) => c.id === updated.id ? updated : c));
  };
  // A card reset wipes its grade log, so the last-seen and retention maps reload like a deck reset
  const handleCardReset = async () => {
    const pairs = await loggedInvoke("get_card_last_seen_dates", { deckId: deck.id });
    setLastSeenMap(Object.fromEntries(pairs));
    const rates = await loggedInvoke("get_card_retention_rates", { deckId: deck.id });
    setRetentionMap(Object.fromEntries(rates));
    setLeechSet(new Set(await loggedInvoke("get_deck_leech_ids", { deckId: deck.id })));
  };

  return (
    <div className="dk-cards-root">
      <div className="detail-title-band detail-title-band--deck">
        {returnTo ? (
          <button className="quiet" onClick={onReturnToOrigin}>← Back to {returnTo.label}</button>
        ) : (
          <button className="quiet" onClick={onBack}>← Back</button>
        )}
        <div className="detail-title detail-title--deck">{deck.name}</div>
        <span className="hdr-context">{cards.length.toLocaleString()} card{cards.length !== 1 ? "s" : ""}</span>
        <DeckActions onPauseAll={pauseAll} onUnpauseAll={unpauseAll}
          onAllShowSimilar={() => setAllShowSimilar(true)} onAllHideSimilar={() => setAllShowSimilar(false)}
          onResetRequest={() => setConfirmReset(true)}
          planName={planName}
          onGoToPlan={() => onNavigateToPlan?.({ id: deck.plan_id, name: planName },
            { menu: "decks", label: deck.name, decksContext: { deck } })} />
      </div>

      {confirmReset && (
        <div className="dk-confirm-bar">
          <span style={{ flex: 1 }}>
            Reset all SRS progress on this deck? This cannot be undone.
          </span>
          <button className="danger" onClick={() => resetDeck(true)}>Reset and archive stats</button>
          <button className="danger" onClick={() => resetDeck(false)}>Reset and keep stats</button>
          <button onClick={() => setConfirmReset(false)}>Cancel</button>
        </div>
      )}

      <div className="dk-cards-body">
        <div className="dk-table-pane" ref={tablePaneRef}>
          <div className="dk-table-search">
            <div className="dk-search-row">
              <input type="text" className="dk-search-input" placeholder="Search cards..." value={search} onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Escape") setSearch(""); }} />
              <div className="dk-search-scope">
                <button className={`dk-scope-btn${scopeMain ? " active" : ""}`}
                  onClick={() => toggleScope("main")} title="Search the front and back of cards">Front / Back</button>
                <button className={`dk-scope-btn${scopeSupport ? " active" : ""}`}
                  onClick={() => toggleScope("support")} title="Search the support field of cards">Support</button>
              </div>
            </div>
            <div className="dk-sort-filter-row">
              <button className={`dk-filter-toggle${filtersOpen || filter !== "all" ? " active" : ""}`}
                onClick={() => setFiltersOpen(o => !o)} title="Filters">{filtersOpen ? "▾" : "▸"}</button>
              <div className="dk-sort-cycle">
                <button className="dk-sort-field" onClick={cycleSort} title="Order cards by">{sortLabel}</button>
                <button className="dk-sort-dir" onClick={() => setSortDir(d => d === "asc" ? "desc" : "asc")} title="Flip direction">{sortDir === "asc" ? "↑" : "↓"}</button>
              </div>
              {today && (
                <div className="dk-date-filter">
                  <span>Last seen:</span>
                  <input type="date" value={dateSince} onChange={e => setDateSince(e.target.value)} />
                  <span>-</span>
                  <input type="date" value={dateUntil} onChange={e => setDateUntil(e.target.value)} />
                  {(dateSince || dateUntil) && <button className="dk-date-clear" title="Clear" onClick={() => { setDateSince(""); setDateUntil(""); }}>×</button>}
                </div>
              )}
            </div>
            {filtersOpen && (
            <div className="dk-filter-bar">
                {[
                  { key: "all",     label: "All"      },
                  { key: "due",     label: "Due" },
                  { key: "overdue", label: "Overdue"   },
                  { key: "cram",    label: "Cram"      },
                  { key: "new",     label: "New"       },
                  { key: "review",  label: "Review"    },
                ].map(f => (
                  <button key={f.key}
                    className={`dk-filter-btn${filter === f.key ? " active" : ""}`}
                    onClick={() => setFilter(f.key)}>
                    {f.label}
                  </button>
                ))}
                <span />
                {[
                  { key: "leech",    label: "Leech"    },
                  { key: "paused",   label: "Paused"   },
                  { key: "unpaused", label: "Unpaused" },
                  { key: "custom",   label: "Custom"   },
                  { key: "uploaded", label: "Imported" },
                ].map(f => (
                  <button key={f.key}
                    className={`dk-filter-btn${filter === f.key ? " active" : ""}`}
                    onClick={() => setFilter(f.key)}>
                    {f.label}
                  </button>
                ))}
            </div>
            )}
          </div>

          {filtered.length === 0 ? (
            <div className="dk-table-scroll">
              <div className="dk-table-empty">
                {(filter === "due" || filter === "overdue" || filter === "cram") && !deck.plan_id
                  ? "This deck isn't linked to a plan."
                  : sort === "retention"
                    ? "No cards have been reviewed enough to have a review retention."
                    : sort === "tier"
                      ? "No cards have been reviewed enough to have a tier."
                      : search || filter !== "all" || dateSince || dateUntil
                        ? "No cards match your filters."
                        : "No cards yet, create some below!"}
              </div>
            </div>
          ) : (
            <>
              {/* Header outside the scroll area so the scrollbar starts below it, and both
                  tables share fixed column widths to stay aligned */}
              <div className="dk-table-head">
                <table className="dk-card-table">
                  <colgroup><col /><col /><col className="dk-col-due" /><col className="dk-col-paused" /></colgroup>
                  <thead>
                    <tr><th>Front</th><th>Back</th><th>Due</th><th>Paused</th></tr>
                  </thead>
                </table>
              </div>
              <div className="dk-table-scroll" ref={tableScrollRef} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
                <table className="dk-card-table">
                  <colgroup><col /><col /><col className="dk-col-due" /><col className="dk-col-paused" /></colgroup>
                  <tbody>
                    <tr aria-hidden="true"><td colSpan={4} style={spacerStyle(winStart * ROW_H)} /></tr>
                    {filtered.slice(winStart, winEnd).map((card, i) => {
                    const index = winStart + i;
                    const front = [stripHtml(card.imported_front ?? ""), card.front].filter(Boolean).join(" · ");
                    const back = [stripHtml(card.imported_back ?? ""), card.back].filter(Boolean).join(" · ");
                    return (
                      <tr key={card.id}
                        className={[
                          index === 0 ? "dk-first" : "",
                          index % 2 === 1 ? "dk-even" : "",
                          card.id === selectedId ? "selected" : "",
                          card.is_due && deck.plan_id
                            ? (card.tier === 0 ? "is-new-due" : "is-review-due")
                            : "",
                        ].filter(Boolean).join(" ")}
                        onClick={() => setSelectedId(card.id)}>
                        <td><div className="dk-cell-clamp">{front}</div></td>
                        <td><div className="dk-cell-clamp">{back}</div></td>
                        <td>
                          <div className="dk-due-cell">
                            {(card.sequence < PRIORITY_CEIL || (card.is_cram && deck.plan_id)) && (
                              <span className="dk-due-marks dk-due-marks--ghost" aria-hidden="true">
                                {card.sequence < PRIORITY_CEIL && <span className="dk-priority-star">★</span>}
                                {card.is_cram && deck.plan_id && <span className="dk-cram-mark">↻</span>}
                              </span>
                            )}
                            <span>
                              {card.sequence > 0
                                ? `${card.sequence}d`
                                : card.is_due && deck.plan_id
                                  ? <span className={card.is_overdue === true ? "dk-overdue" : undefined}
                                      title={card.is_overdue === true ? "Carried over from an earlier day" : undefined}>Today</span>
                                  : "ASAP"}
                            </span>
                            {(card.sequence < PRIORITY_CEIL || (card.is_cram && deck.plan_id)) && (
                              <span className="dk-due-marks">
                                {card.sequence < PRIORITY_CEIL && <span className="dk-priority-star" title="Prioritized">★</span>}
                                {card.is_cram && deck.plan_id && <span className="dk-cram-mark" title="Cram">↻</span>}
                              </span>
                            )}
                          </div>
                        </td>
                        <td>{card.is_paused ? "Yes" : "—"}</td>
                      </tr>
                    );
                    })}
                    <tr aria-hidden="true"><td colSpan={4} style={spacerStyle((filtered.length - winEnd) * ROW_H)} /></tr>
                  </tbody>
                </table>
              </div>
            </>
          )}

          <div className={`dk-creator-toggle-row${creatorOpen ? " open" : ""}`} ref={toggleRowRef} onMouseDown={startCreatorDrag} onClick={toggleCreator}>
            <span style={{ fontSize: 13, fontWeight: 700 }}>Create a card</span>
            <span className="t-caret">{creatorOpen ? "▾" : "▸"}</span>
          </div>
          {creatorOpen && (
            <div className="dk-new-card-dark" style={creatorHeight != null ? { height: creatorHeight, maxHeight: "none" } : undefined}>
              <NewCardForm setToast={setToast} groupId={deck.id} onCreated={handleCreated} />
            </div>
          )}
        </div>

        <CardEditor
          setToast={setToast}
          card={selectedCard}
          onSaved={handleSaved}
          onDeleted={handleDeleted}
          onRescheduled={handleRescheduled}
          onCardReset={handleCardReset}
          inPlan={!!deck.plan_id}
          logVersion={logVersion}
        />
      </div>
    </div>
  );
}

// Root

export default function Decks({ setToast, initialDeck, onClearInitial, onNavigateToPlan, returnTo, onReturnToOrigin, homeSignal }) {
  const [view, setView] = useState(initialDeck ? VIEW_CARDS : VIEW_DECKS);
  const [activeDeck, setActiveDeck] = useState(initialDeck ?? null);

  useEffect(() => {
    if (initialDeck) onClearInitial?.();
  }, []);

  const openDeck = (deck) => { setActiveDeck(deck); setView(VIEW_CARDS); };
  const goBack = () => { setActiveDeck(null); setView(VIEW_DECKS); };

  // Re-clicking the Decks tab comes back here, compared against the count this mount
  // started on since the effect runs on mount too
  const signalAtMount = useRef(homeSignal);
  useEffect(() => {
    if (homeSignal !== signalAtMount.current) goBack();
  }, [homeSignal]);

  return (
    <div className="dk-root">
      {view === VIEW_DECKS && <DeckList setToast={setToast} onOpenDeck={openDeck} />}
      {view === VIEW_CARDS && activeDeck && (
        <CardView
          setToast={setToast}
          deck={activeDeck}
          onBack={goBack}
          returnTo={returnTo}
          onReturnToOrigin={onReturnToOrigin}
          onNavigateToPlan={onNavigateToPlan}
        />
      )}
    </div>
  );
}
