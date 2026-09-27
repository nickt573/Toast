import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from "react";
import { NewCardForm, CardSearchForm, CardEditor } from "../Decks/Decks";
import { ConfirmDelete, CreateMenu, SelectMenu } from "../UIUtils";
import { mediaSrc } from "../mediaPaths";
import { AudioPlayer } from "../Decks/CardFace";
import { loggedInvoke, logError } from "../logger";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Link } from "@tiptap/extension-link";
import { useEditor, EditorContent } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import { Image } from "@tiptap/extension-image";
import { Table } from "@tiptap/extension-table";
import { TableRow } from "@tiptap/extension-table-row";
import { TableCell } from "@tiptap/extension-table-cell";
import { TableHeader } from "@tiptap/extension-table-header";
import { TextAlign } from "@tiptap/extension-text-align";
import { Color } from "@tiptap/extension-color";
import { TextStyle, FontSize } from "@tiptap/extension-text-style";
import { Highlight } from "@tiptap/extension-highlight";
import { RevealBlock } from "./CustomExtentions";
import { rewriteContentForDisplay, rewriteContentForSave, stripPastedFonts } from "./NotebookUtils";
import "./Notebooks.css";

const VIEW_NOTEBOOKS = "notebooks";
const VIEW_PAGES     = "pages";

// Choosing the default size clears the mark instead of setting one, matching the base size
const FONT_SIZES = [10, 11, 12, 13, 14, 16, 18, 20, 24, 28, 32];
const DEFAULT_FONT_SIZE = 13;

// The mark stores a concrete hex value, so CSS variables can't be used here
const FONT_COLORS = [
    { label: "Default",    value: null },
    { label: "Red",        value: "#C0392B" },
    { label: "Orange",     value: "#C2702A" },
    { label: "Gold",       value: "#B08A1F" },
    { label: "Green",      value: "#4A8C5E" },
    { label: "Blue",       value: "#3E6E96" },
    { label: "Purple",     value: "#7A5E8A" },
    { label: "Brown",      value: "#8A6E55" },
    { label: "Terracotta", value: "#C2705A" },
    { label: "Grey",       value: "#6B5458" },
];

// Cell fills sit behind text, so value is a light true-hue tint, while swatch shows a bolder
// standard rainbow color on the picker square
const FILL_COLORS = [
    { label: "Default", value: null,      swatch: null },
    { label: "Red",     value: "#F4A9A3", swatch: "#E5484D" },
    { label: "Orange",  value: "#F7C489", swatch: "#F5871F" },
    { label: "Yellow",  value: "#F6E68A", swatch: "#F2C94C" },
    { label: "Green",   value: "#A9DCA9", swatch: "#3FA85A" },
    { label: "Blue",    value: "#A5C8EC", swatch: "#2F80ED" },
    { label: "Purple",  value: "#CBB6E6", swatch: "#9B51E0" },
    { label: "Grey",    value: "#DAD6D6", swatch: "#98999B" },
];

// A fill belongs to the cell rather than to the text in it, so it stays put while the
// contents are edited and survives a row or column moving
const cellFillAttribute = {
    backgroundColor: {
        default: null,
        parseHTML: (el) => el.style.backgroundColor || null,
        renderHTML: (attrs) =>
            attrs.backgroundColor ? { style: `background-color: ${attrs.backgroundColor}` } : {},
    },
};

const FillableTableCell = TableCell.extend({
    addAttributes() { return { ...this.parent?.(), ...cellFillAttribute }; },
});

const FillableTableHeader = TableHeader.extend({
    addAttributes() { return { ...this.parent?.(), ...cellFillAttribute }; },
});

async function pickFile(extensions) {
    try {
        const path = await open({ multiple: false, filters: [{ name: "File", extensions }] });
        return path ?? null;
    } catch { return null; }
}

// Matches the backend's ORDER BY name COLLATE NOCASE
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

// Empty paragraphs don't count, any other node type does
function isContentEmpty(json) {
    const hasContent = (node) => {
        if (!node) return false;
        if (node.type === "text") return (node.text ?? "").trim().length > 0;
        if (node.type !== "paragraph" && node.type !== "doc") return true;
        return (node.content ?? []).some(hasContent);
    };
    return !json || !hasContent(json);
}

// Notebook List

