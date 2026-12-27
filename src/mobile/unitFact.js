import { fmtUnit } from "../UIUtils";

// A logged amount as a footer fact in todo gold, its number apart from its unit, kept to one line
export function unitFact(stat) {
    const text = stat ? fmtUnit(stat.num_value, stat.unit_label, stat.unit_plural, stat.num_fraction) : "";
    if (!text) return [];
    const at = text.indexOf(" ");
    return [at < 0 ? [text, "", "todo-ink", true] : [text.slice(0, at), text.slice(at + 1), "todo-ink", true]];
}
