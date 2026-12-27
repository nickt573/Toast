import { useState, useEffect, useCallback, useRef } from "react";
import { askUser } from "../askUser";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { loggedInvoke, logError } from "../logger";
import { once, whileAsking } from "../once";
import { holdAwake } from "../mobile/keepAwake";
import { fmtDate } from "../daySettings";
import { togoLock } from "../togoLock";
import { BusyOverlay, ConfirmDelete, LoadFailed } from "../UIUtils";
import { dropAllStudyTimers } from "../Homepage";
import { forgetAllDeckCats } from "../Plans/PlanUtils";
import { IS_MOBILE } from "../platform";
import { useMobileBack } from "../mobile/backStack";
import "./ToGo.css";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DOTS = "••••••••-••••-••••-••••-••••••••••••";

const CLOSE_OPTIONS = [
  { value: "always", label: "Always push" },
  { value: "ask",    label: "Ask me" },
  { value: "never",  label: "Never push" },
];

// Clipboard API is unreliable in WebKitGTK; fall back to a scratch textarea.
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

function timeAgo(iso) {
  if (!iso) return null;
  const secs = (Date.now() - new Date(iso).getTime()) / 1000;
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

function fmtSize(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function EyeIcon({ open }) {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" />
      <circle cx="12" cy="12" r="3" />
      {open && <line x1="3" y1="21" x2="21" y2="3" />}
    </svg>
  );
}

// IDs are bearer credentials, masked by default and copyable without revealing.
function MaskedId({ id, onCopied, action }) {
  const [shown, setShown] = useState(false);

  return (
    <div className="togo-id">
      <code className={`togo-id-value${shown ? "" : " masked"}`}>{shown ? id : DOTS}</code>
      <button
        className="togo-icon-btn"
        onClick={() => setShown(s => !s)}
        aria-label={shown ? "Hide ID" : "Show ID"}
        title={shown ? "Hide ID" : "Show ID"}
      >
        <EyeIcon open={shown} />
      </button>
      <button
        className="togo-icon-btn"
        onClick={async () => onCopied(await copyText(id))}
        aria-label="Copy ID"
        title="Copy ID"
      >
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="9" y="9" width="12" height="12" rx="2" />
          <path d="M5 15V5a2 2 0 0 1 2-2h10" />
        </svg>
      </button>
      {action}
    </div>
  );
}

// Keeps the last file counts so later stages can still say what moved
export function useTogoProgress(active) {
  const [progress, setProgress] = useState(null);
  useEffect(() => {
    if (!active) { setProgress(null); return; }
    const pending = listen("togo-progress", (e) => setProgress((prev) => {
      const p = e.payload;
      const counts = p.phase === "upload" || p.phase === "download" ? p : prev?.counts ?? null;
      return { ...p, counts };
    }));
    return () => { pending.then((unlisten) => unlisten()); };
  }, [active]);
  return progress;
}

const fileCount = (n) => `${n.toLocaleString()} ${n === 1 ? "file" : "files"}`;

export function togoProgressNote(p) {
  const tail = IS_MOBILE ? "Keep Toast open until this finishes." : "Please don't shut down your computer.";
  if (!p || p.phase === "check") return `Checking what changed. ${tail}`;
  const c = p.counts;
  const removed = c?.removed ? `, ${c.removed.toLocaleString()} removed` : "";
  let media = "";
  if (c && c.total === 0) media = `No new media${removed}.`;
  else if (c && p.phase === c.phase) media = `${c.phase === "upload" ? "Uploading" : "Downloading"} ${c.done.toLocaleString()} of ${fileCount(c.total)}${removed}.`;
  else if (c) media = `${c.phase === "upload" ? "Uploaded" : "Downloaded"} ${fileCount(c.total)}${removed}.`;
  const step = p.phase === "commit" ? "Saving to Toast to Go." : p.phase === "swap" ? "Swapping in your data." : "";
  return [media, step, tail].filter(Boolean).join(" ");
}

// True when a is a later x.y.z than b
function newerVersion(a, b) {
  // A full release comes after its betas
  const parts = v => { const [release, beta] = v.split("-beta."); return [...release.split(".").map(Number), beta === undefined ? Infinity : Number(beta)]; };
  const pa = parts(a), pb = parts(b);
  for (let i = 0; i < 4; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

// The database was swapped underneath, and timers and filters are kept by ids of the old one.
// Reloads rather than relaunches, since a restart kills the vite server under `tauri dev`
function reloadSwapped() {
  dropAllStudyTimers();
  forgetAllDeckCats();
  window.location.reload();
}

export default function ToGo({ setToast }) {
  const [cfg, setCfg] = useState(null);
  const [pullId, setPullId] = useState("");
  const [pullShown, setPullShown] = useState(false);
  // The spinner steps aside while the pull question is up
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState("");
  // Which code is pulling, so only its own button reads Pulling
  const [pullingKey, setPullingKey] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const [editingLabel, setEditingLabel] = useState("");
  const progress = useTogoProgress(!!busy);
  useEffect(() => (IS_MOBILE && busy ? holdAwake() : undefined), [busy]);

  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try {
      setCfg(await loggedInvoke("get_togo_config"));
      setFailed(false);
    } catch (e) {
      logError("get_togo_config", e);
      setFailed(true);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const push = () => once(async () => {
    if (busy) return;
    setBusy("Pushing...");
    togoLock.active = true;
    try {
      await loggedInvoke("push_package");
      await load();
      setToast("Pushed.");
    } catch (e) {
      logError("push_package", e);
      setToast(String(e), "error");
    } finally {
      togoLock.active = false;
      setBusy("");
    }
  });

  // Called from the question's Yes, once the database has the older data back
  const restore = async () => {
    setBusy("Restoring...");
    togoLock.active = true;
    try {
      await loggedInvoke("restore_before_pull");
      reloadSwapped();
      return;
    } catch (e) {
      logError("restore_before_pull", e);
      setToast(String(e), "error");
    } finally {
      togoLock.active = false;
      setBusy("");
    }
    await load();
  };

  const pull = (raw, key) => once(async () => {
    if (busy) return;
    const id = raw.trim();
    if (!UUID_RE.test(id)) {
      setToast("That doesn't look like a Toast to Go ID.", "warn");
      return;
    }

    setBusy("Pulling...");
    setPullingKey(key ?? id);
    try {
      const slot = await loggedInvoke("slot_exists", { id });
      if (!slot) {
        setToast("No data was found at that ID.", "error");
        return;
      }
      const [mine, today] = await Promise.all([getVersion(), loggedInvoke("get_current_date")]);
      // Packages pushed by older versions carry no date or version, and the pull itself still checks both
      if (slot.version && newerVersion(slot.version, mine)) {
        setToast(`That data was pushed from Toast ${slot.version}, but this ${IS_MOBILE ? "phone" : "computer"} is on ${mine}. Update Toast before pulling it.`, "error");
        return;
      }
      if (slot.date && slot.date > today) {
        setToast(`That data is from ${fmtDate(slot.date)}, but this ${IS_MOBILE ? "phone" : "computer"} is still on ${fmtDate(today)}. ${IS_MOBILE ? "Tap the refresh arrow" : "Use Refresh Date"} on Home before pulling it.`, "error");
        return;
      }
      const pushed = timeAgo(slot.uploaded);
      const older = slot.date && slot.date < today;
      setAsking(true);
      const ok = await whileAsking(() => askUser({
        title: "Pull",
        danger: true,
        text: <>
          Everything in this copy of Toast will be replaced by the data {pushed ? <>pushed <b>{pushed}</b></> : "at that ID"} ({fmtSize(slot.size)}).
          {older ? ` It's dated ${fmtDate(slot.date)}, and this copy is already on ${fmtDate(today)}, so it's older.` : ""} What you have now is saved on this {IS_MOBILE ? "phone" : "computer"} first, and Restore brings it back. Pull?
        </>,
      })) === "yes";
      setAsking(false);
      if (!ok) return;
      togoLock.active = true;

      await loggedInvoke("pull_package", { id });
      reloadSwapped();
      return;
    } catch (e) {
      logError("pull_package", e);
      setToast(String(e), "error");
    } finally {
      togoLock.active = false;
      setBusy("");
      setPullingKey(null);
    }
  });

  async function setClose(value) {
    try {
      setCfg(await loggedInvoke("set_close_behavior", { behavior: value }));
    } catch (e) {
      logError("set_close_behavior", e);
      setToast("Couldn't save that setting.", "error");
    }
  }

  function startRename(r) {
    setEditingId(r.id);
    setEditingLabel(r.label ?? "");
  }

  // Nothing saves until Save or Enter, so leaving the field keeps the old name
  const cancelRename = () => setEditingId(null);
  useMobileBack(editingId !== null, cancelRename);

  const confirmRename = (id) => once(async () => {
    setEditingId(null);
    try {
      setCfg(await loggedInvoke("label_recent_pull", { id, label: editingLabel }));
    } catch (e) {
      logError("label_recent_pull", e);
      setToast("Couldn't save that name.", "error");
    }
  });

  const forget = (id) => once(async () => {
    try {
      setCfg(await loggedInvoke("forget_recent_pull", { id }));
    } catch (e) {
      logError("forget_recent_pull", e);
    }
  });

  const copied = ok => setToast(ok ? "ID copied." : "Couldn't copy.", ok ? "info" : "error");

  // Some phone webviews refuse clipboard reads, so the field takes over with a long-press paste
  const pullInputRef = useRef(null);
  const pasteId = async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) { setPullId(text); return; }
      setToast("The clipboard is empty.", "warn");
    } catch {
      pullInputRef.current?.focus();
      setToast("Long-press the field to paste.", "warn");
    }
  };

  if (!cfg) {
    return failed && (
      <div className="togo-root"><div className="togo-body"><div className="togo-inner"><LoadFailed what="Toast to Go settings" onRetry={() => once(load)} /></div></div></div>
    );
  }

  return (
    <div className="togo-root">
      {busy && !asking && (
        <BusyOverlay
          title={busy === "Restoring..." ? "Restoring your data..." : busy === "Pulling..." ? "Pulling from Toast to Go..." : "Pushing to Toast to Go..."}
          note={busy === "Restoring..." ? undefined : togoProgressNote(progress)}
        />
      )}
      <div className="togo-body">
        <div className="togo-inner">
          <section className="togo-card">
            <h3>Push</h3>
            <p className="togo-blurb">
              Push saves everything (decks, notebooks, plans, and stats) to the ID below. 
              Keep it safe!
            </p>
            <MaskedId
              id={cfg.instance_id}
              onCopied={copied}
              action={
                <button className="primary" onClick={push} disabled={!!busy}>
                  {busy === "Pushing..." ? busy : "Push"}
                </button>
              }
            />
            <div className="togo-row">
              <span className="togo-meta">
                {cfg.last_push ? `Last pushed ${timeAgo(cfg.last_push)}` : "Never pushed"}
              </span>
            </div>
          </section>

          <section className="togo-card">
            <h3>Pull</h3>
            <p className="togo-blurb">
              {IS_MOBILE ? "Paste an ID from your computer or another phone to bring its data here." : "Paste an ID from another device to bring its data here."}
            </p>
            <div className="togo-id">
              <input
                ref={IS_MOBILE ? pullInputRef : undefined}
                className="togo-input"
                type={pullShown ? "text" : "password"}
                placeholder="Toast to Go ID"
                value={pullId}
                spellCheck={false}
                autoComplete="off"
                onChange={e => setPullId(e.target.value)}
                onKeyDown={e => e.key === "Enter" && pull(pullId, "input")}
              />
              <button
                className="togo-icon-btn"
                onClick={() => setPullShown(s => !s)}
                aria-label={pullShown ? "Hide ID" : "Show ID"}
                title={pullShown ? "Hide ID" : "Show ID"}
              >
                <EyeIcon open={pullShown} />
              </button>
              {IS_MOBILE && (
                <button className="togo-icon-btn" onClick={pasteId} disabled={!!busy} aria-label="Paste ID">
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <rect x="6" y="4" width="12" height="17" rx="2" />
                    <path d="M9 4V3h6v1" />
                    <path d="M9 11h6M9 15h4" />
                  </svg>
                </button>
              )}
              <button className="danger" onClick={() => pull(pullId, "input")} disabled={!!busy || !pullId}>
                {pullingKey === "input" ? "Pulling..." : "Pull"}
              </button>
            </div>
          </section>

          <section className="togo-card">
            <h3>Recent IDs</h3>
            {cfg.recent_pulls.length === 0 ? (
              <p className="togo-empty">IDs you pull from are remembered here.</p>
            ) : (
              <ul className="togo-recents">
                {cfg.recent_pulls.map(r => (
                  <li key={r.id}>
                    {editingId === r.id ? (
                      <input
                        className="togo-label-input"
                        value={editingLabel}
                        autoFocus
                        placeholder="Name this ID"
                        onChange={e => setEditingLabel(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === "Enter") confirmRename(r.id);
                          if (e.key === "Escape") cancelRename();
                        }}
                      />
                    ) : (
                      <button className="togo-label" onClick={() => startRename(r)} title="Rename">
                        {r.label || "Unnamed"}
                      </button>
                    )}
                    {IS_MOBILE && editingId === r.id ? (
                      <span className="m-togo-rename">
                        <button className="primary" onClick={() => confirmRename(r.id)}>Save</button>
                        <button onClick={cancelRename}>Cancel</button>
                      </span>
                    ) : (
                      <MaskedId id={r.id} onCopied={copied} />
                    )}
                    <span className="togo-meta">pulled {timeAgo(r.pulled_at)}</span>
                    {editingId === r.id ? (!IS_MOBILE && (<>
                      <button className="primary togo-btn-sm" onClick={() => confirmRename(r.id)}>Save</button>
                      <button className="togo-btn-sm" onClick={cancelRename}>Cancel</button>
                    </>)) : (<>
                      <button className="danger togo-btn-sm" onClick={() => pull(r.id, r.id)} disabled={!!busy}>
                        {pullingKey === r.id ? "Pulling..." : "Pull"}
                      </button>
                      <ConfirmDelete className="togo-icon-btn" label="Forget this ID" title="Forget" glyph="×" name={r.label || "Unnamed"}
                        ask="The ID leaves this list permanently. Forget?" onConfirm={() => forget(r.id)} />
                    </>)}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {cfg.last_backup && (
            <section className="togo-card">
              <h3>Restore</h3>
              <p className="togo-blurb">Restore your data to before your last pull.</p>
              <div className="togo-restore">
                <span className="togo-meta">Last pulled {timeAgo(cfg.last_backup)}</span>
                <ConfirmDelete label="Restore" name="Restore" onConfirm={restore} disabled={!!busy}
                  ask={<>Everything in this copy of Toast goes back to how it was right before your pull on <b className="t-count">{fmtDate(cfg.last_backup.slice(0, 10))}</b>. Anything you studied since then is replaced. Restore?</>} />
              </div>
            </section>
          )}

          {!IS_MOBILE && (
            <section className="togo-card togo-close">
              <h3>When Toast closes...</h3>
              <div className="togo-choices">
                {CLOSE_OPTIONS.map(o => (
                  <button
                    key={o.value}
                    className={`togo-choice${cfg.close_behavior === o.value ? " active" : ""}`}
                    onClick={() => setClose(o.value)}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
