import { execFileSync } from "node:child_process";

if (process.platform !== "darwin") {
  console.log("The iOS simulator only runs on macOS, so there is nothing to end.");
  process.exit(0);
}

function step(label, fn) {
  try {
    const detail = fn();
    console.log(`  ok   ${label}${detail ? ` (${detail})` : ""}`);
  } catch (err) {
    console.log(`  skip ${label} (${err.message.split("\n")[0]})`);
  }
}

function kill(args) {
  try {
    execFileSync("pkill", args, { stdio: "ignore" });
    return "stopped";
  } catch {
    return "none running";
  }
}

// Ends the iOS run and everything it started, so its dev server frees the port
// and a desktop `npm run app` keeps going
function stopDevRun() {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));
  const found = rows.filter((r) => /\btauri(\.js)? ios dev\b/.test(r.command)).map((r) => r.pid);
  for (const pid of found) {
    for (const r of rows) if (r.ppid === pid && !found.includes(r.pid)) found.push(r.pid);
  }
  for (const pid of found.reverse()) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  return found.length ? `${found.length} process(es) stopped` : "none running";
}

function shutdownSimulators() {
  const out = execFileSync("xcrun", ["simctl", "list", "devices", "booted", "-j"], { encoding: "utf8" });
  const booted = Object.values(JSON.parse(out).devices).flat();
  for (const { udid } of booted) execFileSync("xcrun", ["simctl", "shutdown", udid], { stdio: "ignore" });
  return booted.length ? booted.map((d) => d.name).join(", ") : "none booted";
}

console.log("Ending iOS simulator...");
step("stop tauri ios dev", stopDevRun);
step("shut down simulators", shutdownSimulators);
// Xcode 27 renamed the Simulator app to DeviceHub, which ignores SIGTERM, so it gets SIGKILL after a moment
function quitSimulatorApps() {
  const results = ["Simulator", "DeviceHub"].map((name) => {
    if (kill(["-x", name]) === "none running") return "none running";
    execFileSync("sleep", ["2"]);
    kill(["-9", "-x", name]);
    return "stopped";
  });
  return results.includes("stopped") ? "stopped" : "none running";
}
step("quit Simulator app", quitSimulatorApps);
console.log("Done. The simulator and its leftovers are cleared.");
