import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { loggedInvoke, logError } from "./logger";
import { once } from "./once";
import { capWhole } from "./limits";
import { addDays, fmtDate } from "./daySettings";
import { IS_MOBILE } from "./platform";
import { useMobileBack } from "./mobile/backStack";
import { SheetGrab } from "./mobile/Sheet";
import { PopupBody } from "./UIUtils";

// The longest skip with an end date, matching the backend
const MAX_SKIP_DAYS = 365;

// The line over a deck's counts, naming the day a skip ends
export function dueCaption({ is_skipped: skipped, skip_from: from, skip_until: until }) {
    if (!from) return "Due Today";
    const words = until ? `skipped until ${fmtDate(until)}` : "skipped";
    return skipped ? `S${words.slice(1)}` : `Due Today, then ${words}`;
}

// Phones have no Due Today line, so only a skip gets one, right under the name
export const SkipNote = ({ scheduler }) =>
    IS_MOBILE && scheduler.skip_from ? <div className="m-skip-note">{dueCaption(scheduler)}</div> : null;

export const unskipDeck = (groupId) => loggedInvoke("unskip_deck", { groupId });

// Asks how long to skip a deck, where one studied today starts tomorrow
export function SkipPopup({ group, studied, setToast, onSkipped, onClose }) {
    useMobileBack(true, onClose);
    const [days, setDays] = useState("1");
    const [noEnd, setNoEnd] = useState(false);
    const [today, setToday] = useState(null);
    const boxRef = useRef(null);
    useEffect(() => {
        boxRef.current?.focus();
        loggedInvoke("get_current_date").then(setToday).catch(e => logError("SkipPopup", e));
    }, []);

    const until = today && days ? fmtDate(addDays(today, Number(days) + (studied ? 1 : 0))) : null;

    const save = () => once(async () => {
        if (!noEnd && !(Number(days) > 0)) { setToast("Enter how many days to skip.", "warn"); return; }
        try {
            await loggedInvoke("skip_deck", { groupId: group.id, days: noEnd ? null : Number(days) });
            onClose();
            await onSkipped();
        } catch (e) { logError("catch", e); setToast("Couldn't skip that deck.", "error"); }
    });

    return createPortal(
        <div className="hp-overlay ask-overlay" onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") onClose(); }}>
            <div className="hp-popup ask-popup skip-popup" ref={boxRef} tabIndex={-1} role="dialog">
                {IS_MOBILE && <SheetGrab onClose={onClose} />}
                <PopupBody>
                    <div className="hp-popup-title">Skip {group.name}</div>
                    <div className="ask-text">
                        {studied && "Since you studied this deck today, the skip will start tomorrow, using tomorrow's queue. "}
                        The deck will stay exactly as is and pick up from the same queue when it comes back.
                    </div>
                    <label className={`skip-line${noEnd ? " off" : ""}`}>
                        Days to skip
                        <input type="number" min={1} max={MAX_SKIP_DAYS} step={1} value={days} disabled={noEnd}
                            onChange={(e) => setDays(capWhole(e.target.value, MAX_SKIP_DAYS, `A skip can last at most ${MAX_SKIP_DAYS} days.`, setToast))}
                            onKeyDown={(e) => { if (e.key === "Enter") save(); }} />
                        {!noEnd && Number(days) > 0 && until && <span className="skip-until">Skip until {until}</span>}
                    </label>
                    <label className="skip-line">
                        <input type="checkbox" checked={noEnd} onChange={(e) => setNoEnd(e.target.checked)} />
                        Skip until I unskip it
                    </label>
                </PopupBody>
                <div className="hp-popup-actions">
                    <button type="button" className="primary skip-yes" onClick={save}>Skip</button>
                    <button type="button" onClick={onClose}>Cancel</button>
                </div>
            </div>
        </div>,
        document.body);
}
