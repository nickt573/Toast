import { useId } from "react";
import DiscLetter from "../DiscLetter";

// A category as a lettered disc with the 2px darker underside, for rows that only know its name and color.
export default function CatDisc({ label, color, size = 20, off = false }) {
    const clip = "catd" + useId().replace(/[^a-zA-Z0-9]/g, "");
    // An unpicked category is a flat grey disc, like the Home plan card's unlit ones
    if (off) return (
        <svg className="m-cat-disc" width={size} height={size} viewBox="0 0 20 20" style={{ flexShrink: 0, display: "block" }}>
            <title>{label}</title>
            <circle cx="10" cy="10" r="10" fill="var(--t-surface-2)" />
            <DiscLetter label={label} fontSize="12" fill="var(--t-silver)" />
        </svg>
    );
    return (
        <svg className="m-cat-disc" width={size} height={size} viewBox="0 0 20 20" style={{ flexShrink: 0, display: "block" }}>
            <title>{label}</title>
            <clipPath id={clip}><circle cx="10" cy="10" r="10" /></clipPath>
            <g clipPath={`url(#${clip})`}>
                <circle cx="10" cy="10" r="10" fill="var(--t-key-bdr)" />
                <circle cx="10" cy={10 - 40 / size} r="10" fill={color} />
            </g>
            {/* The face sits 2px up for its underside, so the letter rises 1px to its middle */}
            <DiscLetter label={label} fontSize="12" fill="var(--t-btn-fg)" lift={1} />
        </svg>
    );
}
