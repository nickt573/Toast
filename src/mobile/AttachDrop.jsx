import { useState } from "react";
import Caret from "../Caret";
import { ItemBar } from "../UIUtils";

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

// Phone todo attachments: a footer row of counts that opens the same striped bars as a Stats entry.
export default function AttachDrop({ resources, groups, onResource, groupHandler }) {
    const [open, setOpen] = useState(false);
    const res = [...resources].sort(byName);
    const decks = groups.filter(g => g.group_type !== "notebook").sort(byName);
    const notebooks = groups.filter(g => g.group_type === "notebook").sort(byName);
    const parts = [[res.length, "resource", "clay"], [decks.length, "deck", "blue"], [notebooks.length, "notebook", "plum"]].filter(p => p[0] > 0);
    if (parts.length === 0) return null;
    const groupItems = (list, family) => list.map(g => (
        <ItemBar key={`g-${g.row_id ?? g.id}`} name={g.name} family={family} pageNumber={g.page_number} onOpen={groupHandler(g)} />
    ));
    return (
        <>
            <button type="button" className={`m-attach-toggle${open ? " open" : ""}`} aria-expanded={open}
                onClick={(e) => { e.stopPropagation(); setOpen(o => !o); }}>
                <span className="m-attach-counts">
                    {parts.map(([n, label, fam], i) => (
                        <span key={label} style={{ "--stat-c": `var(--t-${fam})` }}><b>{n}</b> {n === 1 ? label : `${label}s`}{i < parts.length - 1 && ","}</span>
                    ))}
                </span>
                <span className="t-caret"><Caret open={open} /></span>
            </button>
            {open && (
                <div className="m-attach-list" onClick={(e) => e.stopPropagation()}>
                    {res.map(r => (
                        <ItemBar key={`r-${r.row_id ?? r.id}`} name={r.name} family="resource"
                            onOpen={r.url && onResource ? () => onResource(r) : undefined} />
                    ))}
                    {groupItems(decks, "deck")}
                    {groupItems(notebooks, "notebook")}
                </div>
            )}
        </>
    );
}
