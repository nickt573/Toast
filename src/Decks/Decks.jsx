import { Fragment, useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { loggedInvoke, logError } from "../logger";
import { once } from "../once";
import { registerSaver } from "../openEdits";
import { NAME_MAX, cleanName } from "../limits";
import { fmtDate } from "../daySettings";
import { pickFile, pickFiles } from "../pickFile";
import { CardFace, AudioPlayer, normalizeSearchText, stripMediaTags, fieldBreaks, cardText } from "./CardFace";
import { useAudioRecorder, fmtRecTime } from "../audioRecorder";
import { useCardLayout, splitPart } from "./cardLayout";
import CardLayoutPopup from "./CardLayoutPopup";
import { askUser } from "../askUser";

// The backend refuses a card past a deck's limit with this text
const isDeckFull = (e) => String(e).includes("deck is full");
// The backend words what is wrong with an import file, anything else is a raw system error
const fileProblem = (e) => /^(This file|No list of cards|Every card would)/.test(String(e)) ? String(e) : null;
const BAD_FILE = "Couldn't read that file. It may be damaged or in a format Toast doesn't support.";
const DECK_FULL = `A deck can hold at most ${(9999).toLocaleString()} cards.`;

const IMAGE_EXTS = ["png", "jpg", "jpeg", "gif", "webp"];
const AUDIO_EXTS = ["mp3", "wav", "ogg", "m4a"];

const saveCardRecording = (wav) => IS_MOBILE ? saveMediaBytes(wav, "audio") : loggedInvoke("save_media_bytes", wav, { headers: { kind: "audio" } });

// Phones label a side once, so a side whose layout starts with its media gets the name above it
function PhoneSideLabel({ side, kind, prev }) {
  if (!IS_MOBILE || kind === "text" || prev?.side === side) return null;
  return <div className="m-side-label">{{ front: "Front", back: "Back", support: "Support" }[side]}</div>;
}

const SUPPORT_TIP = "Support fields are shown after flipping a card but stay out of similar-card matching. Map example sentences, mnemonics, or notes here to keep the similar cards panel clean. Flipped copies keep the same support.";

// A recording belongs to the card it started on, so switching cards or leaving stops it and files it there
function RecordButtons({ owner, onRecorded, onError, registry, side }) {
  const ownerRef = useRef(owner);
  const onRecordedRef = useRef(onRecorded);
  onRecordedRef.current = onRecorded;
  const rec = useAudioRecorder({ save: saveCardRecording, onAudioChange: (path) => onRecordedRef.current(path, ownerRef.current), onError });
  const recRef = useRef(rec);
  recRef.current = rec;
  useEffect(() => () => {
    if (!recRef.current.isRecording()) return;
    const start = ownerRef.current;
    recRef.current.finish().then((path) => { if (path) onRecordedRef.current(path, start); });
  }, [owner]);
  // The card creator stops every running recording on Create so it lands on the new card
  useEffect(() => {
    if (!registry) return;
    const entry = { side, finish: () => recRef.current.finish() };
    registry.add(entry);
    return () => { registry.delete(entry); };
  }, [registry, side]);
  const start = () => { ownerRef.current = owner; rec.startRecording(); };
  if (!rec.recording) return <button className="dk-rec-btn" onClick={start}><Glyph c="●" /> Record</button>;
  return (
    <>
      {rec.paused
        ? <button className="dk-rec-btn resume" onClick={rec.resumeRecording}><Glyph c="▶" /> Resume</button>
        : <button className="dk-rec-btn pause" onClick={rec.pauseRecording}><Glyph c="⏸" /> Pause</button>}
      <button className="dk-rec-btn" onClick={rec.stopRecording}><Glyph c="■" /> Stop</button>
      <span className="t-rec-time">{fmtRecTime(rec.elapsed)}</span>
    </>
  );
}

const deckAsk = (cards = 0) => <>The deck{cards > 0 && <> and its <Count n={cards} one="card" /></>} will be deleted. Its past stats are kept. Delete?</>;
// A card is named by its front, or its back when the front has no text
const askName = (card) => (cardText(card, "front") || cardText(card, "back")).slice(0, 80) || "Card";

// One side's images or audio, each deleted on its own. onChange takes an updater, since a
// recording lands after the form may have moved on
function MediaList({ media, side, kind, onChange, owner = null, onRecorded = null, onError, registry = null, keepLast = false }) {
  const items = media.map((m, i) => ({ m, i })).filter(({ m }) => m.side === side && m.kind === kind);
  const add = (paths) => { if (paths.length) onChange((prev) => [...prev, ...paths.map((path) => ({ side, kind, path }))]); };
  const remove = (i) => onChange((prev) => prev.filter((_, j) => j !== i));
  // Only this side and kind move, refilling the slots they already held in the full list
  const reorder = (next) => onChange((prev) => {
    const out = [...prev];
    items.forEach(({ i }, k) => { out[i] = prev[next[k].i]; });
    return out;
  });
  return (
    <div className="dk-media">
      {items.length > 0 && (
        <DragList items={items} onReorder={reorder} gap={8} className="dk-media-list"
          renderRow={({ m, i }, j, drag) => (
            <div key={`${i}-${m.path}`} className={`dk-media-item${drag.dragging ? " is-dragging" : ""}`} style={drag.style}>
              <span className="dk-anki-grip dk-media-grip" title="Drag to reorder" onPointerDown={drag.onGrip} aria-hidden="true">⠿</span>
              {kind === "image"
                ? <img className="dk-media-thumb" src={mediaSrc(m.path)} alt="" draggable={false} />
                : <AudioPlayer path={m.path} buttonClassName="audio-btn sm" style={{ justifyContent: "flex-start" }} />}
              <ConfirmDelete name={kind === "image" ? "Image" : "Audio"} ask={`The ${kind === "image" ? "image" : "audio"} will be deleted from this card. Delete?`} onConfirm={() => remove(i)} disabled={keepLast}
                title={keepLast ? `${NEEDS_A_SIDE} Add text or other media before deleting this.` : undefined} />
            </div>
          )} />
      )}
      <div className="dk-media-actions">
        <button onClick={async () => {
          // Picking can outlast the card on screen, so the files go to the card that asked
          const from = owner;
          const paths = IS_MOBILE ? await pickMediaMany(kind) : await pickFiles(kind === "image" ? IMAGE_EXTS : AUDIO_EXTS);
          if (!onRecorded) { add(paths); return; }
          for (const path of paths) await onRecorded(path, from, side, kind);
        }}>
          {kind === "image" ? "+ Add Image" : "+ Add Audio"}
        </button>
        {kind === "audio" && <RecordButtons owner={owner} onError={onError} registry={registry} side={side}
          onRecorded={(path, from) => onRecorded ? onRecorded(path, from, side) : add([path])} />}
      </div>
    </div>
  );
}

const sameMedia = (a, b) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

// A side is filled by any text or media, imported HTML counting only its visible text
const hasText = (v, html) => (html ? (v ?? "").replace(/<[^>]*>/g, "").replace(/&nbsp;/gi, " ") : (v ?? "")).trim() !== "";
const sideFilled = (form, side, extra = []) =>
  hasText(form[side], form.is_uploaded) || [...form.media, ...extra].some((m) => m.side === side);
const hasSide = (form, extra) => sideFilled(form, "front", extra) || sideFilled(form, "back", extra);
const NEEDS_A_SIDE = "A card needs text or media on its front or back.";

function AnkiFieldEditor({ value, onChange, rows }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    if (ref.current && ref.current.innerHTML !== value) ref.current.innerHTML = value;
  }, [value]);
  const onKeyDown = (e) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    document.execCommand("insertLineBreak");
  };
  const onPaste = (e) => {
    e.preventDefault();
    document.execCommand("insertText", false, e.clipboardData.getData("text/plain").replace(/\r/g, ""));
  };
  return (
    <div ref={ref} className="dk-anki-editor" contentEditable="plaintext-only" suppressContentEditableWarning
      style={{ minHeight: `${rows * 1.5 + 0.75}em` }}
      onInput={(e) => onChange(e.currentTarget.innerHTML)} onKeyDown={onKeyDown} onPaste={onPaste} />
  );
}

// A paused card's countdown is frozen, so its due shows in parentheses
const pausedDue = (card, due) => (card.is_paused ? `(${due})` : due);

function toForm(card) {
  const text = (v) => card.is_uploaded ? fieldBreaks(stripMediaTags(v)) : (v ?? "");
  return {
    ...card,
    front: text(card.front),
    back: text(card.back),
    support: text(card.support),
    media: card.media ?? [],
  };
}
import { useRevealNew, Tip, ConfirmDelete, AskPopup, Count, countOf, SelectMenu, ActionMenu, FloatingMenu, useFloatingMenu, EmptyState, LoadFailed, AddGlyph, startHeightDrag, CardMenu, sheetOnMobile, RenameSheet, WaitOverlay, whileWaiting } from "../UIUtils";
import { NavBack, NavActions, NAV_ICONS } from "../NavSlots";
import { mediaSrc } from "../mediaPaths";
import { IS_MOBILE } from "../platform";
import Glyph from "../mobile/Glyph";
import Caret from "../Caret";
import CardFoot from "../mobile/CardFoot";
import { cutText } from "../mobile/cutText";
import { hint } from "../mobile/hints";
import { useMobileBack } from "../mobile/backStack";
import { pickMediaMany, saveMediaBytes } from "../mobile/media";
import "./Decks.css";

// A card's state, then its numbers in one line under it
function CardLog({ form, cardLog }) {
  const parts = [];
  if (form.tier > 0) {
    const reviews = cardLog.filter(e => e.old_tier != 0);
    const retention = reviews.length > 0 ? Math.round((reviews.filter(e => e.grade >= 2).length / reviews.length) * 100) : null;
    if (retention != null) parts.push(<><b>{retention}%</b> Retention</>);
    parts.push(<><b>{reviews.length}</b> {reviews.length === 1 ? "Review" : "Reviews"}</>);
  }
  parts.push(<>Tier <b>{form.tier}</b></>);
  parts.push(form.last_seen ? <>Seen <b>{fmtDate(form.last_seen)}</b></> : <>Not seen yet</>);
  const base = IS_MOBILE ? "m-card-log" : "dk-card-log";
  return (
    <div className={`${base} ${base}--${form.tier === 0 ? "new" : "review"}`}>
      <b>{form.tier === 0 ? "New" : "Review"}</b>
      {parts.map((p, i) => <span key={i}>{p}{i < parts.length - 1 && ","}</span>)}
    </div>
  );
}

// A floating thumb over the card table, since a native track would take layout width
function ScrollThumb({ target }) {
  const [box, setBox] = useState(null);
  const [active, setActive] = useState(false);
  const idleRef = useRef(null);

  useLayoutEffect(() => {
    const el = target.current;
    if (!el) return;
    const measure = () => {
      const { scrollTop, scrollHeight, clientHeight } = el;
      if (scrollHeight <= clientHeight + 1) { setBox(null); return; }
      const height = Math.max(28, (clientHeight * clientHeight) / scrollHeight);
      const top = (scrollTop / (scrollHeight - clientHeight)) * (clientHeight - height);
      setBox({ height, top });
    };
    const onScroll = () => {
      measure();
      setActive(true);
      clearTimeout(idleRef.current);
      idleRef.current = setTimeout(() => setActive(false), 900);
    };
    measure();
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => { el.removeEventListener("scroll", onScroll); ro.disconnect(); clearTimeout(idleRef.current); };
  }, [target]);

  const startDrag = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = target.current;
    const thumb = e.currentTarget;
    thumb.setPointerCapture(e.pointerId);
    const y0 = e.clientY;
    const top0 = el.scrollTop;
    const ratio = (el.scrollHeight - el.clientHeight) / (el.clientHeight - thumb.offsetHeight);
    const move = (ev) => { el.scrollTop = top0 + (ev.clientY - y0) * ratio; };
    const up = () => {
      thumb.removeEventListener("pointermove", move);
      thumb.removeEventListener("pointerup", up);
      thumb.removeEventListener("pointercancel", up);
    };
    thumb.addEventListener("pointermove", move);
    thumb.addEventListener("pointerup", up);
    thumb.addEventListener("pointercancel", up);
  };

  if (!box) return null;
  return (
    <div className={`dk-scroll-thumb${active ? " is-active" : ""}`} onPointerDown={startDrag}
      style={{ height: box.height, transform: `translateY(${box.top}px)` }} />
  );
}

