import { useRef, useState } from "react";
import { logError } from "../logger";
import { once } from "../once";
import { useMobileBack } from "../mobile/backStack";
import { IS_MOBILE } from "../platform";
import { SheetGrab } from "../mobile/Sheet";
import { PopupBody } from "../UIUtils";
import { DEFAULT_LAYOUT, LAYOUT_ROWS, partLabel, saveCardLayout } from "./cardLayout";

const ROW_LABELS = { front: "Front", answer: "Back & Support" };
const GAP = 6;
// Phones stack the chips, so dragging runs down the column instead of across
const AX = IS_MOBILE
  ? { pos: "clientY", lo: "top", hi: "bottom", size: "height", move: "translateY" }
  : { pos: "clientX", lo: "left", hi: "right", size: "width", move: "translateX" };

function ChipRow({ row, parts, onChange }) {
  const rowRef = useRef(null);
  const [drag, setDrag] = useState(null);

  const start = (e, from) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const chip = e.currentTarget;
    chip.setPointerCapture(e.pointerId);
    const rects = [...rowRef.current.children].map((c) => c.getBoundingClientRect());
    const shift = rects[from][AX.size] + GAP;
    const x0 = e[AX.pos];
    let to = from;
    // Kept within the row's own span, so a chip never slides over the label or off screen
    const minDx = rects[0][AX.lo] - rects[from][AX.lo];
    const maxDx = rects[rects.length - 1][AX.hi] - rects[from][AX.hi];
    const move = (ev) => {
      const dx = Math.max(minDx, Math.min(maxDx, ev[AX.pos] - x0));
      // The leading edge decides, so a chip wider than its neighbour can still reach either end
      const left = rects[from][AX.lo] + dx;
      const right = rects[from][AX.hi] + dx;
      const mid = (r) => r[AX.lo] + r[AX.size] / 2;
      to = from
        - rects.filter((r, j) => j < from && left < mid(r)).length
        + rects.filter((r, j) => j > from && right > mid(r)).length;
      setDrag({ from, to, dx, shift });
    };
    const up = () => {
      chip.removeEventListener("pointermove", move);
      chip.removeEventListener("pointerup", up);
      chip.removeEventListener("pointercancel", up);
      setDrag(null);
      if (to !== from) {
        const next = [...parts];
        next.splice(to, 0, next.splice(from, 1)[0]);
        onChange(next);
      }
    };
    chip.addEventListener("pointermove", move);
    chip.addEventListener("pointerup", up);
    chip.addEventListener("pointercancel", up);
    setDrag({ from, to, dx: 0, shift });
  };

  const offset = (j) => {
    if (!drag) return 0;
    if (j === drag.from) return drag.dx;
    if (drag.from < drag.to && j > drag.from && j <= drag.to) return -drag.shift;
    if (drag.from > drag.to && j >= drag.to && j < drag.from) return drag.shift;
    return 0;
  };

  return (
    <div className="dk-layout-row">
      <span className="dk-layout-side">{ROW_LABELS[row]}</span>
      <div className="dk-layout-chips" ref={rowRef}>
        {parts.map((part, j) => {
          const dragging = drag?.from === j;
          return (
            <span key={part} className={`dk-layout-chip${dragging ? " is-dragging" : ""}`}
              onPointerDown={(e) => start(e, j)}
              style={{
                transform: `${AX.move}(${offset(j)}px)`,
                transition: drag && !dragging ? "transform 150ms ease" : "none",
              }}>
              <span className="dk-layout-grip" aria-hidden="true">⠿</span>
              {partLabel(row, part)}
            </span>
          );
        })}
      </div>
    </div>
  );
}

export default function CardLayoutPopup({ groupId, layout, onClose, setToast }) {
  const [draft, setDraft] = useState(layout);
  useMobileBack(true, onClose);

  const save = () => once(async () => {
    try {
      await saveCardLayout(groupId, draft);
      setToast("Card layout saved.");
      onClose();
    } catch (e) { logError("catch", e); setToast("Couldn't save that card layout.", "error"); }
  });

  return (
    <div className="hp-overlay">
      <div className="hp-popup dk-layout-popup">
        {IS_MOBILE && <SheetGrab onClose={onClose} />}
        <PopupBody>
          <div className="hp-popup-title">Card Layout</div>
          <div className="dk-layout-rows">
            {LAYOUT_ROWS.map((row) => (
              <ChipRow key={row} row={row} parts={draft[row]}
                onChange={(parts) => setDraft((d) => ({ ...d, [row]: parts }))} />
            ))}
          </div>
        </PopupBody>
        <div className="hp-popup-actions">
          <button style={{ marginRight: "auto" }} onClick={() => setDraft(DEFAULT_LAYOUT)}>Reset</button>
          <button className="primary" onClick={save}>Save</button>
          <button onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}
