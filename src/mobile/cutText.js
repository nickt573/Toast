import { IS_MOBILE } from "../platform";

// On phones a runaway name is cut with an ellipsis, wide characters counting double
export function cutText(text, max = 90) {
    if (!IS_MOBILE || !text) return text;
    let used = 0;
    let out = "";
    for (const ch of text) {
        used += ch.codePointAt(0) > 0x2e7f ? 2 : 1;
        if (used > max) return `${out.trimEnd()}…`;
        out += ch;
    }
    return text;
}
