#!/usr/bin/env node
// Reads and drives the running Toast dev app on iOS, Android or desktop with real input. Usage: the look tool section of HANDOFF.md
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// Dev installs only: the release app's id is never driven
const IOS_ID = "com.toast.dev.ios";
const ANDROID_ID = "com.toast.app.dev";
const PORTS = [1420, 1450, 1460, 1430, 1440];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- arguments ----------
const argv = process.argv.slice(2);
const flags = {};
const steps = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) {
    const [k, v] = a.slice(2).split("=");
    flags[k] = v ?? (argv[i + 1] && !argv[i + 1].startsWith("--") && ["to", "out", "name", "device", "settle", "flow"].includes(k) ? argv[++i] : true);
  } else steps.push(a);
}
if (flags.flow) {
  const text = readFileSync(flags.flow, "utf8");
  const list = text.trim().startsWith("[") ? JSON.parse(text) : text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  steps.unshift(...list);
  flags.name ??= flags.flow.split("/").pop().replace(/\.\w+$/, "");
}
if (flags.help || (!steps.length && !flags.list)) {
  const handoff = readFileSync(join(HERE, "..", "HANDOFF.md"), "utf8");
  console.log(handoff.match(/^## The look tool[\s\S]*?(?=^## )/m)?.[0] ?? handoff);
  process.exit(0);
}
const SETTLE = +(flags.settle || 700);
const OUT = resolvePath(flags.out || join(HERE, "shots", flags.name || new Date().toISOString().slice(5, 19).replace(/[:T]/g, "-")));

// ---------- the bridge ----------
function hosts() {
  const ips = Object.values(networkInterfaces()).flat().filter((i) => i && i.family === "IPv4" && !i.internal).map((i) => i.address);
  return ["localhost", "127.0.0.1", ...ips];
}

async function get(url, opts = {}, ms = 800) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try { return await (await fetch(url, { ...opts, signal: c.signal })).json(); } finally { clearTimeout(t); }
}

async function discover() {
  const found = [];
  await Promise.all(hosts().flatMap((h) => PORTS.map(async (port) => {
    try {
      const list = await get(`http://${h}:${port}/__look/clients`, {}, 5000);
      for (const c of list) if (!found.some((f) => f.id === c.id)) found.push({ ...c, base: `http://${h}:${port}` });
    } catch {}
  })));
  return found;
}

let app;
async function run(op, args = {}, timeout = 20000) {
  const r = await get(`${app.base}/__look/run`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: app.id, op, args, timeout }) }, timeout + 2000);
  if (!r.ok) throw new Error(`${op}: ${r.error}`);
  return r.value;
}

// ---------- native input and screenshots ----------
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: opts.binary ? undefined : "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 << 20, ...opts });

function iosDevice() {
  if (flags.device) return flags.device;
  const all = Object.values(JSON.parse(sh("xcrun", ["simctl", "list", "devices", "booted", "-j"])).devices).flat();
  const withApp = all.find((d) => { try { sh("xcrun", ["simctl", "get_app_container", d.udid, IOS_ID]); return true; } catch { return false; } });
  const d = withApp || all[0];
  if (!d) throw new Error("no booted simulator");
  return d.udid;
}

function adbSerial() {
  if (flags.device) return flags.device;
  const line = sh("adb", ["devices"]).split("\n").slice(1).find((l) => /\tdevice$/.test(l));
  if (!line) throw new Error("no android device or emulator attached");
  return line.split("\t")[0];
}

