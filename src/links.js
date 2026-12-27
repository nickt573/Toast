import { openUrl } from "@tauri-apps/plugin-opener";
import { logError } from "./logger";

// A typed link as the address to open, taking any capitals in its scheme and adding https:// when it has none
export function toUrl(typed) {
  const link = typed.trim();
  return /^(https?:\/\/|mailto:|tel:)/i.test(link) ? link.replace(/^[a-z]+/i, (s) => s.toLowerCase()) : `https://${link}`;
}

export const openLink = (typed) => openUrl(toUrl(typed)).catch((e) => logError("open_link", e));