function NotebookList({ setToast, onOpenNotebook }) {
    const [notebooks, setNotebooks] = useState([]);
    const [loading, setLoading] = useState(true);
    const [pageCounts, setPageCounts] = useState({});
    const [newName, setNewName] = useState("");
    const [editingId, setEditingId] = useState(null);
    const [editingName, setEditingName] = useState("");

    const [creating, setCreating] = useState(false);
    const [merging, setMerging] = useState(false);
    const [mergeNotebookA, setMergeNotebookA] = useState(null);
    const [mergeNotebookB, setMergeNotebookB] = useState(null);
    const [mergeName, setMergeName] = useState("");

    useEffect(() => {
        loggedInvoke("get_notebooks").then(setNotebooks).catch(e => logError("catch", e)).finally(() => setLoading(false));
        loggedInvoke("get_notebook_page_counts")
            .then(rows => setPageCounts(Object.fromEntries(rows)))
            .catch(e => logError("catch", e));
    }, []);

    const createNotebook = async () => {
        const name = newName.trim();
        if (!name) {setToast("Please enter a valid name.", "warn"); return; };
        try {
            const nb = await loggedInvoke("create_notebook", { name });
            setNotebooks((prev) => [...prev, nb].sort(byName));
            setToast(`${nb.name} successfully created.`);
            setNewName("");
            setCreating(false);
        } catch (e) { logError("catch", e); setToast("Failed to create notebook.", "error"); }
    };

    const startEdit = (nb, e) => { e.stopPropagation(); setEditingId(nb.id); setEditingName(nb.name); };

    const confirmEdit = async (id) => {
        const name = editingName.trim();
        if (!name) { setEditingId(null); setToast("Please enter a valid name.", "warn"); return; }
        try {
            await loggedInvoke("update_notebook", { notebook: { id, plan_id: null, name, group_type: "notebook" } });
            setNotebooks((prev) => prev.map((n) => n.id === id ? { ...n, name } : n).sort(byName));
            setToast(`${editingName} successfully updated.`);
        } catch (e) { logError("catch", e); setToast("Failed to update notebook.", "error"); }
        setEditingId(null);
    };

    const duplicateNotebook = async (nb) => {
        const existing = new Set(notebooks.map((n) => n.name));
        let name = `${nb.name} (copy)`;
        let n = 2;
        while (existing.has(name)) { name = `${nb.name} (copy ${n})`; n++; }
        try {
            const copy = await loggedInvoke("duplicate_notebook", { notebookId: nb.id, newName: name });
            const [updated, counts] = await Promise.all([
                loggedInvoke("get_notebooks"),
                loggedInvoke("get_notebook_page_counts"),
            ]);
            setNotebooks(updated);
            setPageCounts(Object.fromEntries(counts));
            setToast(`${copy.name} created.`);
        } catch (e) { logError("catch", e); setToast("Failed to duplicate notebook.", "error"); }
    };

    const deleteNotebook = async (id) => {
        const target = notebooks.find((n) => n.id === id);
        try {
            await loggedInvoke("delete_notebook", { id });
            setNotebooks((prev) => prev.filter((n) => n.id !== id));
            setToast(`${target?.name ?? "Notebook"} deleted.`);
        } catch (e) { logError("catch", e); setToast("Failed to delete notebook.", "error"); }
    };

    const startMerge = () => {
        setCreating(false);
        setMerging(true);
        setMergeNotebookA(notebooks.length > 0 ? notebooks[0].id : null);
        setMergeNotebookB(notebooks.length > 1 ? notebooks[1].id : null);
        setMergeName("");
    };

    const confirmMerge = async () => {
        if (!mergeNotebookA || !mergeNotebookB) { setToast("Please select two notebooks.", "warn"); return; }
        if (mergeNotebookA === mergeNotebookB) { setToast("Please select two different notebooks.", "warn"); return; }
        if (!mergeName.trim()) { setToast("Please enter a name for the merged notebook.", "warn"); return; }
        try {
            const newNb = await loggedInvoke("merge_notebooks", {
                notebookAId: mergeNotebookA,
                notebookBId: mergeNotebookB,
                newName: mergeName.trim(),
            });
            const updatedNotebooks = await loggedInvoke("get_notebooks");
            setNotebooks(updatedNotebooks);
            setToast(`Notebooks merged into ${newNb.name}.`);
            setMerging(false);
        } catch (e) { logError("catch", e); setToast("Failed to merge notebooks.", "error"); }
    };

    const totalPages = notebooks.reduce((s, nb) => s + (pageCounts[nb.id] ?? 0), 0);

    return (
        <>
            <div className="landing-hdr landing-hdr--notebook">
                <h2>Notebooks</h2>
                {notebooks.length > 0 && (
                    <span className="hdr-context">
                        {notebooks.length} {notebooks.length === 1 ? "notebook" : "notebooks"} · {totalPages.toLocaleString()} {totalPages === 1 ? "page" : "pages"}
                    </span>
                )}
                <button onClick={startMerge} disabled={notebooks.length < 2}>Merge Notebooks</button>
                <CreateMenu open={creating}
                    onToggle={() => { setCreating((c) => !c); setMerging(false); }}
                    value={newName} onChange={setNewName} onCreate={createNotebook}
                    title="New Notebook" placeholder="New notebook name..." />
            </div>
            {merging && (
                <div className="nb-merge-panel">
                    <div style={{ fontSize: 13, fontWeight: 500 }}>Merge two notebooks</div>
                    <div className="nb-merge-row">
                        <SelectMenu value={mergeNotebookA} onChange={(v) => setMergeNotebookA(v)}
                            placeholder="Select a notebook"
                            options={notebooks.filter(n => n.id !== mergeNotebookB).map(n => ({ value: n.id, label: n.name }))} />
                        <span style={{ fontSize: 12, color: "var(--t-text-3)" }}>+</span>
                        <SelectMenu value={mergeNotebookB} onChange={(v) => setMergeNotebookB(v)}
                            placeholder="Select a notebook"
                            options={notebooks.filter(n => n.id !== mergeNotebookA).map(n => ({ value: n.id, label: n.name }))} />
                    </div>
                    <input type="text" placeholder="New notebook name..." value={mergeName}
                        onChange={(e) => setMergeName(e.target.value)} />
                    <div style={{ fontSize: 11, color: "var(--t-text-3)", fontStyle: "italic" }}>
                        The two source notebooks will be deleted after their pages move into the new notebook. Pages are ordered by date created. If either notebook is linked to a todo, that link will be removed.
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                        <button className="primary" onClick={confirmMerge}>Merge</button>
                        <button onClick={() => setMerging(false)}>Cancel</button>
                    </div>
                </div>
            )}
            <div className="nb-list">
                {!loading && notebooks.length === 0 && <div className="landing-empty">No notebooks yet. Create one above.</div>}
                {notebooks.map((nb) => (
                    <div className="landing-card landing-card--notebook" key={nb.id} onClick={() => onOpenNotebook(nb)}>
                        <div className="landing-card-body">
                            {editingId === nb.id ? (
                                <input className="nb-notebook-name-input" value={editingName} autoFocus
                                    onClick={(e) => e.stopPropagation()}
                                    onChange={(e) => setEditingName(e.target.value)}
                                    onKeyDown={(e) => {
                                        if (e.key === "Enter") confirmEdit(nb.id);
                                        if (e.key === "Escape") setEditingId(null);
                                    }}
                                    onBlur={() => confirmEdit(nb.id)} />
                            ) : (
                                <>
                                    <span className="landing-card-name">{nb.name}</span>
                                    <div className="landing-card-stats">
                                        <span className="landing-stat landing-stat--page">
                                            <b>{pageCounts[nb.id] ?? 0}</b>
                                            <span>{(pageCounts[nb.id] ?? 0) === 1 ? "page" : "pages"}</span>
                                        </span>
                                        <span className="landing-stat-divider" />
                                        <button className="nb-newpage-btn" style={{ alignSelf: "center" }} onClick={(e) => { e.stopPropagation(); onOpenNotebook(nb, true); }}>+ New Page</button>
                                    </div>
                                </>
                            )}
                        </div>
                        <div className="landing-card-actions" onClick={(e) => e.stopPropagation()}>
                            {editingId === nb.id ? (
                                <>
                                    <button className="primary" onMouseDown={(e) => e.preventDefault()} onClick={() => confirmEdit(nb.id)}>Save</button>
                                    <button onMouseDown={(e) => e.preventDefault()} onClick={() => setEditingId(null)}>Cancel</button>
                                </>
                            ) : (
                                <>
                                    <button onClick={(e) => startEdit(nb, e)}>Edit</button>
                                    <button onClick={(e) => { e.stopPropagation(); duplicateNotebook(nb); }}>Duplicate</button>
                                    <ConfirmDelete onConfirm={() => deleteNotebook(nb.id)} small />
                                </>
                            )}
                        </div>
                    </div>
                ))}
            </div>
        </>
    );
}

// Audio Recorder

// 16 kHz is plenty for voice and keeps the WAV and its IPC payload far smaller
const WAV_RATE = 16000;

