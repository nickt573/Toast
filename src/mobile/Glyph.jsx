import { IS_MOBILE } from "../platform";

const line = { fill: "none", stroke: "currentColor", strokeLinecap: "round", strokeLinejoin: "round" };

// Phones may swap these characters for emoji, so there they are drawn
const DRAWN = {
  "↗": <path {...line} strokeWidth="2.6" d="M6.5 17.5 17 7M8.5 6.5h9v9" />,
  "▶": <path {...line} fill="currentColor" strokeWidth="2" d="M7.5 5.5v13l11-6.5z" />,
  "⏸": <path {...line} strokeWidth="4.5" d="M8 6v12M16 6v12" />,
  "■": <rect x="5" y="5" width="14" height="14" rx="1.5" fill="currentColor" />,
  "●": <circle cx="12" cy="12" r="7.5" fill="currentColor" />,
  "↩": <path {...line} strokeWidth="2.4" d="M9 5 4.5 9.5 9 14M5 9.5h9a5 5 0 0 1 0 10h-3" />,
  "↪": <path {...line} strokeWidth="2.4" d="m15 5 4.5 4.5L15 14M19 9.5h-9a5 5 0 0 0 0 10h3" />,
};

export default function Glyph({ c }) {
  if (!IS_MOBILE) return c;
  return <svg className="m-glyph" viewBox="0 0 24 24" aria-hidden="true">{DRAWN[c]}</svg>;
}
