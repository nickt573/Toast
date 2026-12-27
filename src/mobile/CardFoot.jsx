// The one footer every phone card ends with: facts on the left, time on the right.
export default function CardFoot({ lead, facts = [], time, idle = false, note }) {
    const shown = facts.map(([value, label, color, cut], i) => (
        <span key={label} className={cut ? "m-fact-cut" : undefined} style={color ? { "--stat-c": `var(--t-${color})` } : undefined}>{lead && i === 0 && <span className="m-foot-lead">{lead}</span>}<b>{typeof value === "number" ? value.toLocaleString() : value}</b> {label}{i < facts.length - 1 && ","}</span>
    ));
    return (
        <div className={`m-foot${facts.length === 0 ? " m-foot--bare" : ""}`}>
            <span className="m-foot-facts">
                {shown}
                {note}
            </span>
            {time != null && <span className={`m-foot-time${idle ? " idle" : ""}`}>{time}</span>}
        </div>
    );
}