function encodeWav(pcm, srcRate) {
    let samples = pcm;
    let rate = srcRate;
    if (srcRate > WAV_RATE) {
        const n = Math.floor(pcm.length * WAV_RATE / srcRate);
        samples = new Float32Array(n);
        const step = srcRate / WAV_RATE;
        for (let i = 0; i < n; i++) {
            const pos = i * step, j = Math.floor(pos), frac = pos - j;
            samples[i] = pcm[j] + (pcm[Math.min(j + 1, pcm.length - 1)] - pcm[j]) * frac;
        }
        rate = WAV_RATE;
    }
    const buf = new ArrayBuffer(44 + samples.length * 2);
    const v = new DataView(buf);
    const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    ws(0, "RIFF"); v.setUint32(4, 36 + samples.length * 2, true); ws(8, "WAVE");
    ws(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    ws(36, "data"); v.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
        const s = Math.max(-1, Math.min(1, samples[i]));
        v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Uint8Array(buf);
}

// MediaRecorder is deliberately not used, WebKitGTK advertises a type but emits zero bytes
function useAudioRecorder({ audioFile, onAudioChange }) {
    const [recording, setRecording] = useState(false);
    const [paused, setPaused] = useState(false);
    const ctxRef = useRef(null);
    const nodesRef = useRef([]);
    const chunksRef = useRef([]);
    const pausedRef = useRef(false);
    const streamRef = useRef(null);

    function teardown() {
        streamRef.current?.getTracks().forEach(t => t.stop());
        streamRef.current = null;
        nodesRef.current.forEach(n => { try { n.disconnect(); } catch { /* already gone */ } });
        nodesRef.current = [];
        ctxRef.current?.close().catch(() => {});
        ctxRef.current = null;
    }

    useEffect(() => teardown, []);

    async function startRecording() {
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            streamRef.current = stream;
            const ctx = new AudioContext();
            ctxRef.current = ctx;
            const source = ctx.createMediaStreamSource(stream);
            const proc = ctx.createScriptProcessor(4096, 1, 1);
            // A zero-gain sink keeps the mic from echoing while the processor stays wired
            const sink = ctx.createGain();
            sink.gain.value = 0;
            chunksRef.current = [];
            pausedRef.current = false;
            proc.onaudioprocess = (e) => {
                if (!pausedRef.current) chunksRef.current.push(new Float32Array(e.inputBuffer.getChannelData(0)));
            };
            source.connect(proc);
            proc.connect(sink);
            sink.connect(ctx.destination);
            nodesRef.current = [source, proc, sink];
            setRecording(true);
            setPaused(false);
        } catch (e) { logError("microphone_access", e); teardown(); }
    }

    function pauseRecording() { pausedRef.current = true; setPaused(true); }
    function resumeRecording() { pausedRef.current = false; setPaused(false); }

    async function stopRecording() {
        const rate = ctxRef.current?.sampleRate ?? 44100;
        teardown();
        setRecording(false);
        setPaused(false);
        const chunks = chunksRef.current;
        chunksRef.current = [];
        const total = chunks.reduce((n, c) => n + c.length, 0);
        if (total === 0) return;
        const pcm = new Float32Array(total);
        let off = 0;
        for (const c of chunks) { pcm.set(c, off); off += c.length; }
        try {
            const path = await loggedInvoke("save_page_audio", {
                data: Array.from(encodeWav(pcm, rate)),
                mime: "audio/wav",
            });
            onAudioChange(path);
        } catch (e) { logError("save_page_audio", e); }
    }

    // Only clears the reference, since deleting from disk here broke Cancel, and the real
    // cleanup happens on save or when orphaned media is swept
    function deleteAudio() { onAudioChange(null); }

    return { recording, paused, startRecording, pauseRecording, resumeRecording, stopRecording, deleteAudio };
}

// With a clip present the play button takes the record slot, so re-recording means deleting first
function AudioControls({ audioFile, audio }) {
    if (audio.recording) {
        return (
            <>
                {!audio.paused ? (
                    <button className="nb-tb-btn record recording pause" onClick={audio.pauseRecording}>⏸ Pause</button>
                ) : (
                    <button className="nb-tb-btn record recording" onClick={audio.resumeRecording}>▶ Resume</button>
                )}
                <button className="nb-tb-btn stop" onClick={audio.stopRecording}>■ Stop</button>
            </>
        );
    }
    if (audioFile) {
        return (
            <>
                <AudioPlayer path={audioFile} buttonClassName="audio-btn sm" seekable />
                <button className="nb-tb-btn danger" onClick={audio.deleteAudio}>Delete Audio</button>
            </>
        );
    }
    return (
        <button className="nb-tb-btn record" onClick={audio.startRecording}>● Record</button>
    );
}

// Page Editor

