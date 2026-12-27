import { useEffect, useState } from "react";
import { loggedInvoke, logError } from "../logger";

// Front orders its own parts, and back and support share one row so their parts can interleave
export const LAYOUT_ROWS = ["front", "answer"];

export const DEFAULT_LAYOUT = {
  front: ["text", "images", "audio"],
  answer: ["back_text", "back_images", "back_audio", "support_text", "support_images", "support_audio"],
};

const KIND_LABELS = { text: "Text", images: "Images", audio: "Audio" };
const SIDE_LABELS = { back: "Back", support: "Support" };

// A part is a kind on the front row, and side_kind on the answer row
export function splitPart(row, part) {
  if (row === "front") return { side: "front", kind: part };
  const i = part.indexOf("_");
  return { side: part.slice(0, i), kind: part.slice(i + 1) };
}

export function partLabel(row, part) {
  const { side, kind } = splitPart(row, part);
  return row === "front" ? KIND_LABELS[kind] : `${SIDE_LABELS[side]} ${KIND_LABELS[kind]}`;
}

// Layouts saved before media merged name the old parts, and ones saved before back and
// support shared a row list each side apart, so both read back in their saved order
const LEGACY_PARTS = { image: "images", anki_images: "images", anki_audio: "audio" };
const legacy = (parts) => Array.isArray(parts) ? parts.map((p) => LEGACY_PARTS[p] ?? p) : [];

function fill(parts, saved) {
  const kept = saved.filter((p, i, a) => parts.includes(p) && a.indexOf(p) === i);
  return [...kept, ...parts.filter((p) => !kept.includes(p))];
}

export function parseLayout(raw) {
  let saved = {};
  try { saved = raw ? JSON.parse(raw) : {}; } catch { saved = {}; }
  const answer = Array.isArray(saved.answer)
    ? saved.answer
    : [...legacy(saved.back).map((p) => `back_${p}`), ...legacy(saved.support).map((p) => `support_${p}`)];
  return {
    front: fill(DEFAULT_LAYOUT.front, legacy(saved.front)),
    answer: fill(DEFAULT_LAYOUT.answer, answer),
  };
}

export function isDefaultLayout(layout) {
  return LAYOUT_ROWS.every((row) => layout[row].join() === DEFAULT_LAYOUT[row].join());
}

const CHANGED = "toast:card-layout";

export async function saveCardLayout(groupId, layout) {
  await loggedInvoke("set_card_layout", { groupId, layout: isDefaultLayout(layout) ? null : JSON.stringify(layout) });
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: groupId }));
}

export function useCardLayout(groupId) {
  return useCardLayoutState(groupId).layout;
}

// Ready turns true once the deck's saved layout has loaded, or failed to
export function useCardLayoutState(groupId) {
  const [state, setState] = useState({ layout: DEFAULT_LAYOUT, ready: groupId == null });
  useEffect(() => {
    if (groupId == null) { setState({ layout: DEFAULT_LAYOUT, ready: true }); return; }
    let live = true;
    setState((s) => ({ ...s, ready: false }));
    const load = () => loggedInvoke("get_card_layout", { groupId })
      .then((raw) => { if (live) setState({ layout: parseLayout(raw), ready: true }); })
      .catch((e) => { logError("get_card_layout", e); if (live) setState((s) => ({ ...s, ready: true })); });
    load();
    const onChange = (e) => { if (e.detail === groupId) load(); };
    window.addEventListener(CHANGED, onChange);
    return () => { live = false; window.removeEventListener(CHANGED, onChange); };
  }, [groupId]);
  return state;
}
