import { Fragment, useState, useEffect, useRef, useSyncExternalStore } from "react";
import { mediaSrc } from "../mediaPaths";
import { logError } from "../logger";
import { openLink, toUrl } from "../links";
import { playInTurn, stopAutoplay, subscribeAutoplay, autoplayPath, readAudioBytes } from "./cardAudio";
import { DEFAULT_LAYOUT, splitPart } from "./cardLayout";
import { fmtRecTime } from "../audioRecorder";
import { IS_MOBILE } from "../platform";
import Glyph from "../mobile/Glyph";

// Helpers

export function rewriteAnkiSrcs(html) {
    if (!html) return "";
    return html
        .replace(/src=["']([^"']+)["']/g, (match, src) => {
            if (src.startsWith("http") || src.startsWith("asset://")) return match;
            try { return `src="${mediaSrc(src)}"`; } catch { return match; }
        })
        .replace(/<img\b([^>]*?)>/gi, (_, attrs) => {
            const cleaned = attrs
                .replace(/\s*width=["'][^"']*["']/gi, "")
                .replace(/\s*height=["'][^"']*["']/gi, "")
                .replace(/\s*style=["'][^"']*["']/gi, "");
            return `<img${cleaned} style="max-width:100%;max-height:280px;object-fit:contain;border-radius:6px;display:block;margin:10px auto;">`;
        });
}

// Import joins fields with rules, shown as plain line breaks in the card and the editor alike
export function fieldBreaks(html) {
    if (!html) return "";
    return html
        .replace(/(<hr[^>]*>)((?:\s*<hr[^>]*>)+)/gi, (_, first, rest) => first + rest.replace(/<hr[^>]*>/gi, ""))
        .replace(/^(\s*)<hr[^>]*>/i, "$1")
        .replace(/<hr[^>]*>(\s*)$/i, "$1")
        .replace(/<hr[^>]*>/gi, "<br>");
}

export function renderAnkiHtml(html) {
    return fieldBreaks(rewriteAnkiSrcs(html));
}

// Normalize so search queries and card text always compare equal, stripping invisible
// characters, straightening curly quotes and collapsing all whitespace
export function normalizeSearchText(str) {
    if (!str) return "";
    return str
        .replace(/[\u00AD\u200B-\u200D\uFEFF]/g, "")
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/\s+/g, " ")
        .trim();
}

// Cached because the entity decode is slow and card HTML never changes in place
const stripHtmlCache = new Map();

export function stripHtml(str) {
    if (!str) return "";
    const cached = stripHtmlCache.get(str);
    if (cached !== undefined) return cached;
    const stripped = str
        .replace(/<(?:hr|br)[^>]*>/gi, ", ")
        .replace(/<div[^>]*>/gi, ", ")
        .replace(/<[^>]*>/g, "");
    const txt = document.createElement("textarea");
    txt.innerHTML = stripped;
    const result = normalizeSearchText(txt.value)
        .replace(/(\s*,\s*){2,}/g, ", ")
        .replace(/^\s*(,\s*)+/, "")
        .replace(/(,\s*)+$/, "")
        .trim();
    stripHtmlCache.set(str, result);
    return result;
}

const IMAGE_URL = /^https?:\/\/[^\s?#]+\.(?:jpe?g|png|gif|webp|avif|bmp|svg)(?:[?#][^\s]*)?$/i;
const LINK_IMG_STYLE = "max-width:100%;max-height:280px;object-fit:contain;border-radius:var(--t-r);display:block;margin:10px auto;";

// An image URL shows as its picture, anything else as the link text
function linkMarkup(url, href) {
    return IMAGE_URL.test(href)
        ? `<a href="${href}" rel="noopener noreferrer"><img src="${href}" alt="" style="${LINK_IMG_STYLE}"></a>`
        : `<a href="${href}" rel="noopener noreferrer">${url}</a>`;
}

// Links open in the browser rather than inside the app
export function openLinkClick(e) {
    const a = e.target.closest("a");
    if (a && a.href) { e.preventDefault(); openLink(a.href); }
}

export function LinkifiedText({ text }) {
    const urlRegex = /(https?:\/\/[^\s<>"]+|(?<!\w)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,}(?:\/[^\s<>"]*)?)/g;
    const escaped = (text ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    const linked = escaped.replace(urlRegex, (url) => linkMarkup(url, toUrl(url)));
    return (
        <div
            style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}
            dangerouslySetInnerHTML={{ __html: linked }}
            onClick={openLinkClick}
        />
    );
}