const VIEW_DECKS = "decks";
const VIEW_CARDS = "cards";

function emptyNewCard(groupId) {
  return { group_id: groupId, front: "", back: "", show_similar: true, is_uploaded: false, support: "", media: [] };
}

// Card id to its retention rate and review count, from the backend's per-card rows
const toReviewMap = (rows) => Object.fromEntries(rows.map(([id, rate, count]) => [id, { rate, count }]));

// Matches the backend's ORDER BY name COLLATE NOCASE
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

// Mirrors PRIORITY_CEIL in the backend, sequences below this are prioritized
const PRIORITY_CEIL = -50000;

// Describes what the field contains rather than its type name, since it holds files
const mediaNote = (media) => `contains ${media.join(" and ")} content`;

const ANKI_ROW_GAP = 5;

// Rows drag up and down by their grip, the others sliding out of the way
function DragList({ items, onReorder, renderRow, gap = ANKI_ROW_GAP, className = "dk-anki-field-scroll" }) {
  const listRef = useRef(null);
  const [drag, setDrag] = useState(null);

  const start = (e, from) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const grip = e.currentTarget;
    grip.setPointerCapture(e.pointerId);
    const rects = [...listRef.current.children].map((c) => c.getBoundingClientRect());
    const shift = rects[from].height + gap;
    const y0 = e.clientY;
    let to = from;
    const minDy = rects[0].top - rects[from].top;
    const maxDy = rects[rects.length - 1].bottom - rects[from].bottom;
    const move = (ev) => {
      const dy = Math.max(minDy, Math.min(maxDy, ev.clientY - y0));
      // The leading edge decides, so a row taller than its neighbour can still reach either end
      const top = rects[from].top + dy;
      const bottom = rects[from].bottom + dy;
      const mid = (r) => r.top + r.height / 2;
      to = from
        - rects.filter((r, j) => j < from && top < mid(r)).length
        + rects.filter((r, j) => j > from && bottom > mid(r)).length;
      setDrag({ from, to, dy, shift });
    };
    const up = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
      setDrag(null);
      if (to !== from) {
        const next = [...items];
        next.splice(to, 0, next.splice(from, 1)[0]);
        onReorder(next);
      }
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
    setDrag({ from, to, dy: 0, shift });
  };

  const offset = (j) => {
    if (!drag) return 0;
    if (j === drag.from) return drag.dy;
    if (drag.from < drag.to && j > drag.from && j <= drag.to) return -drag.shift;
    if (drag.from > drag.to && j >= drag.to && j < drag.from) return drag.shift;
    return 0;
  };

  return (
    <div className={className} ref={listRef}>
      {items.map((f, j) => renderRow(f, j, {
        dragging: drag?.from === j,
        onGrip: (e) => start(e, j),
        style: {
          transform: `translateY(${offset(j)}px)`,
          transition: drag && drag.from !== j ? "transform 150ms ease" : "none",
        },
      }))}
    </div>
  );
}

