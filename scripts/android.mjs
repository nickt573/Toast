import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function tauri(args) {
  const { status } = spawnSync("npx", ["tauri", "android", ...args], { stdio: "inherit", shell: process.platform === "win32" });
  if (status) process.exit(status);
}

// The project is git ignored, so a fresh clone makes its own
if (!existsSync("src-tauri/gen/android")) tauri(["init"]);

// Tauri fills new projects with its own logo
cpSync("src-tauri/icons/android", "src-tauri/gen/android/app/src/main/res", { recursive: true });

// The back button, light status bar icons and microphone permission live in these tracked files
cpSync("src-tauri/android", "src-tauri/gen/android/app/src/main", { recursive: true });

// Debug builds are the dev app, so their label says so; release builds keep the name Toast
const debugValues = "src-tauri/gen/android/app/src/debug/res/values";
mkdirSync(debugValues, { recursive: true });
writeFileSync(`${debugValues}/strings.xml`, '<resources>\n    <string name="app_name">Toast Dev</string>\n    <string name="main_activity_title">Toast Dev</string>\n</resources>\n');

// tauri android dev runs Gradle and then stops short of installing the APK, so once Gradle has come and
// gone with the app still not reinstalled, the APK gets installed and opened here
const APK = "src-tauri/gen/android/app/build/outputs/apk/arm64/debug/app-arm64-debug.apk";
const ADB = join(process.env.ANDROID_HOME || join(homedir(), "Library/Android/sdk"), "platform-tools/adb");
const PKG = "com.toast.app.dev";
const gradleRunning = () => spawnSync("pgrep", ["-f", "GradleWrapperMain"]).status === 0;
// The device's own install stamp, compared only with itself so the clocks never need to agree
const installStamp = () => {
  try { return /lastUpdateTime=(\S+ \S+)/.exec(execFileSync(ADB, ["shell", "dumpsys", "package", PKG], { encoding: "utf8" }))?.[1] ?? ""; } catch { return ""; }
};
const before = installStamp();
let sawGradle = false;
let goneSince = 0;
const watch = setInterval(() => {
  if (gradleRunning()) { sawGradle = true; goneSince = 0; return; }
  if (!sawGradle) return;
  goneSince ||= Date.now();
  if (Date.now() - goneSince < 8000) return;
  clearInterval(watch);
  if (installStamp() !== before || !existsSync(APK)) return;
  try {
    console.log("\n        Info Installing the APK, which tauri android dev built but did not install");
    execFileSync(ADB, ["install", "-r", APK], { stdio: "inherit" });
    execFileSync(ADB, ["reverse", "tcp:1460", "tcp:1460"], { stdio: "ignore" });
    execFileSync(ADB, ["shell", "am", "start", "-n", `${PKG}/com.toast.app.MainActivity`], { stdio: "inherit" });
  } catch (e) { console.error(`Could not install the APK: ${e.message}`); }
}, 1000);

const dev = spawn("npx", ["tauri", "android", "dev", ...process.argv.slice(2)], { stdio: "inherit", shell: process.platform === "win32" });
dev.on("exit", (code) => { clearInterval(watch); process.exit(code ?? 1); });
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => dev.kill(sig));
