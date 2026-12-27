import { useSyncExternalStore } from "react";
import { AskPopup } from "./UIUtils";

// Questions wait their turn, so two at once never cover or drop each other
let queue = [];
const listeners = new Set();
const setQueue = (next) => { queue = next; listeners.forEach((l) => l()); };
const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };

// Asks a question from anywhere and resolves to "yes", "no" or "cancel", where urgent goes before any waiting
export const askUser = ({ urgent = false, ...question }) => new Promise((resolve) => {
  const q = { ...question, resolve };
  setQueue(urgent ? [q, ...queue] : [...queue, q]);
});

export function AskHost() {
  const q = useSyncExternalStore(subscribe, () => queue[0]);
  if (!q) return null;
  const answer = (a) => () => { setQueue(queue.filter((x) => x !== q)); q.resolve(a); };
  return (
    <AskPopup key={q.title} title={q.title} danger={q.danger} ok={q.ok} onYes={answer("yes")} onNo={answer("no")} onCancel={q.cancel ? answer("cancel") : undefined}>
      {q.text}
    </AskPopup>
  );
}
