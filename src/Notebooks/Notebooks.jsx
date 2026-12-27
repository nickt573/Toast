import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from "react";
import { NewCardForm, CardSearchForm, CardEditor } from "../Decks/Decks";
import { useRevealNew, ConfirmDelete, Count, SelectMenu, EmptyState, LoadFailed, AddGlyph, startHeightDrag, CardMenu, sheetOnMobile, RenameSheet } from "../UIUtils";
import { NavBack, NavActions, NAV_ICONS } from "../NavSlots";
import { IS_MOBILE } from "../platform";
import Glyph from "../mobile/Glyph";
import Caret from "../Caret";
import CardFoot from "../mobile/CardFoot";
import { cutText } from "../mobile/cutText";
import { useMobileBack } from "../mobile/backStack";
import { pickMedia, saveMediaBytes } from "../mobile/media";
import { mediaSrc } from "../mediaPaths";
import { AudioPlayer } from "../Decks/CardFace";
import { loggedInvoke, logError } from "../logger";
import { once } from "../once";
import { openLink, toUrl } from "../links";
import { registerSaver } from "../openEdits";
import { NAME_MAX, cleanName } from "../limits";
import { useAudioRecorder, fmtRecTime } from "../audioRecorder";
import { save } from "@tauri-apps/plugin-dialog";
import { pickFile } from "../pickFile";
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
import { RevealBlock, Video } from "./CustomExtentions";
import { rewriteContentForDisplay, rewriteContentForSave, stripPastedFonts } from "./NotebookUtils";
import "./Notebooks.css";


const VIEW_NOTEBOOKS = "notebooks";
const VIEW_PAGES     = "pages";