const IOS_KEYS = { return: 40, enter: 40, escape: 41, delete: 42, backspace: 42, tab: 43, space: 44 };
const ANDROID_KEYS = { return: 66, enter: 66, delete: 67, backspace: 67, escape: 111, tab: 61, back: 4, home: 3, space: 62 };
// Mac virtual key codes: named keys carry the character AppKit sends with them
const MAC_KEYS = { return: [36, "\r"], enter: [36, "\r"], escape: [53, "\x1b"], delete: [51, "\x7f"], backspace: [51, "\x7f"], tab: [48, "\t"], space: [49, " "], up: [126, "\uf700"], down: [125, "\uf701"], left: [123, "\uf702"], right: [124, "\uf703"], forwarddelete: [117, "\uf728"], home: [115, "\uf729"], end: [119, "\uf72b"], pageup: [116, "\uf72c"], pagedown: [121, "\uf72d"] };
// US layout: each printable character's key code and whether it needs shift
const MAC_CODES = (() => {
  const out = {};
  const rows = [["a", 0], ["s", 1], ["d", 2], ["f", 3], ["h", 4], ["g", 5], ["z", 6], ["x", 7], ["c", 8], ["v", 9], ["b", 11], ["q", 12], ["w", 13], ["e", 14], ["r", 15], ["y", 16], ["t", 17], ["o", 31], ["u", 32], ["i", 34], ["p", 35], ["l", 37], ["j", 38], ["k", 40], ["n", 45], ["m", 46]];
  for (const [c, k] of rows) { out[c] = [k, false]; out[c.toUpperCase()] = [k, true]; }
  const pairs = [["1!", 18], ["2@", 19], ["3#", 20], ["4$", 21], ["6^", 22], ["5%", 23], ["=+", 24], ["9(", 25], ["7&", 26], ["-_", 27], ["8*", 28], ["0)", 29], ["]}", 30], ["[{", 33], ["'\"", 39], [";:", 41], ["\\|", 42], [",<", 43], ["/?", 44], [".>", 47], ["`~", 50]];
  for (const [[plain, shifted], k] of pairs) { out[plain] = [k, false]; out[shifted] = [k, true]; }
  out[" "] = [49, false];
  return out;
})();