// Bare http(s) URLs in imported HTML become links or images, leaving existing links and tags alone
const linkifyHtmlCache = new Map();

export function linkifyHtml(html) {
    if (!html || !/https?:\/\//i.test(html)) return html;
    const cached = linkifyHtmlCache.get(html);
    if (cached !== undefined) return cached;
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.parentElement?.closest("a") && /https?:\/\//i.test(n.nodeValue)) nodes.push(n);
    }
    const escape = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    for (const n of nodes) {
        const span = document.createElement("template");
        span.innerHTML = escape(n.nodeValue).replace(/https?:\/\/[^\s<>"]+/g, (url) => linkMarkup(url, url));
        n.replaceWith(span.content);
    }
    const result = tpl.innerHTML;
    linkifyHtmlCache.set(html, result);
    return result;
}

export function stripMediaTags(html) {
    if (!html) return "";
    return html
        .replace(/<img\b[^>]*>/gi, "")
        .replace(/<audio\b[^>]*\/>/gi, "")
        .replace(/<audio\b[^>]*>[\s\S]*?<\/audio>/gi, "");
}

export function cardText(card, side) {
    const value = card[side] ?? "";
    return card.is_uploaded ? stripHtml(value) : value;
}

// Audio helpers

export function stripAudioTags(html) {
    if (!html) return "";
    return html
        .replace(/<audio\b[^>]*>[\s\S]*?<\/audio>/gi, "")
        .replace(/<audio\b[^>]*\/>/gi, "");
}

// AudioPlayer

export function AudioPlayer({ path, style, buttonClassName = "audio-btn", seekable = false }) {
    const [src, setSrc] = useState(null);
    const [ownPlaying, setPlaying] = useState(false);
    // Autoplay sounding this clip shows here as playing too, and Pause cuts it off
    const autoPlaying = useSyncExternalStore(subscribeAutoplay, autoplayPath) === path;
    const playing = ownPlaying || autoPlaying;
    const [loading, setLoading] = useState(false);
    const [failed, setFailed] = useState(false);
    const [duration, setDuration] = useState(0);
    const [current, setCurrent] = useState(0);
    const audioRef = useRef(null);
    const trackRef = useRef(null);
    const objectUrlRef = useRef(null);
    const wantPlayRef = useRef(false);

    // The clip is fetched and decoded only on the first Play, so opening or editing a page
    // that has audio stays snappy instead of paying to read a file it may never play
    useEffect(() => {
        setSrc(null);
        setPlaying(false);
        setFailed(false);
        setLoading(false);
        setDuration(0);
        setCurrent(0);
        wantPlayRef.current = false;
        return () => {
            if (objectUrlRef.current) { URL.revokeObjectURL(objectUrlRef.current); objectUrlRef.current = null; }
        };
    }, [path]);

    const pathRef = useRef(path);
    pathRef.current = path;

    async function loadSrc() {
        if (!path || src || loading) return;
        const ext = (path.split(".").pop() ?? "").toLowerCase();
        const mime = {
            mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/ogg",
            m4a: "audio/mp4", mp4: "audio/mp4", webm: "audio/webm",
        }[ext] ?? "audio/mpeg";
        setLoading(true);
        setFailed(false);
        try {
            const bytes = await readAudioBytes(path);
            if (pathRef.current !== path) return;
            // Recordings from builds whose recorder emitted no data are empty
            if (bytes.length === 0) { setFailed(true); setLoading(false); return; }
            // Played through a blob url, since data uris never reach webkit's media pipeline
            // on Linux while blob urls work everywhere
            const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
            objectUrlRef.current = url;
            setSrc(url);
            setLoading(false);
        } catch (e) {
            logError("read_audio_b64", e);
            if (pathRef.current !== path) return;
            setFailed(true);
            setLoading(false);
        }
    }

    // The click that kicked off the load starts playback once the clip is wired up
    useEffect(() => {
        if (src && wantPlayRef.current) {
            wantPlayRef.current = false;
            audioRef.current?.play().catch(e => { logError("audio_play", e); setFailed(true); });
        }
    }, [src]);

    function handleToggle() {
        stopAutoplay();
        if (autoPlaying) return;
        if (!src) { wantPlayRef.current = true; loadSrc(); return; }
        const audio = audioRef.current;
        if (!audio) return;
        if (playing) {
            audio.pause();
        } else {
            audio.play().catch(e => { logError("audio_play", e); setFailed(true); });
        }
    }

    function seekToClientX(clientX) {
        const track = trackRef.current, audio = audioRef.current;
        if (!track || !audio || !duration) return;
        const rect = track.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        const t = ratio * duration;
        audio.currentTime = t;
        setCurrent(t);
    }

    function handleSeekPointerDown(e) {
        e.preventDefault();
        seekToClientX(e.clientX);
        const move = (ev) => seekToClientX(ev.clientX);
        const up = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
            window.removeEventListener("pointercancel", up);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
        window.addEventListener("pointercancel", up);
    }

    if (failed) {
        return (
            <div style={{ fontSize: 12, color: "var(--t-text-3)", textAlign: "center", ...style }}>
                Audio unavailable
            </div>
        );
    }

    return (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, ...style }}>
            {src && (
                <audio
                    ref={audioRef}
                    src={src}
                    onPlay={() => setPlaying(true)}
                    onPause={() => setPlaying(false)}
                    onEnded={() => setPlaying(false)}
                    onError={() => setFailed(true)}
                    onLoadedMetadata={() => { const d = audioRef.current?.duration; setDuration(Number.isFinite(d) ? d : 0); }}
                    onTimeUpdate={() => setCurrent(audioRef.current?.currentTime ?? 0)}
                />
            )}
            {seekable && (
                <div
                    ref={trackRef}
                    className={`audio-seek${duration ? "" : " disabled"}`}
                    onPointerDown={duration ? handleSeekPointerDown : undefined}
                    role="slider"
                    aria-label="Seek audio"
                    aria-valuemin={0}
                    aria-valuemax={Math.round(duration) || 0}
                    aria-valuenow={Math.round(current)}
                >
                    <div className="audio-seek-fill" style={{ width: `${duration ? Math.min(100, (current / duration) * 100) : 0}%` }} />
                </div>
            )}
            {seekable && duration > 0 && (
                <span className="t-rec-time audio-time">{fmtRecTime(Math.floor(current))} / {fmtRecTime(Math.floor(duration))}</span>
            )}
            <button onClick={handleToggle} disabled={loading} className={buttonClassName}>
                <span style={{ fontSize: "1.1em" }}><Glyph c={playing ? "⏸" : "▶"} /></span>
                <span>{loading ? "Loading..." : playing ? "Pause" : "Play"}</span>
            </button>
        </div>
    );
}

