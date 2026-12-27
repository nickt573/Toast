import { useLayoutEffect, useRef } from "react";
import { IS_MOBILE } from "./platform";

const KINDS = [["new", "t-due-new"], ["review", "t-due-review"], ["cram", "t-due-cram"]];

// A number per kind with its label in one row, each kind in its own colour
function Tally({ counts, maxes }) {
    return (
        <span className="t-due-tally">
            {KINDS.map(([label, cls], i) => counts[i] == null ? null : (
                <span key={label} className="t-due-tally-row">
                    <b className={cls}>
                        {counts[i].toLocaleString()}{maxes?.[i] != null && <i>/{maxes[i].toLocaleString()}</i>}
                    </b>
                    <span>{label}</span>
                </span>
            ))}
        </span>
    );
}

// What a deck covered today, written out like a phone footer
export function StudiedLine({ studied, className = "" }) {
    return (
        <span className={`t-studied-line ${className}`.trim()}>
            <span className="t-studied-lead">Studied</span>
            <b className="t-due-new">{studied[0].toLocaleString()}</b> new, <b className="t-due-review">{studied[1].toLocaleString()}</b> review
        </span>
    );
}

// A deck's cards due on one line, the total then each kind after a rule; short of room the whole line shrinks to fit
// A plan card passes its own head in place of the total, so the rest of the line is the deck's own
export default function DueLine({ due, maxes, studied, head, headKey = "" }) {
    const ref = useRef(null);
    const key = [...due, ...(maxes ?? []), ...(studied ?? []), headKey].join();
    useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return;
        const fit = () => {
            const grp = el.firstElementChild;
            el.style.setProperty("--due-s", "1");
            // A studied note at the end keeps its size, so the counts get what it leaves
            const note = grp.nextElementSibling;
            const room = el.clientWidth - (note ? note.offsetWidth + parseFloat(getComputedStyle(el).columnGap) : 0);
            if (grp.scrollWidth <= room + 0.5) return;
            let s = room / grp.scrollWidth;
            el.style.setProperty("--due-s", s.toFixed(3));
            while (grp.scrollWidth > room + 0.5 && s > 0.3) {
                s -= 0.01;
                el.style.setProperty("--due-s", s.toFixed(3));
            }
        };
        fit();
        const ro = new ResizeObserver(fit);
        ro.observe(el);
        document.fonts?.addEventListener("loadingdone", fit);
        return () => { ro.disconnect(); document.fonts?.removeEventListener("loadingdone", fit); };
    }, [key]);
    const total = due[0] + due[1] + due[2];
    return (
        <div className={IS_MOBILE ? "t-due-line" : "t-due-line t-due-fit"} ref={ref}>
            <span className="t-due-grp">
                <span className="t-due-head">
                    {head ?? <>
                        <span className="t-due-total">{total.toLocaleString()}</span>
                        <span className="t-due-label">{total === 1 ? "card" : "cards"}{IS_MOBILE ? "" : " due"}</span>
                    </>}
                </span>
                <Tally counts={due} maxes={maxes} />
            </span>
            {studied && studied[0] + studied[1] > 0 && <StudiedLine studied={studied} className="t-due-studied" />}
        </div>
    );
}
