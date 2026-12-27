// Fills a dev app with varied sample data: npm run sample -- desktop|ios|android [remove]
// Only adds its own plans, decks and notebooks, and a second run replaces them. Never opens the release app's data
import { DatabaseSync } from "node:sqlite";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DECKS, NOTEBOOKS, PLANS } from "./sample-content.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const [target, mode] = process.argv.slice(2);
const IDS = { desktop: "com.toast.dev", ios: "com.toast.dev.ios", android: "com.toast.app.dev" };
const fail = (m) => { console.error(m); process.exit(1); };
if (!IDS[target] && !target?.startsWith("/")) fail("Use: npm run sample -- desktop|ios|android [remove]");
const PKG = IDS[target];
const ADB = join(homedir(), "Library/Android/sdk/platform-tools/adb");
const adb = (args, opts = {}) => execFileSync(ADB, args, { maxBuffer: 1 << 30, ...opts });
const tmp = mkdtempSync(join(tmpdir(), "toast-sample-"));

// Where the app keeps its data. Android hands over a copy, since its folder is not on this Mac
function appFolder() {
  if (target.startsWith("/")) return target;
  if (target === "desktop") return join(homedir(), "Library/Application Support", PKG);
  if (target === "ios") {
    const box = execFileSync("xcrun", ["simctl", "get_app_container", "booted", PKG, "data"], { encoding: "utf8" }).trim();
    return join(box, "Library/Application Support", PKG);
  }
  adb(["shell", "am", "force-stop", PKG]);
  if (adb(["shell", "run-as", PKG, "ls"], { encoding: "utf8" }).includes("database.db-")) fail("The Android app left unsaved changes behind. Open it once, then run this again.");
  writeFileSync(join(tmp, "database.db"), adb(["exec-out", "run-as", PKG, "cat", "database.db"]));
  return tmp;
}

const dir = appFolder();
if (/com\.toast\.app(\/|$)/.test(dir)) fail("That is the release app's data.");
const file = join(dir, "database.db");
if (!existsSync(file)) fail("No database yet. Open the app once first.");

const label = target.startsWith("/") ? "test" : target;
const keep = join(HERE, "backups");
const record = join(keep, `${label}.json`);
mkdirSync(keep, { recursive: true });
const old = existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : null;
if (!old) copyFileSync(file, join(keep, `${label}-before-sample.db`));

const db = new DatabaseSync(file);
db.exec("PRAGMA busy_timeout = 15000; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE");
const run = (sql, ...a) => Number(db.prepare(sql).run(...a).lastInsertRowid);
const one = (sql, ...a) => db.prepare(sql).get(...a);

// A fixed seed, so every app gets the same numbers
let seed = 20261219;
const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
const between = ([a, b]) => a + Math.floor(rnd() * (b - a + 1));

const today = one("SELECT date FROM app_date WHERE id = 0")?.date;
if (!today) fail("No date yet. Open the app once first.");
const day = (ago) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - ago); return d.toISOString().slice(0, 10); };
const bit = (ago) => 1 << new Date(`${day(ago)}T12:00:00Z`).getUTCDay();

function removeOld() {
  for (const [id, name] of old?.plans ?? []) {
    const live = one("SELECT name FROM plan WHERE id = ?", id);
    if (live && live.name !== name) continue;
    for (const table of ["todo_stats", "group_stats", "plan_category", "unit_variant"]) run(`DELETE FROM ${table} WHERE plan_id = ?${table.endsWith("_stats") ? " AND plan_name = ?" : ""}`, ...(table.endsWith("_stats") ? [id, name] : [id]));
    run("DELETE FROM plan WHERE id = ? AND name = ?", id, name);
  }
  for (const [id, name] of old?.groups ?? []) run('DELETE FROM "group" WHERE id = ? AND name = ?', id, name);
}