// Choosing the default size clears the mark instead of setting one, matching the base size
// Text lines drawn flush to one side or centred
const ALIGN_X = { left: [4, 4], center: [4, 7], right: [4, 10] };
function AlignIcon({ side }) {
    const [x, short] = ALIGN_X[side];
    return (
        <svg viewBox="0 0 24 24" width="15" height="15" style={{ display: "block" }} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
            <path d={`M${x} 6h16M${short} 12h10M${x} 18h16`} />
        </svg>
    );
}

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
    const [failed, setFailed] = useState(false);
    const [pageCounts, setPageCounts] = useState({});
    const [newName, setNewName] = useState("");
    const [editingId, setEditingId] = useState(null);
    const [editingName, setEditingName] = useState("");

    const [creating, setCreating] = useState(false);
    const [merging, setMerging] = useState(false);
    useMobileBack(merging, () => setMerging(false));
    useMobileBack(editingId !== null, () => setEditingId(null));
    const [mergeNotebookA, setMergeNotebookA] = useState(null);
    const [mergeNotebookB, setMergeNotebookB] = useState(null);
    const [mergeName, setMergeName] = useState("");

    useEffect(() => {
        loggedInvoke("get_notebooks").then((n) => { setNotebooks(n); setFailed(false); }).catch(e => { logError("catch", e); setFailed(true); }).finally(() => setLoading(false));
        loggedInvoke("get_notebook_page_counts")
            .then(rows => setPageCounts(Object.fromEntries(rows)))
            .catch(e => logError("catch", e));
    }, []);

    const reveal = useRevealNew();
    const createNotebook = () => once(async () => {
        const name = cleanName(newName);
        if (!name) {setToast("Enter a valid name.", "warn"); return; };
        try {
            const nb = await loggedInvoke("create_notebook", { name });
            reveal(nb.id);
            setNotebooks((prev) => [...prev, nb].sort(byName));
            setToast(`${nb.name} created.`);
            setNewName("");
            setCreating(false);
        } catch (e) { logError("catch", e); setToast("Couldn't create that notebook.", "error"); }
    });

    const startEdit = (nb, e) => { e.stopPropagation(); setEditingId(nb.id); setEditingName(nb.name); };

    const confirmEdit = (id) => once(async () => {
        const name = cleanName(editingName);
        if (!name) { setEditingId(null); setToast("Enter a valid name.", "warn"); return; }
        try {
            await loggedInvoke("update_notebook", { notebook: { id, plan_id: null, name, group_type: "notebook" } });
            setNotebooks((prev) => prev.map((n) => n.id === id ? { ...n, name } : n).sort(byName));
            setToast(`${editingName} updated.`);
        } catch (e) { logError("catch", e); setToast("Couldn't update that notebook.", "error"); }
        setEditingId(null);
    });

    const duplicateNotebook = (nb) => once(async () => {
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
            reveal(copy.id);
            setToast(`${copy.name} created.`);
        } catch (e) { logError("catch", e); setToast("Couldn't copy that notebook.", "error"); }
    });

    const deleteNotebook = (id) => once(async () => {
        const target = notebooks.find((n) => n.id === id);
        try {
            await loggedInvoke("delete_notebook", { id });
            setNotebooks((prev) => prev.filter((n) => n.id !== id));
            setMergeNotebookA((picked) => picked === id ? null : picked);
            setMergeNotebookB((picked) => picked === id ? null : picked);
            setToast(`${target?.name ?? "Notebook"} deleted.`);
        } catch (e) { logError("catch", e); setToast("Couldn't delete that notebook.", "error"); }
    });

    const startMerge = () => {
        setCreating(false);
        setMerging(true);
        setMergeNotebookA(notebooks.length > 0 ? notebooks[0].id : null);
        setMergeNotebookB(notebooks.length > 1 ? notebooks[1].id : null);
        setMergeName("");
    };

    const confirmMerge = () => once(async () => {
        if (!mergeNotebookA || !mergeNotebookB) { setToast("Select two notebooks.", "warn"); return; }
        if (mergeNotebookA === mergeNotebookB) { setToast("Select two different notebooks.", "warn"); return; }
        if (!cleanName(mergeName)) { setToast("Enter a name for the merged notebook.", "warn"); return; }
        try {
            const newNb = await loggedInvoke("merge_notebooks", {
                notebookAId: mergeNotebookA,
                notebookBId: mergeNotebookB,
                newName: mergeName.trim(),
            });
            const [updatedNotebooks, counts] = await Promise.all([
                loggedInvoke("get_notebooks"),
                loggedInvoke("get_notebook_page_counts"),
            ]);
            setNotebooks(updatedNotebooks);
            setPageCounts(Object.fromEntries(counts));
            reveal(newNb.id);
            setToast(`Notebooks merged into ${newNb.name}.`);
            setMerging(false);
        } catch (e) { logError("catch", e); setToast("Couldn't merge those notebooks.", "error"); }
    });


    const totalPages = notebooks.reduce((s, nb) => s + (pageCounts[nb.id] ?? 0), 0);
    return (
        <>
            <NavActions
                stats={notebooks.length > 0 ? [
                    `${notebooks.length} ${notebooks.length === 1 ? "notebook" : "notebooks"}`,
                    `${totalPages.toLocaleString()} ${totalPages === 1 ? "page" : "pages"}`,
                ] : null}
                buttons={[{ label: "Merge Notebooks", icon: NAV_ICONS.merge, onClick: startMerge, disabled: notebooks.length < 2 }]}
                create={{ form: { open: creating, onToggle: () => { setCreating((c) => !c); setMerging(false); }, title: "New Notebook", placeholder: "New notebook name...", value: newName, onChange: setNewName, onCreate: createNotebook } }} />
            {merging && sheetOnMobile(
                <div className="nb-merge-panel">
                    <div style={{ fontSize: 13, fontWeight: 500, color: "var(--t-text)" }}>Merge Notebooks</div>
                    <div className="nb-merge-row">
                        <SelectMenu value={mergeNotebookA} onChange={(v) => setMergeNotebookA(v)}
                            placeholder="Select a notebook"
                            options={notebooks.filter(n => n.id !== mergeNotebookB).map(n => ({ value: n.id, label: n.name }))} />
                        <button type="button" className="primary t-merge-swap" title="Swap the two notebooks" aria-label="Swap the two notebooks"
                            onClick={() => { setMergeNotebookA(mergeNotebookB); setMergeNotebookB(mergeNotebookA); }}>{IS_MOBILE ? "⇅" : "⇄"}</button>
                        <SelectMenu value={mergeNotebookB} onChange={(v) => setMergeNotebookB(v)}
                            placeholder="Select a notebook"
                            options={notebooks.filter(n => n.id !== mergeNotebookA).map(n => ({ value: n.id, label: n.name }))} />
                    </div>
                    <input type="text" maxLength={NAME_MAX} className="t-merge-name" placeholder="New notebook name..." value={mergeName}
                        onChange={(e) => setMergeName(e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Enter") confirmMerge(); if (e.key === "Escape") setMerging(false); }} />
                    <div className="t-panel-foot">
                        <div className="t-panel-note">
                            The two source notebooks will be deleted after their pages move into the new notebook. Pages are ordered by date created. Tagged todos and logged history will move to the new notebook.
                        </div>
                        <div className="t-panel-btns">
                            <button className="primary" onClick={confirmMerge}>Merge</button>
                            <button onClick={() => setMerging(false)}>Cancel</button>
                        </div>
                    </div>
                </div>,
              { title: "Merge Notebooks", className: "m-sheet--merge", onClose: () => setMerging(false) })}
            <div className="nb-list">
                {!loading && failed && <LoadFailed what="notebooks" onRetry={() => once(async () => { try { setNotebooks(await loggedInvoke("get_notebooks")); setFailed(false); } catch (e) { logError("catch", e); } })} />}
                {!loading && !failed && notebooks.length === 0 && <EmptyState title="No notebooks yet">Press <AddGlyph family="notebooks" /> at the top right to create one.</EmptyState>}
                {notebooks.map((nb) => (
                    <div className="landing-card landing-card--notebook" data-item={nb.id} key={nb.id} onClick={() => editingId !== nb.id && onOpenNotebook(nb)}>
                        <div className="landing-card-body">
                            {!IS_MOBILE && editingId === nb.id ? (
                                <input maxLength={NAME_MAX} className="nb-notebook-name-input" value={editingName} autoFocus
                                    onClick={(e) => e.stopPropagation()}
                                    onChange={(e) => setEditingName(e.target.value)}
                                    onKeyDown={(e) => {
                                        if (e.key === "Enter") confirmEdit(nb.id);
                                        if (e.key === "Escape") setEditingId(null);
                                    }} />
                            ) : (
                                <>
                                    <span className="landing-card-name">{cutText(nb.name)}</span>
                                    {IS_MOBILE && <CardFoot facts={[[pageCounts[nb.id] ?? 0, (pageCounts[nb.id] ?? 0) === 1 ? "page" : "pages", "plum"]]} />}
                                    {!IS_MOBILE && (
                                    <div className="landing-card-stats">
                                        <span className="landing-stat landing-stat--page">
                                            <b>{(pageCounts[nb.id] ?? 0).toLocaleString()}</b>
                                            <span>{(pageCounts[nb.id] ?? 0) === 1 ? "page" : "pages"}</span>
                                        </span>
                                        <span className="landing-stat-divider" />
                                        <button className="nb-newpage-btn" style={{ alignSelf: "center" }} onClick={(e) => { e.stopPropagation(); onOpenNotebook(nb, true); }}>+ New Page</button>
                                    </div>
                                    )}
                                </>
                            )}
                        </div>
                        <div className="landing-card-actions" onClick={(e) => e.stopPropagation()}>
                            {IS_MOBILE && editingId === nb.id && <RenameSheet title="Edit Notebook" value={editingName} onChange={setEditingName}
                                onSave={() => confirmEdit(nb.id)} onCancel={() => setEditingId(null)} />}
                            {!IS_MOBILE && editingId === nb.id ? (
                                <>
                                    <button className="primary" onMouseDown={(e) => e.preventDefault()} onClick={() => confirmEdit(nb.id)}>Save</button>
                                    <button onMouseDown={(e) => e.preventDefault()} onClick={() => setEditingId(null)}>Cancel</button>
                                </>
                            ) : IS_MOBILE ? (
                                <CardMenu tone="notebook" title={nb.name} items={[
                                    { label: "New Page", onClick: () => onOpenNotebook(nb, true) },
                                    { label: "Edit", onClick: () => startEdit(nb, { stopPropagation() {} }) },
                                    { label: "Copy", onClick: () => duplicateNotebook(nb) },
                                    { label: "Delete", danger: true, confirm: notebookAsk(pageCounts[nb.id]), onClick: () => deleteNotebook(nb.id) },
                                ]} />
                            ) : (
                                <>
                                    <button onClick={(e) => startEdit(nb, e)}>Edit</button>
                                    <button onClick={(e) => { e.stopPropagation(); duplicateNotebook(nb); }}>Copy</button>
                                    <ConfirmDelete name={nb.name} ask={notebookAsk(pageCounts[nb.id])} onConfirm={() => deleteNotebook(nb.id)} />
                                </>
                            )}
                        </div>
                    </div>
                ))}
            </div>
        </>
    );
}

// Swaps characters any of Windows, macOS or Linux reject in a file name, and dodges reserved names
function safeFileName(name) {
    const cleaned = (name ?? "")
        // eslint-disable-next-line no-control-regex -- control characters are invalid in file names
        .replace(/[<>:"/\\|?*\u0000-\u001F]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[. ]+$/, "")
        .slice(0, 120)
        .trim();
    if (!cleaned) return "Recording";
    return /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(cleaned) ? `${cleaned} recording` : cleaned;
}

const notebookAsk = (pages = 0) => <>The notebook{pages > 0 && <> and its <Count n={pages} one="page" /></>} will be deleted. Delete?</>;
const pageAsk = (page) => `The page${page.audio_file ? " and its audio" : ""} will be deleted. Delete?`;

// Copies a stored recording to wherever the user picks, named after the page when known
async function downloadAudio(path, name) {
    const ext = (path.split(".").pop() ?? "wav").toLowerCase();
    try {
        const dest = await save({ defaultPath: `${safeFileName(name)}.${ext}`, filters: [{ name: "Audio", extensions: [ext] }] });
        if (dest) await loggedInvoke("export_page_audio", { path, dest });
    } catch (e) { logError("export_page_audio", e); }
}

const savePageRecording = (wav) => IS_MOBILE ? saveMediaBytes(wav, "page-audio") : loggedInvoke("save_media_bytes", wav, { headers: { kind: "page-audio" } });

// With a clip present the play button takes the record slot, so re-recording means deleting first
function AudioControls({ audioFile, audio, audioName }) {
    if (audio.recording) {
        return (
            <>
                {!audio.paused ? (
                    <button className="nb-tb-btn record recording pause" onClick={audio.pauseRecording}><Glyph c="⏸" /> Pause</button>
                ) : (
                    <button className="nb-tb-btn record recording" onClick={audio.resumeRecording}><Glyph c="▶" /> Resume</button>
                )}
                <button className="nb-tb-btn stop" onClick={audio.stopRecording}><Glyph c="■" /> Stop</button>
                <span className="t-rec-time">{fmtRecTime(audio.elapsed)}</span>
            </>
        );
    }
    if (audioFile) {
        return (
            <>
                <AudioPlayer path={audioFile} buttonClassName="audio-btn sm" seekable />
                {!IS_MOBILE && <button className="nb-tb-btn" onClick={() => downloadAudio(audioFile, audioName)}>Download</button>}
                <ConfirmDelete className="nb-tb-btn danger" label={IS_MOBILE ? "Delete" : "Delete Audio"} name={audioName || "Untitled page"} ask="The audio will be deleted from this page. Delete?" onConfirm={audio.deleteAudio} />
            </>
        );
    }
    return (
        <button className="nb-tb-btn record" onClick={audio.startRecording}><Glyph c="●" /> Record</button>
    );
}

// Page Editor

export function PageEditor({ header, content, onChange, editable, audioFile, onAudioChange, audioName, recorderRef, onRecordError }) {
    const [linkPrompt, setLinkPrompt] = useState(false);
    const [linkText, setLinkText] = useState("");
    const [linkUrl, setLinkUrl] = useState("");
    const [colorPrompt, setColorPrompt] = useState(false);
    const [fillPrompt, setFillPrompt] = useState(false);
    useMobileBack(linkPrompt, () => closeLinkPrompt());
    useMobileBack(colorPrompt, () => setColorPrompt(false));
    useMobileBack(fillPrompt, () => setFillPrompt(false));
    const audio = useAudioRecorder({ save: savePageRecording, onAudioChange: onAudioChange ?? (() => {}), onError: onRecordError });
    if (recorderRef) recorderRef.current = audio;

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
        // The toolbar reads the cursor's styles, so it redraws on every change
        shouldRerenderOnTransaction: true,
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
            Video,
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new editor is built with current content whenever editable changes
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
        let path;
        if (IS_MOBILE) {
            path = await pickMedia("page-image");
        } else {
            path = await pickFile(["png", "jpg", "jpeg", "gif", "webp"]);
        }
        if (path) {
            editor.chain().focus().setImage({ src: mediaSrc(path), rawPath: path }).run();
        }
    }, [editor]);

    const insertVideo = useCallback(async () => {
        if (!editor) return;
        let path;
        if (IS_MOBILE) {
            path = await pickMedia("page-video");
        } else {
            path = await pickFile(["mp4", "m4v", "mov", "webm"]);
        }
        if (path) {
            editor.chain().focus().setVideo({ src: mediaSrc(path), rawPath: path }).run();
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
        const href = toUrl(url);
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
            if (a?.href) { e.preventDefault(); openLink(a.href); }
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

    // On phones the table tools get their own row so they show the moment the caret enters a table
    const tableTools = (
        <>
            <button className={`nb-tb-btn nb-tb-color-btn${fillPrompt ? " active" : ""}`} title="Cell fill"
                onClick={() => { setColorPrompt(false); setFillPrompt((p) => !p); }}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M19 11 11 3 3 11l8 8z" /><path d="M5 11h14" /><path d="M21 15s-2 2.4-2 3.6a2 2 0 0 0 4 0C23 17.4 21 15 21 15z" fill="currentColor" stroke="none" />
                </svg><span className="nb-tb-color-chip" style={{ background: activeFill ?? "var(--t-surface)" }} />
            </button>
            <button className="nb-tb-btn" onClick={() => editor.chain().focus().addRowAfter().run()}>+Row</button>
            <button className="nb-tb-btn" onClick={() => editor.chain().focus().deleteRow().run()}>-Row</button>
            <button className="nb-tb-btn" onClick={() => editor.chain().focus().addColumnAfter().run()}>+Col</button>
            <button className="nb-tb-btn" onClick={() => editor.chain().focus().deleteColumn().run()}>-Col</button>
            <button className="nb-tb-btn" onClick={() => editor.chain().focus().deleteTable().run()}>✕ Table</button>
        </>
    );

    return (
        <div className="nb-editor-wrap">
            {editable && (
                <div className="nb-toolstack">
                    {header}
                    {linkPrompt && (
                        <div className={IS_MOBILE ? "nb-inline-prompt m-link-prompt" : "nb-inline-prompt"}>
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
                            <button className="nb-tb-btn primary" onClick={confirmLink}>Insert</button>
                            <button className={IS_MOBILE ? "nb-tb-btn" : "nb-tb-btn quiet"} onClick={closeLinkPrompt}>Cancel</button>
                        </div>
                    )}
                    <div className={`nb-toolbar-wrap${tbScroll.l ? " scroll-l" : ""}${tbScroll.r ? " scroll-r" : ""}`}>
                    <div className="nb-toolbar" ref={toolbarRef} onScroll={updateTbScroll} onWheel={handleTbWheel}>
                        {!IS_MOBILE && <><AudioControls audioFile={audioFile} audio={audio} audioName={audioName} /><div className="nb-tb-sep" /></>}
                        <button className={`nb-tb-btn${editor.isActive("bold") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleBold().run()}><b>B</b></button>
                        <button className={`nb-tb-btn${editor.isActive("italic") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleItalic().run()}><i>I</i></button>
                        <button className={`nb-tb-btn${editor.isActive("underline") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleUnderline().run()}><u>U</u></button>
                        <button className={`nb-tb-btn${editor.isActive("strike") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleStrike().run()}><s>S</s></button>
                        <button className={`nb-tb-btn${editor.isActive("highlight") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleHighlight().run()}><mark>H</mark></button>
                        <div className="nb-tb-sep" />
                        <span title="Font size" style={{ display: "inline-flex", flexShrink: 0 }}>
                        <SelectMenu className="nb-tb-select" sheetTitle="Text size" floating searchThreshold={FONT_SIZES.length}
                            value={activeFontSize}
                            options={FONT_SIZES.map((s) => ({ value: s, label: String(s) }))}
                            onChange={(v) => {
                                if (v === DEFAULT_FONT_SIZE) editor.chain().focus().unsetFontSize().run();
                                else editor.chain().focus().setFontSize(`${v}px`).run();
                            }} />
                        </span>
                        <button className={`nb-tb-btn nb-tb-color-btn${colorPrompt ? " active" : ""}`} title="Font color"
                            onClick={() => { setFillPrompt(false); setColorPrompt((p) => !p); }}>
                            A<span className="nb-tb-color-chip" style={{ background: activeColor ?? "var(--t-text)" }} />
                        </button>
                        <div className="nb-tb-sep" />
                        <button className={`nb-tb-btn nb-tb-align${editor.isActive({ textAlign: "left" }) ? " active" : ""}`} title="Align left" aria-label="Align left" onClick={() => editor.chain().focus().setTextAlign("left").run()}><AlignIcon side="left" /></button>
                        <button className={`nb-tb-btn nb-tb-align${editor.isActive({ textAlign: "center" }) ? " active" : ""}`} title="Align center" aria-label="Align center" onClick={() => editor.chain().focus().setTextAlign("center").run()}><AlignIcon side="center" /></button>
                        <button className={`nb-tb-btn nb-tb-align${editor.isActive({ textAlign: "right" }) ? " active" : ""}`} title="Align right" aria-label="Align right" onClick={() => editor.chain().focus().setTextAlign("right").run()}><AlignIcon side="right" /></button>
                        <div className="nb-tb-sep" />
                        <button className={`nb-tb-btn${editor.isActive("bulletList") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleBulletList().run()}>• List</button>
                        <button className={`nb-tb-btn${editor.isActive("orderedList") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleOrderedList().run()}>1. List</button>
                        <div className="nb-tb-sep" />
                        <button className={`nb-tb-btn${editor.isActive("blockquote") ? " active" : ""}`} onClick={() => editor.chain().focus().toggleBlockquote().run()}>❝</button>
                        <button className="nb-tb-btn" onClick={() => editor.chain().focus().setHorizontalRule().run()}>―</button>
                        <div className="nb-tb-sep" />
                        <button className="nb-tb-btn" onClick={() => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}>⊞ Table</button>
                        {inTable && !IS_MOBILE && tableTools}
                        <div className="nb-tb-sep" />
                        <button className="nb-tb-btn" onClick={insertImage}>Image</button>
                        <button className="nb-tb-btn" onClick={insertVideo}>Video</button>
                        <button className="nb-tb-btn" onClick={() => setLinkPrompt((p) => !p)}>Link</button>
                        <div className="nb-tb-sep" />
                        <button className="nb-tb-btn" onClick={insertRevealBlock}>Reveal</button>
                        <div className="nb-tb-sep" />
                        <button className="nb-tb-btn" disabled={!editor.can().undo()} onClick={() => editor.chain().focus().undo().run()}><Glyph c="↩" /></button>
                        <button className="nb-tb-btn" disabled={!editor.can().redo()} onClick={() => editor.chain().focus().redo().run()}><Glyph c="↪" /></button>
                    </div>
                    </div>
                    {IS_MOBILE && <div className="m-nb-audio"><AudioControls audioFile={audioFile} audio={audio} audioName={audioName} /></div>}
                    {IS_MOBILE && inTable && <div className="nb-table-tools">{tableTools}</div>}
                    {/* Swatches float under the toolbar so opening them doesn't push the page down */}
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
    useMobileBack(open, () => {
        if (selectedCardId !== null) setSelectedCardId(null);
        else if (mode !== "create") setMode("create");
        else setOpen(false);
    });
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
        startHeightDrag(e, {
            startHeight, min: CREATOR_MIN_PX, max: maxHeight, movedRef: dragMovedRef,
            onMove: (h) => { setResizing(true); setCreatorHeight(h); },
            onEnd: () => setResizing(false),
        });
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
        const fields = panel?.querySelector(".dk-new-card-fields");
        if (!panel || !toggleBar || !view) return;
        const frame = panel.offsetParent;
        const maxHeight = frame ? frame.getBoundingClientRect().height - 12 : Infinity;
        const natural = toggleBar.offsetHeight + (header?.offsetHeight ?? 0) + view.scrollHeight + (fields ? fields.scrollHeight - fields.clientHeight : 0);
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
        setCards([]);
        if (!deckId) return;
        // A slow deck's answer must not land on the one picked after it
        let live = true;
        loggedInvoke("get_cards", { deckId }).then((c) => { if (live) setCards(c); }).catch(e => logError("catch", e));
        return () => { live = false; };
    }, [deckId]);

    const selectedDeck = decks.find((d) => d.id === deckId) ?? null;
    const selectedCard = cards.find((c) => c.id === selectedCardId) ?? null;

    const onCardSaved = async (updated) => {
        const old = cards.find((c) => c.id === updated.id);
        if (old?.is_paused !== updated.is_paused) {
            try { setCards(await loggedInvoke("get_cards", { deckId })); }
            catch (e) { logError("get_cards", e); setCards((prev) => prev.map((c) => c.id === updated.id ? updated : c)); }
        } else {
            setCards((prev) => prev.map((c) => c.id === updated.id ? updated : c));
        }
    };
    const onCardDeleted = async () => {
        try { setCards(await loggedInvoke("get_cards", { deckId })); }
        catch (e) { logError("get_cards", e); }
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
                placeholder="Select a deck..."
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
            if (!deckId) { setToast("Select a deck.", "warn"); return; }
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
                <span className="t-caret"><Caret open={open} /></span>
            </div>
            {/* Kept mounted while closed so in-progress input survives toggling */}
            <div className="nb-card-body">
                <div className="nb-cc-header">
                    <button className="dk-creator-mode-btn" onClick={modeButton.onClick}>
                        <span className="dk-creator-mode-icon">{modeButton.icon}</span>{modeButton.label}
                    </button>
                    {deckSelector}
                </div>
                <div className={!IS_MOBILE && mode === "create" ? "nb-cc-view nb-cc-view--form" : "nb-cc-view"} ref={viewRef}>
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

function EditablePageEditor({ header, initialContent, initialAudioFile, onSave, onAudioChange, onDraft, audioName, recorderRef, onRecordError }) {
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
            audioName={audioName}
            recorderRef={recorderRef}
            onRecordError={onRecordError}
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
    useMobileBack(showSearch, () => setShowSearch(false));
    const [dateFrom, setDateFrom] = useState("");
    const [dateTo, setDateTo] = useState("");
    const [today,  setToday] = useState(null);
    const [isNew, setIsNew] = useState(false);
    const [editTitle, setEditTitle] = useState("");
    const [editDesc, setEditDesc] = useState("");
    const [editContent, setEditContent] = useState(null);
    const [editAudioFile, setEditAudioFile] = useState(null);
    const liveContentRef = useRef(null);
    const recorderRef = useRef(null);
    const editingRef = useRef(false);
    const exitRef = useRef(() => {});

    useEffect(() => {
        loadPages();
        loggedInvoke("get_current_date").then(setToday).catch(e => logError("catch", e));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadPages reads only notebook.id
    }, [notebook.id]);

    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new page starts once when the notebook opens
    useEffect(() => { if (startNewOnOpen) startNew(); }, []);

    // Leaving the notebook by any route saves an open edit, matching the Back button
    // Deferred so React's dev remount, which revives the view at once, doesn't cancel a new page
    const mountedRef = useRef(false);
    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            setTimeout(() => { if (!mountedRef.current) exitRef.current(); });
        };
    }, []);

    // Opened from a tagged todo, land on that page once the list loads. A page since deleted
    // just isn't found, so it stays on the first, which is the wanted fallback
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pages unmount on tab change, so the handed-in page is read once
    useEffect(() => { if (initialPageId) setPendingPageId(initialPageId); }, []);

    const [failed, setFailed] = useState(false);
    async function loadPages() {
        try {
            const pages = await loggedInvoke("get_pages", { notebookId: notebook.id });
            setAllPages(pages);
            setFailed(false);
        } catch (e) { logError("catch", e); setFailed(true); }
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

    // A recording still running at Save or Back is stopped and kept with the page
    async function finishRecording() {
        const path = await recorderRef.current?.finish();
        if (path) setEditAudioFile(path);
        return path || editAudioFile;
    }

    // Leaving the page saves it too, so a save already under way is joined instead of run twice
    const savingRef = useRef(null);
    const storePage = (...args) => {
        savingRef.current ??= writePage(...args).finally(() => { savingRef.current = null; });
        return savingRef.current;
    };
    const savePage = (contentJson) => once(() => storePage(contentJson));

    const writePage = async (contentJson, isAutosave = false, finishedAudio) => {
        const editAudioFile = finishedAudio !== undefined ? finishedAudio : await finishRecording();
        const title = cleanName(editTitle) || "Untitled";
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
                // The stored page comes back, since a picked picture now points at Toast's own copy
                const saved = await loggedInvoke("update_page", {
                    page: {
                        ...currentPage,
                        title,
                        description: editDesc.trim() || null,
                        content: contentStr,
                        audio_file: editAudioFile,
                    }
                });
                setAllPages((prev) => prev.map((p) =>
                    p.id === saved.id ? saved : p
                ));
                // Follow the page if a retitle moved it within the current filter
                setPendingPageId(currentPage.id);
                if (!isAutosave) setToast("Page saved.");
            }
            editingRef.current = false;
            setEditing(false); setIsNew(false);
            return true;
        } catch (e) { logError("catch", e); setToast("Couldn't save that page.", "error"); return false; }
    };

    // Back autosaves, and an entirely empty untitled page is discarded instead of saved
    async function leavePage(navigate) {
        if (editingRef.current) {
            const draft = liveContentRef.current;
            const audioFile = await finishRecording();
            const hasContent = !isContentEmpty(draft) || editDesc.trim() || audioFile;
            if (!editTitle.trim() && !hasContent) {
                await onCancel();
            } else if (!(await storePage(draft, true, audioFile))) {
                return false;
            }
        }
        navigate();
        return true;
    }
    const handleBack = (navigate) => once(() => leavePage(navigate));
    exitRef.current = () => leavePage(() => {});
    useMobileBack(true, () => handleBack(returnTo ? onReturnToOrigin : onBack));

    const deletePage = () => once(async () => {
        if (!currentPage) return;
        try {
            await loggedInvoke("delete_page", { id: currentPage.id });
            setAllPages((prev) => prev.filter((p) => p.id !== currentPage.id));
            // Land on the previous page, and deleting the first leaves index 0, which is
            // now the page that followed it
            setPageIndex((prev) => Math.max(0, prev - 1));
            setToast("Page deleted.");
        } catch (e) { logError("catch", e); setToast("Couldn't delete that page.", "error"); }
    });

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

    // What is being written is kept on disk as it changes, so a page survives Toast ending.
    // The saved page itself stays untouched until Save or leaving, so Cancel just drops the draft
    const draftTimer = useRef(null);
    const storeDraft = () => {
        clearTimeout(draftTimer.current);
        if (!editingRef.current) return;
        const content = liveContentRef.current;
        if (isContentEmpty(content) && !editTitle.trim() && !editDesc.trim() && !editAudioFile) return;
        loggedInvoke("save_page_draft", { draft: {
            page_id: isNew ? null : currentPage?.id ?? null,
            group_id: notebook.id,
            title: cleanName(editTitle) || "Untitled",
            description: editDesc.trim() || null,
            content: JSON.stringify(rewriteContentForSave(content ?? { type: "doc", content: [] })),
            audio_file: editAudioFile,
        } }).catch(e => logError("save_page_draft", e));
    };
    const storeDraftRef = useRef(storeDraft);
    storeDraftRef.current = storeDraft;
    const draftSoon = () => {
        clearTimeout(draftTimer.current);
        draftTimer.current = setTimeout(() => storeDraftRef.current(), 1200);
    };
    useEffect(() => { if (editing) draftSoon(); }, [editing, editTitle, editDesc, editAudioFile]);
    useEffect(() => {
        const onHide = () => { if (document.hidden) storeDraftRef.current(); };
        document.addEventListener("visibilitychange", onHide);
        const unregister = registerSaver(() => exitRef.current());
        return () => {
            clearTimeout(draftTimer.current);
            document.removeEventListener("visibilitychange", onHide);
            unregister();
        };
    }, []);

    async function onCancel() {
        clearTimeout(draftTimer.current);
        loggedInvoke("clear_page_draft").catch(e => logError("clear_page_draft", e));
        editingRef.current = false;
        setEditing(false);
        setIsNew(false);
    }

    return (
        <div className="nb-pages-root">
            {returnTo ? (
                <NavBack onClick={() => handleBack(onReturnToOrigin)} title={notebook.name} to={returnTo.menu} />
            ) : (
                <NavBack onClick={() => handleBack(onBack)} title={notebook.name} to="notebooks" />
            )}
            <NavActions
                stats={!editing ? [`${allPages.length.toLocaleString()} page${allPages.length !== 1 ? "s" : ""}`] : null}
                buttons={[!editing && allPages.length > 1 && { label: showSearch ? "Hide Search" : "Search", icon: NAV_ICONS.search, onClick: () => setShowSearch(s => !s) }]}
                create={!editing ? { label: "New Page", onClick: startNew } : null} />

            {!editing && showSearch && allPages.length > 1 && (
                <div className="nb-search">
                    <input type={IS_MOBILE ? "search" : "text"} placeholder="Search pages by title or description..." value={query}
                        onChange={(e) => { setQuery(e.target.value); }} />
                    {today && (
                        <div className="nb-date-filter">
                            <span>{IS_MOBILE ? "Created" : "Created:"}</span>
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
                                                <input maxLength={NAME_MAX} className="nb-page-title-input" placeholder="Title..." value={editTitle} onChange={(e) => setEditTitle(e.target.value)}
                                                    onKeyDown={(e) => { if (e.key === "Enter") window.dispatchEvent(new CustomEvent("nb-save-request")); }} />
                                                <input className="nb-page-desc-input" placeholder="Description (optional)..." value={editDesc} onChange={(e) => setEditDesc(e.target.value)}
                                                    onKeyDown={(e) => { if (e.key === "Enter") window.dispatchEvent(new CustomEvent("nb-save-request")); }} />
                                                <button className="primary" onClick={() => window.dispatchEvent(new CustomEvent("nb-save-request"))}>Save</button>
                                                <button onClick={onCancel}>Cancel</button>
                                            </div>
                                            <hr className="nb-page-divider" />
                                        </div>
                                    }
                                    initialContent={editContent}
                                    initialAudioFile={editAudioFile}
                                    audioName={editTitle}
                                    onSave={savePage}
                                    onAudioChange={setEditAudioFile}
                                    onDraft={(json) => { liveContentRef.current = json; draftSoon(); }}
                                    recorderRef={recorderRef}
                                    onRecordError={(msg) => setToast(msg, "error")}
                                />
                            </div>
                            <CardCreatorPanel setToast={setToast} />
                        </div>
                    </>
                ) : (
                    <>
                        {awaitingInitial ? null : failed ? (
                            <div className={IS_MOBILE ? "m-empty-wrap" : "nb-page-empty"}><LoadFailed what="pages" onRetry={() => once(loadPages)} /></div>
                        ) : allPages.length === 0 ? (
                            <div className={IS_MOBILE ? "m-empty-wrap" : "nb-page-empty"}><EmptyState title="No pages yet">Press <AddGlyph family="notebooks" /> at the top right to write one.</EmptyState></div>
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
                                            {IS_MOBILE ? (
                                                <CardMenu tone="notebook" title={currentPage.title || "Untitled page"} items={[
                                                    { label: "Edit", onClick: () => startEdit(currentPage) },
                                                    { label: "Delete", danger: true, confirm: pageAsk(currentPage), onClick: deletePage },
                                                ]} />
                                            ) : (
                                                <>
                                                    <button onClick={() => startEdit(currentPage)}>Edit</button>
                                                    <ConfirmDelete name={currentPage.title || "Untitled page"} ask={pageAsk(currentPage)} onConfirm={deletePage} />
                                                </>
                                            )}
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
                                            <AudioPlayer key={currentPage.audio_file} path={currentPage.audio_file} buttonClassName="audio-btn sm" seekable style={{ flex: 1, minWidth: 0, justifyContent: "flex-start" }} />
                                            {!IS_MOBILE && <button className="nb-tb-btn" onClick={() => downloadAudio(currentPage.audio_file, currentPage.title)}>Download</button>}
                                        </div>
                                    )}
                                </div>
                                <PageEditor
                                    key={currentPage.id}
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pages unmount on tab change, so the handed-in notebook is cleared once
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
