import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";

// Desktop dev run: the dev identity config, and a process name the release app never has
const env = { ...process.env };
if (process.platform !== "win32") {
  const host = /host: (\S+)/.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))[1];
  env[`CARGO_TARGET_${host.toUpperCase().replace(/-/g, "_")}_RUNNER`] = resolve("scripts/dev-runner.sh");
}

const { status } = spawnSync("npx", ["tauri", "dev", "--config", "src-tauri/tauri.dev.conf.json", ...process.argv.slice(2)], { stdio: "inherit", env });
process.exit(status ?? 1);
