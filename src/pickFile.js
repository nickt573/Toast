import { open } from "@tauri-apps/plugin-dialog";

// One file path from the system picker, or null when cancelled or the picker fails
export async function pickFile(extensions) {
    try {
        const path = await open({ multiple: false, filters: [{ name: "File", extensions }] });
        return path ?? null;
    } catch { return null; }
}

// Every picked file path, or an empty list when cancelled or the picker fails
export async function pickFiles(extensions) {
    try {
        const picked = await open({ multiple: true, filters: [{ name: "File", extensions }] });
        return picked == null ? [] : Array.isArray(picked) ? picked : [picked];
    } catch { return []; }
}