export function PageEditor({ header, content, onChange, editable, audioFile, onAudioChange }) {
    const [linkPrompt, setLinkPrompt] = useState(false);
    const [linkText, setLinkText] = useState("");
    const [linkUrl, setLinkUrl] = useState("");
    const [colorPrompt, setColorPrompt] = useState(false);
    const [fillPrompt, setFillPrompt] = useState(false);
    const audio = useAudioRecorder({ audioFile, onAudioChange: onAudioChange ?? (() => {}) });

    const toolbarRef = useRef(null);
    const [tbScroll, setTbScroll] = useState({ l: false, r: false });
    const updateTbScroll = useCallback(() => {
        const el = toolbarRef.current;
        if (!el) return;
        const l = el.scrollLeft > 1;
        const r = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
        setTbScroll((prev) => (prev.l === l && prev.r === r ? prev : { l, r }));
    }, []);
    // The wheel only sends a vertical delta, so redirect it since the toolbar scrolls sideways
    const handleTbWheel = useCallback((e) => {
        const el = toolbarRef.current;
        if (!el || el.scrollWidth <= el.clientWidth) return;
        if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
        el.scrollLeft += e.deltaY;
        e.preventDefault();
    }, []);

    const editor = useEditor({
        extensions: [
            // Heading is off since sizing is a numeric font size, not a document level, and
            // legacy heading nodes are migrated on load
            StarterKit.configure({ code: false, codeBlock: false, link: false, heading: false }),
            TextStyle,
            Color,
            FontSize,
            Highlight.configure({ multicolor: true }),
            Link.configure({ openOnClick: false, inclusive: false, autolink: false }),
            Image.extend({
                addAttributes() {
                    return { ...this.parent?.(), rawPath: { default: null } };
                },
            }).configure({ allowBase64: false }),
            Table.configure({ resizable: true }),
            TableRow,
            FillableTableCell,
            FillableTableHeader,
            TextAlign.configure({ types: ["paragraph"] }),
            RevealBlock,
        ],
        content: content ?? null,
        editable,
        editorProps: { transformPastedHTML: stripPastedFonts },
        onUpdate: ({ editor }) => { onChange(editor.getJSON()); },
    }, [editable]);

    useEffect(() => {
        if (!editor) return;
        const current = JSON.stringify(editor.getJSON());
        const incoming = JSON.stringify(content);
        if (current !== incoming) {
            setTimeout(() => { editor.commands.setContent(content ?? null, false); }, 0);
        }
    }, [content]);

    useEffect(() => {
        if (!editable || !editor) return;
        updateTbScroll();
        const el = toolbarRef.current;
        if (!el) return;
        const ro = new ResizeObserver(updateTbScroll);
        ro.observe(el);
        return () => ro.disconnect();
    }, [editable, editor, audioFile, audio.recording, audio.paused, updateTbScroll]);

    const insertImage = useCallback(async () => {
        if (!editor) return;
        const path = await pickFile(["png", "jpg", "jpeg", "gif", "webp"]);
        if (path) {
            editor.chain().focus().setImage({ src: mediaSrc(path), rawPath: path }).run();
        }
    }, [editor]);

    const closeLinkPrompt = useCallback(() => {
        setLinkPrompt(false);
        setLinkText("");
        setLinkUrl("");
    }, []);

    const confirmLink = useCallback(() => {
        const url = linkUrl.trim();
        if (!url) { closeLinkPrompt(); return; }
        const text = linkText.trim() || url;
        const href = url.startsWith("http") ? url : `https://${url}`;
        editor.chain().focus()
            .insertContent({ type: "text", marks: [{ type: "link", attrs: { href } }], text })
            .insertContent({ type: "text", text: " " })
            .run();
        closeLinkPrompt();
    }, [editor, linkText, linkUrl, closeLinkPrompt]);

    const insertRevealBlock = useCallback(() => {
        if (!editor) return;
        editor.chain().focus().insertContent({ type: "revealBlock", attrs: { prompt: "", answer: "" } }).run();
    }, [editor]);

    const handleViewClick = useCallback((e) => {
        if (!editable) {
            const a = e.target.closest("a");
            if (a?.href) { e.preventDefault(); openUrl(a.href); }
        }
    }, [editable]);

    const applyColor = useCallback((value) => {
        setColorPrompt(false);
        const chain = editor.chain().focus();
        (value ? chain.setColor(value) : chain.unsetColor()).run();
    }, [editor]);

    // Fills every cell the selection touches, so dragging across a row paints the row
    const applyFill = useCallback((value) => {
        setFillPrompt(false);
        editor.chain().focus().setCellAttribute("backgroundColor", value).run();
    }, [editor]);

    if (!editor) return null;

    const textStyle = editor.getAttributes("textStyle");
    const activeFontSize = parseInt(textStyle.fontSize, 10) || DEFAULT_FONT_SIZE;
    const activeColor = textStyle.color ?? null;
    const inTable = editor.isActive("table");
    const activeFill = (editor.isActive("tableHeader")
        ? editor.getAttributes("tableHeader")
        : editor.getAttributes("tableCell")).backgroundColor ?? null;

    return (
        <div className="nb-editor-wrap">
            {editable && (
                <div className="nb-toolstack">
                    {header}
                    {linkPrompt && (
                        <div className="nb-inline-prompt">
                            <input type="text" autoFocus
                                placeholder="Display text (optional)"
                                value={linkText}
                                onChange={(e) => setLinkText(e.target.value)}
                                onKeyDown={(e) => {
                                    if (e.key === "Enter") confirmLink();
                                    if (e.key === "Escape") closeLinkPrompt();
                                }} />
                            <input type="text"
                                placeholder="URL"
                                value={linkUrl}
                                onChange={(e) => setLinkUrl(e.target.value)}
                                onKeyDown={(e) => {
                                    if (e.key === "Enter") confirmLink();
                                    if (e.key === "Escape") closeLinkPrompt();
                                }} />
                            <button className="nb-tb-btn" onClick={confirmLink}>Insert</button>
                            <button className="nb-tb-btn" onClick={closeLinkPrompt}>Cancel</button>
                        </div>
                    )}
                    {/* Swatches on their own row, the toolbar would clip an anchored popover */}
                    {colorPrompt && (
                        <div className="nb-inline-prompt nb-color-prompt">
                            {FONT_COLORS.map(({ label, value }) => (
                                <button key={label} title={label}
                                    className={`nb-color-swatch${value === null ? " nb-color-swatch--default" : ""}${activeColor === value ? " active" : ""}`}
                                    style={value ? { background: value } : undefined}
                                    onClick={() => applyColor(value)}>
                                    {value === null ? "Default" : ""}
                                </button>
                            ))}
                            <button className="nb-tb-btn quiet" onClick={() => setColorPrompt(false)}>Cancel</button>
                        </div>
                    )}
                    {fillPrompt && inTable && (
                        <div className="nb-inline-prompt nb-color-prompt">
                            {FILL_COLORS.map(({ label, value, swatch }) => (
                                <button key={label} title={label}
                                    className={`nb-color-swatch${value === null ? " nb-color-swatch--default" : ""}${activeFill === value ? " active" : ""}`}
                                    style={swatch ? { background: swatch } : undefined}
                                    onClick={() => applyFill(value)}>
                                    {value === null ? "Default" : ""}
                                </button>
                            ))}
                            <button className="nb-tb-btn quiet" onClick={() => setFillPrompt(false)}>Cancel</button>
                        </div>
                    )}
                    <div className={`nb-toolbar-wrap${tbScroll.l ? " scroll-l" : ""}${tbScroll.r ? " scroll-r" : ""}`}>
                    <div className="nb-toolbar" ref={toolbarRef} onScroll={updateTbScroll} onWheel={handleTbWheel}>
                        <AudioControls audioFile={audioFile} audio={audio} />
                        <div className="nb-tb-sep" />
                        <button className={`nb-tb-btn${editor.isActive("bold") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleBold().run()}><b>B</b></button>
                        <button className={`nb-tb-btn${editor.isActive("italic") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleItalic().run()}><i>I</i></button>
                        <button className={`nb-tb-btn${editor.isActive("underline") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleUnderline().run()}><u>U</u></button>
                        <button className={`nb-tb-btn${editor.isActive("strike") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleStrike().run()}><s>S</s></button>
                        <button className={`nb-tb-btn${editor.isActive("highlight") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleHighlight().run()}><mark>H</mark></button>
                        <div className="nb-tb-sep" />
                        <select className="nb-tb-select" title="Font size"
                            value={activeFontSize}
                            onChange={(e) => {
                                const v = Number(e.target.value);
                                if (v === DEFAULT_FONT_SIZE) editor.chain().focus().unsetFontSize().run();
                                else editor.chain().focus().setFontSize(`${v}px`).run();
                            }}>
                            {FONT_SIZES.map((s) => <option key={s} value={s}>{s}</option>)}
                        </select>
                        <button className={`nb-tb-btn nb-tb-color-btn${colorPrompt ? " active" : ""}`} title="Font color"
                            onClick={() => setColorPrompt((p) => !p)}>
                            A<span className="nb-tb-color-chip" style={{ background: activeColor ?? "var(--t-text)" }} />
                        </button>
                        <div className="nb-tb-sep" />
                        <button className="nb-tb-btn" onClick={() => editor.chain().focus().setTextAlign("left").run()}>≡L</button>
                        <button className="nb-tb-btn" onClick={() => editor.chain().focus().setTextAlign("center").run()}>≡C</button>
                        <button className="nb-tb-btn" onClick={() => editor.chain().focus().setTextAlign("right").run()}>≡R</button>
                        <div className="nb-tb-sep" />
                        <button className={`nb-tb-btn${editor.isActive("bulletList") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleBulletList().run()}>• List</button>
                        <button className={`nb-tb-btn${editor.isActive("orderedList") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleOrderedList().run()}>1. List</button>
                        <div className="nb-tb-sep" />
                        <button className={`nb-tb-btn${editor.isActive("blockquote") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleBlockquote().run()}>❝</button>
                        <button className="nb-tb-btn" onClick={() => editor.chain().focus().setHorizontalRule().run()}>―</button>
                        <div className="nb-tb-sep" />
                        <button className="nb-tb-btn" onClick={() => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}>⊞ Table</button>
                        {inTable && <>
                            <button className={`nb-tb-btn nb-tb-color-btn${fillPrompt ? " active" : ""}`} title="Cell fill"
                                onClick={() => setFillPrompt((p) => !p)}>
                                ▧<span className="nb-tb-color-chip" style={{ background: activeFill ?? "var(--t-surface)" }} />
                            </button>
                            <button className="nb-tb-btn" onClick={() => editor.chain().focus().addRowAfter().run()}>+Row</button>
                            <button className="nb-tb-btn" onClick={() => editor.chain().focus().addColumnAfter().run()}>+Col</button>
                            <button className="nb-tb-btn" onClick={() => editor.chain().focus().deleteRow().run()}>-Row</button>
                            <button className="nb-tb-btn" onClick={() => editor.chain().focus().deleteColumn().run()}>-Col</button>
                            <button className="nb-tb-btn" onClick={() => editor.chain().focus().deleteTable().run()}>✕ Table</button>
                        </>}
                        <div className="nb-tb-sep" />
                        <button className="nb-tb-btn" onClick={insertImage}>Image</button>
                        <button className="nb-tb-btn" onClick={() => setLinkPrompt((p) => !p)}>Link</button>
                        <div className="nb-tb-sep" />
                        <button className="nb-tb-btn" onClick={insertRevealBlock}>Reveal</button>
                        <div className="nb-tb-sep" />
                        <button className="nb-tb-btn" disabled={!editor.can().undo()} onClick={() => editor.chain().focus().undo().run()}>↩</button>
                        <button className="nb-tb-btn" disabled={!editor.can().redo()} onClick={() => editor.chain().focus().redo().run()}>↪</button>
                    </div>
                    </div>
                </div>
            )}
            <div className={`nb-editor-scroll${!editable ? " nb-view-content" : ""}`} onClick={handleViewClick}>
                <EditorContent editor={editor} />
            </div>
        </div>
    );
}

// Card Creator Panel

function CardCreatorPanel({ setToast }) {
    const [open, setOpen] = useState(false);
    const [decks, setDecks] = useState([]);
    const [deckId, setDeckId] = useState(null);
    const [mode, setMode] = useState("create");
    const [cards, setCards] = useState([]);
    const [selectedCardId, setSelectedCardId] = useState(null);
    // Held here so the search survives opening a card and coming back
    const [searchQuery, setSearchQuery] = useState("");
    const [scopeMain, setScopeMain] = useState(true);
    const [scopeSupport, setScopeSupport] = useState(true);
    // Dragged panel height, null means size to fit the form
    const [creatorHeight, setCreatorHeight] = useState(null);
    const [resizing, setResizing] = useState(false);
    const creatorRef = useRef(null);
    const dragMovedRef = useRef(false);
    const viewRef = useRef(null);
    const gridScrollRef = useRef(0);

    // Panel can't shrink below this while dragging
    const CREATOR_MIN_PX = 90;

    // The open header doubles as a drag handle, clicks still toggle and drags resize
    const startDrag = (e) => {
        if (e.button !== 0 || !open) return;
        const panel = creatorRef.current;
        const frame = panel?.offsetParent;
        if (!panel || !frame) return;
        const maxHeight = frame.getBoundingClientRect().height - 12;
        const startHeight = panel.offsetHeight;
        const startY = e.clientY;
        let moved = false;
        dragMovedRef.current = false;

        const heightAt = (ev) => Math.min(maxHeight, Math.max(CREATOR_MIN_PX, startHeight + (startY - ev.clientY)));
        const onMove = (ev) => {
            if (!moved && Math.abs(ev.clientY - startY) < 4) return;
            moved = true;
            dragMovedRef.current = true;
            setResizing(true);
            setCreatorHeight(heightAt(ev));
        };
        const onUp = () => {
            document.removeEventListener("mousemove", onMove);
            document.removeEventListener("mouseup", onUp);
            setResizing(false);
        };
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
        e.preventDefault();
    };

    const toggle = () => {
        if (dragMovedRef.current) { dragMovedRef.current = false; return; }
        setOpen((o) => {
            if (o) { setMode("create"); setSelectedCardId(null); }
            return !o;
        });
    };

    // Lock the open panel to the create form's height so switching views never resizes it
    useLayoutEffect(() => {
        if (!open || creatorHeight != null) return;
        const panel = creatorRef.current;
        const toggleBar = panel?.querySelector(".nb-card-toggle");
        const view = panel?.querySelector(".nb-cc-view");
        const header = panel?.querySelector(".nb-cc-header");
        if (!panel || !toggleBar || !view) return;
        const frame = panel.offsetParent;
        const maxHeight = frame ? frame.getBoundingClientRect().height - 12 : Infinity;
        const natural = toggleBar.offsetHeight + (header?.offsetHeight ?? 0) + view.scrollHeight;
        setCreatorHeight(Math.min(natural, maxHeight));
    }, [open, creatorHeight]);

    useLayoutEffect(() => {
        const el = viewRef.current;
        if (el) el.scrollTop = selectedCardId ? 0 : gridScrollRef.current;
    }, [selectedCardId]);

    useEffect(() => {
        loggedInvoke("get_groups")
            .then((groups) => setDecks(groups.filter((g) => g.group_type === "deck")))
            .catch(e => logError("catch", e));
    }, []);

    useEffect(() => {
        setSelectedCardId(null);
        if (!deckId) { setCards([]); return; }
        loggedInvoke("get_cards", { deckId }).then(setCards).catch(e => logError("catch", e));
    }, [deckId]);

    const selectedDeck = decks.find((d) => d.id === deckId) ?? null;
    const selectedCard = cards.find((c) => c.id === selectedCardId) ?? null;

    const onCardSaved = async (updated) => {
        const old = cards.find((c) => c.id === updated.id);
        if (old?.is_paused !== updated.is_paused) {
            const fresh = await loggedInvoke("get_cards", { deckId });
            setCards(fresh);
        } else {
            setCards((prev) => prev.map((c) => c.id === updated.id ? updated : c));
        }
    };
    const onCardDeleted = async () => {
        const fresh = await loggedInvoke("get_cards", { deckId });
        setCards(fresh);
        setSelectedCardId(null);
    };
    const onCardRescheduled = (updated) => setCards((prev) => prev.map((c) => c.id === updated.id ? updated : c));

    const openCard = (id) => {
        gridScrollRef.current = viewRef.current?.scrollTop ?? 0;
        setSelectedCardId(id);
    };

    const deckSelector = (
        <div className="nb-cc-deck">
            <label>Deck</label>
            <SelectMenu value={deckId} onChange={(v) => setDeckId(v)}
                placeholder="Select a deck…"
                emptyHint="No decks yet"
                options={decks.map((d) => ({ value: d.id, label: d.name }))} />
        </div>
    );

    const searchGlass = (
        <svg className="nb-search-glass" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
            <circle cx="10.5" cy="10.5" r="7" />
            <line x1="15.5" y1="15.5" x2="21" y2="21" />
        </svg>
    );

    // An open card swaps Create for Back so leaving it never needs a scroll to the top
    const modeButton = mode === "create"
        ? { icon: searchGlass, label: "Search", onClick: () => {
            if (!deckId) { setToast("Please select a deck.", "warn"); return; }
            setMode("search");
        } }
        : selectedCard
            ? { icon: "←", label: "Back", onClick: () => setSelectedCardId(null) }
            : { icon: "+", label: "Create", onClick: () => setMode("create") };

    return (
        <div
            ref={creatorRef}
            className={`nb-card-creator${open ? " open" : ""}${resizing ? " resizing" : ""}`}
            style={open && creatorHeight != null ? { height: creatorHeight } : undefined}
        >
            <div className="nb-card-toggle" onMouseDown={startDrag} onClick={toggle}>
                <span style={{ fontSize: 13, fontWeight: 700 }}>Create a card</span>
                <span className="t-caret">{open ? "▾" : "▸"}</span>
            </div>
            {/* Kept mounted while closed so in-progress input survives toggling */}
            <div className="nb-card-body">
                <div className="nb-cc-header">
                    <button className="dk-creator-mode-btn" onClick={modeButton.onClick}>
                        <span className="dk-creator-mode-icon">{modeButton.icon}</span>{modeButton.label}
                    </button>
                    {deckSelector}
                </div>
                <div className="nb-cc-view" ref={viewRef}>
                    {/* Kept mounted under search so a half-filled create form survives the switch */}
                    <div style={{ display: mode === "create" ? "contents" : "none" }}>
                        <NewCardForm
                            groupId={deckId}
                            setToast={setToast}
                            onCreated={(card) => setCards((prev) => [...prev, card])}
                            deckSelector={null}
                        />
                    </div>
                    {mode === "search" && (selectedCard ? (
                        <CardEditor
                            setToast={setToast}
                            card={selectedCard}
                            onSaved={onCardSaved}
                            onDeleted={onCardDeleted}
                            onRescheduled={onCardRescheduled}
                            inPlan={!!selectedDeck?.plan_id}
                            logVersion={0}
                        />
                    ) : (
                        <CardSearchForm
                            cards={cards}
                            selectedId={selectedCardId}
                            onSelect={openCard}
                            inPlan={!!selectedDeck?.plan_id}
                            query={searchQuery}
                            setQuery={setSearchQuery}
                            scopeMain={scopeMain}
                            setScopeMain={setScopeMain}
                            scopeSupport={scopeSupport}
                            setScopeSupport={setScopeSupport}
                        />
                    ))}
                </div>
            </div>
        </div>
    );
}

// Editable page wrapper

function EditablePageEditor({ header, initialContent, initialAudioFile, onSave, onAudioChange, onDraft }) {
    const [contentJson, setContentJson] = useState(initialContent ?? null);

    useEffect(() => {
        const handler = () => { onSave(contentJson); };
        window.addEventListener("nb-save-request", handler);
        return () => window.removeEventListener("nb-save-request", handler);
    }, [contentJson, onSave]);

    return (
        <PageEditor
            header={header}
            content={initialContent ?? null}
            onChange={(json) => { setContentJson(json); onDraft?.(json); }}
            editable={true}
            audioFile={initialAudioFile}
            onAudioChange={onAudioChange}
        />
    );
}

// Page viewer and editor

function PageView({ setToast, notebook, onBack, returnTo, onReturnToOrigin, startNewOnOpen, initialPageId }) {
    const [allPages, setAllPages] = useState([]);
    const [query, setQuery] = useState("");
    const [pageIndex, setPageIndex] = useState(0);
    // After a save the page may have moved or not existed yet, so this holds the id to
    // land on once the list settles
    const [pendingPageId, setPendingPageId] = useState(null);
    // When opened on a specific page, the list loads at index 0 first, so hold the content
    // back until we've landed on the wanted page rather than flashing the first one
    const [awaitingInitial, setAwaitingInitial] = useState(!!initialPageId);
    const [editing, setEditing] = useState(false);
    const [showSearch, setShowSearch] = useState(false);
    const [dateFrom, setDateFrom] = useState("");
    const [dateTo, setDateTo] = useState("");
    const [today,  setToday] = useState(null);
    const [isNew, setIsNew] = useState(false);
    const [editTitle, setEditTitle] = useState("");
    const [editDesc, setEditDesc] = useState("");
    const [editContent, setEditContent] = useState(null);
    const [editAudioFile, setEditAudioFile] = useState(null);
    const liveContentRef = useRef(null);
    const editingRef = useRef(false);
    const exitRef = useRef(() => {});

    useEffect(() => {
        loadPages();
        loggedInvoke("get_current_date").then(setToday).catch(e => logError("catch", e));
    }, [notebook.id]);

    useEffect(() => { if (startNewOnOpen) startNew(); }, []);

    // Leaving the notebook by any route saves an open edit, matching the Back button
    useEffect(() => () => exitRef.current(), []);

    // Opened from a tagged todo, land on that page once the list loads. A page since deleted
    // just isn't found, so it stays on the first, which is the wanted fallback
    useEffect(() => { if (initialPageId) setPendingPageId(initialPageId); }, []);

    async function loadPages() {
        try {
            const pages = await loggedInvoke("get_pages", { notebookId: notebook.id });
            setAllPages(pages);
        } catch (e) { logError("catch", e); setToast("Failed to load pages.", "error"); }
    }

    const filteredPages = useMemo(() => {
        let pages = allPages;
        if (query.trim()) {
            const q = query.toLowerCase();
            pages = pages.filter(p =>
                p.title.toLowerCase().includes(q) || (p.description ?? "").toLowerCase().includes(q)
            );
        }
        if (dateFrom) pages = pages.filter(p => p.created_date && p.created_date >= dateFrom);
        if (dateTo) pages = pages.filter(p => p.created_date && p.created_date <= dateTo);
        return pages;
    }, [allPages, query, dateFrom, dateTo]);

    // Filter changes start over at page one, and editing must not reset the index or you
    // wouldn't stay on the saved page
    useEffect(() => { setPageIndex(0); }, [query, dateFrom, dateTo]);

    useEffect(() => {
        setPageIndex((prev) => Math.min(prev, Math.max(0, filteredPages.length - 1)));
    }, [filteredPages.length]);

    // Runs after the reset above, so landing on a saved page wins over the filter reset
    useEffect(() => {
        if (pendingPageId === null || allPages.length === 0) return;
        const idx = filteredPages.findIndex(p => p.id === pendingPageId);
        if (idx !== -1) setPageIndex(idx);
        setPendingPageId(null);
        setAwaitingInitial(false);
    }, [filteredPages, allPages.length, pendingPageId]);

    const currentPage = filteredPages[pageIndex] ?? null;

    function startEdit(page) {
        setEditTitle(page.title);
        setEditDesc(page.description ?? "");
        setEditAudioFile(page.audio_file ?? null);
        let parsed = null;
        try { parsed = rewriteContentForDisplay(JSON.parse(page.content)); }
        catch { /* unreadable content edits as blank */ }
        setEditContent(parsed);
        liveContentRef.current = parsed;
        editingRef.current = true;
        setIsNew(false); setEditing(true);
    }

    function startNew() {
        setEditTitle(""); setEditDesc(""); setEditContent(null); setEditAudioFile(null);
        liveContentRef.current = null;
        editingRef.current = true;
        setIsNew(true); setEditing(true);
    }

    async function savePage(contentJson, isAutosave = false) {
        const title = editTitle.trim() || "Untitled";
        const contentStr = JSON.stringify(rewriteContentForSave(contentJson));
        try {
            if (isNew) {
                const newPage = await loggedInvoke("create_page", {
                    page: {
                        group_id: notebook.id,
                        title,
                        description: editDesc.trim() || null,
                        content: contentStr,
                        audio_file: editAudioFile,
                    }
                });
                setAllPages((prev) => [...prev, newPage]);
                // Clear both filters so the new page can't be filtered out from under you
                setQuery(""); setDateFrom(""); setDateTo(""); setPendingPageId(newPage.id);
                if (!isAutosave) setToast("Page created.");
            } else {
                await loggedInvoke("update_page", {
                    page: {
                        ...currentPage,
                        title,
                        description: editDesc.trim() || null,
                        content: contentStr,
                        audio_file: editAudioFile,
                    }
                });
                setAllPages((prev) => prev.map((p) =>
                    p.id === currentPage.id
                        ? { ...currentPage, title, description: editDesc.trim() || null, content: contentStr, audio_file: editAudioFile }
                        : p
                ));
                // Follow the page if a retitle moved it within the current filter
                setPendingPageId(currentPage.id);
                if (!isAutosave) setToast("Page saved.");
            }
            editingRef.current = false;
            setEditing(false); setIsNew(false);
            // Recordings replaced mid-edit stay on disk until now, and the database is
            // authoritative so orphans are safe to sweep
            loggedInvoke("cleanup_orphaned_media").catch(e => logError("cleanup_orphaned_media", e));
            return true;
        } catch (e) { logError("catch", e); setToast("Failed to save page.", "error"); return false; }
    }

    // Back autosaves, and an entirely empty untitled page is discarded instead of saved
    async function handleBack(navigate) {
        if (editingRef.current) {
            const draft = liveContentRef.current;
            const hasContent = !isContentEmpty(draft) || editDesc.trim() || editAudioFile;
            if (!editTitle.trim() && !hasContent) {
                await onCancel();
            } else if (!(await savePage(draft, true))) {
                return;
            }
        }
        navigate();
    }
    exitRef.current = () => handleBack(() => {});

    async function deletePage() {
        if (!currentPage) return;
        try {
            await loggedInvoke("delete_page", { id: currentPage.id });
            setAllPages((prev) => prev.filter((p) => p.id !== currentPage.id));
            // Land on the previous page, and deleting the first leaves index 0, which is
            // now the page that followed it
            setPageIndex((prev) => Math.max(0, prev - 1));
            setToast("Page deleted.");
        } catch (e) { logError("catch", e); setToast("Failed to delete page.", "error"); }
    }

    function getDisplayContent(page) {
        try { return rewriteContentForDisplay(JSON.parse(page.content)); }
        catch { return null; }
    }

    function formatDate(dateStr) {
        if (!dateStr) return "";
        try {
            const [year, month, day] = dateStr.split("-").map(Number);
            return new Date(year, month - 1, day).toLocaleDateString("en-US", {
                year: "numeric", month: "long", day: "numeric"
            });
        } catch { return dateStr; }
    }

    async function onCancel() {
        editingRef.current = false;
        setEditing(false);
        setIsNew(false);
        await loggedInvoke("cleanup_orphaned_media");
    }

    return (
        <div className="nb-pages-root">
            <div className="detail-title-band detail-title-band--notebook">
                {returnTo ? (
                    <button className="quiet" onClick={() => handleBack(onReturnToOrigin)}>← Back to {returnTo.label}</button>
                ) : (
                    <button className="quiet" onClick={() => handleBack(onBack)}>← Back</button>
                )}
                <div className="detail-title detail-title--notebook">{notebook.name}</div>
                <span className="hdr-context">{allPages.length.toLocaleString()} page{allPages.length !== 1 ? "s" : ""}</span>
                {!editing && allPages.length > 1 && (
                    <button onClick={() => setShowSearch(s => !s)}>
                        <svg className="nb-search-glass" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
                            <circle cx="10.5" cy="10.5" r="7" />
                            <line x1="15.5" y1="15.5" x2="21" y2="21" />
                        </svg>
                        Search
                    </button>
                )}
                {!editing && <button onClick={startNew}>+ New Page</button>}
            </div>

            {!editing && showSearch && allPages.length > 1 && (
                <div className="nb-search">
                    <input type="text" placeholder="Search pages by title or description…" value={query}
                        onChange={(e) => { setQuery(e.target.value); }} />
                    {today && (
                        <div className="nb-date-filter">
                            <span>Created:</span>
                            <input type="date" value={dateFrom} max={dateTo || today} onChange={e => setDateFrom(e.target.value)} />
                            <span className="nb-date-dash">-</span>
                            <input type="date" value={dateTo} min={dateFrom || undefined} max={today} onChange={e => setDateTo(e.target.value)} />
                            {(dateFrom || dateTo) && <button className="nb-date-clear" title="Clear" onClick={() => { setDateFrom(""); setDateTo(""); }}>×</button>}
                        </div>
                    )}
                </div>
            )}

            <div className="nb-page-area">
                {editing ? (
                    <>
                        <div className="nb-edit-body">
                            <div className="nb-page-scroll">
                                <EditablePageEditor
                                    header={
                                        <div className="nb-page-meta">
                                            <div className="nb-page-meta-edit">
                                                <input className="nb-page-title-input" placeholder="Title…" value={editTitle} onChange={(e) => setEditTitle(e.target.value)}
                                                    onKeyDown={(e) => { if (e.key === "Enter") window.dispatchEvent(new CustomEvent("nb-save-request")); if (e.key === "Escape") onCancel(); }} />
                                                <input className="nb-page-desc-input" placeholder="Description (optional)…" value={editDesc} onChange={(e) => setEditDesc(e.target.value)}
                                                    onKeyDown={(e) => { if (e.key === "Enter") window.dispatchEvent(new CustomEvent("nb-save-request")); if (e.key === "Escape") onCancel(); }} />
                                                <button className="primary" onClick={() => window.dispatchEvent(new CustomEvent("nb-save-request"))}>Save</button>
                                                <button onClick={onCancel}>Cancel</button>
                                            </div>
                                            <hr className="nb-page-divider" />
                                        </div>
                                    }
                                    initialContent={editContent}
                                    initialAudioFile={editAudioFile}
                                    onSave={savePage}
                                    onAudioChange={setEditAudioFile}
                                    onDraft={(json) => { liveContentRef.current = json; }}
                                />
                            </div>
                            <CardCreatorPanel setToast={setToast} />
                        </div>
                    </>
                ) : (
                    <>
                        {awaitingInitial ? null : allPages.length === 0 ? (
                            <div className="nb-page-empty">No pages yet, create one above!</div>
                        ) : filteredPages.length === 0 ? (
                            <div className="nb-no-match">No pages match your filters.</div>
                        ) : currentPage ? (
                            <div className="nb-page-scroll">
                                <div className="nb-page-meta">
                                    <div className="nb-page-meta-row">
                                        {currentPage.created_date && (
                                            <span className="nb-page-date">Created {formatDate(currentPage.created_date)}</span>
                                        )}
                                        <span className="nb-page-actions">
                                            <button onClick={() => startEdit(currentPage)}>Edit</button>
                                            <ConfirmDelete onConfirm={deletePage} />
                                        </span>
                                    </div>
                                    <div className="nb-page-heading">
                                        <div className="nb-page-title">{currentPage.title}</div>
                                        {currentPage.description && (
                                            <div className="nb-page-description">{currentPage.description}</div>
                                        )}
                                    </div>
                                    <hr className="nb-page-divider" />
                                    {currentPage.audio_file && (
                                        <div className="nb-page-audio">
                                            <AudioPlayer path={currentPage.audio_file} buttonClassName="audio-btn sm" seekable style={{ width: "100%", justifyContent: "flex-start" }} />
                                        </div>
                                    )}
                                </div>
                                <PageEditor
                                    content={getDisplayContent(currentPage)}
                                    onChange={() => {}}
                                    editable={false}
                                    audioFile={currentPage.audio_file ?? null}
                                />
                            </div>
                        ) : null}
                        {!awaitingInitial && filteredPages.length > 0 && (
                            <div className="nb-page-nav">
                                <button onClick={() => setPageIndex((i) => i === 0 ? filteredPages.length - 1 : i - 1)}>{"‹"}</button>
                                <span className="nb-page-nav-indicator">
                                    <input
                                        type="number"
                                        inputMode="numeric"
                                        className="nb-page-jump"
                                        min={1}
                                        max={filteredPages.length}
                                        key={pageIndex}
                                        defaultValue={pageIndex + 1}
                                        onClick={(e) => e.target.select()}
                                        onKeyDown={(e) => {
                                            if (e.key === "Enter") { e.target.blur(); return; }
                                            if (e.key === "Escape") { e.target.value = pageIndex + 1; e.target.blur(); return; }
                                            // block non-numeric keys
                                            if (e.key.length === 1 && !/[0-9]/.test(e.key)) e.preventDefault();
                                        }}
                                        onPaste={(e) => {
                                            if (!/^[0-9]+$/.test(e.clipboardData.getData("text"))) e.preventDefault();
                                        }}
                                        onBlur={(e) => {
                                            const n = parseInt(e.target.value, 10);
                                            if (!isNaN(n)) {
                                                // out-of-range clamps to the last page or the first
                                                const idx = Math.min(filteredPages.length - 1, Math.max(0, n - 1));
                                                setPageIndex(idx);
                                                e.target.value = idx + 1;
                                            } else {
                                                e.target.value = pageIndex + 1;
                                            }
                                        }}
                                    />
                                    <span>/ {filteredPages.length}</span>
                                </span>
                                <button onClick={() => setPageIndex((i) => i === filteredPages.length - 1 ? 0 : i + 1)}>{"›"}</button>
                            </div>
                        )}
                    </>
                )}
            </div>
        </div>
    );
}

// Root

export default function Notebooks({ setToast, initialNotebook, initialPageId, onClearInitial, returnTo, onReturnToOrigin, homeSignal }) {
    const [view, setView] = useState(initialNotebook ? VIEW_PAGES : VIEW_NOTEBOOKS);
    const [activeNotebook, setActiveNotebook] = useState(initialNotebook ?? null);
    const [startNewOnOpen, setStartNewOnOpen] = useState(false);

    // Re-clicking the Notebooks tab comes back here, compared against the count this mount
    // started on since the effect runs on mount as well
    const signalAtMount = useRef(homeSignal);
    useEffect(() => {
        if (homeSignal === signalAtMount.current) return;
        setActiveNotebook(null);
        setStartNewOnOpen(false);
        setView(VIEW_NOTEBOOKS);
    }, [homeSignal]);

    useEffect(() => {
        if (initialNotebook) onClearInitial?.();
    }, []);

    return (
        <>
            <div className="nb-root">
                {view === VIEW_NOTEBOOKS && (
                    <NotebookList setToast={setToast} onOpenNotebook={(nb, startNew = false) => { setActiveNotebook(nb); setStartNewOnOpen(startNew); setView(VIEW_PAGES); }} />
                )}
                {view === VIEW_PAGES && activeNotebook && (
                    <PageView
                        setToast={setToast}
                        notebook={activeNotebook}
                        onBack={() => { setActiveNotebook(null); setStartNewOnOpen(false); setView(VIEW_NOTEBOOKS); }}
                        returnTo={returnTo}
                        onReturnToOrigin={onReturnToOrigin}
                        startNewOnOpen={startNewOnOpen}
                        initialPageId={activeNotebook.id === initialNotebook?.id ? initialPageId : null}
                    />
                )}
            </div>
        </>
    );
}