// CardFace

const imgStyle = {
    maxWidth: "100%",
    maxHeight: 280,
    objectFit: "contain",
    borderRadius: "var(--t-r)",
    display: "block",
    margin: "10px auto 0",
};

const audioWrapStyle = {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: 6,
    marginTop: 10,
};

const audioStyle = { width: "100%", maxWidth: 320 };

const answerBlockStyle = {
    width: "100%",
    boxSizing: "border-box",
};

// Short and centred rather than a rule across the whole card, wearing the same edge the
// audio buttons do, and only the front and the answer get one
const frontBackRuleStyle = {
    width: 400,
    ...(IS_MOBILE && { maxWidth: "100%" }),
    height: 2,
    background: "var(--t-espresso-lt)",
    margin: "16px auto",
};

const DETAILS_RE = /(<details\b[\s\S]*?<\/details>)/gi;

// Images inside a details dropdown stay in it
const stripLooseImgs = (html) => (html ?? "").split(DETAILS_RE)
    .map((part) => /^<details\b/i.test(part) ? part : part.replace(/<img\b[^>]*>/gi, ""))
    .join("");
const collapseTagGaps = (html) => html.replace(/>[ \t]*\n\s*</g, "><");

// One side's images or audio paths, in the order they were added
export function sideMedia(card, side, kind) {
    return (card.media ?? []).filter((m) => m.side === side && m.kind === kind).map((m) => m.path);
}

