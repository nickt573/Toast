import { invoke } from "@tauri-apps/api/core";
import { logError } from "../logger";

let holds = 0;

function set(on) {
  if (window.ToastNative) window.ToastNative.keepAwake(on);
  else invoke("keep_awake", { on }).catch((e) => logError("keep_awake", e));
}

// Keeps the screen from locking until the returned function runs
export function holdAwake() {
  if (holds++ === 0) set(true);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--holds === 0) set(false);
  };
}
