import { loggedInvoke, logError } from "../logger";

// Autoplay for study cards. A webview only lets sound start from a click or key press, and a
// clip that finishes loading afterward has lost that, so one shared audio context is woken by
// the first press anywhere and every later clip plays through it
let ctx = null;
function context() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
  }
  return ctx;
}
const wake = () => {
  const c = context();
  if (c && c.state !== "running") c.resume().catch(() => {});
};
window.addEventListener("pointerdown", wake, true);
window.addEventListener("keydown", wake, true);

// Bumps on every new run or stop, so a run that was replaced bails between clips
let run = 0;
let current = null;

// The clip autoplay is sounding, so that clip's own button can show it as playing
let playingPath = null;
const listeners = new Set();
function setPlayingPath(path) {
  playingPath = path;
  listeners.forEach(fn => fn());
}
export const subscribeAutoplay = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
export const autoplayPath = () => playingPath;

export function stopAutoplay() {
  run += 1;
  if (current) {
    try { current.stop(); } catch { /* already stopped */ }
    current = null;
  }
  setPlayingPath(null);
}

// A stored clip's raw bytes, empty when the file holds no audio
export async function readAudioBytes(path) {
  const b64 = await loggedInvoke("read_audio_b64", { path });
  return Uint8Array.from(atob(b64 ?? ""), ch => ch.charCodeAt(0));
}

async function decode(c, path) {
  const bytes = await readAudioBytes(path);
  if (bytes.length === 0) return null;
  return c.decodeAudioData(bytes.buffer);
}

// Plays each clip to its end before the next, skipping any that fail to load
export async function playInTurn(paths) {
  stopAutoplay();
  const mine = run;
  const c = context();
  if (!c || paths.length === 0) return;
  for (const path of paths) {
    let buffer = null;
    try { buffer = await decode(c, path); } catch (e) { logError("autoplay_decode", e); }
    if (mine !== run) return;
    if (!buffer) continue;
    if (c.state !== "running") await c.resume().catch(() => {});
    await new Promise(resolve => {
      const src = c.createBufferSource();
      src.buffer = buffer;
      src.connect(c.destination);
      src.onended = () => { if (current === src) { current = null; setPlayingPath(null); } resolve(); };
      current = src;
      setPlayingPath(path);
      src.start();
    });
    if (mine !== run) return;
  }
}
