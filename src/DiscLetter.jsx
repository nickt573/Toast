import { useSyncExternalStore } from "react";

const shifts = new Map();
let ctx = null;
let loads = 0;
document.fonts?.addEventListener("loadingdone", () => { loads++; });

// How far below the middle the baseline sits so the drawn letter itself is centered, in em
function inkShift(ch) {
    if (shifts.has(ch)) return shifts.get(ch);
    ctx ??= document.createElement("canvas").getContext("2d");
    ctx.font = `700 100px ${getComputedStyle(document.body).fontFamily}`;
    const m = ctx.measureText(ch);
    const shift = (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 200;
    // A fallback font's measure is not kept
    if (!document.fonts || document.fonts.check(ctx.font, ch)) shifts.set(ch, shift);
    return shift;
}

const onFonts = (cb) => {
    document.fonts?.addEventListener("loadingdone", cb);
    return () => document.fonts?.removeEventListener("loadingdone", cb);
};

// A category's first letter, for the middle of an svg disc; lift raises it in svg units
export default function DiscLetter({ label, lift = 0, ...rest }) {
    useSyncExternalStore(onFonts, () => loads);
    const ch = [...label][0] ?? "";
    return (
        <text x="50%" y="50%" dy={`${inkShift(ch) - lift / (Number(rest.fontSize) || 12)}em`} textAnchor="middle" fontWeight="700" style={{ fontFamily: "inherit" }} {...rest}>
            {ch}
        </text>
    );
}