// Studies a deck one day at a time by the app's own rules, so history, tiers and due cards agree
function study(deck, plan, groupId, planId) {
  const cards = deck.ids.map((id, i) => ({ id, tier: 0, ease: 0, seq: 0, seen: null, log: [], tough: i < 30 && i % 13 === 5, paused: i % 17 === 11 }));
  const stats = [];
  // New cards are spread over the history, so some are always left
  const pace = (cards.length * 0.75) / Math.max(1, plan.days);
  const grade = (c, g, ago) => {
    const was = c.tier;
    const [dt, de] = { 0: [-2, -0.12], 1: [-1, -0.08], 2: [1, -0.08], 3: [1, 0.1], 5: [1, 0] }[g];
    c.tier = Math.min(10, Math.max(was > 0 ? 1 : 0, was + dt));
    c.ease = Math.min(0.35, Math.max(g === 2 ? Math.min(0, c.ease) : -0.35, c.ease + de));
    c.seq = Math.max(1, Math.round(2 ** (c.tier - 1) * (1 + c.ease)));
    c.seen = day(ago); c.cram = dt < 0;
    c.log.push([g, day(ago), was, c.tier]);
  };
  if (deck.start) for (const c of cards.slice(0, deck.start)) { c.tier = 1 + Math.floor(rnd() * 5); c.seq = Math.floor(rnd() * 14) - 9; c.seen = day(2 + Math.floor(rnd() * 25)); c.log.push([5, c.seen, 0, 1]); }
  const days = deck.unseen ? 0 : plan.days;
  for (let ago = days; ago >= 0; ago--) {
    if (ago < days) for (const c of cards) if (!c.paused && c.tier > 0) c.seq--;
    if (ago < days) for (const c of cards) c.cram = false;
    if (ago ? !plan.active(ago) : !deck.today) continue;
    const share = ago ? 1 : deck.today;
    const review = cards.filter((c) => !c.paused && c.tier > 0 && c.seq <= 0).slice(0, deck.max[1]);
    const fresh = deck.start ? [] : cards.filter((c) => !c.paused && c.tier === 0).slice(0, ago ? Math.min(deck.max[0], Math.floor(pace * 2 * rnd() + rnd())) : Math.ceil(deck.max[0] / 2));
    let up = 0, down = 0;
    const doing = review.slice(0, deck.start ? 30 + Math.floor(rnd() * 60) : Math.ceil(review.length * share));
    for (const c of doing) { const ok = rnd() < (c.tough ? 0.12 : deck.rate); grade(c, ok ? (rnd() < 0.7 ? 3 : 2) : (rnd() < 0.5 ? 1 : 0), ago); if (ok) up++; else down++; }
    for (const c of fresh) grade(c, 5, ago);
    if (up + down + fresh.length) stats.push([day(ago), up, down, fresh.length, (up + down) * 0.14 + fresh.length * 0.5 + rnd() * 3]);
  }
  for (const [date, up, down, fresh, mins] of stats) {
    run("INSERT INTO group_stats (group_id, origin_group_id, plan_id, plan_name, group_name, date, num_promote, num_demote, num_new, time_spent_minutes, retention_rate) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      groupId, groupId, planId, plan.name, deck.name, date, up, down, fresh, mins, up + down ? up / (up + down) : 0);
  }
  // What is still due today, within the deck's daily maxes
  const ready = cards.filter((c) => !c.paused && c.seq <= 0);
  const due = new Set([...ready.filter((c) => c.tier === 0).slice(0, deck.today === 1 ? 0 : deck.max[0]), ...ready.filter((c) => c.tier > 0).slice(0, deck.max[1])]);
  const log = db.prepare("INSERT INTO card_grade_log (card_id, grade, graded_at, old_tier, new_tier) VALUES (?,?,?,?,?)");
  for (const c of cards) {
    run("UPDATE card SET tier=?, ease=?, sequence=?, is_due=?, is_paused=?, is_cram=?, last_seen=? WHERE id=?", c.tier, c.ease, c.seq, due.has(c) ? 1 : 0, c.paused ? 1 : 0, c.cram && !c.paused ? 1 : 0, c.seen, c.id);
    for (const l of c.log) log.run(c.id, ...l);
  }
}

function fill() {
  const made = { plans: [], groups: [] };
  const plans = Object.fromEntries(PLANS.map((p) => [p.key, p]));
  for (const p of PLANS) {
    p.id = run("INSERT INTO plan (name, is_disabled) VALUES (?, ?)", p.name, p.disabled ? 1 : 0);
    made.plans.push([p.id, p.name]);
    const off = new Set();
    for (let d = 1; d <= p.days; d++) if (d === p.streak + (p.idleToday || !p.todos.some((t) => t.done) && !DECKS.some((k) => k.plan === p.key && k.today) ? 1 : 0) || (d > p.streak + 1 && rnd() < p.skip)) off.add(d);
    p.active = (ago) => ago <= p.days && !off.has(ago);
  }

  const group = {};
  for (const n of NOTEBOOKS) {
    n.id = run("INSERT INTO \"group\" (name, group_type) VALUES (?, 'notebook')", n.name);
    made.groups.push([n.id, n.name]);
    group[n.key] = n;
    n.pageIds = n.pages.map((g) => run("INSERT INTO page (group_id, title, description, content, audio_file, created_date) VALUES (?,?,?,?,?,?)",
      n.id, g.title, g.about, JSON.stringify({ type: "doc", content: g.doc }), g.audio ? `pages/audio/sample-${g.audio}.m4a` : null, day(g.ago)));
  }
  const art = ["hills", "ring", "wide", "tall"];
  for (const d of DECKS) {
    const plan = plans[d.plan];
    d.id = run("INSERT INTO \"group\" (plan_id, name, group_type) VALUES (?, ?, 'deck')", plan?.id ?? null, d.name);
    made.groups.push([d.id, d.name]);
    group[d.key] = d;
    const all = [...d.cards, ...(d.pad ? Array.from({ length: d.pad[0] }, (_, i) => d.pad[1](i + 1)) : [])];
    d.ids = all.map(([front, back, support], i) => {
      const media = [];
      if (d.pics && i % 4 === 1 && i < 30) media.push({ side: i % 8 === 1 ? "front" : "back", kind: "image", path: `cards/images/sample-${art[(i >> 2) % 4]}.png` });
      if (d.pics && i === 2) for (const a of art) media.push({ side: "support", kind: "image", path: `cards/images/sample-${a}.png` });
      if (d.voice && i % 3 === 0 && i < 30) media.push({ side: "back", kind: "audio", path: `cards/audio/sample-${d.voice}.m4a` });
      return run("INSERT INTO card (group_id, front, back, support, media, show_similar) VALUES (?,?,?,?,?,1)", d.id, front, back, support || null, JSON.stringify(media));
    });
    if (!plan) continue;
    run("INSERT INTO scheduler (group_id, max_new, max_review, can_overflow, skip_from, skip_until) VALUES (?,?,?,?,?,?)", d.id, d.max[0], d.max[1], d.key === "chem" ? 1 : 0, d.skipped ? today : null, d.skipped ? day(-3) : null);
    study(d, plan, d.id, plan.id);
  }

  for (const p of PLANS) {
    (p.custom ?? []).forEach(([name, color], i) => run("INSERT INTO plan_category (plan_id, bit, name, color) VALUES (?,?,?,?)", p.id, 128 << i, name, color));
    for (const [b, color] of p.color ?? []) run("INSERT INTO plan_category (plan_id, bit, name, color) VALUES (?,?,NULL,?)", p.id, b, color);
    const units = p.units.map((names) => {
      const words = names.map((n) => n.split("/"));
      const id = run("INSERT INTO unit_variant (group_id, name, plural, position, plan_id) VALUES (0, ?, ?, 0, ?)", words[0][0], words[0][1] ?? null, p.id);
      run("UPDATE unit_variant SET group_id = ? WHERE id = ?", id, id);
      words.slice(1).forEach(([name, plural], i) => run("INSERT INTO unit_variant (group_id, name, plural, position, plan_id) VALUES (?,?,?,?,?)", id, name, plural ?? null, i + 1, p.id));
      return id;
    });
    const res = p.resources.map(([name, type, url, notes]) => ({ name, type, url, notes, id: run("INSERT INTO resource (plan_id, name, type, url, notes) VALUES (?,?,?,?,?)", p.id, name, type, url, notes) }));

    const entry = (todoId, t, ago, mins, num, frac, details, linked) => {
      const id = run("INSERT INTO todo_stats (todo_id, plan_id, plan_name, date, text, category, details, time_spent_minutes, num_value, variant_id, num_fraction) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        todoId, p.id, p.name, day(ago + (p.offset ?? 0)), t.text, t.cat, details ?? null, mins, num ?? null, num == null ? null : units[t.unit], frac ?? null);
      if (!linked) return;
      for (const r of t.res ?? []) run("INSERT INTO todo_stat_resource (stat_id, resource_id, resource_name, resource_url, resource_type, resource_notes) VALUES (?,?,?,?,?,?)", id, res[r].id, res[r].name, res[r].url, res[r].type, res[r].notes);
      for (const k of [...(t.decks ?? []), ...(t.books ?? [])]) {
        const g = group[k], book = !!g.pages;
        run("INSERT INTO todo_stat_group (stat_id, group_id, group_name, group_type, page_id) VALUES (?,?,?,?,?)", id, g.id, g.name, book ? "notebook" : "deck", book && rnd() < 0.7 ? g.pageIds[Math.floor(rnd() * g.pageIds.length)] : null);
      }
    };

    p.todos.forEach((t, i) => {
      const freq = t.freq === "notToday" ? 127 & ~bit(0) : t.freq;
      const off = t.skipped || !(freq & bit(0));
      t.id = run("INSERT INTO todo (plan_id, text, frequency, category, is_done, is_disabled, is_skipped, position, variant_id) VALUES (?,?,?,?,?,?,?,?,?)",
        p.id, t.text, freq, t.cat, t.done ? 1 : 0, off ? 1 : 0, t.skipped ? 1 : 0, i + 1, t.unit == null ? null : units[t.unit]);
      for (const r of t.res ?? []) run("INSERT INTO todo_resource (todo_id, resource_id) VALUES (?,?)", t.id, res[r].id);
      for (const k of [...(t.decks ?? []), ...(t.books ?? [])]) run("INSERT INTO todo_group (todo_id, group_id) VALUES (?,?)", t.id, group[k].id);
      const notes = ["Easier than last time.", "Got interrupted, finish tomorrow.", "Looked up 14 words. https://jisho.org", "Felt slow today. Started with the hardest part, which was a mistake, then went back over the first half and it finally made sense."];
      for (let ago = p.days; ago >= 1; ago--) {
        // Every active day keeps at least its first todo, so a streak has no holes
        if (!p.active(ago) || !(freq & bit(ago)) && t.freq !== "notToday" || !(rnd() < t.log || i === 0)) continue;
        const frac = t.num && rnd() < 0.08 ? "1/2" : null;
        entry(t.id, t, ago, between(t.mins), frac ? 0.5 : t.num ? between(t.num) : null, frac, rnd() < 0.2 ? notes[Math.floor(rnd() * 4)] : null, rnd() < 0.85);
      }
      if (t.done) entry(t.id, t, 0, t.done.mins, t.done.frac ? 0.5 : t.done.num, t.done.frac, t.done.details, true);
    });
    p.free.forEach(([text, cat, mins, details, num, unit], i) => entry(null, { text, cat, unit }, i * 3 + (i ? 1 : 0), mins, num, null, details, false));
    if (p.deleted) run("DELETE FROM plan WHERE id = ?", p.id);
  }
  return made;
}

// A few drawn pictures and spoken lines, made on this Mac
function media() {
  const out = join(tmp, "media");
  for (const d of ["cards/images", "cards/audio", "pages/images", "pages/audio"]) mkdirSync(join(out, d), { recursive: true });
  const py = `
import math, sys
from PIL import Image, ImageDraw
out = sys.argv[1]
def hills(w, h):
    im = Image.new("RGB", (w, h), "#F6D9B8"); d = ImageDraw.Draw(im)
    d.ellipse([w*.62, h*.12, w*.62+min(w,h)*.22, h*.12+min(w,h)*.22], fill="#E8894A")
    for k, c in enumerate(["#B9C7A0", "#8FA97E", "#5F7F62"]):
        pts = [(x, h*(.55+.13*k) + math.sin(x/w*(5+k*2)+k*1.7)*h*.08) for x in range(0, w+8, 8)]
        d.polygon([(0, h)] + pts + [(w, h)], fill=c)
    return im
hills(960, 640).save(out + "hills.png"); hills(1600, 420).save(out + "wide.png"); hills(480, 1100).save(out + "tall.png")
im = Image.new("RGB", (800, 600), "#FFFAF3"); d = ImageDraw.Draw(im)
pt = lambda r, a: (400 + r*math.cos(math.radians(a)), 300 + r*math.sin(math.radians(a)))
for k in range(6):
    a = 30 + 60*k
    d.line([pt(170, a), pt(170, a+60)], fill="#4B383D", width=10)
    if k % 2: d.line([pt(138, a+6), pt(138, a+54)], fill="#B85450", width=10)
im.save(out + "ring.png")`;
  const r = spawnSync("python3", ["-c", py, join(out, "cards/images/sample-")], { encoding: "utf8" });
  if (r.status) fail(`Could not draw the pictures: ${r.stderr}`);
  for (const [name, voice, text] of [["ja", "Kyoko", "まもなく、二番線に電車が参ります。危ないですから、黄色い線の内側までお下がりください。"], ["es", "Mónica", "Hay que aprovechar el buen tiempo."], ["ko", "Yuna", "안녕하세요. 물 주세요."]]) {
    const f = join(out, `cards/audio/sample-${name}.m4a`);
    if (spawnSync("say", ["-v", voice, "-o", f, text]).status) execFileSync("say", ["-o", f, "Sample recording"]);
  }
  cpSync(join(out, "cards/images"), join(out, "pages/images"), { recursive: true });
  cpSync(join(out, "cards/audio"), join(out, "pages/audio"), { recursive: true });
  return out;
}

let made = null;
try {
  const files = mode === "remove" ? null : media();
  removeOld();
  if (files) made = fill();
  const bad = db.prepare("PRAGMA foreign_key_check").all();
  if (bad.length) throw new Error(`broken links: ${JSON.stringify(bad.slice(0, 3))}`);
  // Media goes in before the rows that use it
  if (files && target !== "android") for (const d of ["cards", "pages"]) cpSync(join(files, d), join(dir, d), { recursive: true });
  if (files && target === "android") adb(["shell", "-T", "run-as", PKG, "tar", "-xf", "-"], { input: execFileSync("tar", ["--no-xattrs", "-cf", "-", "-C", files, "cards", "pages"], { maxBuffer: 1 << 28, env: { ...process.env, COPYFILE_DISABLE: "1" } }) });
  db.exec("COMMIT");
} catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); db.close(); fail(`Nothing was changed: ${e.stack}`); }
db.close();

