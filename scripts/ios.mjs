import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";

if (process.platform !== "darwin") {
  console.log("iOS builds only run on macOS.");
  process.exit(1);
}

function tauri(args) {
  const { status } = spawnSync("npx", ["tauri", "ios", ...args], { stdio: "inherit" });
  if (status) process.exit(status);
}

// The project is git ignored, so a fresh clone makes its own
if (!existsSync("src-tauri/gen/apple")) tauri(["init"]);

// Tauri fills new projects with its own logo
cpSync("src-tauri/icons/ios", "src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset", { recursive: true });

// iPhones only, new projects also target iPads
const project = "src-tauri/gen/apple/toast.xcodeproj/project.pbxproj";
writeFileSync(project, readFileSync(project, "utf8").replaceAll('TARGETED_DEVICE_FAMILY = "1,2"', "TARGETED_DEVICE_FAMILY = 1"));

tauri(["dev", ...process.argv.slice(2)]);
