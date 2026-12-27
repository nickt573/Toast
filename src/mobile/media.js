import { invoke } from "@tauri-apps/api/core";
import { logError } from "../logger";
import { hint } from "./hints";

const ACCEPT = {
  image: "image/png,image/jpeg,image/gif,image/webp",
  "page-image": "image/png,image/jpeg,image/gif,image/webp",
  audio: "audio/mpeg,audio/wav,audio/ogg,audio/mp4,audio/x-m4a",
  "page-video": "video/mp4,video/quicktime,video/webm,video/x-m4v",
};

// Base64 over IPC holds the whole file in memory a few times over, so big files are refused
const MAX_MB = { image: 30, "page-image": 30, audio: 60, "page-video": 60 };

function chooseFiles(accept, multiple) {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    input.onchange = () => resolve([...(input.files ?? [])]);
    input.oncancel = () => resolve([]);
    input.click();
  });
}

function toBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// Stores raw bytes as media of the given kind and resolves to the stored relative path
export async function saveMediaBytes(bytes, kind) {
  return invoke("save_media_b64", { data: await toBase64(new Blob([bytes])), kind });
}

async function storeFile(file, kind, say = hint) {
  if (file.size > MAX_MB[kind] * 1024 * 1024) {
    say(`That file is over ${MAX_MB[kind]} MB, too large to add on a phone.`);
    return null;
  }
  try {
    return await invoke("save_media_b64", { data: await toBase64(file), kind });
  } catch (e) {
    logError("save_media_b64", e);
    say(String(e).includes("format") ? String(e) : "That file couldn't be added.");
    return null;
  }
}

// Every picked file stored as media, in the order picked
export async function pickMediaMany(kind) {
  const files = await chooseFiles(ACCEPT[kind], true);
  const paths = [], problems = [];
  for (const f of files) {
    const p = await storeFile(f, kind, (text) => problems.push(text));
    if (p) paths.push(p);
  }
  // One file says why, several say how many, since each message would cover the last
  if (problems.length > 0) hint(files.length === 1 ? problems[0] : `${problems.length} of ${files.length} files couldn't be added.`);
  return paths;
}

export async function pickMedia(kind) {
  const [file] = await chooseFiles(ACCEPT[kind], false);
  return file ? storeFile(file, kind) : null;
}