if (target === "android") {
  const bytes = readFileSync(file);
  adb(["shell", "-T", `run-as ${PKG} sh -c 'cat > database.new'`], { input: bytes });
  const size = adb(["shell", "run-as", PKG, "stat", "-c", "%s", "database.new"], { encoding: "utf8" }).trim();
  if (+size !== bytes.length) fail(`The copy to the phone was cut short (${size} of ${bytes.length}), so the app still has its old data.`);
  adb(["shell", "run-as", PKG, "chmod", "600", "database.new"]);
  adb(["shell", "run-as", PKG, "mv", "database.new", "database.db"]);
  adb(["shell", "monkey", "-p", PKG, "-c", "android.intent.category.LAUNCHER", "1"], { stdio: "ignore" });
}
if (made) writeFileSync(record, JSON.stringify(made)); else if (existsSync(record)) rmSync(record);
if (mode === "remove" && target !== "android") for (const d of ["cards/images", "cards/audio", "pages/images", "pages/audio"]) if (existsSync(join(dir, d))) for (const f of readdirSync(join(dir, d))) if (f.startsWith("sample-")) rmSync(join(dir, d, f));
rmSync(tmp, { recursive: true, force: true });
console.log(made ? `Added ${made.plans.length} plans and ${made.groups.length} decks and notebooks to ${label}. Switch pages in the app to see them.` : `Removed the sample data from ${label}.`);