// With autoplay, every clip on a side plays in turn when that side appears, and flipping cuts
// the front short so the back starts at once
export function CardFace({ card, showBack, autoplay = false, layout = DEFAULT_LAYOUT }) {
    const isHtml = card.is_uploaded;
    const sides = Object.fromEntries(["front", "back", "support"].map((key) => [key, {
        text: card[key],
        images: sideMedia(card, key, "image"),
        audio: sideMedia(card, key, "audio"),
    }]));
    const answer = layout.answer.map((part) => ({ part, ...splitPart("answer", part) }));
    const frontAudio = layout.front.includes("audio") ? sides.front.audio : [];
    const answerAudio = answer.filter((p) => p.kind === "audio").flatMap((p) => sides[p.side].audio);

    useEffect(() => {
        if (!autoplay) return;
        playInTurn(showBack ? answerAudio : frontAudio);
        return stopAutoplay;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- each card remounts, so autoplay only reruns on flip
    }, [autoplay, showBack]);

    const field = (text, style) => isHtml
        ? <div className="card-field" style={{ ...style, fontFamily: "inherit", whiteSpace: "pre-wrap", wordBreak: "break-word" }} onClick={openLinkClick} dangerouslySetInnerHTML={{ __html: linkifyHtml(renderAnkiHtml(collapseTagGaps(stripLooseImgs(stripAudioTags(text)))).trim()) }} />
        : <div className="card-field" style={{ ...style, whiteSpace: "pre-wrap", wordBreak: "break-word" }}><LinkifiedText text={text} /></div>;

    // Null when the part has nothing to show
    const renderPart = (side, kind, key, textStyle) => {
        const media = sides[side];
        if (kind === "text" && media.text) return <div key={key}>{field(media.text, textStyle)}</div>;
        if (kind === "images" && media.images.length > 0) return (
            <Fragment key={key}>{media.images.map((src, i) => <img key={`img-${i}`} src={mediaSrc(src)} alt="" style={imgStyle} />)}</Fragment>
        );
        if (kind === "audio" && media.audio.length > 0) return (
            <div key={key} style={audioWrapStyle}>
                {media.audio.map((src, i) => <AudioPlayer key={`${i}-${src}`} path={src} style={audioStyle} />)}
            </div>
        );
        return null;
    };

    // Neighbouring parts of one side share a block, so support keeps its smaller muted ink
    const blocks = [];
    for (const { part, side, kind } of answer) {
        const el = renderPart(side, kind, part, side === "back" ? { fontSize: IS_MOBILE ? 23 : 15, color: "var(--t-text)" } : {});
        if (!el) continue;
        const last = blocks[blocks.length - 1];
        if (last?.side === side) last.els.push(el);
        else blocks.push({ side, els: [el] });
    }

    const isBlank = (side) => !sides[side].text && !sides[side].images.length && !sides[side].audio.length;
    const blank = (side) => <div style={{ fontSize: IS_MOBILE ? 18 : 14, fontStyle: "italic", color: "var(--t-text-3)" }}>{side === "front" ? "No front" : "No back"}</div>;

    return (
        <div style={{ width: "100%", textAlign: "center" }}>
            {isBlank("front") && blank("front")}
            {layout.front.map((kind) => renderPart("front", kind, kind, { fontSize: IS_MOBILE ? 26 : 16, fontWeight: 600, color: "var(--t-text)" }))}

            {showBack && (
                <div style={answerBlockStyle}>
                    <div style={frontBackRuleStyle} />
                    {isBlank("back") && blank("back")}
                    {blocks.map((b, i) => b.side === "back"
                        ? <Fragment key={i}>{b.els}</Fragment>
                        : <div key={i} style={{ fontSize: 13, color: "var(--t-text-2)", marginTop: 14 }}>{b.els}</div>)}
                </div>
            )}
        </div>
    );
}
