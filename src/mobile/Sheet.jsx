import { useRef } from "react";
import { createPortal } from "react-dom";
import { useMobileBack } from "./backStack";

const CLOSE_PX = 70;

// The handle at the top of every sheet, where a swipe down closes the sheet it sits in
export function SheetGrab({ onClose }) {
  const drag = useRef(null);

  const start = (e) => {
    drag.current = { y: e.touches[0].clientY, dy: 0, sheet: e.currentTarget.parentElement };
  };
  const move = (e) => {
    const d = drag.current;
    if (!d) return;
    d.dy = Math.max(0, e.touches[0].clientY - d.y);
    d.sheet.style.transform = `translateY(${d.dy}px)`;
  };
  const end = (cancelled) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    d.sheet.style.transform = "";
    if (!cancelled && d.dy > CLOSE_PX) onClose();
  };

  return (
    <div className="m-sheet-grab" onTouchStart={start} onTouchMove={move} onTouchEnd={() => end(false)} onTouchCancel={() => end(true)}>
      <span />
    </div>
  );
}

// Bottom sheet over a scrim, closed by back, a scrim tap or a swipe down on its handle
export function MobileSheet({ onClose: closeNow, className = "", menuRef, title, children }) {
  // A field that saves when it is left must save before the sheet goes
  const onClose = () => {
    document.activeElement?.blur?.();
    closeNow();
  };
  useMobileBack(true, onClose);

  // A tap on the scrim must not fall through to whatever sits under it once the sheet is gone
  const scrimTap = (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };

  return createPortal(
    <>
      <div className="m-sheet-scrim" onClick={scrimTap} onTouchEnd={scrimTap} />
      <div ref={menuRef} className={`m-sheet ${className}`.trim()} role="dialog" onClick={(e) => e.stopPropagation()}>
        <SheetGrab onClose={onClose} />
        {title && <div className="m-sheet-title">{title}</div>}
        <div className="m-sheet-body">{children}</div>
      </div>
    </>,
    document.body,
  );
}