const natives = {
  ios: () => {
    const udid = iosDevice();
    const axe = (...a) => sh("axe", [...a.map(String), "--udid", udid]);
    return {
      name: `iOS simulator ${udid.slice(0, 8)}`,
      scale: () => 1,
      tap: (x, y) => axe("tap", "-x", x, "-y", y),
      long: (x, y, ms) => axe("touch", "-x", x, "-y", y, "--down", "--up", "--delay", ms / 1000),
      dtap: (x, y) => axe("gesture", "double-tap", "-x", x, "-y", y),
      swipe: (x1, y1, x2, y2, ms) => axe("swipe", "--start-x", x1, "--start-y", y1, "--end-x", x2, "--end-y", y2, "--duration", ms / 1000),
      drag: (x1, y1, x2, y2, hold) => axe("drag", "--start-x", x1, "--start-y", y1, "--end-x", x2, "--end-y", y2, "--hold", hold / 1000),
      type: (text) => sh("axe", ["type", "--stdin", "--udid", udid], { input: text }),
      // Text the US keyboard cannot type goes in the way a person would: copy, then Cmd+V
      paste: (text) => { sh("axe", ["clipboard", "copy", "--stdin", "--udid", udid], { input: text }); axe("key-combo", "--modifiers", 227, "--key", 25); },
      key: (k) => axe("key", IOS_KEYS[k] ?? k),
      back: () => axe("gesture", "swipe-from-left-edge"),
      home: () => axe("button", "home"),
      resume: () => sh("xcrun", ["simctl", "launch", udid, IOS_ID]),
      relaunch: () => { try { sh("xcrun", ["simctl", "terminate", udid, IOS_ID]); } catch { /* not running */ } sh("xcrun", ["simctl", "launch", udid, IOS_ID]); },
      rotate: (dir) => axe("rotate", dir),
      ui: () => axe("describe-ui"),
      shot: (file) => sh("xcrun", ["simctl", "io", udid, "screenshot", file]),
      move: null,
    };
  },
  android: () => {
    const serial = adbSerial();
    const adb = (...a) => sh("adb", ["-s", serial, ...a.map(String)]);
    const input = (...a) => adb("shell", "input", ...a);
    return {
      name: `Android ${serial}`,
      scale: (info) => info.dpr,
      tap: (x, y) => input("tap", x, y),
      long: (x, y, ms) => input("swipe", x, y, x, y, ms),
      dtap: (x, y) => { input("tap", x, y); input("tap", x, y); },
      swipe: (x1, y1, x2, y2, ms) => input("swipe", x1, y1, x2, y2, ms),
      drag: (x1, y1, x2, y2, hold) => {
        input("motionevent", "DOWN", x1, y1);
        spawnSync("sleep", [String(hold / 1000)]);
        for (let i = 1; i <= 12; i++) input("motionevent", "MOVE", Math.round(x1 + ((x2 - x1) * i) / 12), Math.round(y1 + ((y2 - y1) * i) / 12));
        input("motionevent", "UP", x2, y2);
      },
      type: (text) => {
        text.split("\n").forEach((line, i) => {
          if (i) input("keyevent", 66);
          if (line) input("text", line.replace(/([\\'"`$&|;<>()*?#~!])/g, "\\$1").replace(/ /g, "%s"));
        });
      },
      key: (k) => input("keyevent", ANDROID_KEYS[k] ?? k),
      back: () => input("keyevent", 4),
      home: () => input("keyevent", 3),
      resume: () => adb("shell", "monkey", "-p", ANDROID_ID, "-c", "android.intent.category.LAUNCHER", "1"),
      relaunch: () => { adb("shell", "am", "force-stop", ANDROID_ID); adb("shell", "monkey", "-p", ANDROID_ID, "-c", "android.intent.category.LAUNCHER", "1"); },
      rotate: (dir) => { adb("shell", "settings", "put", "system", "accelerometer_rotation", "0"); adb("shell", "settings", "put", "system", "user_rotation", dir === "left" ? "1" : dir === "right" ? "3" : "0"); },
      ui: () => { adb("shell", "uiautomator", "dump", "/sdcard/look-ui.xml"); return adb("shell", "cat", "/sdcard/look-ui.xml"); },
      shot: (file) => writeFileSync(file, sh("adb", ["-s", serial, "exec-out", "screencap", "-p"], { binary: true })),
      move: null,
    };
  },
  // Real AppKit events and snapshots made inside Toast's own window; nothing outside it is seen or touched
  desktop: () => {
    const input = (steps) => run("eval", { code: `return helpers.invoke("look_input", { steps: ${JSON.stringify(steps)} })` });
    const at = (kind, x, y, extra) => ({ kind, x, y, ...extra });
    const keyStep = (chars, code, mods = []) => [{ kind: "keydown", chars, code, mods }, { kind: "keyup", chars, code, mods }];
    // WebKit ignores mouse moves outside the active window, so hover is applied inside the page
    const hoverPage = (x, y) => run("hover", { x: x - (cal?.ox ?? 0), y: y - (cal?.oy ?? 0) });
    const press = async (x, y) => { await hoverPage(x, y); await input([at("down", x, y), at("up", x, y)]); };
    const path = (x1, y1, x2, y2) => Array.from({ length: 12 }, (_, i) => at("drag", x1 + ((x2 - x1) * (i + 1)) / 12, y1 + ((y2 - y1) * (i + 1)) / 12));
    return {
      name: "Toast window (in-app events)",
      scale: () => 1,
      tap: press,
      long: async (x, y, ms) => { await hoverPage(x, y); await input([at("down", x, y)]); await sleep(ms); await input([at("up", x, y)]); },
      dtap: async (x, y) => { await hoverPage(x, y); await input([at("down", x, y), at("up", x, y), at("down", x, y, { clicks: 2 }), at("up", x, y, { clicks: 2 })]); },
      swipe: async (x1, y1, x2, y2) => { await input([at("down", x1, y1), ...path(x1, y1, x2, y2), at("up", x2, y2)]); await hoverPage(x2, y2); },
      drag: async (x1, y1, x2, y2, hold) => { await hoverPage(x1, y1); await input([at("down", x1, y1)]); await sleep(hold); await input([...path(x1, y1, x2, y2), at("up", x2, y2)]); await hoverPage(x2, y2); },
      wheel: async (x, y, dx, dy) => { await hoverPage(x, y); await input([at("scroll", x, y, { dx: Math.round(dx), dy: Math.round(dy) })]); },
      type: (text) => input([...text].flatMap((ch) => {
        if (ch === "\n") return keyStep("\r", 36);
        const [code, shift] = MAC_CODES[ch] ?? [0, false];
        return keyStep(ch, code, shift ? ["shift"] : []);
      })),
      paste: (text) => input([{ kind: "text", chars: text }]),
      key: (k) => {
        const parts = k.split("+");
        const name = parts.pop();
        const [code, chars] = MAC_KEYS[name] ?? [MAC_CODES[name]?.[0] ?? 0, name];
        return input(keyStep(chars, code, parts));
      },
      back: () => input(keyStep("\x1b", 53)),
      hover: hoverPage,
      // The webview runs on past the page's bottom edge, so keep only the viewport
      shot: async (file, i) => {
        writeFileSync(file, Buffer.from(await run("eval", { code: `return helpers.invoke("look_snapshot")` }), "base64"));
        const crop = "import sys; from PIL import Image; im = Image.open(sys.argv[1]); s = im.width / float(sys.argv[2]); im.crop((0, 0, im.width, round(float(sys.argv[3]) * s))).save(sys.argv[1])";
        sh("python3", ["-c", crop, file, String(i.w), String(i.h)]);
      },
    };
  },
};

// ---------- calibration: where a CSS pixel lands on the device ----------
const CAL_FILE = join(HERE, "shots", ".calibration.json");
let native = null;
let info = null;
let cal = null;

async function calibrate(force) {
  const key = `${app.platform}:${info.w}x${info.h}`;
  const saved = existsSync(CAL_FILE) ? JSON.parse(readFileSync(CAL_FILE, "utf8")) : {};
  if (!force && saved[key]) return (cal = saved[key]);
  const scale = native.scale(info);
  const guess = { ox: 0, oy: 0 };
  const cx = Math.round(info.w / 2), cy = Math.round(info.h / 2);
  const dx = Math.round((cx * scale) + guess.ox * scale), dy = Math.round((cy * scale) + guess.oy * scale);
  await run("catcher", { on: true });
  try {
    // The catcher swallows this tap, so the app never sees a click
    await native.tap(dx, dy);
    await sleep(500);
    const seen = await run("last");
    if (!seen || !String(seen.type).startsWith("caught")) {
      // Usually a system dialog or the keyboard sits over the app, so show what the device shows
      const file = join(OUT, "calibration-miss.png");
      mkdirSync(OUT, { recursive: true });
      try { await native.shot(file, info, { ox: 0, oy: 0 }); } catch { /* the error below says enough */ }
      throw new Error(`calibration touch never reached the page; the device screen is in ${file}`);
    }
    cal = { scale, ox: dx / scale - seen.x, oy: dy / scale - seen.y };
  } finally {
    await run("catcher", { on: false });
  }
  saved[key] = cal;
  mkdirSync(dirname(CAL_FILE), { recursive: true });
  writeFileSync(CAL_FILE, JSON.stringify(saved, null, 1));
  return cal;
}

const dev = (x, y) => [Math.round((x + cal.ox) * cal.scale), Math.round((y + cal.oy) * cal.scale)];

// ---------- steps ----------
let shotCount = 0;
const sheet = [];

async function shoot(name) {
  if (!native?.shot) return null;
  mkdirSync(OUT, { recursive: true });
  const file = join(OUT, `${String(++shotCount).padStart(2, "0")}-${(name || "shot").replace(/[^\w-]+/g, "_").slice(0, 40)}.png`);
  await native.shot(file, info, cal);
  // Phone screens come out at 3x; half size is plenty to judge from
  try { sh("sips", ["-Z", String(+(flags.px || 1400)), file]); } catch {}
  return file;
}

// "target@123" puts a number after a target: a hold time, a distance or a timeout
const split = (s) => { const i = s.lastIndexOf("@"); return i > 0 && /^\d+$/.test(s.slice(i + 1)) ? [s.slice(0, i), +s.slice(i + 1)] : [s, null]; };

async function at(target) {
  const p = await run("point", { target });
  if (p.covered) console.log(`  note: ${p.el} is covered by ${p.covered} at its centre`);
  return p;
}

async function landed(want) {
  const seen = await run("last");
  if (seen && want && seen.hit === false) {
    console.log(`  landed on ${seen.target} (meant ${want.el})`);
  }
}

async function scroller(dir, target, px) {
  const p = target ? await at(target) : { x: info.w / 2, y: info.h / 2 };
  const d = px || Math.round(info.h * 0.4);
  const [ex, ey] = { up: [0, d], down: [0, -d], left: [d, 0], right: [-d, 0] }[dir];
  const [x1, y1] = dev(p.x - ex / 2, p.y - ey / 2);
  const [x2, y2] = dev(p.x + ex / 2, p.y + ey / 2);
  if (native.wheel) await native.wheel(p.x, p.y, ex, ey);
  else await native.swipe(x1, y1, x2, y2, 350);
}

// A reloaded or relaunched app comes back under a new id
async function reconnect(before) {
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    await sleep(500);
    const next = (await discover()).find((c) => c.base === app.base && c.platform === app.platform && c.id !== before);
    if (next) { app = next; info = await run("info"); await run("settle", { quiet: 400, max: 5000 }); return; }
  }
  throw new Error("the app never came back");
}

const actions = {
  // Real input, as a person would give it
  tap: async (t) => { const p = await at(t); await native.tap(...dev(p.x, p.y)); await sleep(120); await landed(p); },
  long: async (s) => { const [t, ms] = split(s); const p = await at(t); await native.long(...dev(p.x, p.y), ms || 800); },
  dtap: async (t) => { const p = await at(t); await native.dtap(...dev(p.x, p.y)); },
  // Keyboard characters are typed for real; anything else is pasted, natively where the device allows
  type: async (raw) => {
    const text = raw.replace(/\\n/g, "\n");
    for (const run_ of text.match(/[\x20-\x7e\n]+|[^\x20-\x7e\n]+/g) || []) {
      if (/^[\x20-\x7e\n]/.test(run_)) await native.type(run_);
      else if (native.paste) await native.paste(run_);
      else { console.log(`  pasted "${run_}" through the page, adb cannot type it`); await run("eval", { code: `document.execCommand("insertText", false, ${JSON.stringify(run_)})` }); }
      await sleep(120);
    }
  },
  key: async (k) => await native.key(k),
  back: async () => await native.back(),
  home: async () => await native.home(),
  resume: async () => await native.resume(),
  relaunch: async () => { const before = app.id; await native.relaunch(); await reconnect(before); },
  rotate: async (d) => { await native.rotate(d || "left"); await sleep(1200); info = await run("info"); await calibrate(true); },
  unhover: async () => console.log(`  ${await run("hover", {})}`),
  hover: async (t) => { if (!native.hover) return console.log("  no hover on touch screens"); const p = await at(t); await native.hover(...dev(p.x, p.y)); },
  // swipe:down scrolls the page down, swipe:.list@300 scrolls that list, swipe:left:Row swipes a row
  swipe: async (s) => { const [rest, px] = split(s); const [dir, ...t] = rest.split(":"); await scroller(dir, t.join(":") || null, px); },
  drag: async (s) => {
    const [rest, hold] = split(s);
    const i = rest.lastIndexOf(">");
    const [dx, dy] = rest.slice(i + 1).split(",").map(Number);
    const p = await at(rest.slice(0, i));
    await native.drag(...dev(p.x, p.y), ...dev(p.x + dx, p.y + (dy || 0)), hold || 600);
  },
  // Through the page instead of the device, for set up or where no real input exists
  click: async (t) => console.log(`  js click ${await run("click", { target: t })}`),
  fill: async (s) => { const i = s.indexOf("="); console.log(`  js fill ${await run("fill", { target: s.slice(0, i), value: s.slice(i + 1) })}`); },
  scroll: async (s) => { const [t, dy] = split(s); console.log(`  ${await run("scroll", { target: t || null, dy: dy ?? 400 })}`); },
  // Looking
  shot: async (n) => { const f = await shoot(n); if (f) { sheet.push({ file: f, label: n || `step ${sheet.length + 1}` }); console.log(`  shot ${f}`); } },
  outline: async (t) => console.log(await run("outline", { root: t || "body", all: !!flags.all })),
  find: async (t) => console.log(JSON.stringify(await run("find", { target: t }), null, 1)),
  style: async (s) => { const [t, keys] = s.split("|"); console.log(JSON.stringify(await run("style", { target: t, keys: keys?.split(",") }), null, 1)); },
  info: async () => console.log(JSON.stringify(await run("info"), null, 1)),
  logs: async () => { const l = await run("logs"); console.log(l.length ? l.join("\n") : "  no errors or warnings"); },
  ui: async () => console.log(native.ui ? native.ui() : "  no native tree here"),
  eval: async (code) => console.log(JSON.stringify(await run("eval", { code }), null, 1)),
  wait: async (ms) => sleep(+ms || 500),
  waitfor: async (s) => {
    const [t, ms] = split(s);
    const end = Date.now() + (ms || 8000);
    while (Date.now() < end) { if ((await run("find", { target: t })).length) return; await sleep(250); }
    throw new Error(`${t} never appeared`);
  },
  expect: async (t) => { if (!(await run("find", { target: t })).length) throw new Error(`expected ${t} on screen`); },
  seed: async (kind) => { console.log(await run("eval", { code: `${readFileSync(join(HERE, "seed.js"), "utf8")}\nreturn seed(helpers, ${JSON.stringify(kind || "normal")}, ${!!flags.force});` }, 120000)); await actions.reload(); },
  // Presses back until no sheet, popup or keyboard is left, however many presses the platform needs
  dismiss: async () => {
    const open = ".m-sheet-scrim, .hp-overlay, .hp-popup, .howto-overlay, dialog[open], [role=dialog]";
    for (let i = 0; i < 4; i++) {
      const kb = parseFloat((await run("info")).kb) || 0;
      if (!kb && !(await run("find", { target: `css=${open}` })).length) return;
      await native.back();
      await sleep(150);
      await run("settle", { quiet: 300, max: 3000 });
    }
    throw new Error("something stayed open after four presses of back");
  },
  // The page starts over as a new bridge client, so follow it
  reload: async () => {
    const before = app.id;
    await run("eval", { code: "setTimeout(() => location.reload(), 50); return true" });
    await reconnect(before);
  },
  calibrate: async () => console.log(JSON.stringify(await calibrate(true))),
  note: async (t) => console.log(`  -- ${t}`),
};
const LOOKS = new Set(["reload", "shot", "outline", "find", "style", "info", "logs", "ui", "eval", "wait", "waitfor", "expect", "note", "calibrate", "seed"]);

// ---------- main ----------
const clients = await discover();
if (flags.list) {
  console.log(clients.length ? clients.map((c) => `${c.platform.padEnd(8)} ${c.w}x${c.h}  ${c.base}  ${c.id}`).join("\n") : "No Toast dev app is connected. Start one with npm run app, npm run ios or npm run android.");
  if (!steps.length) process.exit(0);
}
const pool = clients.filter((c) => !flags.to || c.platform === flags.to);
if (!pool.length) {
  console.error(`No ${flags.to || "Toast"} app connected${clients.length ? `; connected: ${clients.map((c) => c.platform).join(", ")}` : ""}.`);
  process.exit(1);
}
if (pool.length > 1 && !flags.to) {
  console.error(`Several apps are connected (${pool.map((c) => c.platform).join(", ")}); pick one with --to.`);
  process.exit(1);
}
app = pool.sort((a, b) => b.started - a.started)[0];
info = await run("info");
if (natives[app.platform] && !flags.js) {
  native = natives[app.platform]();
  await calibrate(flags.recal);
} else {
  console.log(`  ${app.platform}: no native input, page events only`);
  native = null;
}
console.log(`${app.platform} ${info.w}x${info.h} via ${native ? native.name : "page"}${cal ? ` (scale ${cal.scale}, offset ${cal.ox.toFixed(0)},${cal.oy.toFixed(0)})` : ""}`);

let failed = false;
for (const [n, raw] of steps.entries()) {
  const i = raw.indexOf(":");
  const kind = i < 0 ? raw : raw.slice(0, i);
  const arg = i < 0 ? "" : raw.slice(i + 1);
  const fn = actions[kind];
  console.log(`${String(n + 1).padStart(2)}. ${raw}`);
  if (!fn) { console.log("  unknown step"); failed = true; break; }
  if (native && ["home", "resume", "relaunch", "rotate"].includes(kind) && !native[kind]) { console.log("  not on this platform, skipped"); continue; }
  if (!native && ["dismiss", "tap", "long", "dtap", "type", "key", "back", "home", "resume", "relaunch", "rotate", "swipe", "drag", "hover"].includes(kind)) {
    if (kind === "tap") { await actions.click(arg); continue; }
    console.log("  needs a device, skipped"); continue;
  }
  try {
    await fn(arg);
    if (!LOOKS.has(kind)) {
      await sleep(150);
      await run("settle", { quiet: 250, max: SETTLE * 4 });
      const errs = await run("logs");
      if (errs.length) console.log(`  console:\n    ${errs.join("\n    ")}`);
      if (flags.each) await actions.shot(`${n + 1}-${kind}-${arg}`.slice(0, 40));
    }
  } catch (e) {
    console.log(`  FAILED: ${e.message.split("\n")[0]}`);
    failed = true;
    await actions.shot(`failed-${n + 1}`).catch(() => {});
    break;
  }
}

// Every shot of the run on one image, so a whole flow can be read at once
if (sheet.length > 1) {
  const list = join(OUT, "sheet.json");
  writeFileSync(list, JSON.stringify(sheet));
  const r = spawnSync("python3", [join(HERE, "sheet.py"), list, join(OUT, "sheet.png")], { encoding: "utf8" });
  console.log(r.status === 0 ? `sheet ${join(OUT, "sheet.png")}` : `sheet failed: ${r.stderr.trim().split("\n").pop()}`);
}
process.exit(failed ? 1 : 0);