// Anki field-mapping row, where field names are unreliable so real sample values are what
// you map against
function AnkiFieldRow({ field, index, totalNotes, front, back, support, onToggle, drag }) {
  const samples = field.samples;
  const [example, setExample] = useState(0);
  const at = samples.length ? example % samples.length : 0;
  const sample = samples[at];
  const step = (delta) => setExample((at + delta + samples.length) % samples.length);
  const empty = field.note_count === 0;
  const emptyTip = "This field is empty on every card";

  return (
    <div className={`dk-anki-row${index % 2 === 1 ? " dk-anki-row--alt" : ""}${drag.dragging ? " is-dragging" : ""}`} style={drag.style}>
      <span className="dk-anki-grip" title="Drag to reorder" onPointerDown={drag.onGrip} aria-hidden="true">⠿</span>
      <div className="dk-anki-field-info">
        <div className="dk-anki-field-name">
          {field.name}
          <span className="dk-anki-field-count">
            {field.note_count === 0
              ? "empty on every card"
              : `on ${field.note_count.toLocaleString()} of ${totalNotes.toLocaleString()} ${totalNotes === 1 ? "card" : "cards"}`}
          </span>
        </div>
        {sample && (
          <div className="dk-anki-sample">
            <span className="dk-anki-sample-label">preview:</span>
            {samples.length > 1 && (
              <span className="dk-anki-pager">
                <button type="button" className="dk-anki-arrow" onClick={() => step(-1)} title="Previous example">‹</button>
                <span className="dk-anki-sample-pos">{at + 1} / {samples.length}</span>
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
      {/* An empty field has nothing to map, so it can be unchecked but never checked */}
      <label className="dk-anki-check">
        <input type="checkbox" checked={front} disabled={empty && !front} title={empty && !front ? emptyTip : undefined} onChange={() => onToggle("front")} />
      </label>
      <label className="dk-anki-check">
        <input type="checkbox" checked={back} disabled={empty && !back} title={empty && !back ? emptyTip : undefined} onChange={() => onToggle("back")} />
      </label>
      <label className="dk-anki-check dk-anki-check--support">
        <input type="checkbox" checked={support} disabled={empty && !support} title={empty && !support ? emptyTip : undefined} onChange={() => onToggle("support")} />
      </label>
    </div>
  );
}

// Deck List

function DeckList({ setToast, onOpenDeck }) {
  const [decks, setDecks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [plans, setPlans] = useState([]);
  const planNames = useMemo(() => Object.fromEntries(plans.map((p) => [p.id, p.name])), [plans]);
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
  const [mergeAppend, setMergeAppend] = useState(false);
  const [duplicatingId, setDuplicatingId] = useState(null);
  const [ankiName, setAnkiName] = useState("");
  useMobileBack(merging, () => setMerging(false));
  useMobileBack(editingId !== null, () => setEditingId(null));
  useMobileBack(duplicatingId !== null, () => setDuplicatingId(null));
  const [creating, setCreating] = useState(false);

  const loadSrsSummaries = () =>
    loggedInvoke("get_deck_srs_summaries")
      .then(rows => setSrsSummaries(Object.fromEntries(
        rows.map(([id, newTotal, reviewTotal]) => [id, { newTotal, reviewTotal }])
      )))
      .catch(e => logError("catch", e));

  useEffect(() => {
    loggedInvoke("get_decks").then((d) => { setDecks(d); setFailed(false); }).catch(e => { logError("catch", e); setFailed(true); }).finally(() => setLoading(false));
    loggedInvoke("get_plans").then(setPlans).catch(e => logError("catch", e));
    loggedInvoke("get_deck_card_counts")
      .then(rows => setCardCounts(Object.fromEntries(rows)))
      .catch(e => logError("catch", e));
    loadSrsSummaries();
  }, []);

  const reveal = useRevealNew();
  const createDeck = () => once(async () => {
    const name = cleanName(newName);
    if (!name) { setToast("Enter a valid name.", "warn"); return; }
    try {
      const deck = await loggedInvoke("create_deck", { name });
      reveal(deck.id);
      setDecks((prev) => [...prev, deck].sort(byName));
      setToast(`${deck.name} created.`);
      setNewName("");
      setCreating(false);
    } catch (e) { logError("catch", e); setToast("Couldn't create that deck.", "error"); }
  });

  const pickImportFile = async () => {
    const path = await pickFile(["apkg", "csv", "json", "tsv", "txt"]);
    if (!path) return;
    const isAnki = path.toLowerCase().endsWith(".apkg");
    try {
      const { fields, total_notes, deck_name, has_header = false, can_toggle_header = false } = isAnki
        ? await loggedInvoke("peek_anki_fields", { path })
        : await loggedInvoke("peek_text_fields", { path, hasHeader: null });
      setAnkiName(deck_name);
      setMerging(false);
      setCreating(false);
      setAnkiPending({ path, isAnki, fields, columns: fields.map((f) => f.name), noteCount: total_notes, hasHeader: has_header, canToggleHeader: can_toggle_header });
      // Nothing starts ticked, so every side is the user's own pick
      setAnkiFrontFields([]);
      setAnkiBackFields([]);
      setAnkiSupportFields([]);
      setAnkiCreateFlipped(false);
      setAnkiShowSimilar(false);
    } catch (e) {
      logError("catch", e);
      if (String(e).includes("newer format")) askUser({ title: "Newer Anki Format", ok: true, text: <>Toast can't read this file yet. In Anki, export the deck again with <b>Support older Anki versions</b> ticked, then import that file.</> });
      else setToast(fileProblem(e) ?? BAD_FILE, "error");
    }
  };

  // Renaming the columns keeps every pick and the dragged order on its own column
  const toggleHeader = async (hasHeader) => {
    const { path, columns, fields: shown } = ankiPending;
    try {
      const { fields, total_notes } = await loggedInvoke("peek_text_fields", { path, hasHeader });
      const renamed = (name) => fields[columns.indexOf(name)]?.name;
      setAnkiPending((p) => p?.path !== path ? p : {
        ...p, hasHeader, noteCount: total_notes, columns: fields.map((f) => f.name),
        fields: shown.map((f) => fields[columns.indexOf(f.name)]).filter(Boolean),
      });
      for (const set of [setAnkiFrontFields, setAnkiBackFields, setAnkiSupportFields]) set((prev) => prev.map(renamed).filter(Boolean));
    } catch (e) { logError("catch", e); setToast(fileProblem(e) ?? BAD_FILE, "error"); }
  };

  const [waiting, setWaiting] = useState(null);
  const confirmAnkiImport = () => once(async () => {
    if (!ankiPending) return;
    const deckName = cleanName(ankiName);
    if (!deckName) { setToast("Enter a valid name.", "warn"); return; }
    if (ankiFrontFields.length === 0) { setToast("Select at least one front field.", "warn"); return; }
    if (ankiBackFields.length === 0) { setToast("Select at least one back field.", "warn"); return; }
    // Fields land on the card in the order dragged here, not the order they were ticked
    const inListOrder = (picked) => ankiPending.fields.map((f) => f.name).filter((n) => picked.includes(n));
    const { isAnki, hasHeader } = ankiPending;
    try {
      const result = await whileWaiting(setWaiting, "import", () => loggedInvoke(isAnki ? "import_anki_deck" : "import_text_deck", {
        path: ankiPending.path,
        ...(isAnki ? {} : { hasHeader }),
        deckName,
        frontFields: inListOrder(ankiFrontFields),
        backFields: inListOrder(ankiBackFields),
        supportFields: inListOrder(ankiSupportFields),
        createFlipped: ankiCreateFlipped,
        showSimilar: ankiShowSimilar,
      }));
      const [updatedDecks, counts] = await Promise.all([
        loggedInvoke("get_decks"),
        loggedInvoke("get_deck_card_counts"),
        loadSrsSummaries(),
      ]);
      reveal(result.deck_id);
      setDecks(updatedDecks);
      setCardCounts(Object.fromEntries(counts));
      // This deck did not bundle every file it points to, so say so instead of leaving gaps
      const gaps = [];
      if (result.missing_audio) gaps.push(`${result.missing_audio.toLocaleString()} audio`);
      if (result.missing_images) gaps.push(`${result.missing_images.toLocaleString()} image`);
      if (gaps.length) {
        setToast(`Imported ${result.card_count.toLocaleString()} ${result.card_count === 1 ? "card" : "cards"}. ${gaps.join(" and ")} files were missing from the deck.`, "warn");
      } else if (result.skipped) {
        setToast(`Imported ${result.card_count.toLocaleString()} ${result.card_count === 1 ? "card" : "cards"}. ${result.skipped.toLocaleString()} ${result.skipped === 1 ? "row was" : "rows were"} skipped without a front or a back.`, "warn");
      } else {
        setToast(`Imported ${result.card_count.toLocaleString()} ${result.card_count === 1 ? "card" : "cards"}.`);
      }
      setAnkiPending(null);
    } catch (e) {
      logError("catch", e);
      setToast(isDeckFull(e) ? `Couldn't import that deck. ${DECK_FULL}` : `Couldn't import that deck.${fileProblem(e) ? ` ${fileProblem(e)}` : ""}`, "error");
      // A file mapped the wrong way can be mapped again
      if (isAnki) setAnkiPending(null);
    }
  });

  const startEdit = (deck, e) => { e.stopPropagation(); setEditingId(deck.id); setEditingName(deck.name); };

  const confirmEdit = (id) => once(async () => {
    const name = cleanName(editingName);
    if (!name) { setEditingId(null); setToast("Enter a valid name.", "warn"); return; }
    try {
      await loggedInvoke("update_deck", { deck: { id, name, group_type: "deck" } });
      setDecks((d) => d.map((dk) => dk.id === id ? { ...dk, name } : dk).sort(byName));
      setToast(`${editingName} updated.`);
    } catch (e) { logError("catch", e); setToast(`Couldn't update ${editingName}.`, "error"); }
    setEditingId(null);
  });

  const deleteDeck = (id) => once(async () => {
    const target = decks.find((d) => d.id === id);
    try {
      await loggedInvoke("delete_deck", { id });
      setDecks((d) => d.filter((dk) => dk.id !== id));
      setMergeDeckA((picked) => picked === id ? null : picked);
      setMergeDeckB((picked) => picked === id ? null : picked);
      setToast(`${target?.name ?? "Deck"} deleted.`);
    } catch (e) { logError("catch", e); setToast(`Couldn't delete ${target?.name ?? "that deck"}.`, "error"); }
  });

  // The name with a copy suffix, bumping a counter until it is free
  const uniqueCopyName = (base) => {
    const existing = new Set(decks.map((d) => d.name));
    let name = `${base} (copy)`;
    let n = 2;
    while (existing.has(name)) { name = `${base} (copy ${n})`; n++; }
    return name;
  };

  const duplicateDeck = (deck, reset) => once(async () => {
    setDuplicatingId(null);
    try {
      const copy = await loggedInvoke("duplicate_deck", { deckId: deck.id, newName: uniqueCopyName(deck.name), reset });
      const [updatedDecks, counts] = await Promise.all([
        loggedInvoke("get_decks"),
        loggedInvoke("get_deck_card_counts"),
        loadSrsSummaries(),
      ]);
      setDecks(updatedDecks);
      reveal(copy.id);
      setCardCounts(Object.fromEntries(counts));
      setToast(`${copy.name} created.`);
    } catch (e) { logError("catch", e); setToast("Couldn't copy that deck.", "error"); }
  });

  const startMerge = () => {
    setAnkiPending(null);
    setCreating(false);
    setMerging(true);
    setMergeDeckA(decks.length > 0 ? decks[0].id : null);
    setMergeDeckB(decks.length > 1 ? decks[1].id : null);
    setMergeName("");
    setMergeAppend(false);
  };

  const confirmMerge = () => once(async () => {
    if (!mergeDeckA || !mergeDeckB) { setToast("Select two decks.", "warn"); return; }
    if (mergeDeckA === mergeDeckB) { setToast("Select two different decks.", "warn"); return; }
    if (!cleanName(mergeName)) { setToast("Enter a name for the merged deck.", "warn"); return; }
    try {
      const newDeck = await loggedInvoke("merge_decks", {
        deckAId: mergeDeckA,
        deckBId: mergeDeckB,
        newName: mergeName.trim(),
        append: mergeAppend,
      });
      const [updatedDecks, counts] = await Promise.all([
        loggedInvoke("get_decks"),
        loggedInvoke("get_deck_card_counts"),
        loadSrsSummaries(),
      ]);
      setDecks(updatedDecks);
      reveal(newDeck.id);
      setCardCounts(Object.fromEntries(counts));
      setToast(`Decks merged into ${newDeck.name}.`);
      setMerging(false);
    } catch (e) { logError("catch", e); setToast(isDeckFull(e) ? `Those decks are too big to merge. ${DECK_FULL}` : "Couldn't merge those decks.", "error"); }
  });


  const totalCards = decks.reduce((s, d) => s + (cardCounts[d.id] ?? 0), 0);
  return (
    <>
      <NavActions
        stats={decks.length > 0 ? [
          `${decks.length} ${decks.length === 1 ? "deck" : "decks"}`,
          `${totalCards.toLocaleString()} ${totalCards === 1 ? "card" : "cards"}`,
        ] : null}
        buttons={[
          !IS_MOBILE && { label: "Import Deck", icon: NAV_ICONS.import, onClick: pickImportFile },
          { label: "Merge Decks", icon: NAV_ICONS.merge, onClick: startMerge, disabled: decks.length < 2 },
        ]}
        create={{ form: { open: creating, onToggle: () => { setCreating((c) => !c); setMerging(false); setAnkiPending(null); }, title: "New Deck", placeholder: "New deck name...", value: newName, onChange: setNewName, onCreate: createDeck } }} />

      {waiting && <WaitOverlay what={waiting} />}
      {merging && sheetOnMobile(
        <div className="dk-merge-panel">
          <div style={{ fontSize: 13, fontWeight: 500, color: "var(--t-text)" }}>Merge Decks</div>
          <div className="dk-merge-row">
            <SelectMenu value={mergeDeckA} onChange={(v) => setMergeDeckA(v)}
              placeholder="Select a deck"
              options={decks.filter(d => d.id !== mergeDeckB).map(d => ({ value: d.id, label: d.name }))} />
            <button type="button" className="primary t-merge-swap" title="Swap the two decks" aria-label="Swap the two decks"
              onClick={() => { setMergeDeckA(mergeDeckB); setMergeDeckB(mergeDeckA); }}>{IS_MOBILE ? "⇅" : "⇄"}</button>
            <SelectMenu value={mergeDeckB} onChange={(v) => setMergeDeckB(v)}
              placeholder="Select a deck"
              options={decks.filter(d => d.id !== mergeDeckA).map(d => ({ value: d.id, label: d.name }))} />
          </div>
          <input type="text" maxLength={NAME_MAX} className="t-merge-name" placeholder="New deck name..." value={mergeName}
            onChange={(e) => setMergeName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") confirmMerge(); if (e.key === "Escape") setMerging(false); }} />
          <div className="dk-merge-order" style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--t-text-2)" }}>
            <span>Card order</span>
            <SelectMenu value={mergeAppend} onChange={(v) => setMergeAppend(v)}
              className="dk-order-select" searchThreshold={2} sheetTitle="Card order"
              options={[
                { value: false, label: "Alternate between decks" },
                { value: true, label: "Append the second deck" },
              ]} />
          </div>
          <div className="t-panel-foot">
            <div className="t-panel-note">
              The two source decks will be deleted after their cards move into the new deck. {mergeAppend
                ? "The second deck's cards follow the first deck's cards."
                : "Cards alternate between the two decks."} If either deck is linked to a plan, that link will be removed. Past stats, tagged todos, and logged history will move to the new deck.
            </div>
            <div className="t-panel-btns">
              <button className="primary" onClick={confirmMerge}>Merge</button>
              <button onClick={() => setMerging(false)}>Cancel</button>
            </div>
          </div>
        </div>,
        { title: "Merge Decks", className: "m-sheet--merge", onClose: () => setMerging(false) })}

      {ankiPending && (
        <div className="dk-merge-panel">
          <div style={{ fontSize: 13, fontWeight: 500, color: "var(--t-text)" }}>{ankiPending.isAnki ? "Import Anki Deck" : "Import Deck"}</div>
          <input type="text" maxLength={NAME_MAX} className="t-merge-name" placeholder="New deck name..." value={ankiName}
            onChange={(e) => setAnkiName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") confirmAnkiImport(); if (e.key === "Escape") setAnkiPending(null); }} />
          <div style={{ fontSize: 13, fontWeight: 500, color: "var(--t-text)" }}>Map fields</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <div className="dk-anki-head" style={{ fontSize: 11, color: "var(--t-label)", paddingBottom: 4, borderBottom: "1px solid var(--t-blue-bdr)" }}>
              <span style={{ flex: 1, paddingLeft: 22 }}>Field</span>
              <span style={{ width: 50, textAlign: "center" }}>Front</span>
              <span style={{ width: 50, textAlign: "center" }}>Back</span>
              <span style={{ width: 56, textAlign: "center", display: "inline-flex", justifyContent: "center", alignItems: "center", gap: 2 }}>
                Support
                <Tip text={SUPPORT_TIP} />
              </span>
            </div>
            <DragList
              items={ankiPending.fields}
              onReorder={(fields) => setAnkiPending((p) => ({ ...p, fields }))}
              renderRow={(f, i, drag) => (
                <AnkiFieldRow
                  key={f.name}
                  field={f}
                  index={i}
                  drag={drag}
                  totalNotes={ankiPending.noteCount}
                  front={ankiFrontFields.includes(f.name)}
                  back={ankiBackFields.includes(f.name)}
                  support={ankiSupportFields.includes(f.name)}
                  onToggle={(which) => {
                    const setter = { front: setAnkiFrontFields, back: setAnkiBackFields, support: setAnkiSupportFields }[which];
                    setter(prev => prev.includes(f.name) ? prev.filter(x => x !== f.name) : [...prev, f.name]);
                  }}
                />
              )} />
          </div>
          {ankiPending.canToggleHeader && (
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, cursor: "pointer", color: "var(--t-text-2)" }}>
              <input type="checkbox" checked={ankiPending.hasHeader} onChange={(e) => toggleHeader(e.target.checked)} />
              First row is field names
            </label>
          )}
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, cursor: "pointer", color: "var(--t-text-2)" }}>
            <input type="checkbox" checked={ankiShowSimilar} onChange={(e) => setAnkiShowSimilar(e.target.checked)} />
            {/* The gap from text to tip matches the new card checks */}
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              Show similar on all
              <Tip text="When on, similar cards from this deck appear in the panel while you study this card. Matches use terms separated by commas or semicolons and ignore anything in parentheses. Only the front and back are matched, not support." />
            </span>
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, cursor: "pointer", color: "var(--t-text-2)" }}>
            <input type="checkbox" checked={ankiCreateFlipped} onChange={(e) => setAnkiCreateFlipped(e.target.checked)} />
            Create flipped copies
          </label>
          <div className="t-panel-foot">
            <div className="t-panel-note">Reorder fields to change the order they appear in on each side. {ankiPending.isAnki ? "Cards may not appear exactly one-to-one as in Anki." : "Fields on the same side go on separate lines."}</div>
            <div className="t-panel-btns">
              <button className="primary" onClick={confirmAnkiImport}>Import</button>
              <button onClick={() => setAnkiPending(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      <div className="dk-list">
        {!loading && failed && <LoadFailed what="decks" onRetry={() => once(async () => { try { setDecks(await loggedInvoke("get_decks")); setFailed(false); } catch (e) { logError("catch", e); } })} />}
        {!loading && !failed && decks.length === 0 && <EmptyState title="No decks yet">Press <AddGlyph family="decks" /> at the top right to create one.</EmptyState>}
        {decks.map((deck) => (
          <div className="landing-card landing-card--deck" data-item={deck.id} key={deck.id} onClick={() => editingId !== deck.id && onOpenDeck(deck)}>
            <div className="landing-card-body">
              {!IS_MOBILE && editingId === deck.id ? (
                <input maxLength={NAME_MAX} className="dk-deck-name-input" value={editingName} autoFocus
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setEditingName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") confirmEdit(deck.id); if (e.key === "Escape") setEditingId(null); }} />
              ) : (
                <>
                  <span className="landing-card-name">
                    {planNames[deck.plan_id] && (
                      <span className="t-summary-wrap dk-plan-star"
                        onClick={IS_MOBILE ? (e) => { e.stopPropagation(); hint(`Linked to ${planNames[deck.plan_id]}`); } : undefined}>
                        <svg width="24" height="24" viewBox="0 0 24 24" aria-label={planNames[deck.plan_id]}>
                          <polygon points="12,3.5 14.6,9 20.5,9.6 16,13.6 17.3,19.5 12,16.5 6.7,19.5 8,13.6 3.5,9.6 9.4,9"
                            fill="currentColor" stroke="currentColor" strokeWidth="3" strokeLinejoin="round" />
                        </svg>
                        <span className="t-summary-menu">{planNames[deck.plan_id]}</span>
                      </span>
                    )}
                    {cutText(deck.name)}
                  </span>
                  {IS_MOBILE && <CardFoot facts={[
                    [cardCounts[deck.id] ?? 0, (cardCounts[deck.id] ?? 0) === 1 ? "card" : "cards", "blue"],
                    [srsSummaries[deck.id]?.newTotal ?? 0, "new", "new"],
                    [srsSummaries[deck.id]?.reviewTotal ?? 0, "review", "review"],
                  ]} />}
                  {!IS_MOBILE && (
                  <div className="landing-card-stats">
                    <span className="landing-stat landing-stat--card">
                      <b>{(cardCounts[deck.id] ?? 0).toLocaleString()}</b>
                      <span>{(cardCounts[deck.id] ?? 0) === 1 ? "card" : "cards"}</span>
                    </span>
                    <span className="landing-stat-divider" />
                    <span className="landing-stat landing-stat--new">
                      <b>{(srsSummaries[deck.id]?.newTotal ?? 0).toLocaleString()}</b>
                      <span>new</span>
                    </span>
                    <span className="landing-stat-divider" />
                    <span className="landing-stat landing-stat--review">
                      <b>{(srsSummaries[deck.id]?.reviewTotal ?? 0).toLocaleString()}</b>
                      <span>review</span>
                    </span>
                  </div>
                  )}
                </>
              )}
            </div>
            <div className="landing-card-actions" onClick={(e) => e.stopPropagation()}>
              {IS_MOBILE && editingId === deck.id && <RenameSheet title="Edit Deck" value={editingName} onChange={setEditingName}
                  onSave={() => confirmEdit(deck.id)} onCancel={() => setEditingId(null)} />}
              {!IS_MOBILE && editingId === deck.id ? (
                <>
                  <button className="primary" onMouseDown={(e) => e.preventDefault()} onClick={() => confirmEdit(deck.id)}>Save</button>
                  <button onMouseDown={(e) => e.preventDefault()} onClick={() => setEditingId(null)}>Cancel</button>
                </>
              ) : IS_MOBILE ? (
                <CardMenu tone="deck" title={deck.name} items={[
                  { label: "Edit", onClick: () => startEdit(deck, { stopPropagation() {} }) },
                  { label: "Copy Fresh", hint: "Copy the cards but reset all SRS progress", onClick: () => duplicateDeck(deck, true) },
                  { label: "Copy as Clone", hint: "Copy the cards and keep their SRS progress", onClick: () => duplicateDeck(deck, false) },
                  { label: "Delete", danger: true, confirm: deckAsk(cardCounts[deck.id]), onClick: () => deleteDeck(deck.id) },
                ]} />
              ) : duplicatingId === deck.id ? (
                <>
                  <button onClick={() => duplicateDeck(deck, true)} title="Copy the cards but reset all SRS progress">Fresh</button>
                  <button onClick={() => duplicateDeck(deck, false)} title="Copy the cards and keep their SRS progress">Clone</button>
                  <button className="quiet" onClick={() => setDuplicatingId(null)}>Cancel</button>
                </>
              ) : (
                <>
                  <button onClick={(e) => startEdit(deck, e)}>Edit</button>
                  <button onClick={(e) => { e.stopPropagation(); setDuplicatingId(deck.id); }}>Copy</button>
                  <ConfirmDelete name={deck.name} ask={deckAsk(cardCounts[deck.id])} onConfirm={() => deleteDeck(deck.id)} />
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

export function CardEditor({ setToast, card, onSaved, onDeleted, onRescheduled, onCardReset, inPlan, logVersion, onBack = null, controlRef = null }) {
  const [form, setForm] = useState(() => card ? toForm(card) : null);
  const layout = useCardLayout(card?.group_id ?? null);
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
  const mountedRef = useRef(true);
  formRef.current = form;
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  // The content fields update_card persists, normalized like the form
  const snapshotCard = (c) => ({
    id: c.id,
    front: c.is_uploaded ? fieldBreaks(stripMediaTags(c.front)) : c.front,
    back: c.is_uploaded ? fieldBreaks(stripMediaTags(c.back)) : c.back,
    support: c.is_uploaded ? fieldBreaks(stripMediaTags(c.support)) : (c.support ?? ""),
    media: JSON.stringify(c.media ?? []),
    show_similar: c.show_similar,
    is_paused: c.is_paused,
  });

  // The deck's current handlers, since the card-switch save runs from an older render
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const setToastRef = useRef(setToast);
  setToastRef.current = setToast;

  // Saves run one at a time, so a second save diffs against the first one's stored media
  const saveChainRef = useRef(Promise.resolve());
  const autoSave = (target) => {
    if (skipAutoSaveRef.current) return Promise.resolve();
    const asked = { f: formRef.current, base: baselineRef.current };
    const run = saveChainRef.current.then(() => {
      // A card switch replaces both refs, so the values from the call are kept then
      const id = asked.f?.id;
      const same = formRef.current?.id === id && baselineRef.current?.id === id;
      return saveNow(target, same ? formRef.current : asked.f, same ? baselineRef.current : asked.base);
    });
    saveChainRef.current = run.catch(() => {});
    return run;
  };

  const saveNow = async (target, f, base) => {
    if (!f || !base || !target || f.id !== target.id) return;
    const snap = snapshotCard(f);
    if (Object.keys(base).every((k) => snap[k] === base[k])) return;
    if (!hasSide(f)) {
      setToastRef.current(`${NEEDS_A_SIDE} This change wasn't saved.`, "warn"); return;
    }
    try {
      const fresh = await loggedInvoke("update_card", { card: { ...f, support: f.support || null } });
      // A save that lands after a card switch must not overwrite the new card's baseline
      if (baselineRef.current?.id === fresh.id) baselineRef.current = snapshotCard(fresh);
      // Media paths are regenerated server-side, so the form must adopt them or the next
      // diff re-saves the files, unless media changed again while this save ran
      const adopt = (prev) => {
        if (!prev || prev.id !== fresh.id) return prev;
        const next = sameMedia(prev.media, f.media) ? { ...prev, media: fresh.media } : { ...prev };
        if (fresh.is_uploaded) {
          const clean = toForm(fresh);
          for (const k of ["front", "back", "support"]) if (prev[k] === f[k]) next[k] = clean[k];
        }
        return next;
      };
      // The ref updates now too, so a queued save sees the stored paths before the next render
      formRef.current = adopt(formRef.current);
      setForm(adopt);
      onSavedRef.current(fresh);
    } catch (e) { logError("catch", e); setToastRef.current("Couldn't save those card changes.", "error"); }
  };

  // Lets the deck save pending edits before a bulk action, or drop them when the card is deleted
  if (controlRef) controlRef.current = {
    flush: () => autoSave(card),
    discard: () => { skipAutoSaveRef.current = true; },
    keep: () => { skipAutoSaveRef.current = false; },
  };

  useEffect(() => {
    setConfirmingReset(false);
    if (!card) { setForm(null); setPreviewing(false); setPreviewFlipped(false); setCardLog([]); return; }
    setForm(toForm(card));
    baselineRef.current = snapshotCard(card);
    skipAutoSaveRef.current = false;
    const unregister = registerSaver(() => autoSave(card));
    return () => { unregister(); autoSave(card); };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs per card, and autosave reads its form and handlers through refs
  }, [card?.id]);

  // A phone can drop the app from the background, so edits save as soon as it leaves the screen
  useEffect(() => {
    if (!IS_MOBILE || !card) return;
    const onHide = () => { if (document.hidden) autoSave(card); };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- autosave reads its form through refs
  }, [card?.id]);

  // logVersion reloads the log after a deck action wipes it
  useEffect(() => {
    if (!card) return;
    let cancelled = false;
    loggedInvoke("get_card_grade_log", { cardId: card.id })
      .then((log) => { if (!cancelled) setCardLog(log); })
      .catch((e) => { logError("get_card_grade_log", e); if (!cancelled) setCardLog([]); });
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only the card id is read
  }, [card?.id, logVersion]);

  // Debounced autosave while editing, so changes survive even if the app closes before
  // the card-switch autosave gets a chance to run
  useEffect(() => {
    if (!form) return;
    const t = setTimeout(() => autoSave(card), 1200);
    return () => clearTimeout(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the debounce restarts on each edit and autosave reads current refs
  }, [form]);

  useEffect(() => {
    if (!card || !form || card.id !== form.id) return;
    setForm(f => ({ ...f, is_paused: card.is_paused }));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- syncs only the pause flag from the fresh card
  }, [card?.is_paused]);

  useEffect(() => {
    if (!card || !form || card.id !== form.id) return;
    setForm(f => ({ ...f, show_similar: card.show_similar }));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- syncs only the similar flag from the fresh card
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

  const setMedia = (update) => setForm((f) => ({ ...f, media: update(f.media) }));
  // Media that arrives after its card closed is saved straight onto that card
  const addToCard = async (path, cardId, side, kind = "audio") => {
    const entry = { side, kind, path };
    if (mountedRef.current && formRef.current?.id === cardId) { setMedia((m) => [...m, entry]); return; }
    try {
      const fresh = await loggedInvoke("add_card_media", { cardId, media: entry });
      onSaved(fresh);
      // Reopened meanwhile, so the open form takes it too or its next autosave would drop it
      if (mountedRef.current && formRef.current?.id === cardId) setMedia((m) => m.some((x) => x.path === path) ? m : [...m, entry]);
    } catch (e) { logError("add_card_media", e); setToast(`Couldn't save that ${kind === "image" ? "image" : "audio"}.`, "error"); }
  };

  const deleteCard = () => once(async () => {
    skipAutoSaveRef.current = true;
    try {
      await loggedInvoke("delete_card", { id: form.id });
      onDeleted(form.id);
      setToast("Card deleted.");
    } catch (e) { skipAutoSaveRef.current = false; logError("catch", e); setToast("Couldn't delete that card.", "error"); }
  });

  const resetCard = () => once(async () => {
    // Typed changes save first, since the reset reloads the form from the database
    await autoSave(card);
    try {
      const updated = await loggedInvoke("reset_card", { cardId: form.id });
      setForm(toForm(updated));
      baselineRef.current = snapshotCard(updated);
      setCardLog([]);
      onRescheduled(updated);
      onCardReset?.();
      setToast("Card reset to a fresh Tier 1 review.");
    } catch (e) { logError("catch", e); setToast("Couldn't reset that card.", "error"); }
  });

  const markForReview = () => once(async () => {
    try {
      const updated = await loggedInvoke("mark_for_review", { cardId: form.id });
      setToast("Card made due.");
      onRescheduled(updated);
    } catch (e) { logError("catch", e); setToast("Couldn't make that card due.", "error"); }
  });

  const givePriority = () => once(async () => {
    try {
      const updated = await loggedInvoke("prioritize_card", { cardId: form.id });
      setToast("Card given priority.");
      onRescheduled(updated);
    } catch (e) { logError("catch", e); setToast("Couldn't give that card priority.", "error"); }
  });

  const handlePaneScroll = (e) => { scrollTopRef.current = e.currentTarget.scrollTop; };


  if (previewing) {
    return (
      <div className="dk-editor-pane dk-editor-pane--preview" ref={paneRef} onScroll={handlePaneScroll}>
        <div className="dk-editor-topbar">
          {onBack && <button className="quiet" onClick={onBack}>← Back</button>}
          <button className="quiet" onClick={() => setPreviewing(false)}>Edit</button>
          <button style={{ marginLeft: "auto" }} onClick={() => setPreviewFlipped((f) => !f)}>
            {previewFlipped ? "Show Front" : "Show All"}
          </button>
        </div>
        <div className="dk-preview">
          <div className="dk-preview-label">{previewFlipped ? "Front + Back + Support" : "Front"}</div>
          <div className="dk-preview-card">
            <CardFace card={form.is_uploaded && card ? { ...form, front: card.front, back: card.back, support: card.support } : form} showBack={previewFlipped} layout={layout} />
          </div>
        </div>
      </div>
    );
  }

  const sideName = { front: "Front", back: "Back", support: "Support" };
  const editorPart = (key, part, labelled) => {
    const name = sideName[key];
    if (part === "text") return (
      <div className="dk-field">
        {labelled ? null : key === "support"
          ? <label>Support <span style={{ fontWeight: 400, textTransform: "none", fontSize: 11, color: "var(--t-text-3)" }}>(optional, shown after flip)</span>{IS_MOBILE && <Tip title="Support" text={SUPPORT_TIP} />}</label>
          : <label>{name}</label>}
        {form.is_uploaded
          ? <AnkiFieldEditor rows={key === "support" ? 2 : 3} value={form[key]} onChange={(v) => set(key, v)} />
          : <textarea rows={key === "support" ? 2 : 3} value={form[key]} onChange={(e) => set(key, e.target.value)} />}
      </div>
    );
    const kind = part === "images" ? "image" : "audio";
    return (
      <div className="dk-field">
        <label>{name} {part === "images" ? "Images" : "Audio"}</label>
        <MediaList media={form.media} side={key} kind={kind} onChange={setMedia}
          owner={form.id} onRecorded={addToCard} onError={(msg) => setToast(msg, "error")}
          keepLast={key !== "support" && !hasText(form[key], form.is_uploaded) && form.media.filter((m) => m.side === key).length === 1} />
      </div>
    );
  };

  return (
    <div className="dk-editor-pane" ref={paneRef} onScroll={handlePaneScroll}>
      <div className="dk-editor-topbar">
        {onBack && <button className="quiet" onClick={onBack}>← Back</button>}
        <button onClick={async () => { await autoSave(card); setPreviewing(true); setPreviewFlipped(false); }}>Preview</button>
        {form.import_source && <span className="dk-uploaded-badge" style={{ marginLeft: "auto" }}>{form.import_source === "anki" ? "Anki" : form.import_source.toUpperCase()} Import</span>}
      </div>

      {[...layout.front.map((kind) => ({ id: kind, side: "front", kind })),
        ...layout.answer.map((part) => ({ id: part, ...splitPart("answer", part) }))]
        .map(({ id, side, kind }, i, all) => (
          <Fragment key={id}>
            {i > 0 && all[i - 1].side !== side && <div className={`dk-field-divider${all[i - 1].side === "front" ? " dk-field-divider--side" : ""}`} />}
            <PhoneSideLabel side={side} kind={kind} prev={all[i - 1]} />
            {editorPart(side, kind, IS_MOBILE && all[i - 1]?.side === side)}
          </Fragment>
        ))}

      <div className="dk-field-divider dk-field-divider--side" />

      <div className="dk-field-row dk-field-checks">
        <div className="dk-new-card-check">
          <input type="checkbox" id="ce_show_similar" checked={form.show_similar} onChange={(e) => set("show_similar", e.target.checked)} />
          <label htmlFor="ce_show_similar">Show similar</label>
          <Tip title="Show similar" text="When on, similar cards from this deck appear in the panel while you study this card. Matches use terms separated by commas or semicolons and ignore anything in parentheses. Only the front and back are matched, not support." />
        </div>
        <div className="dk-new-card-check">
          <input type="checkbox" id="ce_paused" checked={form.is_paused} onChange={(e) => set("is_paused", e.target.checked)} />
          <label htmlFor="ce_paused">Pause</label>
          <Tip title="Pause" text="Paused cards stay out of SRS study sessions and do not update their due countdown until unpaused. Pausing a due card will cause a replacement card to be scheduled in its place." />
        </div>
      </div>

      <CardLog form={form} cardLog={cardLog} />

      {IS_MOBILE && (
        <div className="m-actions-head">
          <span>Card actions</span>
          <Tip title="Card actions" text={<>
            <p><b>Make Due</b> makes this card due right now, on top of your daily quota, ahead of every other due card.{!inPlan && " Needs a deck linked to a plan."}</p>
            <p><b>Give Priority</b> moves this card up the waiting queue for your next session. First in, first out.</p>
            <p><b>Reset to Tier 1</b> sends the card back to Tier 1 review and clears its review retention and times reviewed. The last seen date stays the same.</p>
          </>} />
        </div>
      )}
      <div className="dk-editor-actions">
        <ConfirmDelete name={askName(form)} ask={"The card will be deleted, with its review history. Delete?"} onConfirm={deleteCard} />
        <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
          {confirmingReset && form.tier > 0 && (
            <AskPopup title={askName(form)} danger onYes={() => { resetCard(); setConfirmingReset(false); }} onNo={() => setConfirmingReset(false)}>
              The card goes back to <b>Tier 1</b>, and its review history is cleared. Reset?
            </AskPopup>
          )}
          <button className="danger" disabled={form.tier === 0} onClick={() => once(() => setConfirmingReset(true))}
            title={form.tier === 0 ? "Only review cards can be reset to Tier 1" : undefined}>Reset to Tier 1</button>
          {!IS_MOBILE && <Tip text="Resets this card to Tier 1 review and clears its review retention and times reviewed. The last seen date remains the same." />}
        </div>
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8 }}>
          <button className="btn-orange" disabled={!inPlan || form.is_paused} onClick={markForReview}
            title={!inPlan ? "Link this deck to a plan to make cards due" : form.is_paused ? "Paused cards can't be made due" : undefined}>
            Make Due
          </button>
          <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
            <button className="btn-blue" disabled={form.is_paused} onClick={givePriority}
              title={form.is_paused ? "Paused cards can't be given priority" : undefined}>
              Give Priority
            </button>
            {!IS_MOBILE && <Tip text={<>
              <div style={{ marginBottom: 4 }}><b>Make Due:</b> makes this card due right now, on top of your daily quota, and puts it ahead of every other card in the due queue. The most recently marked card comes first.{!inPlan && " Needs a deck linked to a plan."}</div>
              <div><b>Give Priority:</b> gives this card priority for your next study session over the other cards in the waiting queue by moving up its due date. Priority follows a first-in-first-out structure.</div>
            </>} />}
          </div>
        </div>
      </div>
    </div>
  );
}

// New Card Form
const FLIP_SIDE = { front: "back", back: "front" };

export function NewCardForm({ setToast, groupId, onCreated, deckSelector = null, topSlot = null }) {
  const blank = () => emptyNewCard(groupId);
  const [form, setForm] = useState(blank);
  const [createFlipped, setCreateFlipped] = useState(false);
  const [priorityAdd, setPriorityAdd] = useState(false);
  const [flipPriorityAdd, setFlipPriorityAdd] = useState(false);
  const set = (key, val) => setForm((f) => ({ ...f, [key]: val }));

  useEffect(() => { set("group_id", groupId); }, [groupId]);

  const setMedia = (update) => setForm((f) => ({ ...f, media: update(f.media) }));
  const recorders = useMemo(() => new Set(), []);
  const rootRef = useRef(null);
  const micError = (msg) => setToast(msg, "error");

  const submit = () => once(async () => {
    if (!form.group_id) { setToast("Select a deck.", "warn"); return; }
    const recorded = [];
    for (const r of [...recorders]) {
      const path = await r.finish();
      if (path) recorded.push({ side: r.side, kind: "audio", path });
    }
    if (!hasSide(form, recorded)) {
      setToast(NEEDS_A_SIDE, "warn"); return;
    }
    // Kept on the form too, so a failed create doesn't lose them
    if (recorded.length) setMedia((m) => [...m, ...recorded]);
    const payload = { ...form, media: [...form.media, ...recorded], support: form.support || null };
    const clearForm = () => {
      // Phones scroll past the whole form to reach Create, so the next card starts at the top
      if (IS_MOBILE) rootRef.current?.scrollIntoView({ block: "start" });
      setForm(blank());
      setCreateFlipped(false);
      setPriorityAdd(false);
      setFlipPriorityAdd(false);
    };
    let created = false;
    try {
      const card = await loggedInvoke("create_card", { card: payload });
      created = true;
      if (priorityAdd) {
        onCreated(await loggedInvoke("prioritize_card", { cardId: card.id }));
      } else {
        onCreated(card);
      }
      setToast("Card created.");
      if (createFlipped) {
        const flipped = {
          ...payload,
          front: payload.back,
          back:  payload.front,
          // Front and back media follow their text, support media stays put
          media: payload.media.map((m) => ({ ...m, side: FLIP_SIDE[m.side] ?? m.side })),
        };
        const flippedCard = await loggedInvoke("create_card", { card: flipped });
        if (flipPriorityAdd) {
          onCreated(await loggedInvoke("prioritize_card", { cardId: flippedCard.id }));
        } else {
          onCreated(flippedCard);
        }
      }
      clearForm();
    } catch (e) {
      logError("catch", e);
      // Once the main card exists the form clears, so a retry can't create it twice
      if (created) { clearForm(); setToast(isDeckFull(e) ? `Card created, but not its flipped copy. ${DECK_FULL}` : "Card created, but its flipped copy or priority failed.", "error"); }
      else setToast(isDeckFull(e) ? DECK_FULL : "Couldn't create that card.", isDeckFull(e) ? "warn" : "error");
    }
  });

  // The deck's card layout orders the form, as it does the editor
  const layout = useCardLayout(groupId || null);
  // Neighbouring parts of one side share a section
  const sections = [];
  for (const part of [...layout.front.map((kind) => ({ id: kind, side: "front", kind })), ...layout.answer.map((id) => ({ id, ...splitPart("answer", id) }))]) {
    if (sections.at(-1)?.[0].side === part.side) sections.at(-1).push(part);
    else sections.push([part]);
  }
  // On desktop the fields scroll on their own, over the Create bar
  const Fields = IS_MOBILE ? Fragment : "div";
  const newCardPart = (side, kind, labelled) => {
    const name = { front: "Front", back: "Back", support: "Support" }[side];
    if (kind === "text") return (
      <div className="dk-new-card-row">
        {labelled ? null : side === "support"
          ? <label>Support {IS_MOBILE && <span style={{ fontWeight: 400, fontSize: 11, color: "var(--t-text-3)" }}>(optional, shown after flip)</span>}<Tip title="Support" text={SUPPORT_TIP} /></label>
          : <label>{name}</label>}
        <textarea rows={2} value={form[side]} onChange={(e) => set(side, e.target.value)} />
      </div>
    );
    return kind === "images"
      ? <div className="dk-new-card-row"><label>{name} Images</label><MediaList media={form.media} side={side} kind="image" onChange={setMedia} /></div>
      : <div className="dk-new-card-row"><label>{name} Audio</label><MediaList media={form.media} side={side} kind="audio" onChange={setMedia} registry={recorders} onError={micError} /></div>;
  };

  return (
    <div className="dk-new-card" ref={rootRef}>
      <Fields {...(IS_MOBILE ? {} : { className: "dk-new-card-fields" })}>
      {topSlot}
      {deckSelector}
      {sections.map((parts, i) => (
        <Fragment key={parts[0].id}>
          {i > 0 && <div className={`dk-field-divider${sections[i - 1][0].side === "front" ? " dk-field-divider--side" : ""}`} />}
          <div className="dk-new-card-section">
            {parts.map(({ id, side, kind }, j) => (
              <Fragment key={id}>
                <PhoneSideLabel side={side} kind={kind} prev={parts[j - 1]} />
                {newCardPart(side, kind, IS_MOBILE && j > 0)}
              </Fragment>
            ))}
          </div>
        </Fragment>
      ))}
      <div className="dk-field-divider dk-field-divider--side" />
      <div className="dk-new-card-row dk-new-card-actions">
        <div className="dk-new-card-checks">
          <div className="dk-new-card-checkrow">
            <div className="dk-new-card-check">
              <input type="checkbox" id="nc_show_similar" checked={form.show_similar} onChange={(e) => set("show_similar", e.target.checked)} />
              <label htmlFor="nc_show_similar">Show similar</label>
              <Tip title="Show similar" text="When on, similar cards from this deck appear in the panel while you study this card. Matches use terms separated by commas or semicolons and ignore anything in parentheses. Only the front and back are matched, not support." />
            </div>
            <div className="dk-new-card-check">
              <input type="checkbox" id="nc_priority" checked={priorityAdd} onChange={(e) => setPriorityAdd(e.target.checked)} />
              <label htmlFor="nc_priority">Priority add</label>
              <Tip title="Priority add" text="Gives this card priority for your next study session so it won't get buried behind existing cards in the queue." />
            </div>
          </div>
          <div className="dk-new-card-checkrow">
            <div className="dk-new-card-check">
              <input type="checkbox" id="nc_flipped" checked={createFlipped} onChange={(e) => { setCreateFlipped(e.target.checked); if (!e.target.checked) { setFlipPriorityAdd(false); } }} />
              <label htmlFor="nc_flipped">Create flipped copy</label>
            </div>
            <div className={`dk-new-card-check${createFlipped ? "" : " disabled"}`}>
              <input type="checkbox" id="nc_flip_priority" checked={flipPriorityAdd} disabled={!createFlipped} onChange={(e) => setFlipPriorityAdd(e.target.checked)} />
              <label htmlFor="nc_flip_priority">Priority add copy</label>
              <Tip title="Priority add copy" text="Gives the flipped copy card priority for your next study session so it won't get buried behind existing cards in the queue." />
            </div>
          </div>
        </div>
      </div>
      </Fields>
      <div className="dk-new-card-bar">
        <button className="primary" onClick={submit}>{IS_MOBILE ? "Create" : "+ Create"}</button>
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
          normalizeSearchText(cardText(c, "front")),
          normalizeSearchText(cardText(c, "back")),
        );
      }
      if (scopeSupport) {
        fields.push(normalizeSearchText(cardText(c, "support")));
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
        <input type={IS_MOBILE ? "search" : "text"} className="dk-search-input" placeholder="Search cards..." value={query}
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
            <colgroup><col /><col /><col className="dk-col-due" />{!IS_MOBILE && <col className="dk-col-paused" />}</colgroup>
            <thead>
              <tr><th>Front</th><th>Back</th><th>Due</th>{!IS_MOBILE && <th>Paused</th>}</tr>
            </thead>
            <tbody>
              {shown.map((card, i) => {
                const front = cardText(card, "front");
                const back = cardText(card, "back");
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
                        {(card.sequence < PRIORITY_CEIL || card.is_cram) && (
                          <span className="dk-due-marks dk-due-marks--ghost" aria-hidden="true">
                            {card.sequence < PRIORITY_CEIL && <span className="dk-priority-star">★</span>}
                            {card.is_cram && <span className="dk-cram-mark">↻</span>}
                          </span>
                        )}
                        <span>
                          {pausedDue(card, card.sequence > 0 ? `${card.sequence}d` : card.is_due && inPlan ? "Today" : "ASAP")}
                        </span>
                        {(card.sequence < PRIORITY_CEIL || card.is_cram) && (
                          <span className="dk-due-marks">
                            {card.sequence < PRIORITY_CEIL && <span className="dk-priority-star" title="Prioritized">★</span>}
                            {card.is_cram && <span className="dk-cram-mark" title="Cram">↻</span>}
                          </span>
                        )}
                      </div>
                      {IS_MOBILE && card.is_paused && <div className="dk-due-paused">Paused</div>}
                    </td>
                    {!IS_MOBILE && <td>{card.is_paused ? "Yes" : "—"}</td>}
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

// Card View

function CardView({ setToast, deck, onBack, returnTo, onReturnToOrigin, onNavigateToPlan }) {
  const [cards, setCards] = useState([]);
  const cardLayout = useCardLayout(deck.id);
  const [layoutOpen, setLayoutOpen] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  const [mobileDetail, setMobileDetail] = useState(false);
  useMobileBack(true, returnTo ? onReturnToOrigin : onBack);
  useMobileBack(mobileDetail, () => leaveDetail());
  const [search, setSearch] = useState("");
  // Which fields the text search matches, and at least one stays on at all times
  const [scopeMain, setScopeMain] = useState(true);
  const [scopeSupport, setScopeSupport] = useState(true);
  const [filter, setFilter] = useState("all");
  const [sort, setSort] = useState("id");
  const [sortDir, setSortDir] = useState("asc");
  const [plans, setPlans] = useState([]);
  const [dateSince, setDateSince] = useState("");
  const [dateUntil, setDateUntil] = useState("");
  const [today, setToday] = useState(null);
  const [lastSeenMap, setLastSeenMap] = useState({});
  // Each reviewed card's retention rate and review count, kept together per card
  const [reviewMap, setReviewMap] = useState({});
  const [leechSet, setLeechSet] = useState(() => new Set());
  // Bumped when a deck action wipes grade logs, so the editor refetches
  const [logVersion, setLogVersion] = useState(0);
  const [creatorOpen, setCreatorOpen] = useState(false);
  useMobileBack(creatorOpen, () => setCreatorOpen(false));
  const [filtersOpen, setFiltersOpen] = useState(false);
  // The filter bar floats under its toggle instead of pushing the table down
  const filterToggleRef = useRef(null);
  const filterMenuRef = useFloatingMenu(filtersOpen, () => setFiltersOpen(false), filterToggleRef, { width: 420, growRight: true });
  const [sortOpen, setSortOpen] = useState(false);
  const sortToggleRef = useRef(null);
  const sortMenuRef = useFloatingMenu(sortOpen, () => setSortOpen(false), sortToggleRef, { width: 460, growRight: true });
  const [selectMode, setSelectMode] = useState(false);
  const [pickedIds, setPickedIds] = useState(() => new Set());
  const [confirmingBulk, setConfirmingBulk] = useState(null);
  const [editorKey, setEditorKey] = useState(0);
  const lastPickRef = useRef(null);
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
    startHeightDrag(e, {
      startHeight, min: 0, max: maxHeight, movedRef: dragMovedRef,
      onMove: (h) => {
        if (h > 0) setCreatorOpen(true);
        setCreatorHeight(h);
      },
      onEnd: (h, moved) => {
        if (!moved || h >= CREATOR_CLOSE_PX) return;
        setCreatorOpen(false);
        // Keep the pre-drag height so reopening restores it rather than a sliver
        setCreatorHeight(startHeight >= CREATOR_CLOSE_PX ? startHeight : null);
      },
    });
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
    const fields = panel.querySelector(".dk-new-card-fields");
    const hidden = fields ? fields.scrollHeight - fields.clientHeight : 0;
    setCreatorHeight(Math.min(panel.scrollHeight + hidden, maxHeight));
  }, [creatorOpen, creatorHeight]);

  const [failed, setFailed] = useState(false);
  const loadCards = () => loggedInvoke("get_cards", { deckId: deck.id })
    .then((c) => { setCards(c); setFailed(false); if (c.length > 0 && !IS_MOBILE) setSelectedId(c[0].id); })
    .catch((e) => { logError("get_cards", e); setFailed(true); });

  useEffect(() => {
    loadCards();
    loggedInvoke("get_plans").then(setPlans).catch(e => logError("catch", e));
    loggedInvoke("get_current_date").then(setToday).catch(e => logError("catch", e));
    loggedInvoke("get_card_last_seen_dates", { deckId: deck.id })
      .then(pairs => setLastSeenMap(Object.fromEntries(pairs)))
      .catch(e => logError("catch", e));
    loggedInvoke("get_card_review_stats", { deckId: deck.id })
      .then(rows => setReviewMap(toReviewMap(rows)))
      .catch(e => logError("catch", e));
    loggedInvoke("get_deck_leech_ids", { deckId: deck.id })
      .then(ids => setLeechSet(new Set(ids)))
      .catch(e => logError("catch", e));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- loadCards reads only the deck id
  }, [deck.id]);

  const planName = deck.plan_id ? (plans.find((p) => p.id === deck.plan_id)?.name ?? null) : null;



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
          normalizeSearchText(cardText(c, "front")),
          normalizeSearchText(cardText(c, "back")),
        );
      }
      if (scopeSupport) {
        fields.push(normalizeSearchText(cardText(c, "support")));
      }
      return fields.some((t) => t.toLowerCase().includes(q));
    });

    if (filter === "paused") result = result.filter(c => c.is_paused);
    else if (filter === "unpaused") result = result.filter(c => !c.is_paused);
    else if (filter === "due") result = deck.plan_id ? result.filter(c => c.is_due) : [];
    else if (filter === "cram") result = result.filter(c => c.is_cram);
    else if (filter === "new") result = result.filter(c => c.tier == 0);
    else if (filter === "review") result = result.filter(c => c.tier != 0);
    else if (filter === "leech") result = result.filter(c => leechSet.has(c.id));
    else if (filter === "custom") result = result.filter(c => !c.import_source);
    else if (filter === "uploaded") result = result.filter(c => c.import_source);

    if (dateSince) result = result.filter(c => lastSeenMap[c.id] && lastSeenMap[c.id] >= dateSince);
    if (dateUntil) result = result.filter(c => lastSeenMap[c.id] && lastSeenMap[c.id] <= dateUntil);

    if (sort === "sequence") result = [...result].sort((a, b) => sortDir === "asc" ? a.sequence - b.sequence : b.sequence - a.sequence);
    // New cards sort as tier 0
    else if (sort === "tier") result = [...result].sort((a, b) => sortDir === "asc" ? a.tier - b.tier : b.tier - a.tier);
    // Retention doubles as a filter, dropping any card with no rate so the list is only ever
    // cards that actually have a retention to compare
    else if (sort === "retention") {
      result = result.filter(c => reviewMap[c.id] != null);
      result = [...result].sort((a, b) => sortDir === "asc"
        ? reviewMap[a.id].rate - reviewMap[b.id].rate
        : reviewMap[b.id].rate - reviewMap[a.id].rate);
    }
    // Times reviewed drops new cards, while learned cards with no reviews yet count as zero
    else if (sort === "reviews") {
      const count = (c) => reviewMap[c.id]?.count ?? 0;
      result = result.filter(c => c.tier != 0);
      result = [...result].sort((a, b) => sortDir === "asc" ? count(a) - count(b) : count(b) - count(a));
    }
    // otherwise trust the backend ordering, which keeps the merged-deck zipper order
    else if (sortDir === "desc") result = [...result].reverse();

    return result;
  }, [cards, search, scopeMain, scopeSupport, filter, dateSince, dateUntil, lastSeenMap, reviewMap, leechSet, sort, sortDir, deck.plan_id]);

  const SORTS = [
    { key: "id",        label: "Default"   },
    { key: "sequence",  label: "Due Date"       },
    { key: "retention", label: "Review Retention" },
    { key: "reviews",   label: "Times Reviewed" },
    { key: "tier",      label: "Tier"           },
  ];
  // A fresh field always lands ascending
  const pickSort = (key) => { setSort(key); setSortDir("asc"); };

  // Only rows near the viewport render, with spacer rows holding the scroll height
  useLayoutEffect(() => {
    const el = tableScrollRef.current;
    if (!el) return;
    const measure = () => setViewHeight(el.clientHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the observer attaches once the table first has rows
  }, [filtered.length > 0]);

  // A new search or filter starts the table at the top
  useLayoutEffect(() => {
    if (tableScrollRef.current) tableScrollRef.current.scrollTop = 0;
    setScrollTop(0);
  }, [search, scopeMain, scopeSupport, filter, dateSince, dateUntil, sort, sortDir]);

  const OVERSCAN = 10;
  const visibleRows = Math.ceil((viewHeight || 600) / ROW_H);
  const winStart = Math.max(0, Math.min(Math.floor(scrollTop / ROW_H), filtered.length - visibleRows) - OVERSCAN);
  const winEnd = Math.min(filtered.length, Math.ceil((scrollTop + (viewHeight || 600)) / ROW_H) + OVERSCAN);
  const spacerStyle = (px) => ({ height: px, padding: 0, border: "none", background: "transparent" });

  const selectedCard = cards.find((c) => c.id === selectedId) ?? null;
  const handleCreated = (card) => { setCards((prev) => [...prev, card]); setSelectedId(card.id); if (IS_MOBILE) setToast("Card created."); };
  const handleSaved = async (updated) => {
    const old = cards.find(c => c.id === updated.id);
    if (old?.is_paused !== updated.is_paused) {
      try { setCards(await loggedInvoke("get_cards", { deckId: deck.id })); }
      catch (e) { logError("get_cards", e); setCards((prev) => prev.map((c) => c.id === updated.id ? updated : c)); }
    } else {
      setCards((prev) => prev.map((c) => c.id === updated.id ? updated : c));
    }
  };
  const handleDeleted = async (id) => {
    try {
      const fresh = await loggedInvoke("get_cards", { deckId: deck.id });
      setCards(fresh);
      setSelectedId(fresh.length > 0 ? fresh[0].id : null);
    } catch (e) {
      logError("get_cards", e);
      setCards((prev) => prev.filter((c) => c.id !== id));
      setSelectedId(null);
    }
    if (IS_MOBILE) setMobileDetail(false);
  };
  const handleRescheduled = (updated) => {
    setCards((prev) => prev.map((c) => c.id === updated.id ? updated : c));
  };
  // A card reset wipes its grade log, so the last-seen and retention maps reload like a deck reset
  // Its freed slot can go to another card, so the cards reload too
  const handleCardReset = async () => {
    try {
      setCards(await loggedInvoke("get_cards", { deckId: deck.id }));
      const pairs = await loggedInvoke("get_card_last_seen_dates", { deckId: deck.id });
      setLastSeenMap(Object.fromEntries(pairs));
      setReviewMap(toReviewMap(await loggedInvoke("get_card_review_stats", { deckId: deck.id })));
      setLeechSet(new Set(await loggedInvoke("get_deck_leech_ids", { deckId: deck.id })));
    } catch (e) { logError("handleCardReset", e); }
  };

  // Actions only reach picked cards the current filters still show, in table order
  const picked = selectMode ? filtered.filter((c) => pickedIds.has(c.id)) : [];
  const allPicked = filtered.length > 0 && picked.length === filtered.length;
  const allReview = picked.length > 0 && picked.every((c) => c.tier > 0);
  // Both flip to their undo once every picked card already has them
  const allSimilar = picked.length > 0 && picked.every((c) => c.show_similar);
  const allPaused = picked.length > 0 && picked.every((c) => c.is_paused);
  const anyPaused = picked.some((c) => c.is_paused);

  const toggleSelectMode = () => {
    setSelectMode((m) => !m);
    setPickedIds(new Set());
    setConfirmingBulk(null);
    lastPickRef.current = null;
  };

  const pickRow = (card, index, shift) => {
    setConfirmingBulk(null);
    setPickedIds((prev) => {
      const next = new Set(prev);
      if (shift && lastPickRef.current != null) {
        const [a, b] = [lastPickRef.current, index].sort((x, y) => x - y);
        filtered.slice(a, b + 1).forEach((c) => next.add(c.id));
      } else if (next.has(card.id)) {
        next.delete(card.id);
      } else {
        next.add(card.id);
      }
      return next;
    });
    lastPickRef.current = index;
  };

  const pickAll = () => {
    setConfirmingBulk(null);
    setPickedIds(allPicked ? new Set() : new Set(filtered.map((c) => c.id)));
  };

  const editorRef = useRef(null);

  const BULK_DONE = {
    delete: "deleted", due: "made due", priority: "given priority", reset: "reset to Tier 1",
    pause: "paused", unpause: "unpaused", similar_on: "set to show similar", similar_off: "set to hide similar",
  };

  const runBulk = (action) => once(async () => {
    setConfirmingBulk(null);
    const ids = picked.map((c) => c.id);
    if (ids.length === 0) return;
    // The open card's typed changes save before the action, or are dropped when it is being deleted
    if (ids.includes(selectedId)) {
      if (action === "delete") editorRef.current?.discard();
      else await editorRef.current?.flush();
    }
    try {
      const fresh = await loggedInvoke("bulk_card_action", { ids, action });
      setCards(fresh);
      if (action === "delete") {
        setPickedIds(new Set());
        if (!fresh.some((c) => c.id === selectedId)) setSelectedId(fresh.length > 0 ? fresh[0].id : null);
      } else if (ids.includes(selectedId)) {
        setEditorKey((k) => k + 1);
      }
      if (action === "reset") {
        await handleCardReset();
        setLogVersion((v) => v + 1);
      }
      setToast(`${ids.length.toLocaleString()} ${ids.length === 1 ? "card" : "cards"} ${BULK_DONE[action]}.`);
    } catch (e) {
      logError("catch", e);
      if (action === "delete") editorRef.current?.keep();
      setToast("Couldn't update the selected cards.", "error");
    }
  });


  // On a phone the editor is its own screen, so it steps through the list without going back to it
  const detailIdx = IS_MOBILE && mobileDetail ? filtered.findIndex((c) => c.id === selectedId) : -1;
  const leaveDetail = () => { editorRef.current?.flush(); setMobileDetail(false); };
  const stepCard = (d) => { const c = filtered[detailIdx + d]; if (c) setSelectedId(c.id); };

  const detailTitle = mobileDetail ? (detailIdx >= 0 ? `Card ${detailIdx + 1} of ${filtered.length}` : deck.name) : "New card";
  const mView = IS_MOBILE && (mobileDetail || creatorOpen);
  const leaveView = () => (mobileDetail ? leaveDetail() : setCreatorOpen(false));

  return (
    <div className="dk-cards-root">
      {returnTo ? (
        <NavBack onClick={mView ? leaveView : onReturnToOrigin} title={mView ? detailTitle : deck.name} to={mView ? "decks" : returnTo.menu} />
      ) : (
        <NavBack onClick={mView ? leaveView : onBack} title={mView ? detailTitle : deck.name} to="decks" />
      )}
      <NavActions
        stats={mView ? null : [`${cards.length.toLocaleString()} card${cards.length !== 1 ? "s" : ""}`]}
        create={IS_MOBILE && !mView ? { label: "Create a card", onClick: () => setCreatorOpen(true) } : undefined}
        buttons={IS_MOBILE && creatorOpen ? [] : IS_MOBILE && mobileDetail ? [
          { label: "Previous card", icon: NAV_ICONS.prev, disabled: detailIdx <= 0, onClick: () => stepCard(-1) },
          { label: "Next card", icon: NAV_ICONS.next, disabled: detailIdx < 0 || detailIdx >= filtered.length - 1, onClick: () => stepCard(1) },
        ] : [
          planName && { label: "Go to Plan", icon: NAV_ICONS.goTo, onClick: () => onNavigateToPlan?.({ id: deck.plan_id, name: planName },
            { menu: "decks", label: deck.name, decksContext: { deck } }) },
          { label: "Edit Card Layout", icon: NAV_ICONS.order, onClick: () => setLayoutOpen(true) },
        ]} />
      {layoutOpen && (
        <CardLayoutPopup groupId={deck.id} layout={cardLayout} setToast={setToast} onClose={() => setLayoutOpen(false)} />
      )}

      <div className={IS_MOBILE && mobileDetail ? "dk-cards-body mobile-detail" : "dk-cards-body"}>
        <div className="dk-table-pane" ref={tablePaneRef}>
          <div className="dk-table-search">
            <div className="dk-search-row">
              <input type={IS_MOBILE ? "search" : "text"} className="dk-search-input" placeholder="Search cards..." value={search} onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Escape") setSearch(""); }} />
              <div className="dk-search-scope">
                <button className={`dk-scope-btn${scopeMain ? " active" : ""}`}
                  onClick={() => toggleScope("main")} title="Search the front and back of cards">Front / Back</button>
                <button className={`dk-scope-btn${scopeSupport ? " active" : ""}`}
                  onClick={() => toggleScope("support")} title="Search the support field of cards">Support</button>
              </div>
            </div>
            <div className="dk-sort-filter-row">
              <button ref={filterToggleRef} className={`dk-filter-toggle${filtersOpen || filter !== "all" || dateSince || dateUntil ? " active" : ""}`}
                onClick={() => setFiltersOpen(o => !o)}>Filter <Caret open={filtersOpen} menu /></button>
              <button ref={sortToggleRef} className={`dk-filter-toggle${sortOpen || sort !== "id" || sortDir !== "asc" ? " active" : ""}`}
                onClick={() => setSortOpen(o => !o)}>
                Sort <Caret open={sortOpen} menu />
              </button>
              <div className="dk-bulk-actions">
                <button className={`dk-select-toggle${selectMode ? " active" : ""}`} onClick={toggleSelectMode}>
                  {selectMode ? "Done" : "Select"}
                </button>
              </div>
            </div>
            {selectMode && (
              <div className="dk-bulk-row">
                <span className="dk-picked-count">
                  {picked.length.toLocaleString()} selected
                </span>
                {confirmingBulk && (
                  <AskPopup title={countOf(picked.length, "card")} danger onYes={() => runBulk(confirmingBulk)} onNo={() => setConfirmingBulk(null)}>
                    {confirmingBulk === "delete"
                      ? "The selected cards will be deleted, with their review history. Delete?"
                      : <>The selected cards go back to <b>Tier 1</b>, and their review history is cleared. Reset?</>}
                  </AskPopup>
                )}
                <ActionMenu label="Apply" className="dk-bulk-btn primary apply" disabled={picked.length === 0} actions={[
                  { key: "due", label: "Make Due", disabled: !deck.plan_id || anyPaused, onPick: () => runBulk("due"),
                    title: !deck.plan_id ? "Link this deck to a plan to make cards due" : anyPaused ? "Paused cards can't be made due" : "Makes the selected cards due now, on top of your daily quota, ahead of every other due card" },
                  { key: "priority", label: "Give Priority", disabled: anyPaused, onPick: () => runBulk("priority"),
                    title: anyPaused ? "Paused cards can't be given priority" : "Moves the selected cards ahead of the waiting queue for your next study session" },
                  { key: "reset", label: "Reset to Tier 1", disabled: !allReview, onPick: () => once(() => setConfirmingBulk("reset")),
                    title: !allReview ? "Only review cards can be reset to Tier 1" : "Resets the selected review cards to Tier 1 and clears their grade history" },
                  { key: "similar", label: allSimilar ? "Hide Similar" : "Show Similar", onPick: () => runBulk(allSimilar ? "similar_off" : "similar_on"),
                    title: allSimilar ? "Stops the selected cards from showing similar cards while studied" : "Shows similar cards from this deck while each selected card is studied" },
                  { key: "pause", label: allPaused ? "Unpause" : "Pause", onPick: () => runBulk(allPaused ? "unpause" : "pause"),
                    title: allPaused ? "Returns the selected cards to SRS study sessions" : "Keeps the selected cards out of SRS study sessions until unpaused" },
                ]} />
                <button className="dk-bulk-btn danger" disabled={picked.length === 0} onClick={() => once(() => setConfirmingBulk("delete"))}
                  title="Deletes the selected cards">Delete</button>
              </div>
            )}
            {sortOpen && (
              <FloatingMenu menuRef={sortMenuRef} className={IS_MOBILE ? "dk-filter-bar dk-filter-popup m-sort-sheet" : "dk-filter-bar dk-filter-popup"} title={IS_MOBILE ? "Sort cards" : undefined}>
                {SORTS.map(s => (
                  <button key={s.key} className={`dk-filter-btn${sort === s.key ? " active" : ""}`}
                    onClick={() => { if (sort !== s.key) pickSort(s.key); }}>
                    {s.label}
                  </button>
                ))}
                <span />
                {[{ key: "asc", label: "Ascending ↑" }, { key: "desc", label: "Descending ↓" }].map(d => (
                  <button key={d.key} className={`dk-filter-btn${sortDir === d.key ? " active" : ""}`}
                    onClick={() => setSortDir(d.key)}>
                    {d.label}
                  </button>
                ))}
              </FloatingMenu>
            )}
            {filtersOpen && (
            <FloatingMenu menuRef={filterMenuRef} className="dk-filter-bar dk-filter-popup" title={IS_MOBILE ? "Filter cards" : undefined}>
                {[
                  { key: "all",     label: "All"      },
                  { key: "due",     label: "Due" },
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
                // Phones cannot import decks, so the import-based filters are left out there
                ].filter(f => !IS_MOBILE || (f.key !== "custom" && f.key !== "uploaded")).map(f => (
                  <button key={f.key}
                    className={`dk-filter-btn${filter === f.key ? " active" : ""}`}
                    onClick={() => setFilter(f.key)}>
                    {f.label}
                  </button>
                ))}
                {today && (
                  <>
                    <span />
                    <div className="dk-date-filter">
                      <span>{IS_MOBILE ? "Last seen" : "Last seen:"}</span>
                      <input type="date" value={dateSince} onChange={e => setDateSince(e.target.value)} />
                      <span>-</span>
                      <input type="date" value={dateUntil} onChange={e => setDateUntil(e.target.value)} />
                      {(dateSince || dateUntil) && <button className="dk-date-clear" title="Clear" onClick={() => { setDateSince(""); setDateUntil(""); }}>×</button>}
                    </div>
                  </>
                )}
            </FloatingMenu>
            )}
          </div>

          {failed ? (
            <div className="dk-table-scroll m-empty-wrap"><LoadFailed what="cards" onRetry={() => once(loadCards)} /></div>
          ) : IS_MOBILE && filtered.length === 0 && cards.length === 0 && !search && filter === "all" && !dateSince && !dateUntil ? (
            <div className="dk-table-scroll m-empty-wrap">
              <EmptyState title="No cards yet">Press <AddGlyph family="decks" /> at the top right to add one.</EmptyState>
            </div>
          ) : filtered.length === 0 ? (
            <div className="dk-table-scroll">
              <div className="dk-table-empty">
                {filter === "due" && !deck.plan_id
                  ? "This deck isn't linked to a plan."
                  : sort === "retention"
                    ? "No cards have been reviewed enough to have a review retention."
                    : sort === "reviews" && cards.length > 0 && !cards.some(c => c.tier != 0)
                      ? "Every card is still new, so none have been reviewed."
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
                  <colgroup>{selectMode && <col className="dk-col-check" />}<col /><col /><col className="dk-col-due" />{!IS_MOBILE && <col className="dk-col-paused" />}</colgroup>
                  <thead>
                    <tr>
                      {selectMode && (
                        <th className="dk-check-cell">
                          <input type="checkbox" checked={allPicked} onChange={pickAll} title="Select every card shown"
                            ref={(el) => { if (el) el.indeterminate = picked.length > 0 && !allPicked; }} />
                        </th>
                      )}
                      <th>Front</th><th>Back</th><th>Due</th>{!IS_MOBILE && <th>Paused</th>}
                    </tr>
                  </thead>
                </table>
              </div>
              <div className="dk-table-wrap">
              <div className="dk-table-scroll" ref={tableScrollRef} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
                <table className="dk-card-table">
                  <colgroup>{selectMode && <col className="dk-col-check" />}<col /><col /><col className="dk-col-due" />{!IS_MOBILE && <col className="dk-col-paused" />}</colgroup>
                  <tbody>
                    <tr aria-hidden="true"><td colSpan={(selectMode ? 5 : 4) - (IS_MOBILE ? 1 : 0)} style={spacerStyle(winStart * ROW_H)} /></tr>
                    {filtered.slice(winStart, winEnd).map((card, i) => {
                    const index = winStart + i;
                    const front = cardText(card, "front");
                    const back = cardText(card, "back");
                    return (
                      <tr key={card.id}
                        className={[
                          index === 0 ? "dk-first" : "",
                          index % 2 === 1 ? "dk-even" : "",
                          (IS_MOBILE && selectMode ? pickedIds.has(card.id) : card.id === selectedId) ? "selected" : "",
                          card.is_due && deck.plan_id
                            ? (card.tier === 0 ? "is-new-due" : "is-review-due")
                            : "",
                        ].filter(Boolean).join(" ")}
                        onClick={(e) => { if (selectMode) pickRow(card, index, e.shiftKey); setSelectedId(card.id); if (IS_MOBILE && !selectMode) setMobileDetail(true); }}>
                        {selectMode && (
                          <td className="dk-check-cell">
                            <input type="checkbox" checked={pickedIds.has(card.id)} readOnly tabIndex={-1} />
                          </td>
                        )}
                        <td><div className="dk-cell-clamp">{front}</div></td>
                        <td><div className="dk-cell-clamp">{back}</div></td>
                        <td>
                          <div className="dk-due-cell">
                            {(card.sequence < PRIORITY_CEIL || card.is_cram) && (
                              <span className="dk-due-marks dk-due-marks--ghost" aria-hidden="true">
                                {card.sequence < PRIORITY_CEIL && <span className="dk-priority-star">★</span>}
                                {card.is_cram && <span className="dk-cram-mark">↻</span>}
                              </span>
                            )}
                            <span>
                              {pausedDue(card, card.sequence > 0 ? `${card.sequence}d` : card.is_due && deck.plan_id ? "Today" : "ASAP")}
                            </span>
                            {(card.sequence < PRIORITY_CEIL || card.is_cram) && (
                              <span className="dk-due-marks">
                                {card.sequence < PRIORITY_CEIL && <span className="dk-priority-star" title="Prioritized">★</span>}
                                {card.is_cram && <span className="dk-cram-mark" title="Cram">↻</span>}
                              </span>
                            )}
                          </div>
                          {IS_MOBILE && card.is_paused && <div className="dk-due-paused">Paused</div>}
                        </td>
                        {!IS_MOBILE && <td>{card.is_paused ? "Yes" : "—"}</td>}
                      </tr>
                    );
                    })}
                    <tr aria-hidden="true"><td colSpan={(selectMode ? 5 : 4) - (IS_MOBILE ? 1 : 0)} style={spacerStyle((filtered.length - winEnd) * ROW_H)} /></tr>
                  </tbody>
                </table>
              </div>
              <ScrollThumb target={tableScrollRef} />
              </div>
            </>
          )}

          <div className={`dk-creator-toggle-row${creatorOpen ? " open" : ""}`} ref={toggleRowRef} onMouseDown={startCreatorDrag} onClick={toggleCreator}>
            <span style={{ fontSize: 13, fontWeight: 700 }}>Create a card</span>
            <span className="t-caret"><Caret open={creatorOpen} /></span>
          </div>
          {creatorOpen && (
            <div className="dk-new-card-dark" style={creatorHeight != null ? { height: creatorHeight, maxHeight: "none" } : undefined}>
              <NewCardForm setToast={setToast} groupId={deck.id} onCreated={handleCreated} />
            </div>
          )}
        </div>

        <CardEditor
          key={editorKey}
          setToast={setToast}
          card={selectedCard}
          onSaved={handleSaved}
          onDeleted={handleDeleted}
          onRescheduled={handleRescheduled}
          onCardReset={handleCardReset}
          inPlan={!!deck.plan_id}
          logVersion={logVersion}
          controlRef={editorRef}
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
    if (!initialDeck) return;
    onClearInitial?.();
    // A handed-in deck can be stale after edits on another page, so reload it
    let cancelled = false;
    loggedInvoke("get_decks")
      .then((decks) => {
        if (cancelled) return;
        const fresh = decks.find((d) => d.id === initialDeck.id);
        setActiveDeck((cur) => (cur?.id !== initialDeck.id ? cur : fresh ?? null));
        if (!fresh) setView((v) => (v === VIEW_CARDS ? VIEW_DECKS : v));
      })
      .catch((e) => logError("get_decks", e));
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- pages unmount on tab change, so the handed-in deck is read once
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
