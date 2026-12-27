import { useState, useEffect, useLayoutEffect, useRef, useCallback, Fragment, startTransition } from "react";
import { createPortal } from "react-dom";
import { loggedInvoke, logError } from "../logger";
import { once } from "../once";
import { MAX_MINUTES, MIN_DATE, NAME_MAX, capMinutes, cleanName, dateProblem } from "../limits";
import { ResourceCard, ItemBar, GroupTypeBadge, DeckStateBadge, ConfirmDelete, AskPopup, Count, countOf, Linkify, NotebookPageTag, SelectMenu, fmtTime, fmtUnit, unitName as unitLabel, EmptyState, LoadFailed, AddGlyph, asSheet, FilterDropdown, showWhole } from "../UIUtils";
import { CategoryPicker, computeCategory, maskToCategories, CATEGORIES, BUILTIN_CATEGORY_MASK, categoryColorMap, usePlanCategories, useCategoryChanges, deckKeyOf, getLastPlan, useLastPlan } from "../Plans/PlanUtils";
import UnitPicker from "../UnitPicker";
import { resolveUnitPair } from "../unitPair";
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  BarElement,
  LineElement,
  PointElement,
  Tooltip,
  Legend,
} from "chart.js";
import { Bar, Line } from "react-chartjs-2";
import "./Stats.css";
import { addDays, fmtDate, getDateFirst, getWeekStart, weekOrder, getToastSteps, toastLevelOf, TOAST_LEVEL_TITLES } from "../daySettings";
import { IS_MOBILE } from "../platform";
import Caret from "../Caret";
import { useMobileBack } from "../mobile/backStack";
import CatDisc from "../mobile/CatDisc";
import DiscLetter from "../DiscLetter";
import CardFoot from "../mobile/CardFoot";
import { cutText } from "../mobile/cutText";
import { unitFact } from "../mobile/unitFact";

ChartJS.register(CategoryScale, LinearScale, BarElement, LineElement, PointElement, Tooltip, Legend);
if (IS_MOBILE) {
  ChartJS.defaults.animation = false;
  ChartJS.defaults.devicePixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  // A touch anywhere off a chart clears the tooltip it left behind
  document.addEventListener("touchstart", (e) => {
    Object.values(ChartJS.instances).forEach((c) => {
      if (c.canvas.contains(e.target) || !c.getActiveElements().length) return;
      c.setActiveElements([]);
      c.tooltip?.setActiveElements([], { x: 0, y: 0 });
      c.update("none");
    });
  }, { passive: true });
}

// Constants

// Themed palette matching the app's feature families
const BLUE   = "#5A7A90";  // slate, new cards
const GREEN  = "#4A8C5E";  // forest, promoted / good retention
const RED    = "#B85454";  // terracotta, demoted / poor retention
const AMBER  = "#C49A44";  // amber, mid retention
const GRAY   = "#9A8488";  // warm grey, neutral

const YELLOW = "#E0A92E"; // yellow, todos

const BLUE_BG   = "rgba(90,122,144,0.78)";
const GREEN_BG  = "rgba(74,140,94,0.78)";
const RED_BG    = "rgba(184,84,84,0.78)";
const YELLOW_BG = "rgba(224,169,46,0.78)";
// The todos a chart filter leaves out, still drawn but faded
const YELLOW_FADED = "rgba(224,169,46,0.3)";

// A category colour faded the same way, for the time a chart filter leaves out
function fadedColor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? "");
  if (!m) return "rgba(154,132,136,0.3)";
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},0.3)`;
}

function deckOptionsOf(groupStats) {
  const byKey = new Map();
  groupStats.forEach(r => {
    const k = deckKeyOf(r);
    const cur = byKey.get(k);
    if (!cur) byKey.set(k, { value: k, label: r.group_name, dead: r.group_id === null });
    else if (r.group_id !== null) { cur.dead = false; cur.label = r.group_name; }
  });
  return [...byKey.values()].sort((a, b) =>
    (a.dead ? 1 : 0) - (b.dead ? 1 : 0) || a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
}

// Helpers

// Formats a logged amount with its unit, empty unless both are present
// Graded on the rounded percent shown beside it, so a 79.6% that reads 80% is green
function retentionColor(rate) {
  const pct = Math.round(rate * 100);
  if (pct >= 80) return GREEN;
  if (pct >= 50) return AMBER;
  return RED;
}

function retentionPillClass(rate) {
  const pct = Math.round(rate * 100);
  if (pct >= 80) return "st-meta-pill--ret-good";
  if (pct >= 50) return "st-meta-pill--ret-mid";
  return "st-meta-pill--ret-poor";
}

function daysBetween(from, to) {
  const ms = new Date(to + "T00:00:00Z") - new Date(from + "T00:00:00Z");
  return Math.round(ms / 86400000);
}

const fmtRange = (from, to) => `${fmtDate(from)} – ${fmtDate(to)}`;

// Past ten hours the phone's total pill drops its minutes
const fmtTotal = (mins) => IS_MOBILE && mins >= 600 ? `${Math.round(mins / 60).toLocaleString()}h` : fmtTime(mins);

function parseCategories(catStr) {
  if (!catStr) return [];
  return catStr.split(",").map(s => s.trim()).filter(Boolean);
}

// How long the plan has run, from its first logged day through today counting that first
// day. A deleted plan stops there instead, ending on its last logged day, since nothing can
// be added to it any more
function totalPlanDays(groupStats, todoStats, today, deleted) {
  if (!today) return null;
  let earliest = null, latest = null;
  [...groupStats, ...todoStats].forEach(r => {
    if (earliest === null || r.date < earliest) earliest = r.date;
    if (latest === null || r.date > latest) latest = r.date;
  });
  if (earliest === null) return null;
  return daysBetween(earliest, deleted ? latest : today) + 1;
}

function computeMetrics(groupStats, todoStats, totalDays) {
  const studyMins = groupStats.reduce((s, r) => s + r.time_spent_minutes, 0);
  const todoMins  = todoStats.reduce((s, r) => s + r.time_spent_minutes, 0);
  // New cards seen, versus every card touched including promotes and demotes
  const newCardsStudied = groupStats.reduce((s, r) => s + r.num_new, 0);
  const totalCardsStudied = groupStats.reduce((s, r) => s + r.num_new + r.num_promote + r.num_demote, 0);
  const todosDone = todoStats.length;

  let totalP = 0, totalD = 0;
  groupStats.forEach(r => { totalP += r.num_promote; totalD += r.num_demote; });
  const avgRetention = (totalP + totalD) > 0 ? totalP / (totalP + totalD) : null;

  // Average time per calendar day over the same span as Total Days, which runs to today while
  // the plan is live and freezes on the last studied day once it is disabled or deleted
  const avgDailyStudy = totalDays > 0 ? (studyMins + todoMins) / totalDays : null;

  return { studyMins, todoMins, newCardsStudied, totalCardsStudied, todosDone, avgRetention, avgDailyStudy };
}

// Chart data builders

// Bucket key per unit, day is the date itself, week is the day the week starts on in Settings,
// month is the year and month, year is the year alone, and labels keep the year
function bucketKey(dateStr, unit) {
  if (unit === "year") return dateStr.slice(0, 4);
  if (unit === "week") {
    const dow = new Date(dateStr + "T00:00:00Z").getUTCDay();
    return addDays(dateStr, -((dow - getWeekStart() + 7) % 7));
  }
  if (unit === "month") return dateStr.slice(0, 7);
  return dateStr;
}

function nextBucket(key, unit) {
  if (unit === "year") return String(Number(key) + 1).padStart(4, "0");
  if (unit === "month") {
    let [y, m] = key.split("-").map(Number);
    if (m === 12) { y += 1; m = 1; } else m += 1;
    return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`;
  }
  return addDays(key, unit === "week" ? 7 : 1);
}

// Every bucket between the ends gets a label so an unstudied day doesn't vanish and leave
// the bars either side reading as consecutive, and the ends come from the shown window
function bucketRange(keys, unit, from = null, to = null) {
  const sorted = [...keys].sort();
  const start = from ?? sorted[0];
  const end   = to   ?? sorted[sorted.length - 1];
  if (!start || !end) return [];
  const out = [];
  for (let k = start; k <= end; k = nextBucket(k, unit)) out.push(k);
  return out;
}

// A window starts at its first bucket with something in it, so it doesn't open on blanks,
// but blanks after that stay, including a run at the end
function windowBuckets(byDate, unit, win) {
  const dates = bucketRange(
    Object.keys(byDate),
    unit,
    win?.start ? bucketKey(win.start, unit) : null,
    win?.end   ? bucketKey(win.end,   unit) : null,
  );
  const first = dates.findIndex(d => byDate[d]);
  return first === -1 ? [] : dates.slice(first);
}

function buildOverTimeData(groupStats, unit = "day", win = null) {
  const byDate = {};
  groupStats.forEach(r => {
    const key = bucketKey(r.date, unit);
    if (!byDate[key]) byDate[key] = { new: 0, promote: 0, demote: 0, p: 0, d: 0 };
    byDate[key].new     += r.num_new;
    byDate[key].promote += r.num_promote;
    byDate[key].demote  += r.num_demote;
    byDate[key].p       += r.num_promote;
    byDate[key].d       += r.num_demote;
  });

  const dates = windowBuckets(byDate, unit, win);
  const at = d => byDate[d] ?? { new: 0, promote: 0, demote: 0, p: 0, d: 0 };

  const barData = {
    labels: dates,
    datasets: [
      { label: "New",      data: dates.map(d => at(d).new),     backgroundColor: BLUE_BG,  stack: "s" },
      { label: "Promoted", data: dates.map(d => at(d).promote), backgroundColor: GREEN_BG, stack: "s" },
      { label: "Demoted",  data: dates.map(d => at(d).demote),  backgroundColor: RED_BG,   stack: "s" },
    ],
  };

  // Retention rides the same labels as the bars, and a bucket with nothing reviewed goes
  // in as null so the line runs straight over it with no dot to hover
  const rate = (p, d) => (p + d) > 0 ? Math.round((p / (p + d)) * 100) : null;
  const daily = dates.map(d => rate(at(d).p, at(d).d));
  // Every review up to and including that bucket, so the line shows the average settling
  // rather than how each day went on its own
  let runP = 0, runD = 0;
  const cumulative = dates.map(d => {
    const { p, d: dem } = at(d);
    runP += p;
    runD += dem;
    return (p + dem) > 0 ? rate(runP, runD) : null;
  });

  return { barData, dates, retention: { daily, cumulative }, hasRetention: daily.some(v => v !== null) };
}

const retentionLine = (dates, data) => ({
  labels: dates,
  datasets: [
    {
      label: "Retention %",
      data,
      borderColor: AMBER,
      // Spelled out because the flat runs at the edges are drawn by hand and have to match
      borderWidth: 3,
      tension: 0.3,
      fill: false,
      pointRadius: 3,
      spanGaps: true,
      // Without this the chart trims past its top edge and a 100% day loses half its dot
      clip: false,
    },
  ],
});

// With a chart filter, todos it leaves out stack faded above the ones it keeps
function buildTimeSpentData(groupStats, todoStats, unit = "day", win = null, isMatch = null) {
  const byDate = {};
  const add = (r, kind) => {
    const key = bucketKey(r.date, unit);
    if (!byDate[key]) byDate[key] = { todo: 0, other: 0, deck: 0 };
    byDate[key][kind] += r.time_spent_minutes;
  };
  todoStats.forEach(r => add(r, !isMatch || isMatch(r) ? "todo" : "other"));
  groupStats.forEach(r => add(r, "deck"));

  const dates = windowBuckets(byDate, unit, win);
  const toHours = m => Math.round((m / 60) * 10) / 10;
  const at = d => byDate[d] ?? { todo: 0, other: 0, deck: 0 };
  const set = (label, kind, backgroundColor) =>
    ({ label, data: dates.map(d => toHours(at(d)[kind])), minutes: dates.map(d => at(d)[kind]), backgroundColor, stack: "s" });

  return {
    labels: dates,
    datasets: isMatch ? [
      set("Matching todos", "todo", YELLOW_BG),
      set("Other todos", "other", YELLOW_FADED),
      set("Decks", "deck", BLUE_BG),
    ] : [
      set("Todos", "todo", YELLOW_BG),
      set("Decks", "deck", BLUE_BG),
    ],
  };
}

// One bar per category side by side under each date, so a missing bar is a category with no
// time that bucket, and a todo counts its full time toward each of its categories
// With a chart filter, each category's bar stacks the time it leaves out faded on top
function buildCategoryTimeData(todoStats, groupStats, deckCats, unit = "day", win = null, catList = CATEGORIES, isMatch = null) {
  const byDate = {};
  const rest = {};
  const add = (date, cat, mins, kept = true) => {
    const key = bucketKey(date, unit);
    if (!byDate[key]) byDate[key] = {};
    byDate[key][cat] = (byDate[key][cat] || 0) + mins;
    if (!kept) {
      if (!rest[key]) rest[key] = {};
      rest[key][cat] = (rest[key][cat] || 0) + mins;
    }
  };
  todoStats.forEach(r => parseCategories(r.category).forEach(c => add(r.date, c, r.time_spent_minutes, !isMatch || isMatch(r))));
  groupStats.forEach(r => deckCats(r).forEach(c => add(r.date, c, r.time_spent_minutes, !isMatch)));

  const dates = windowBuckets(byDate, unit, win);
  const present = new Set(dates.flatMap(d => Object.keys(byDate[d] ?? {}).filter(c => byDate[d][c] > 0)));
  const order = catList.map(c => c.label);
  const colors = categoryColorMap(catList);
  const cats = [...order.filter(c => present.has(c)), ...[...present].filter(c => !order.includes(c))];
  const toHours = m => Math.round((m / 60) * 10) / 10;

  if (isMatch) {
    const kept = (d, c) => (byDate[d]?.[c] ?? 0) - (rest[d]?.[c] ?? 0);
    const left = (d, c) => rest[d]?.[c] ?? 0;
    const part = (c, label, of, backgroundColor, faded) => ({
      label, stack: c, faded,
      data: dates.map(d => (of(d, c) > 0 ? toHours(of(d, c)) : null)),
      minutes: dates.map(d => of(d, c)),
      backgroundColor, categoryPercentage: 0.85, barPercentage: 0.9,
    });
    return {
      labels: dates,
      datasets: cats.flatMap(c => [
        part(c, c, kept, colors[c] || GRAY, false),
        part(c, `${c}, other`, left, fadedColor(colors[c]), true),
      ]),
    };
  }

  return {
    labels: dates,
    datasets: cats.map(c => ({
      label: c,
      data: dates.map(d => (byDate[d]?.[c] > 0 ? toHours(byDate[d][c]) : null)),
      minutes: dates.map(d => byDate[d]?.[c] ?? 0),
      backgroundColor: colors[c] || GRAY,
      categoryPercentage: 0.85,
      barPercentage: 0.9,
    })),
  };
}

// Keyed like the deck filter, so two decks sharing a name stay apart
function buildByDeckData(groupStats) {
  const byDeck = {};
  groupStats.forEach(r => {
    const k = deckKeyOf(r);
    if (!byDeck[k]) byDeck[k] = { new: 0, promote: 0, demote: 0 };
    byDeck[k].new     += r.num_new;
    byDeck[k].promote += r.num_promote;
    byDeck[k].demote  += r.num_demote;
  });

  const decks = deckOptionsOf(groupStats)
    .filter(o => byDeck[o.value].new + byDeck[o.value].promote + byDeck[o.value].demote > 0)
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }))
    .map(o => o.value);
  const labelOf = Object.fromEntries(deckOptionsOf(groupStats).map(o => [o.value, o.label]));

  return {
    labels: decks.map(k => labelOf[k]),
    datasets: [
      { label: "New",      data: decks.map(d => byDeck[d].new),     backgroundColor: BLUE_BG  },
      { label: "Promoted", data: decks.map(d => byDeck[d].promote), backgroundColor: GREEN_BG },
      { label: "Demoted",  data: decks.map(d => byDeck[d].demote),  backgroundColor: RED_BG   },
    ],
  };
}

function buildByCategoryData(todoStats, groupStats, deckCats, catList = CATEGORIES, isMatch = null) {
  const byCategory = {};
  const rest = {};
  const add = (cat, mins, kept) => {
    byCategory[cat] = (byCategory[cat] || 0) + mins;
    if (!kept) rest[cat] = (rest[cat] || 0) + mins;
  };
  todoStats.forEach(r => parseCategories(r.category).forEach(cat => add(cat, r.time_spent_minutes, !isMatch || isMatch(r))));
  groupStats.forEach(r => deckCats(r).forEach(cat => add(cat, r.time_spent_minutes, !isMatch)));

  // Canonical category order first, any unrecognized legacy labels go last
  const order = catList.map(c => c.label);
  const colors = categoryColorMap(catList);
  const cats = [
    ...order.filter(c => byCategory[c] > 0),
    ...Object.keys(byCategory).filter(c => !order.includes(c) && byCategory[c] > 0),
  ];
  const toHours = m => Math.round((m / 60) * 10) / 10;
  if (isMatch) {
    const kept = c => byCategory[c] - (rest[c] ?? 0);
    const left = c => rest[c] ?? 0;
    return {
      labels: cats,
      datasets: [
        { label: "Matching todos", data: cats.map(c => toHours(kept(c))), minutes: cats.map(kept), backgroundColor: cats.map(c => colors[c] || GRAY), stack: "s" },
        { label: "Other time", data: cats.map(c => toHours(left(c))), minutes: cats.map(left), backgroundColor: cats.map(c => fadedColor(colors[c])), stack: "s" },
      ],
    };
  }
  return {
    labels: cats,
    datasets: [
      {
        label: "Time spent",
        data: cats.map(c => Math.round((byCategory[c] / 60) * 10) / 10),
        minutes: cats.map(c => byCategory[c]),
        backgroundColor: cats.map(c => colors[c] || GRAY),
      },
    ],
  };
}

// The distinct units in a plan's logged todos, labelled with the main spelling. Each carries
// the group's alternate spellings so a search on one surfaces the main
function unitOptionsFrom(todoStats, allUnits = []) {
  const altsByGroup = new Map(allUnits.map(u => [u.id, u.variants.map(v => v.name.toLowerCase())]));
  const seen = new Map();
  todoStats.forEach(r => {
    if (r.unit_group_id == null || !r.unit_name) return;
    if (!seen.has(r.unit_group_id)) seen.set(r.unit_group_id, { name: r.unit_name, plural: r.unit_name_plural, logged: new Map() });
    seen.get(r.unit_group_id).logged.set(r.variant_id, { name: r.unit_label, plural: r.unit_plural });
  });
  return [...seen.entries()]
    .map(([id, { name, plural, logged }]) => ({
      id, value: `unit:${id}`, name, plural, alt: altsByGroup.get(id) ?? [name.toLowerCase()],
      // Its own name leads, the rest follow alphabetically
      names: [...logged.entries()].map(([vid, words]) => ({ value: `name:${vid}`, ...words }))
        .sort((a, b) => (b.name === name) - (a.name === name) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" })),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

// The unit, or the one name of a unit, that the filter has picked
const pickedUnit = (options, value) =>
  options.flatMap(u => [u, ...u.names]).find(o => o.value === value) ?? null;

// Shared chart options

// A day bucket is one date, a week or month bucket spans a range, given as its two ISO ends,
// and the current bucket stops at today
function bucketSpan(key, unit, today = null) {
  let span = [key, null];
  if (unit === "week") span = [key, addDays(key, 6)];
  if (unit === "month") {
    const [y, m] = key.split("-").map(Number);
    const last = new Date(y, m, 0).getDate();
    span = [`${key}-01`, `${key}-${String(last).padStart(2, "0")}`];
  }
  if (span[1] && today && span[1] > today && span[0] <= today) span[1] = today === span[0] ? null : today;
  return span;
}

// The whole span on one line, for a tooltip title
function fmtBucketTip(key, unit, today = null) {
  const [start, end] = bucketSpan(key, unit, today);
  return end ? `${fmtDate(start)} - ${fmtDate(end)}` : fmtDate(start);
}

// Caps how many date labels render as history grows, the bars themselves are unaffected, and
// a range bucket stacks its two ends over a dash so the full dates aren't squeezed
function dateTicks(unit, today = null) {
  return {
    autoSkip: true, maxTicksLimit: IS_MOBILE ? 6 : 12, maxRotation: unit === "day" && !IS_MOBILE ? 30 : 0, font: { size: 10 },
    callback(value) {
      const [start, end] = bucketSpan(this.getLabelForValue(value), unit, today);
      if (IS_MOBILE) return shortBucket(start, end, unit);
      return end ? [`${fmtDate(start)} -`, fmtDate(end)] : fmtDate(start);
    },
  };
}

// Phone axis labels drop the year, so November 7 reads 11/7, or 7/11 with the date first, and a month reads Nov
function shortBucket(start, end, unit) {
  const [y, m] = start.split("-").map(Number);
  if (unit === "month") return new Date(y, m - 1, 1).toLocaleString("en", { month: "short" });
  const md = (iso) => { const [, mm, dd] = iso.split("-").map(Number); return getDateFirst() ? `${dd}/${mm}` : `${mm}/${dd}`; };
  return end ? `${md(start)}-${md(end)}` : md(start);
}

// A tooltip title that names the bucket's full span, shared by every date chart
const dateTip = (unit, today = null) => ({ callbacks: { title: (items) => fmtBucketTip(items[0].label, unit, today) } });

// Wraps a label onto word-boundary lines, only truncates past the line limit
function wrapTickLabel(label, width = 14, maxLines = 2) {
  const lines = [];
  let line = "";
  for (let word of label.split(" ")) {
    while (word.length > width) {
      if (line) { lines.push(line); line = ""; }
      lines.push(word.slice(0, width));
      word = word.slice(width);
    }
    const next = line ? `${line} ${word}` : word;
    if (next.length > width) { lines.push(line); line = word; }
    else line = next;
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = lines[maxLines - 1].slice(0, width - 1) + "…";
  }
  return lines.length === 1 ? lines[0] : lines;
}

// Deck names are categorical, so never skip or rotate a label, wrap long names instead
const DECK_TICKS = {
  autoSkip: false,
  maxRotation: 0,
  font: { size: 10 },
  callback(value) {
    return wrapTickLabel(this.getLabelForValue(value));
  },
};

// Charts read as one picture share the widest y axis any of them needs, so their plots line up
const axisGroups = new Map();
const groupedAxis = (key) => (scale) => {
  if (!axisGroups.has(key)) axisGroups.set(key, new Map());
  const group = axisGroups.get(key);
  for (const c of group.keys()) if (!c.ctx) group.delete(c);
  group.set(scale.chart, scale.width);
  const width = Math.max(...group.values());
  scale.width = width;
  for (const c of group.keys()) {
    if (c !== scale.chart && c.scales?.y && Math.abs(c.scales.y.width - width) > 0.5) {
      queueMicrotask(() => { if (c.ctx) c.update("none"); });
    }
  }
};

// Names every category under its bar, on desktop wrapped to the width the bar has
const CAT_TICKS = IS_MOBILE ? { autoSkip: false, minRotation: 0, maxRotation: 45, font: { size: 10 } } : {
  ...DECK_TICKS,
  callback(value) {
    const slot = this.width / Math.max(1, this.getLabels().length);
    return wrapTickLabel(this.getLabelForValue(value), Math.max(14, Math.floor(slot / 6)), 3);
  },
};

// Width one deck needs for its wrapped name on the By Deck chart, and the y axis beside them
const DECK_SLOT_W = 88;
const DECK_AXIS_W = 60;

// Card counts step in whole numbers
const countOpts = (o) => {
  o.scales.y.ticks.precision = 0;
  return o;
};

const barOpts = (stacked = false, yLabel = "", xTicks = null, axisGroup = null, tipUnit = null, today = null) => ({
  responsive: true,
  maintainAspectRatio: false,
  plugins: { legend: { display: false }, ...(tipUnit ? { tooltip: dateTip(tipUnit, today) } : {}) },
  scales: {
    x: { stacked, grid: { display: false }, ...(xTicks ? { ticks: xTicks } : {}) },
    y: {
      stacked,
      beginAtZero: true,
      // Room over the tallest bar on desktop
      ...(IS_MOBILE ? {} : { grace: "5%" }),
      ticks: { font: { size: 10 } },
      // A literal, not the token, since canvas ignores an unresolved var with no fallback
      title: { display: !!yLabel, text: yLabel, font: { size: 10 }, color: GRAY },
      ...(axisGroup ? { afterFit: groupedAxis(axisGroup) } : {}),
    },
  },
});

// The tooltip reads a dataset's unrounded minutes as hours and minutes
const minutesTip = (o) => {
  o.plugins.tooltip = { ...o.plugins.tooltip, callbacks: { ...o.plugins.tooltip?.callbacks,
    label: (item) => `${item.dataset.label}: ${fmtTime(item.dataset.minutes[item.dataIndex])}` } };
};

const lineOpts = (unit, today = null) => ({
  responsive: true,
  maintainAspectRatio: false,
  layout: { padding: { top: 10 } },
  plugins: { legend: { display: false }, tooltip: dateTip(unit, today) },
  scales: {
    // A line starts hard against the left edge while a bar sits mid-slot, so offset gives
    // the line the same slots and a day lands under its own bars
    x: { offset: true, grid: { display: false, offset: true }, ticks: dateTicks(unit, today) },
    y: { beginAtZero: true, max: 100, afterFit: groupedAxis("over"), ticks: { callback: v => v + "%", font: { size: 10 } } },
  },
});

// Sitting in the bars' slots leaves the line short of both edges, so this carries the
// first and last rate out flat, drawing nothing there so no dot can be hovered
const stretchRetention = {
  id: "stretchRetention",
  beforeDatasetsDraw(chart) {
    const points = chart.getDatasetMeta(0).data.filter(p => !p.skip);
    if (points.length === 0) return;
    const set = chart.data.datasets[0];
    const { left, right } = chart.chartArea;
    const first = points[0];
    const last = points[points.length - 1];
    const ctx = chart.ctx;
    ctx.save();
    ctx.strokeStyle = set.borderColor;
    ctx.lineWidth = set.borderWidth;
    for (const [x0, x1, y] of [[left, first.x, first.y], [last.x, right, last.y]]) {
      if (x1 - x0 < 0.5) continue;
      ctx.beginPath();
      ctx.moveTo(x0, y);
      ctx.lineTo(x1, y);
      ctx.stroke();
    }
    ctx.restore();
  },
};

// Hairlines between every date slot, drawn by hand since grid lines follow the skipped ticks,
// so each date's group of category bars reads as one. Registered globally and switched on per
// chart through its options, so it survives a chart that updates in place
const slotDividers = {
  id: "slotDividers",
  beforeDatasetsDraw(chart) {
    if (!chart.options.plugins?.slotDividers?.display) return;
    const n = chart.data.labels.length;
    if (n < 1) return;
    const { ctx, chartArea: { top, bottom }, scales: { x } } = chart;
    ctx.save();
    ctx.strokeStyle = "rgba(154,132,136,0.35)";
    ctx.lineWidth = 1;
    // Lines between slots, then one closing the last slot on the right edge
    const xs = [];
    for (let i = 1; i < n; i++) xs.push(Math.round((x.getPixelForValue(i - 1) + x.getPixelForValue(i)) / 2) + 0.5);
    xs.push(Math.round(chart.chartArea.right) - 0.5);
    for (const px of xs) {
      ctx.beginPath();
      ctx.moveTo(px, top);
      ctx.lineTo(px, bottom);
      ctx.stroke();
    }
    ctx.restore();
  },
};

ChartJS.register(slotDividers);

// A dashed line across a stacked chart marking the average total per bucket, empty ones included
const avgLine = {
  id: "avgLine",
  afterDatasetsDraw(chart) {
    const opts = chart.options.plugins?.avgLine;
    if (!opts?.display) return;
    const n = chart.data.labels.length;
    if (!n) return;
    const avg = chart.data.datasets.reduce((a, d) => a + d.data.reduce((b, v) => b + (v ?? 0), 0), 0) / n;
    if (!(avg > 0)) return;
    const { ctx, chartArea: { left, right, top }, scales: { y } } = chart;
    const yPix = y.getPixelForValue(avg);
    ctx.save();
    ctx.beginPath();
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = 2;
    ctx.strokeStyle = RED;
    ctx.moveTo(left, yPix);
    ctx.lineTo(right, yPix);
    ctx.stroke();
    // Value pill riding the right end of the line, red fill so the number stays readable over bars
    ctx.setLineDash([]);
    const text = opts.suffix === "h" ? `${avg.toFixed(1)}h` : `${avg < 10 ? avg.toFixed(1) : Math.round(avg).toLocaleString()}${opts.suffix ?? ""}`;
    ctx.font = "700 12px 'Atkinson Hyperlegible', system-ui, sans-serif";
    const tw = ctx.measureText(text).width;
    const padX = 7, bw = tw + padX * 2, bh = 20;
    const bx = right - bw;
    let by = yPix - bh - 4;
    if (by < top) by = yPix + 4;
    ctx.fillStyle = RED;
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 5);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(text, bx + padX, by + bh / 2 + 0.5);
    ctx.restore();
  },
};

// Toast level shades, from fresh bread through burnt
const TOAST_SHADES = ["#F3E6D2", "#EBC98F", "#CF9243", "#7A4521"];
const HEAT_CELL = 14;
const HEAT_GAP = 3;
const HEAT_LABEL_W = 30;
const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// One square per day in week columns, shaded by the toast level its total minutes reach
function ToastHeatmap({ decks, todos, from, to }) {
  const [wrap, setWrap] = useState(null);
  const [wrapW, setWrapW] = useState(0);
  const [page, setPage] = useState(0);
  const [tip, setTip] = useState(null);
  useLayoutEffect(() => {
    if (!wrap) return;
    setWrapW(wrap.clientWidth);
    const ro = new ResizeObserver(() => setWrapW(wrap.clientWidth));
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [wrap]);
  useEffect(() => { setPage(0); }, [from, to]);

  const steps = getToastSteps();
  const mins = {};
  [...decks, ...todos].forEach(r => { mins[r.date] = (mins[r.date] || 0) + r.time_spent_minutes; });

  // Columns run from the week holding the first day through the week holding the last
  const startDow = getWeekStart();
  const weekOf = d => addDays(d, -((new Date(d + "T00:00:00Z").getUTCDay() - startDow + 7) % 7));
  // Only the shown page's columns are built, so a very old entry can't slow the page down
  const firstWeek = weekOf(from);
  const weekCount = Math.floor((Date.parse(to) - Date.parse(firstWeek)) / (7 * 86400000)) + 1;
  if (!(weekCount > 0)) return null;
  // Phones grow the squares to fill the card and stay tappable
  const fitCell = wrapW > 0 ? Math.floor((wrapW - HEAT_LABEL_W + HEAT_GAP) / weekCount) - HEAT_GAP : HEAT_CELL;
  const cellPx = IS_MOBILE ? Math.min(30, Math.max(20, fitCell)) : HEAT_CELL;
  const perPage = wrapW > 0 ? Math.max(4, Math.floor((wrapW - HEAT_LABEL_W + HEAT_GAP) / (cellPx + HEAT_GAP))) : Math.min(weekCount, 53);
  const pages = Math.max(1, Math.ceil(weekCount / perPage));
  const pageAt = Math.min(page, pages - 1);
  // Page 0 is the newest weeks
  const endIdx = weekCount - pageAt * perPage;
  const startIdx = Math.max(0, endIdx - perPage);
  const shown = Array.from({ length: endIdx - startIdx }, (_, i) => addDays(firstWeek, 7 * (startIdx + i)));
  const shownFrom = shown[0] < from ? from : shown[0];
  const shownTo = addDays(shown[shown.length - 1], 6) > to ? to : addDays(shown[shown.length - 1], 6);

  // A month name sits over the column holding its 1st, and the opening partial month is
  // named only when the next month's name is far enough away not to crowd it
  const monthOf = d => MONTH_SHORT[Number(d.slice(5, 7)) - 1];
  const monthLabels = shown.map(w => {
    const first = [0, 1, 2, 3, 4, 5, 6].map(k => addDays(w, k)).find(d => d.endsWith("-01") && d >= from && d <= to);
    return first ? monthOf(first) : null;
  });
  const nextLabel = monthLabels.findIndex(Boolean);
  if (!monthLabels[0] && (nextLabel === -1 || nextLabel >= 3)) monthLabels[0] = monthOf(shown[0] < from ? from : shown[0]);

  const arrows = pages > 1 && (
    <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
      <button className="st-btn-sm t-arrow" disabled={pageAt >= pages - 1}
        onClick={() => setPage(pageAt + 1)}>‹</button>
      <span style={{ fontSize: 11, color: "var(--t-text-3)", fontVariantNumeric: "tabular-nums" }}>{fmtRange(shownFrom, shownTo)}</span>
      <button className="st-btn-sm t-arrow" disabled={pageAt <= 0}
        onClick={() => setPage(pageAt - 1)}>›</button>
    </span>
  );

  return (
    <div className="st-heat" ref={setWrap}>
      <div className="st-heat-head">
        <span className="st-heat-title">All-time toast level</span>
        {arrows}
        <span className="st-legend st-heat-legend">
          {TOAST_LEVEL_TITLES.map((t, i) => (
            <span key={t} style={{ whiteSpace: "nowrap" }}>
              <span className="st-legend-dot" style={{ background: TOAST_SHADES[i] }} />{t}
            </span>
          ))}
        </span>
      </div>
      <div className="st-heat-grid" style={{ gridTemplateColumns: `${HEAT_LABEL_W}px repeat(${shown.length}, ${cellPx}px)`, gap: HEAT_GAP, "--heat-cell": `${cellPx}px` }}
        onMouseLeave={() => setTip(null)}>
        <span />
        {monthLabels.map((m, i) => <span key={`m${i}`} className="st-heat-month">{m}</span>)}
        {weekOrder().map((dow, row) => (
          <div key={dow} style={{ display: "contents" }}>
            <span className="st-heat-day">{row % 2 === 1 ? WEEKDAY_SHORT[dow] : ""}</span>
            {shown.map(w => {
              const d = addDays(w, row);
              if (d < from || d > to) return <span key={d} />;
              const m = mins[d] || 0;
              const lvl = toastLevelOf(m, steps);
              return (
                <span key={d} className={IS_MOBILE && tip?.d === d ? "st-heat-cell m-on" : "st-heat-cell"} style={{ background: TOAST_SHADES[lvl] }}
                  onClick={IS_MOBILE ? () => setTip(tip?.d === d ? null : { d, lvl, m }) : undefined}
                  onMouseEnter={IS_MOBILE ? undefined : (e) => {
                    const box = wrap.getBoundingClientRect();
                    const r = e.currentTarget.getBoundingClientRect();
                    setTip({ d, lvl, m, x: r.left - box.left + r.width / 2, y: r.top - box.top });
                  }} />
              );
            })}
          </div>
        ))}
      </div>
      {IS_MOBILE && (
        <div className="m-heat-caption">
          {tip ? <><b>{fmtDate(tip.d)}</b> {TOAST_LEVEL_TITLES[tip.lvl]}: <b className="m-heat-time">{fmtTime(tip.m)}</b></> : "Tap a day to see its study time."}
        </div>
      )}
      {!IS_MOBILE && tip && (
        <div className="st-heat-tip" style={{ left: tip.x, top: tip.y }}>
          <div className="st-heat-tip-title">{fmtDate(tip.d)}</div>
          <div>{TOAST_LEVEL_TITLES[tip.lvl]}: {fmtTime(tip.m)}</div>
        </div>
      )}
    </div>
  );
}

// Metric card
function MetricCard({ label, value, color, faces }) {
  const items = faces ?? [{ label, value, color }];
  const [i, setI] = useState(0);
  const idx = i % items.length;
  const cur = items[idx];
  const multi = items.length > 1;
  return (
    <div className={`st-metric${multi ? " st-metric--multi" : ""}`}
      onClick={multi ? () => setI(idx + 1) : undefined}>
      <div className="st-metric-body">
        <div className="st-metric-value" style={cur.color ? { color: cur.color } : {}}>{cur.value}</div>
        <div className="st-metric-label">{cur.label}</div>
      </div>
      {multi && (
        <div className="st-metric-dots">
          {items.map((_, k) => (
            <span key={k} className={`st-metric-dot${k === idx ? " active" : ""}`} />
          ))}
        </div>
      )}
    </div>
  );
}

// Chart panel

const RET_MODES = [
  { key: "daily",      label: "Daily" },
  { key: "cumulative", label: "Average" },
];

// Past this many bars in a grouped chart the window widens to weekly, monthly, then yearly totals
const MAX_GROUPED_BARS = 120;

const RANGES = [
  { label: "All", days: null },
  { label: "7d",  days: 7 },
  { label: "30d", days: 30 },
  { label: "90d", days: 90 },
];

// Whether a chart shows its average line, remembered between visits
function useShowAverage(key) {
  const [on, setOn] = useState(() => { try { return localStorage.getItem(key) !== "0"; } catch { return true; } });
  const toggle = () => {
    try { localStorage.setItem(key, on ? "0" : "1"); } catch { /* storage unavailable */ }
    setOn(!on);
  };
  const box = (
    <label className="st-avg-check">
      <input type="checkbox" checked={on} onChange={toggle} />
      Show average
    </label>
  );
  return [on, box];
}

// What each colour of a chart adds up to over the shown range, one bar each with the sum under them
function ChartTotals({ datasets, of, fmt, fmtSum }) {
  const rows = datasets.map(d => ({ label: d.label, color: d.backgroundColor, n: d[of].reduce((a, v) => a + (v ?? 0), 0) }));
  const most = Math.max(...rows.map(r => r.n), 0);
  return (
    <div className="st-totals">
      {rows.map(r => (
        <Fragment key={r.label}>
          <span>{r.label}</span>
          <span className="st-totals-row">
            <i style={{ "--part": most > 0 ? r.n / most : 0, background: r.color }} />
            <b>{fmt(r.n)}</b>
          </span>
        </Fragment>
      ))}
      <span />
      <span className="st-totals-sum"><b>{fmtSum(rows.reduce((a, r) => a + r.n, 0))}</b> total</span>
    </div>
  );
}

function ChartPanel({ groupStats, todoStats, today, cats, deckMasks, onDeckMask, filteredTodos = null }) {
  const [tab, setTab] = useState("bytime");
  const deckOptions = deckOptionsOf(groupStats);
  const deckMaskOf = key => deckMasks[key] ?? 0;
  const [showTimeAvg, timeAvgBox] = useShowAverage("stats-time-average");
  const [showCardAvg, cardAvgBox] = useShowAverage("stats-cards-average");
  const [range,  setRange]  = useState(30);
  const [offset, setOffset] = useState(0);
  const [retMode, setRetMode] = useState("daily");
  const [deckPage, setDeckPage] = useState(0);
  const [deckWrap, setDeckWrap] = useState(null);
  const [deckWrapW, setDeckWrapW] = useState(0);
  useLayoutEffect(() => {
    if (!deckWrap) return;
    setDeckWrapW(deckWrap.clientWidth);
    const ro = new ResizeObserver(() => setDeckWrapW(deckWrap.clientWidth));
    ro.observe(deckWrap);
    return () => ro.disconnect();
  }, [deckWrap]);

  // With the todo filter on, the Time and Category charts keep every minute and fade what it leaves out
  const filtering = filteredTodos !== null;
  const matchIds = filtering ? new Set(filteredTodos.map(r => r.id)) : null;
  const isMatch = matchIds ? (r => matchIds.has(r.id)) : null;

  // Snap back to the most recent window when the underlying data changes
  useEffect(() => { setOffset(0); setDeckPage(0); }, [groupStats, todoStats]);

  function computeWindow(allDates, seriesCount = 1) {
    const minDate = allDates[0] ?? null;
    const maxDate = allDates[allDates.length - 1] ?? null;
    // A fixed range ends today rather than on the last day studied, so a quiet stretch
    // since the last session shows as the blank days it is
    const anchor = today ?? maxDate;
    let start = null, end = null;
    if (range !== null && anchor) {
      end   = addDays(anchor, -offset * range);
      start = addDays(end, -(range - 1));
    }
    // All keeps every datapoint but widens the unit so long histories stay readable, raw
    // days up to 90 days of span, weekly totals to about 18 months, monthly to about 5 years,
    // then yearly
    let unit = "day";
    if (range === null && minDate && maxDate) {
      const spanDays = (new Date(maxDate) - new Date(minDate)) / 86400000 + 1;
      if (spanDays > 1826) unit = "year";
      else if (spanDays > 548) unit = "month";
      else if (spanDays > 90) unit = "week";
    }
    // Side by side series multiply the bars, so a busy window steps up to wider totals
    const spanDays = range ?? (minDate && maxDate ? (new Date(maxDate) - new Date(minDate)) / 86400000 + 1 : 0);
    const UNIT_DAYS = { day: 1, week: 7, month: 30, year: 365 };
    const WIDER = { day: "week", week: "month", month: "year" };
    const bars = (u) => Math.ceil(spanDays / UNIT_DAYS[u]) * seriesCount;
    while (WIDER[unit] && bars(unit) > MAX_GROUPED_BARS) unit = WIDER[unit];
    const canGoOlder = range !== null && minDate !== null && start > minDate;
    return { start, end, unit, canGoOlder, minDate, maxDate };
  }
  const inWindow = (win) => (r) => win.start === null || (r.date >= win.start && r.date <= win.end);

  const overWin = computeWindow([...new Set(groupStats.map(r => r.date))].sort());
  const { barData, dates, retention, hasRetention } = buildOverTimeData(
    groupStats.filter(inWindow(overWin)), overWin.unit, overWin,
  );
  const lineData = retentionLine(dates, retention[retMode]);

  const timeWin = computeWindow([...new Set([...groupStats, ...todoStats].map(r => r.date))].sort());
  const timeData = buildTimeSpentData(
    groupStats.filter(inWindow(timeWin)),
    todoStats.filter(inWindow(timeWin)),
    timeWin.unit,
    timeWin,
    isMatch,
  );

  // The heatmap ignores the range and always runs from the first day studied through today
  const heatFrom = timeWin.minDate;
  const heatTo = today ?? timeWin.maxDate;

  const byDeckAll = buildByDeckData(groupStats);
  // Each deck keeps room for its wrapped name, so the page holds what the width can show
  const deckTotal = byDeckAll.labels.length;
  const decksPerPage = deckWrapW > 0 ? Math.max(3, Math.floor((deckWrapW - DECK_AXIS_W) / DECK_SLOT_W)) : 8;
  const deckPages = Math.max(1, Math.ceil(deckTotal / decksPerPage));
  const deckPageAt = Math.min(deckPage, deckPages - 1);
  const deckFrom = deckPageAt * decksPerPage;
  const byDeckData = {
    labels: byDeckAll.labels.slice(deckFrom, deckFrom + decksPerPage),
    datasets: byDeckAll.datasets.map(d => ({ ...d, data: d.data.slice(deckFrom, deckFrom + decksPerPage) })),
  };

  const deckCats = r => { const m = deckMaskOf(deckKeyOf(r)); return cats.filter(c => m & c.bit).map(c => c.label); };
  const countedDecks = groupStats.filter(r => deckCats(r).length > 0);
  const catSource = [...todoStats, ...countedDecks];
  const catCount = new Set([
    ...todoStats.flatMap(r => parseCategories(r.category)),
    ...countedDecks.flatMap(deckCats),
  ]).size;
  const catWin = computeWindow([...new Set(catSource.map(r => r.date))].sort(), Math.max(catCount, 1));
  const catTodos = todoStats.filter(inWindow(catWin));
  const catDecks = countedDecks.filter(inWindow(catWin));
  const catTimeData = buildCategoryTimeData(catTodos, catDecks, deckCats, catWin.unit, catWin, cats, isMatch);
  const byCatData   = buildByCategoryData(catTodos, catDecks, deckCats, cats, isMatch);

  const countedDeckCount = deckOptions.filter(d => deckMaskOf(d.value) !== 0).length;
  const catControls = (
    <span className="st-chart-dds">
      {deckOptions.length > 0 && (
        <DeckCategoriesDropdown
          label={countedDeckCount === 0 ? "No deck time counted"
            : `Deck time from ${countedDeckCount} of ${deckOptions.length} decks`}
          decks={deckOptions}
          cats={cats}
          maskOf={deckMaskOf}
          onToggle={(key, bit) => onDeckMask([key], deckMaskOf(key) ^ bit)} />
      )}
    </span>
  );

  const canGoNewer = offset > 0;


  const tabs = [
    { key: "bytime",  label: "By Time" },
    { key: "bycards", label: "By Cards" },
    { key: "bydeck",  label: "By Deck" },
    { key: "bycat",   label: "By Category" },
  ];

  const legend = (
    <span className="st-legend">
      <span className="st-legend-dot" style={{ background: BLUE  }} />New
      <span className="st-legend-dot" style={{ background: GREEN }} />Promoted
      <span className="st-legend-dot" style={{ background: RED   }} />Demoted
    </span>
  );

  const timeLegend = (
    <span className="st-legend">
      <span className="st-legend-dot" style={{ background: YELLOW }} />{filtering ? "Matching todos" : "Todos"}
      {filtering && <><span className="st-legend-dot" style={{ background: YELLOW_FADED }} />Other todos</>}
      <span className="st-legend-dot" style={{ background: BLUE   }} />Decks
    </span>
  );

  // The chart's color key, in the header on desktop and above the chart on phones
  const chartKey = <>
        {(tab === "bycards" || tab === "bydeck") && legend}
        {tab === "bytime" && timeLegend}
        {tab === "bycat" && catTimeData.datasets.length > 0 && (
          <span className="st-legend st-legend--cats" style={{ flexWrap: "wrap", justifyContent: "flex-end" }}>
            {catTimeData.datasets.filter(d => !d.faded).map(d => (
              <span key={d.label} style={{ whiteSpace: "nowrap" }}>
                <span className="st-legend-dot" style={{ background: d.backgroundColor }} />{d.label}
              </span>
            ))}
          </span>
        )}
  </>;

  const rangeText = { fontSize: 11, color: "var(--t-text-3)", fontVariantNumeric: "tabular-nums" };
  const UNIT_NOTE = { week: "weekly", month: "monthly", year: "yearly" };
  const totalsNote = (win) => win.unit === "day" ? "" : ` (${UNIT_NOTE[win.unit]} totals)`;

  // All shows the whole span without arrows, and a widened window notes its totals
  // Phones put the key between the range buttons and the dates, so the dates sit right above the chart
  const rangeControls = (win, extra) => IS_MOBILE ? (
    <>
      {rangeRow(win, null, "pills")}
      {(chartKey || extra) && <div className="m-chart-key">{chartKey}{extra}</div>}
      {rangeRow(win, null, "dates")}
    </>
  ) : rangeRow(win, extra);
  const rangeRow = (win, extra, part) => (
    <div className={IS_MOBILE ? "st-range-row" : undefined} style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
      {part !== "dates" && <div className="st-pills">
        {RANGES.map(({ label, days }) => (
          <button
            key={label}
            className={`st-pill${range === days ? " active" : ""}`}
            onClick={() => { setRange(days); setOffset(0); }}>
            {label}
          </button>
        ))}
      </div>}
      {part === "pills" ? null : range === null ? (
        win.minDate && (
          <span style={{ ...rangeText, marginLeft: 10 }}>
            {fmtRange(win.minDate, win.maxDate)}{totalsNote(win)}
          </span>
        )
      ) : (
        <span style={{ marginLeft: 10, display: "flex", alignItems: "center", gap: 6 }}>
          <button className="st-btn-sm t-arrow" disabled={!win.canGoOlder} style={!win.canGoOlder ? { opacity: 0.45 } : {}}
            onClick={() => setOffset(o => o + 1)}>‹</button>
          <span style={rangeText}>
            {fmtRange(win.start, win.end)}{totalsNote(win)}
          </span>
          <button className="st-btn-sm t-arrow" disabled={!canGoNewer} style={!canGoNewer ? { opacity: 0.45 } : {}}
            onClick={() => setOffset(o => o - 1)}>›</button>
        </span>
      )}
      {extra && <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center" }}>{extra}</span>}
    </div>
  );

  const catTimeOpts = (() => {
    const o = barOpts(filtering, "Hours", dateTicks(catWin.unit, today), "cat", catWin.unit, today);
    o.plugins = { ...o.plugins, slotDividers: { display: true } };
    minutesTip(o);
    return o;
  })();

  const byCatOpts = (() => {
    const o = barOpts(filtering, "Hours", CAT_TICKS, "cat");
    minutesTip(o);
    return o;
  })();

  const cardOpts = (() => {
    const o = countOpts(barOpts(true, "Cards", dateTicks(overWin.unit, today), "over", overWin.unit, today));
    o.plugins = { ...o.plugins, avgLine: { display: showCardAvg, suffix: " cards" } };
    return o;
  })();

  // Hours are fractional, drop the whole-number tick step
  const timeOpts = (() => {
    const o = barOpts(true, "Hours", dateTicks(timeWin.unit, today), false, timeWin.unit, today);
    o.plugins = { ...o.plugins, avgLine: { display: showTimeAvg, suffix: "h" } };
    minutesTip(o);
    return o;
  })();

  return (
    <div className="st-chart-panel">
      <div className="st-chart-header">
        <div className="st-pills">
          {tabs.map(t => (
            <button key={t.key} className={`st-pill${tab === t.key ? " active" : ""}`} onClick={() => setTab(t.key)}>
              {IS_MOBILE ? t.label.replace("By ", "") : t.label}
            </button>
          ))}
        </div>
        {!IS_MOBILE && chartKey}
      </div>

      {tab === "bytime" && (
        groupStats.length === 0 && todoStats.length === 0
          ? <div className="empty-bubble">No study time recorded yet.</div>
          : <div>
              {rangeControls(timeWin, timeAvgBox)}
              {timeData.labels.length === 0
                ? <div className="empty-bubble">No time recorded in this period.</div>
                : <>
                    <div style={{ height: 200 }}>
                      <Bar data={timeData} options={timeOpts} plugins={[avgLine]} />
                    </div>
                    <ChartTotals datasets={timeData.datasets} of="minutes" fmt={fmtTime} fmtSum={fmtTime} />
                  </>
              }
              {heatFrom && <ToastHeatmap decks={groupStats} todos={todoStats} from={heatFrom} to={heatTo} />}
            </div>
      )}

      {tab === "bycards" && (
        groupStats.length === 0
          ? <div className="empty-bubble">No deck study data yet.</div>
          : <div>
              {rangeControls(overWin, cardAvgBox)}
              {barData.labels.length === 0
                ? <div className="empty-bubble">No study recorded in this period.</div>
                : <>
                    <div style={{ height: 200 }}>
                      <Bar data={barData} options={cardOpts} plugins={[avgLine]} />
                    </div>
                    <ChartTotals datasets={barData.datasets} of="data" fmt={n => n.toLocaleString()} fmtSum={n => countOf(n, "card")} />
                    {hasRetention && (
                      <div style={{ marginTop: 14 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                          <span style={{ fontSize: 11, color: AMBER }}>Retention %</span>
                          <div className="st-pills" style={{ marginLeft: "auto" }}>
                            {RET_MODES.map(m => (
                              <button key={m.key} className={`st-pill${retMode === m.key ? " active" : ""}`}
                                onClick={() => setRetMode(m.key)}>
                                {m.label}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div style={{ height: 150 }}>
                          <Line data={lineData} options={lineOpts(overWin.unit, today)} plugins={[stretchRetention]} />
                        </div>
                      </div>
                    )}
                  </>
              }
            </div>
      )}

      {tab === "bydeck" && (
        deckTotal === 0
          ? <div className="empty-bubble">No deck study data yet.</div>
          : <div ref={setDeckWrap}>
              {IS_MOBILE && <div className="m-chart-key">{chartKey}</div>}
              {deckPages > 1 && (
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 10 }}>
                  <button className="st-btn-sm t-arrow" disabled={deckPageAt <= 0} style={deckPageAt <= 0 ? { opacity: 0.45 } : {}}
                    onClick={() => setDeckPage(deckPageAt - 1)}>‹</button>
                  <span style={rangeText}>{byDeckData.labels.length} out of {deckTotal}</span>
                  <button className="st-btn-sm t-arrow" disabled={deckPageAt >= deckPages - 1} style={deckPageAt >= deckPages - 1 ? { opacity: 0.45 } : {}}
                    onClick={() => setDeckPage(deckPageAt + 1)}>›</button>
                </div>
              )}
              <div style={{ height: 220 }}>
                <Bar data={byDeckData} options={countOpts(barOpts(false, "Cards", DECK_TICKS))} />
              </div>
            </div>
      )}

      {tab === "bycat" && (
        todoStats.length === 0 && groupStats.length === 0
          ? <div className="empty-bubble">No todo data yet.</div>
          : <div>
              {rangeControls(catWin, catControls)}
              {catTimeData.labels.length === 0
                ? <div className="empty-bubble">No time recorded in this period.</div>
                : <>
                    <div style={{ height: 200 }}>
                      <Bar data={catTimeData} options={catTimeOpts} />
                    </div>
                    <div style={{ marginTop: 14, height: 180 }}>
                      <Bar data={byCatData} options={byCatOpts} />
                    </div>
                  </>
              }
            </div>
      )}

    </div>
  );
}

// Deck Sessions tab

// How many sessions one page of a deck's table shows
const PAGE_SESSIONS = 10;

function DeckSessionsTab({ groupStats, planDecks, onDeleted, setToast, countSlot }) {
  const [expanded, setExpanded]       = useState({});
  // How many pages back from the newest session each deck card is, 0 being the newest
  const [pageBack, setPageBack] = useState({});
  // The one session row a click has selected, so the card's foot acts on it alone
  const [selectedRowId, setSelectedRowId] = useState(null);

  // origin_group_id is a plain rowid SQLite reissues, so it identifies a deck only while
  // that deck is alive, and rows whose deck is gone are bucketed apart by name
  const deckId = r => (r.group_id !== null
    ? `live:${r.origin_group_id}`
    : `dead:${r.origin_group_id ?? "x"}:${r.group_name}`);

  const deadState = rows => (rows.length > 0 && rows[0].group_id === null ? "deleted" : null);

  const byDeck = {};
  groupStats.forEach(r => {
    const k = deckId(r);
    if (!byDeck[k]) byDeck[k] = [];
    byDeck[k].push(r);
  });

  // Decks in the plan that haven't been studied have no rows to derive a card from, so
  // seed them here and they drop off if they leave the plan unstudied
  planDecks.forEach(d => {
    const k = `live:${d.id}`;
    if (!byDeck[k]) byDeck[k] = [];
  });

  const deckName = key => (byDeck[key][0]?.group_name
    ?? planDecks.find(d => `live:${d.id}` === key)?.name
    ?? "");

  const deckKeys = Object.keys(byDeck)
    .sort((a, b) => deckName(a).localeCompare(deckName(b), undefined, { sensitivity: "base" }));

  // Decks still in play lead, then the deleted ones, each group
  // alphabetical, and the filter row and the tables below share the order
  const orderedKeys = [...deckKeys]
    .sort((a, b) => (deadState(byDeck[a]) ? 1 : 0) - (deadState(byDeck[b]) ? 1 : 0));


  const toggle = key => setExpanded(e => ({ ...e, [key]: !e[key] }));

  const deleteRow = (id) => once(async () => {
    try {
      await loggedInvoke("delete_group_stat", { id });
      setToast("Session deleted.");
      onDeleted();
    } catch (e) { logError("catch", e); setToast("Couldn't delete that session.", "error"); }
  });

  // This page decides which rows make up a deck's card, so it hands over their ids rather
  // than a description the backend would have to group by all over again
  const deleteStats = (rows) => once(async () => {
    try {
      await loggedInvoke("delete_group_stats", { ids: rows.map(r => r.id) });
      setToast("Deck stats deleted.");
      onDeleted();
    } catch (e) { logError("catch", e); setToast("Couldn't delete those deck stats.", "error"); }
  });

  if (deckKeys.length === 0) {
    return <div className="empty-bubble" style={{ marginTop: 16 }}>No decks in this plan yet.</div>;
  }

  return (
    <div className="st-decks-sessions">
      {countSlot && createPortal(
        <span className="st-count-box" title="Deck sessions in this plan, with their total study time">
          <span className="st-count-part st-count-part--sessions">{groupStats.length} <span className="st-count-label">{groupStats.length === 1 ? "session" : "sessions"}</span></span>
          <span className="st-count-part st-count-part--time">{fmtTime(groupStats.reduce((s, r) => s + r.time_spent_minutes, 0))}</span>
        </span>, countSlot)}

      {orderedKeys.map(cardId => {
        const deckRows = byDeck[cardId];
        const name = deckName(cardId);
        const isOpen = !!expanded[cardId];

        // Rows arrive newest first, so every page is full except the oldest
        const maxBack = Math.max(0, Math.ceil(deckRows.length / PAGE_SESSIONS) - 1);
        const back    = Math.min(Math.max(pageBack[cardId] ?? 0, 0), maxBack);
        const rows    = deckRows.slice(back * PAGE_SESSIONS, (back + 1) * PAGE_SESSIONS);
        const newest  = rows[0]?.date;
        const oldest  = rows[rows.length - 1]?.date;
        // Only a row on the current page counts as selected, so paging away drops the
        // selection and the foot falls back to acting on the whole deck
        const selectedRow = rows.find(r => r.id === selectedRowId);
        const totalTime = deckRows.reduce((s, r) => s + r.time_spent_minutes, 0);
        const totalN    = deckRows.reduce((s, r) => s + r.num_new, 0);
        const totalP    = deckRows.reduce((s, r) => s + r.num_promote, 0);
        const totalD    = deckRows.reduce((s, r) => s + r.num_demote, 0);
        const avgRet    = (totalP + totalD) > 0 ? totalP / (totalP + totalD) : null;

        const isGone = deadState(deckRows) === "deleted";
        const step = n => setPageBack(v => ({ ...v, [cardId]: back + n }));

        return (
          <div key={cardId} className="st-deck-card">
            <div className="st-deck-header" onClick={() => toggle(cardId)} style={{ cursor: "pointer" }}>
              <div className="st-deck-line">
                <span style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 6 }}>
                  {isGone && <DeckStateBadge state="deleted" />}
                  <span className="st-deck-name" title={IS_MOBILE ? undefined : name}>{cutText(name)}</span>
                </span>
                <span className="t-caret"><Caret open={isOpen} /></span>
              </div>
              {!isOpen && (
              <div className="st-deck-meta">
                <span className="st-meta-pill st-meta-pill--new">{totalN.toLocaleString()} new</span>
                <span className="st-meta-pill st-meta-pill--promote">+{totalP.toLocaleString()}</span>
                <span className="st-meta-pill st-meta-pill--demote">−{totalD.toLocaleString()}</span>
                {avgRet !== null ? <span className={`st-meta-pill ${retentionPillClass(avgRet)}`}>{Math.round(avgRet * 100)}% ret.</span> : <span className="st-meta-pill st-meta-pill--ret-none">No ret.</span>}
                {!IS_MOBILE && <span className="st-deck-meta-right">
                  <span className="st-meta-pill st-meta-pill--count">{deckRows.length.toLocaleString()} session{deckRows.length !== 1 ? "s" : ""}</span>
                  <span className="st-meta-pill st-meta-pill--time">{fmtTime(totalTime)}</span>
                </span>}
                {IS_MOBILE && <CardFoot facts={[[deckRows.length, deckRows.length !== 1 ? "sessions" : "session", "blue"]]} time={fmtTime(totalTime)} idle={!(totalTime > 0)} />}
              </div>
              )}
            </div>

            {isOpen && (
              <table className="st-table">
                <colgroup>
                  <col /><col /><col /><col /><col /><col /><col />
                </colgroup>
                <thead>
                  <tr>
                    <th style={{ color: "var(--t-new)" }}>New</th>
                    <th style={{ color: "var(--t-green)" }}>{IS_MOBILE ? "+" : "Promoted"}</th>
                    <th style={{ color: "var(--t-red)" }}>{IS_MOBILE ? "−" : "Demoted"}</th>
                    <th>Retention</th>
                    <th></th>
                    <th>Date</th>
                    <th>Time</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && (
                    <tr><td colSpan={7} style={{ textAlign: "center", color: "var(--t-text-3)", padding: "10px 0" }}>
                      No sessions yet.
                    </td></tr>
                  )}
                  {rows.map((r, i) => (
                    <tr key={r.id}
                      className={`${i % 2 === 1 ? "st-row-alt" : ""}${selectedRowId === r.id ? " st-row-selected" : ""}`}
                      onClick={() => setSelectedRowId(id => (id === r.id ? null : r.id))}
                      style={{ cursor: "pointer" }}>
                      <td><span className="st-badge" style={{ background: "var(--t-new)", color: "var(--t-accent-fg)" }}>{r.num_new.toLocaleString()}</span></td>
                      <td><span className="st-badge" style={{ background: "var(--t-green)", color: "var(--t-accent-fg)" }}>{r.num_promote.toLocaleString()}</span></td>
                      <td><span className="st-badge" style={{ background: "var(--t-red)", color: "var(--t-accent-fg)" }}>{r.num_demote.toLocaleString()}</span></td>
                      <td>
                        {(r.num_promote + r.num_demote) === 0 ? (
                          <div className="st-ret-bar-wrap">
                            <div className="st-ret-bar-track">
                              <span className="st-ret-pct">-</span>
                            </div>
                          </div>
                        ) : (
                          <div className="st-ret-bar-wrap">
                            <div className="st-ret-bar-track">
                              <div className="st-ret-bar-fill" style={{
                                width: `${Math.round(r.retention_rate * 100)}%`,
                                background: retentionColor(r.retention_rate),
                              }} />
                              <span className="st-ret-pct">
                                {Math.round(r.retention_rate * 100)}%
                              </span>
                            </div>
                          </div>
                        )}
                      </td>
                      <td></td>
                      <td className="st-date-cell">{fmtDate(r.date)}</td>
                      <td style={{ fontSize: 12, color: "var(--t-text-3)" }}>{fmtTime(r.time_spent_minutes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {/* Every studied deck gets the bar even with a single page, so the deck's own
                actions always have a home at the foot of the card */}
            {isOpen && deckRows.length > 0 && (
              <div className="st-window-nav">
                <span className="st-window-pager">
                  <button className="st-btn-sm t-arrow" disabled={back >= maxBack}
                    onClick={() => step(1)} title="Earlier sessions">‹</button>
                  <span className="st-window-label">{oldest === newest ? fmtDate(newest) : fmtRange(oldest, newest)}</span>
                  <button className="st-btn-sm t-arrow" disabled={back <= 0}
                    onClick={() => step(-1)} title="Later sessions">›</button>
                </span>
                <span className="st-window-actions">
                  {selectedRow ? (
                    <ConfirmDelete label="Delete" name={deckRows[0].group_name} ask={<>The session of <b>{fmtDate(selectedRow.date)}</b> will be deleted from your stats. Delete?</>} onConfirm={() => deleteRow(selectedRow.id)} />
                  ) : (
                    <ConfirmDelete label="Delete All" name={deckRows[0].group_name} ask={<>{deckRows.length === 1 ? "Its only session" : <>All <Count n={deckRows.length} one="session" /> of this deck</>} will be deleted from your stats. Delete?</>} onConfirm={() => deleteStats(deckRows)} />
                  )}
                </span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// Todos tab

function fmtDayLabel(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-US", {
    weekday: "long", month: "long", day: "numeric", year: "numeric",
  });
}

const WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const SEARCH_SCOPES = [
  { key: "all",       label: "All" },
  { key: "description", label: "Description" },
  { key: "details",   label: "Details" },
];

// A live item is its id. A deleted one keeps that id as origin_id, and only entries older than
// that column fall back to the name
const liveId = (x) => x.resource_id ?? x.group_id ?? null;
const deadKey = (x) => (x.origin_id != null ? `id:${x.origin_id}` : `name:${x.name}`);
const linkKey = (x) => (liveId(x) != null ? `live:${liveId(x)}` : `dead:${deadKey(x)}`);

function tagValue(kind, live, key) { return `${kind}:${live ? "live" : "dead"}:${key}`; }

function matchTag(r, value) {
  const [kind, life, ...rest] = value.split(":");
  const key = rest.join(":");
  if (kind === "resource") {
    return r.resources.some(res => life === "live"
      ? String(res.resource_id) === key
      : res.resource_id == null && deadKey(res) === key);
  }
  return r.groups.some(g =>
    g.group_type === kind &&
    (life === "live" ? String(g.group_id) === key : g.group_id == null && deadKey(g) === key));
}

function buildTagSections(todoStats, allGroups, planResources) {
  const byName = (a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
  const liveGroups = (type) => allGroups.filter(g => g.group_type === type)
    .map(g => ({ value: tagValue(type, true, String(g.id)), label: g.name, dead: false }))
    .sort(byName);
  const deadGroups = (type) => {
    const seen = new Map();
    todoStats.forEach(r => r.groups.forEach(g => {
      if (g.group_type === type && g.group_id == null && !seen.has(deadKey(g))) {
        seen.set(deadKey(g), { value: tagValue(type, false, deadKey(g)), label: g.name, dead: true });
      }
    }));
    return [...seen.values()].sort(byName);
  };
  const liveResources = planResources
    .map(pr => ({ value: tagValue("resource", true, String(pr.id)), label: pr.name, dead: false }))
    .sort(byName);
  const deadResources = (() => {
    const seen = new Map();
    todoStats.forEach(r => r.resources.forEach(res => {
      if (res.resource_id == null && !seen.has(deadKey(res))) {
        seen.set(deadKey(res), { value: tagValue("resource", false, deadKey(res)), label: res.name, dead: true });
      }
    }));
    return [...seen.values()].sort(byName);
  })();
  return [
    { kind: "resource", title: "Resources", items: [...liveResources, ...deadResources] },
    { kind: "deck",     title: "Decks",     items: [...liveGroups("deck"), ...deadGroups("deck")] },
    { kind: "notebook", title: "Notebooks", items: [...liveGroups("notebook"), ...deadGroups("notebook")] },
  ].filter(s => s.items.length > 0);
}


function DeckCategoriesDropdown({ label, decks, cats, maskOf, onToggle }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open || IS_MOBILE) return;
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);
  return (
    <div className="st-dd st-dd--multi" ref={ref}>
      <button className="st-dd-btn active" onClick={() => setOpen(o => !o)}>
        <span className="st-dd-label">{label}</span>
        <span className="st-dd-caret"><Caret open={open} menu /></span>
      </button>
      {open && asSheet(
        <div className="st-dd-pop st-dd-pop--right"><div className="st-dd-menu st-dd-menu--decks">
          {decks.map(d => {
            const mask = maskOf(d.value);
            return (
              <div key={d.value} className={`st-dd-deckrow${d.dead ? " dead" : ""}`}>
                <span className="st-dd-check-name" title={d.label}>{d.label}</span>
                <span className="st-dd-dots">
                  {cats.map(c => {
                    const on = (mask & c.bit) !== 0;
                    return (
                      <button key={c.bit} type="button" title={c.label} className={`st-dd-dot${on ? " on" : ""}`}
                        style={on ? { background: c.color } : undefined}
                        onClick={() => onToggle(d.value, c.bit)}><svg width="100%" height="100%"><DiscLetter label={c.label} fill="currentColor" /></svg></button>
                    );
                  })}
                </span>
              </div>
            );
          })}
        </div></div>,
        () => setOpen(false), "Deck categories"
      )}
    </div>
  );
}

const emptyMassForm = () => ({
  text: "", date: "", timeSpent: "", numValue: "", variantId: null,
  addCategoryMap: {}, removeCategoryMap: {},
  addGroupIds: [], addResourceIds: [],
  removeGroupKeys: new Set(), removeResourceKeys: new Set(),
});

function TodosTab({ todoStats, today, onDeleted, setToast, allGroups, planResources, allUnits, onOpenDeck, planId, cats, countSlot, chartFilter, onChartFilter, onVisibleIds }) {
  const catColors = categoryColorMap(cats);
  const [catFilter, setCatFilter] = useState(() => new Set(["all"]));
  const [expanded,  setExpanded]  = useState({});
  const [dateFrom,  setDateFrom]  = useState("");
  const [dateTo,    setDateTo]    = useState("");
  const [editingId, setEditingId] = useState(null);
  const [editForm,  setEditForm]  = useState(null);
  const [search,    setSearch]    = useState("");
  const [scopes,    setScopes]    = useState(() => new Set(["all"]));
  const [preset,    setPreset]    = useState("All");
  // The newest days draw first so the page opens at once, and the rest follow
  const [allDays, setAllDays] = useState(false);
  useEffect(() => { startTransition(() => setAllDays(true)); }, []);
  const [unitFilter, setUnitFilter] = useState("all");
  const [minutes,   setMinutes]   = useState("");
  const [minutesOp, setMinutesOp] = useState(">=");
  const [tagFilter, setTagFilter] = useState(null);
  const [dayFilter, setDayFilter] = useState(() => new Set(["all"]));
  const [massMode,  setMassMode]  = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [massForm,  setMassForm]  = useState(emptyMassForm);
  const [confirmApply, setConfirmApply] = useState(false);
  const [excludeMode, setExcludeMode] = useState(false);
  // Find by name, an edit-only bar that steps through the visible todos one match at a time
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCurrentId, setFindCurrentId] = useState(null);
  const [findPos, setFindPos] = useState(null);
  const [findScopes, setFindScopes] = useState(() => new Set(["description"]));
  // At least one field stays searched
  const toggleFindScope = (key) => setFindScopes(prev => {
    const next = new Set(prev);
    if (next.has(key)) { if (next.size > 1) next.delete(key); } else next.add(key);
    return next;
  });
  const findInputRef = useRef(null);
  const findIndexRef = useRef(0);
  const prevFindQRef = useRef("");
  const findPopRef = useRef(null);
  const findDragRef = useRef(null);
  const closeFind = () => { setFindOpen(false); setFindQuery(""); setFindCurrentId(null); };
  useMobileBack(massMode, () => { setMassMode(false); setSelectedIds(new Set()); setMassForm(emptyMassForm()); closeFind(); });
  useMobileBack(findOpen, closeFind);
  useMobileBack(editingId !== null, () => { setEditingId(null); setEditForm(null); });

  const unitOptions = unitOptionsFrom(todoStats, allUnits);

  // All stands alone, picking it clears the rest and picking anything else clears it
  const toggleIn = (setter) => (key) => setter(prev => {
    if (key === "all") return new Set(["all"]);
    const next = new Set(prev);
    next.delete("all");
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next.size === 0 ? new Set(["all"]) : next;
  });
  const toggleScope = toggleIn(setScopes);
  const toggleCat   = toggleIn(setCatFilter);
  // A deleted category leaves the filter, or its hidden pill would empty the list
  useEffect(() => {
    setCatFilter(prev => {
      if (prev.has("all")) return prev;
      const next = new Set([...prev].filter(bit => cats.some(c => c.bit === bit)));
      return next.size === prev.size ? prev : next.size === 0 ? new Set(["all"]) : next;
    });
  }, [cats]);
  const toggleDay   = toggleIn(setDayFilter);
  // Custom category bits mean something else in every plan, so they never carry over
  useEffect(() => {
    setCatFilter(prev => {
      const next = new Set([...prev].filter(bit => bit === "all" || bit & BUILTIN_CATEGORY_MASK));
      return next.size === prev.size ? prev : next.size === 0 ? new Set(["all"]) : next;
    });
  }, [planId]);
  // Neither does a unit, deck, notebook or resource this plan's entries don't have
  useEffect(() => {
    setUnitFilter(prev => prev === "all" || pickedUnit(unitOptionsFrom(todoStats), prev) ? prev : "all");
    setTagFilter(prev => !prev || buildTagSections(todoStats, allGroups, planResources).some(s => s.items.some(it => it.value === prev)) ? prev : null);
  }, [todoStats, allGroups, planResources]);
  // Nor a ticked entry, so Apply and Delete never reach a plan that isn't on screen
  useEffect(() => { setSelectedIds(new Set()); setConfirmApply(false); }, [planId]);
  useEffect(() => {
    setSelectedIds(prev => {
      const next = new Set(todoStats.map(r => r.id).filter(id => prev.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [todoStats]);

  const applyPreset = (label, days) => {
    setPreset(label);
    if (days === null) { setDateFrom(""); setDateTo(""); return; }
    if (!today) return;
    setDateFrom(addDays(today, -(days - 1)));
    setDateTo(today);
  };

  // A hand-picked date no longer matches whatever preset was highlighted
  const editDate = (setter) => (e) => { setter(e.target.value); setPreset(null); };

  let matched = todoStats;
  if (dateFrom) matched = matched.filter(r => r.date >= dateFrom);
  if (dateTo)   matched = matched.filter(r => r.date <= dateTo);
  // Filtered by bit, so a renamed category keeps its rows
  if (!catFilter.has("all")) matched = matched.filter(r => [...catFilter].some(bit => (r.category_mask ?? 0) & bit));
  if (!dayFilter.has("all")) matched = matched.filter(r => dayFilter.has(WEEKDAY_LABELS[new Date(r.date + "T00:00:00").getDay()]));
  if (unitFilter !== "all") matched = matched.filter(r => unitFilter === `unit:${r.unit_group_id}` || unitFilter === `name:${r.variant_id}`);
  if (tagFilter) matched = matched.filter(r => matchTag(r, tagFilter));

  const minutesNum = minutes === "" ? null : parseInt(minutes, 10);
  if (minutesNum !== null && !Number.isNaN(minutesNum)) {
    matched = matched.filter(r => minutesOp === ">=" ? r.time_spent_minutes >= minutesNum : r.time_spent_minutes <= minutesNum);
  }

  const query = search.trim().toLowerCase();
  if (query) {
    const has = s => (s || "").toLowerCase().includes(query);
    const inScope = key => scopes.has("all") || scopes.has(key);
    matched = matched.filter(r =>
      (inScope("description") && has(r.text)) ||
      (inScope("details") && has(r.details))
    );
  }

  const matchedIds = new Set(matched.map(r => r.id));
  const [filtersShown, setFiltersShown] = useState(false);
  const filtersActive = excludeMode || !!dateFrom || !!dateTo || preset !== "All" || !catFilter.has("all")
    || !dayFilter.has("all") || unitFilter !== "all" || tagFilter !== null || minutes !== ""
    || minutesOp !== ">=" || search !== "" || !scopes.has("all");
  const clearFilters = () => {
    setExcludeMode(false); setDateFrom(""); setDateTo(""); setPreset("All");
    setCatFilter(new Set(["all"])); setDayFilter(new Set(["all"])); setUnitFilter("all");
    setTagFilter(null); setMinutes(""); setMinutesOp(">="); setSearch(""); setScopes(new Set(["all"]));
  };
  const visible = excludeMode ? todoStats.filter(r => !matchedIds.has(r.id)) : matched;
  const visibleKey = visible.map(r => r.id).join(",");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- onVisibleIds is a state setter
  useEffect(() => { onVisibleIds(visibleKey); }, [visibleKey]);

  // Find matches are the visible todos whose searched fields hold the query, in list order
  const findQ = findOpen ? findQuery.trim().toLowerCase() : "";
  const findMatches = findQ ? visible.filter(r =>
    (findScopes.has("description") && r.text.toLowerCase().includes(findQ))
    || (findScopes.has("details") && (r.details || "").toLowerCase().includes(findQ))) : [];
  const findIndex = findMatches.findIndex(r => r.id === findCurrentId);
  const findSig = findMatches.map(r => r.id).join(",");

  // Keep the current match valid as the query changes or a matched todo is deleted: a new
  // query starts at the top, a deletion takes the next todo that slid into the slot
  useEffect(() => {
    if (!findOpen) return;
    if (!findQ || findMatches.length === 0) { prevFindQRef.current = findQ; setFindCurrentId(null); return; }
    if (prevFindQRef.current !== findQ) {
      prevFindQRef.current = findQ;
      findIndexRef.current = 0;
      setFindCurrentId(findMatches[0].id);
      return;
    }
    if (!findMatches.some(r => r.id === findCurrentId)) {
      const idx = Math.min(findIndexRef.current, findMatches.length - 1);
      findIndexRef.current = idx;
      setFindCurrentId(findMatches[idx].id);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- findSig stands in for findMatches and the current id is only compared
  }, [findSig, findOpen, findQ]);

  useEffect(() => { if (findOpen) requestAnimationFrame(() => findInputRef.current?.focus()); }, [findOpen]);

  // Bring the active match into view as the bar steps through
  useEffect(() => {
    if (findCurrentId == null) return;
    document.getElementById(`st-todo-${findCurrentId}`)?.scrollIntoView({ block: "nearest" });
  }, [findCurrentId]);

  const findGo = (dir) => {
    const total = findMatches.length;
    if (!total) return;
    const nextI = findIndex === -1 ? 0 : (findIndex + dir + total) % total;
    findIndexRef.current = nextI;
    setFindCurrentId(findMatches[nextI].id);
  };

  // Drag the bar anywhere and leave it there: null keeps the default top-right corner,
  // a set position pins it by its own top left in viewport pixels
  const onFindDragMove = useCallback((e) => {
    const d = findDragRef.current;
    if (!d) return;
    const x = Math.min(Math.max(e.clientX - d.dx, 0), Math.max(window.innerWidth - d.w, 0));
    const y = Math.min(Math.max(e.clientY - d.dy, 0), Math.max(window.innerHeight - d.h, 0));
    setFindPos({ x, y });
  }, []);
  const onFindDragEnd = useCallback(() => {
    findDragRef.current = null;
    window.removeEventListener("mousemove", onFindDragMove);
    window.removeEventListener("mouseup", onFindDragEnd);
  }, [onFindDragMove]);
  const onFindDragStart = useCallback((e) => {
    if (e.button !== 0 || !findPopRef.current) return;
    const rect = findPopRef.current.getBoundingClientRect();
    findDragRef.current = { dx: e.clientX - rect.left, dy: e.clientY - rect.top, w: rect.width, h: rect.height };
    window.addEventListener("mousemove", onFindDragMove);
    window.addEventListener("mouseup", onFindDragEnd);
    e.preventDefault();
  }, [onFindDragMove, onFindDragEnd]);

  // The magnifier and its bar, shared by the edit and filter rows since one shows at a time
  const findControl = (style) => (
    <div className="st-find" style={style}>
      <button className={`st-find-open${findOpen ? " active" : ""}`} title="Search descriptions and details"
        onClick={() => (findOpen ? closeFind() : setFindOpen(true))}>
        <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
          <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
            <circle cx="7" cy="7" r="4.2" /><line x1="10.3" y1="10.3" x2="14" y2="14" />
          </g>
        </svg>
        Search
      </button>
      {findOpen && (
        <div className="st-find-pop" ref={findPopRef}
          style={findPos ? { top: findPos.y, left: findPos.x, right: "auto" } : undefined}>
          <span className="st-find-grip" onMouseDown={onFindDragStart} title="Drag to move" aria-hidden="true">
            <svg width="10" height="16" viewBox="0 0 10 16">
              <g fill="currentColor">
                <circle cx="3" cy="4" r="1.2" /><circle cx="7" cy="4" r="1.2" />
                <circle cx="3" cy="8" r="1.2" /><circle cx="7" cy="8" r="1.2" />
                <circle cx="3" cy="12" r="1.2" /><circle cx="7" cy="12" r="1.2" />
              </g>
            </svg>
          </span>
          <input type={IS_MOBILE ? "search" : undefined} ref={findInputRef} className="st-find-input" placeholder="Search..." value={findQuery}
            onChange={e => setFindQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter") { e.preventDefault(); findGo(e.shiftKey ? -1 : 1); }
              else if (e.key === "Escape") { e.preventDefault(); closeFind(); }
            }} />
          <div className="st-pills st-find-scopes">
            {SEARCH_SCOPES.filter(sc => sc.key !== "all").map(sc => (
              <button key={sc.key} className={`st-pill${findScopes.has(sc.key) ? " active" : ""}`} onClick={() => toggleFindScope(sc.key)}>
                {sc.label}
              </button>
            ))}
          </div>
          <span className="st-find-count">
            {findQuery ? `${findMatches.length ? (findIndex < 0 ? 1 : findIndex + 1) : 0} / ${findMatches.length}` : ""}
          </span>
          <button className="unit-picker-arrow st-find-arrow" onClick={() => findGo(-1)} disabled={!findMatches.length} title={IS_MOBILE ? "Previous" : "Previous (Shift+Enter)"}>‹</button>
          <button className="unit-picker-arrow st-find-arrow" onClick={() => findGo(1)} disabled={!findMatches.length} title={IS_MOBILE ? "Next" : "Next (Enter)"}>›</button>
          <button className="st-find-close" onClick={closeFind} title={IS_MOBILE ? "Close" : "Close (Esc)"} aria-label="Close">×</button>
        </div>
      )}
    </div>
  );

  const toggle = id => setExpanded(e => ({ ...e, [id]: !e[id] }));

  const deleteRow = (id) => once(async () => {
    try {
      await loggedInvoke("delete_todo_stat", { id });
      setToast("Entry deleted.");
      onDeleted();
    } catch (e) { logError("catch", e); setToast("Couldn't delete that entry.", "error"); }
  });

  const startEdit = (r) => {
    setEditingId(r.id);
    setEditForm({
      text: r.text,
      date: r.date,
      categoryMap: maskToCategories(r.category_mask),
      details: r.details || "",
      timeSpent: r.time_spent_minutes,
      numValue: r.num_fraction ?? r.num_value ?? "",
      variantId: r.variant_id ?? null,
      // Kept lines are tracked by row id, never by name, since the snapshot keeps whatever
      // a deck or resource was called when it was logged and names repeat and drift
      groups: r.groups.map(x => x.row_id),
      resources: r.resources.map(x => x.row_id),
      addGroupIds: [],
      addResourceIds: [],
      // Tagged page per notebook, keyed by group id since a notebook links a stat only once
      pageByGroup: Object.fromEntries(
        r.groups.filter(g => g.group_type === "notebook" && g.group_id != null)
          .map(g => [g.group_id, g.page_id ?? null])
      ),
    });
  };

  const cancelEdit = () => { setEditingId(null); setEditForm(null); };
  const editKey = (r) => (e) => { if (e.key === "Enter") saveEdit(r); if (e.key === "Escape") cancelEdit(); };

  const saveEdit = (r) => once(async () => {
    const trimmed = cleanName(editForm.text);
    if (!trimmed) { setToast("Enter a description for the todo.", "warn"); return; }
    const category = computeCategory(editForm.categoryMap);
    if (category === 0) { setToast("Select at least one category.", "warn"); return; }
    const timeSpent = Math.max(0, Math.round(parseFloat(editForm.timeSpent) || 0));
    if (timeSpent <= 0) { setToast("Log at least 1 minute.", "warn"); return; }
    const badDate = dateProblem(editForm.date, today);
    if (badDate) { setToast(badDate, "warn"); return; }
    const unit = resolveUnitPair(editForm.numValue, editForm.variantId);
    if (unit.error) { setToast(unit.error, "warn"); return; }
    const removeGroupRowIds    = r.groups.map(x => x.row_id).filter(id => !editForm.groups.includes(id));
    const removeResourceRowIds = r.resources.map(x => x.row_id).filter(id => !editForm.resources.includes(id));
    // A page on a newly added notebook rides in with the insert, one on a kept link is set
    // after the update since its row already exists
    const addGroupPages = [];
    const keptPageUpdates = [];
    Object.entries(editForm.pageByGroup).forEach(([gidStr, pid]) => {
      const gid = Number(gidStr);
      const kept = r.groups.find(g => g.group_id === gid && editForm.groups.includes(g.row_id));
      if (kept) {
        if ((pid ?? null) !== (kept.page_id ?? null)) keptPageUpdates.push([kept.row_id, pid ?? null]);
      } else if (editForm.addGroupIds.includes(gid) && pid != null) {
        addGroupPages.push([gid, pid]);
      }
    });
    try {
      await loggedInvoke("update_todo_stat", {
        id: r.id,
        date: editForm.date,
        text: trimmed,
        category,
        details: editForm.details.trim() || null,
        timeSpentMinutes: timeSpent,
        numValue: unit.numValue,
        numFraction: unit.numFraction,
        variantId: unit.variantId,
        removeGroupRowIds,
        removeResourceRowIds,
        addGroupIds: editForm.addGroupIds,
        addGroupPages,
        addResourceIds: editForm.addResourceIds,
      });
      for (const [rowId, pageId] of keptPageUpdates) {
        await loggedInvoke("set_todo_stat_group_page", { rowId, pageId });
      }
      setEditingId(null);
      setEditForm(null);
      setToast("Entry updated.");
      onDeleted();
    } catch (e) { logError("catch", e); setToast("Couldn't update that entry.", "error"); }
  });

  const enterMass = () => { setMassMode(true); setSelectedIds(new Set()); setMassForm(emptyMassForm()); setConfirmApply(false); cancelEdit(); };
  const exitMass  = () => { setMassMode(false); setSelectedIds(new Set()); setMassForm(emptyMassForm()); setConfirmApply(false); closeFind(); };
  const toggleSelect = id => setSelectedIds(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const applyMass = () => once(async () => {
    const ids = [...selectedIds];
    if (ids.length === 0) { setToast("Select at least one entry.", "warn"); return; }
    const setText = cleanName(massForm.text) || null;
    const setDate = massForm.date || null;
    const badDate = setDate && dateProblem(setDate, today);
    if (badDate) { setToast(badDate, "warn"); return; }
    let setTime = null;
    if (massForm.timeSpent !== "") {
      const t = Math.max(0, Math.round(parseFloat(massForm.timeSpent) || 0));
      if (t <= 0) { setToast("Log at least 1 minute.", "warn"); return; }
      setTime = t;
    }
    const unit = resolveUnitPair(massForm.numValue, massForm.variantId);
    if (unit.error) { setToast(unit.error, "warn"); return; }
    const addCategoryMask = computeCategory(massForm.addCategoryMap);
    const removeCategoryMask = computeCategory(massForm.removeCategoryMap);

    // Present links are gathered off the selected rows, live ones removed by id and deleted ones by row
    const selectedStats = todoStats.filter(r => selectedIds.has(r.id));

    // A todo must keep a category, so block the whole action rather than partly apply it
    if (removeCategoryMask !== 0 && selectedStats.some(r =>
      ((r.category_mask | addCategoryMask) & ~removeCategoryMask) === 0)) {
      setToast("Every entry needs to keep at least one category.", "error");
      return;
    }

    const picked = (links, keys) => links.filter(x => keys.has(linkKey(x)));
    const liveIds = (links) => [...new Set(links.map(liveId).filter(id => id != null))];
    const deadRows = (links) => links.filter(x => liveId(x) == null).map(x => x.row_id);
    const pickedGroups = picked(selectedStats.flatMap(r => r.groups), massForm.removeGroupKeys);
    const pickedResources = picked(selectedStats.flatMap(r => r.resources), massForm.removeResourceKeys);

    const nothing = !setText && !setDate && setTime === null && unit.numValue === null
      && addCategoryMask === 0 && removeCategoryMask === 0
      && massForm.addGroupIds.length === 0 && massForm.addResourceIds.length === 0
      && pickedGroups.length === 0 && pickedResources.length === 0;
    if (nothing) { setToast("Fill in a field to apply.", "warn"); return; }

    try {
      await loggedInvoke("bulk_update_todo_stats", {
        ids, setText, setDate, setTime,
        setNumValue: unit.numValue, setNumFraction: unit.numFraction, setVariantId: unit.variantId,
        addCategoryMask, removeCategoryMask,
        addGroupIds: massForm.addGroupIds, removeGroupIds: liveIds(pickedGroups), removeGroupRowIds: deadRows(pickedGroups),
        addResourceIds: massForm.addResourceIds, removeResourceIds: liveIds(pickedResources), removeResourceRowIds: deadRows(pickedResources),
      });
      setToast(`${ids.length} ${ids.length === 1 ? "entry" : "entries"} updated.`);
      if (setDate) setSelectedIds(new Set());
      onDeleted();
    } catch (e) { logError("catch", e); setToast("Couldn't update those entries.", "error"); }
  });

  const massDelete = () => once(async () => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    try {
      await loggedInvoke("bulk_delete_todo_stats", { ids });
      setToast(`${ids.length} ${ids.length === 1 ? "entry" : "entries"} deleted.`);
      onDeleted();
      setSelectedIds(new Set());
    } catch (e) { logError("catch", e); setToast("Couldn't delete those entries.", "error"); }
  });

  if (todoStats.length === 0) {
    return <div className="empty-bubble" style={{ marginTop: 16 }}>No todo history recorded yet.</div>;
  }

  // Consecutive same-date rows become one labeled day section, rows arrive date-sorted
  const days = [];
  visible.forEach(r => {
    if (days.length === 0 || days[days.length - 1].date !== r.date) days.push({ date: r.date, rows: [] });
    days[days.length - 1].rows.push(r);
  });


  // The tally also carries the matching todos' total time, and the picked unit's summed amount
  const visibleMinutes = visible.reduce((s, r) => s + r.time_spent_minutes, 0);
  const unitPick = pickedUnit(unitOptions, unitFilter);
  const unitSum = unitPick ? visible.reduce((s, r) => s + (r.num_value ?? 0), 0) : null;
  const visibleUnits = unitSum === null ? null : (Number.isInteger(unitSum) ? unitSum : Math.round(unitSum * 100) / 100);

  const countBar = (
    <span
      className="st-count-box"
      title="Matching todos out of all completed todos, with their total study time"
    >
      {!IS_MOBILE && excludeMode && (
        <span className="st-count-part st-count-part--excluded">{(todoStats.length - visible.length).toLocaleString()} excluded</span>
      )}
      <span className="st-count-part st-count-part--todos">
        {filtersActive ? `${visible.length.toLocaleString()} / ${todoStats.length.toLocaleString()}` : todoStats.length.toLocaleString()} <span className="st-count-label">{!filtersActive && todoStats.length === 1 ? "todo" : "todos"}{!IS_MOBILE && unitPick && !excludeMode ? "," : ""}</span>
        {!IS_MOBILE && unitPick && !excludeMode && (<>
          {visibleUnits.toLocaleString()}
          <span className="st-count-unit" title={unitLabel(unitPick.name, unitPick.plural, visibleUnits)}>
            <span className="st-count-unit-name">{unitLabel(unitPick.name, unitPick.plural, visibleUnits)}</span>
          </span>
        </>)}
      </span>
      <span className="st-count-part st-count-part--time">{fmtTime(visibleMinutes)}</span>
    </span>
  );

  // Decks lead notebooks, each alphabetical, the order used everywhere links are listed
  const byGroup = (a, b) => (a.group_type === "notebook" ? 1 : 0) - (b.group_type === "notebook" ? 1 : 0)
    || a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

  // The links to offer for removal, gathered off the selected rows and deduped, live and deleted alike
  const selectedStats = todoStats.filter(r => selectedIds.has(r.id));
  const removeGroupOptions = [];
  const removeResourceOptions = [];
  if (massMode) {
    const gSeen = new Set();
    selectedStats.forEach(r => r.groups.forEach(g => {
      const key = linkKey(g);
      if (gSeen.has(key)) return;
      gSeen.add(key);
      removeGroupOptions.push({ key, live: g.group_id != null, name: g.name, group_type: g.group_type });
    }));
    removeGroupOptions.sort(byGroup);
    const rSeen = new Set();
    selectedStats.forEach(r => r.resources.forEach(res => {
      const key = linkKey(res);
      if (rSeen.has(key)) return;
      rSeen.add(key);
      removeResourceOptions.push({ key, live: res.resource_id != null, name: res.name });
    }));
    removeResourceOptions.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }
  const toggleMassKey = (field) => (key) => setMassForm(f => {
    const next = new Set(f[field]);
    if (next.has(key)) next.delete(key); else next.add(key);
    return { ...f, [field]: next };
  });
  const toggleAddId = (field) => (id) => setMassForm(f => ({
    ...f, [field]: f[field].includes(id) ? f[field].filter(x => x !== id) : [...f[field], id],
  }));
  const massInput = { width: "100%", boxSizing: "border-box", padding: "5px 9px", border: "1px solid var(--t-border-2)", background: "var(--t-surface)", color: "var(--t-text)", fontSize: 13 };
  const n = selectedIds.size;

  return (
    <div className="st-todos-tab">
      {countSlot && createPortal(countBar, countSlot)}
      {massMode && (
        <div className="st-mass-panel">
          <div className="st-panel-top">
            {confirmApply && n > 0 && (
              <AskPopup title={countOf(n, "entry", "entries")} onYes={() => { setConfirmApply(false); applyMass(); }} onNo={() => setConfirmApply(false)}>
                The changes you picked go onto every selected entry. Apply?
              </AskPopup>
            )}
            <button className="primary apply" onClick={() => once(() => setConfirmApply(true))} disabled={n === 0}>Apply ({n})</button>
            {n > 0
              ? <ConfirmDelete label={`Delete (${n})`} name={countOf(n, "entry", "entries")} ask="The selected entries will be deleted from your stats. Delete?" onConfirm={massDelete} />
              : <button className="danger" disabled>Delete (0)</button>}
            <button onClick={() => setSelectedIds(new Set(visible.map(r => r.id)))}>Select All</button>
            <button onClick={() => setSelectedIds(new Set())} disabled={n === 0}>Clear</button>
            {findControl({ marginLeft: "auto" })}
            <button className="primary st-done-btn" onClick={exitMass}>Done</button>
          </div>
          <div className="st-mass-row">
            <div className="st-mass-field" style={{ flex: "1 1 200px" }}>
              <div className="st-mass-label">Description</div>
              <input maxLength={NAME_MAX} style={massInput} placeholder="e.g. Read extra grammar notes" value={massForm.text}
                onChange={e => setMassForm(f => ({ ...f, text: e.target.value }))} />
            </div>
            <div className="st-mass-field" style={{ flex: "0 1 130px" }}>
              <div className="st-mass-label">Date</div>
              <input type="date" style={massInput} min={MIN_DATE} max={today ?? undefined} value={massForm.date}
                onChange={e => setMassForm(f => ({ ...f, date: e.target.value }))} />
            </div>
            <div className="st-mass-field" style={{ flex: "0 1 110px" }}>
              <div className="st-mass-label">Time (minutes)</div>
              <input type="number" min="0" max={MAX_MINUTES} step="1" style={massInput} placeholder="0" value={massForm.timeSpent}
                onChange={e => { const timeSpent = capMinutes(e.target.value, setToast); setMassForm(f => ({ ...f, timeSpent })); }} />
            </div>
            <div className="st-mass-field" style={{ flex: "1 1 200px" }}>
              <div className="st-mass-label">Units</div>
              <UnitPicker planId={planId} value={massForm.numValue} variantId={massForm.variantId} setToast={setToast}
                onUnitsChanged={onDeleted}
                onChange={({ value, variantId }) => setMassForm(f => ({ ...f, numValue: value, variantId }))} />
            </div>
          </div>

          <div className="st-mass-row">
            <div className="st-mass-field" style={{ flex: "1 1 260px" }}>
              <CategoryPicker label="Add categories" labelClassName="st-mass-label" labelStyle={{ marginBottom: 5 }} categoryMap={massForm.addCategoryMap} planId={planId}
                onChange={bit => setMassForm(f => ({ ...f, addCategoryMap: { ...f.addCategoryMap, [bit]: !f.addCategoryMap[bit] } }))} />
            </div>
            <div className="st-mass-field" style={{ flex: "1 1 260px" }}>
              <CategoryPicker label="Remove categories" labelClassName="st-mass-label" labelStyle={{ marginBottom: 5 }} categoryMap={massForm.removeCategoryMap} planId={planId}
                onChange={bit => setMassForm(f => ({ ...f, removeCategoryMap: { ...f.removeCategoryMap, [bit]: !f.removeCategoryMap[bit] } }))} />
            </div>
          </div>

          {allGroups.length > 0 && (
            <div className="st-mass-field">
              <div className="st-mass-label">Add decks / notebooks</div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {[...allGroups].sort(byGroup).map(g => {
                  const active = massForm.addGroupIds.includes(g.id);
                  const fam = g.group_type === "notebook" ? " active-notebook" : " active-deck";
                  return (
                    <label key={g.id} className={`picker-pill${active ? fam : ""}`}>
                      <input type="checkbox" checked={active} onChange={() => toggleAddId("addGroupIds")(g.id)} style={{ margin: 0 }} />
                      <span className="picker-pill-name">{g.name}</span><GroupTypeBadge type={g.group_type} />
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {removeGroupOptions.length > 0 && (
            <div className="st-mass-field">
              <div className="st-mass-label">Remove decks / notebooks</div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {removeGroupOptions.map(o => {
                  const active = massForm.removeGroupKeys.has(o.key);
                  return (
                    <label key={o.key} className={`picker-pill${active ? " active-remove" : ""}${o.live ? "" : " pill-dead"}`}>
                      <input type="checkbox" checked={active} onChange={() => toggleMassKey("removeGroupKeys")(o.key)} style={{ margin: 0 }} />
                      <span className="picker-pill-name">{o.name}</span>{o.group_type && <GroupTypeBadge type={o.group_type} />}
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {planResources.length > 0 && (
            <div className="st-mass-field">
              <div className="st-mass-label">Add resources</div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {[...planResources].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })).map(pr => {
                  const active = massForm.addResourceIds.includes(pr.id);
                  return (
                    <label key={pr.id} className={`picker-pill${active ? " active-resource" : ""}`}>
                      <input type="checkbox" checked={active} onChange={() => toggleAddId("addResourceIds")(pr.id)} style={{ margin: 0 }} />
                      <span className="picker-pill-name">{pr.name}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {removeResourceOptions.length > 0 && (
            <div className="st-mass-field">
              <div className="st-mass-label">Remove resources</div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {removeResourceOptions.map(o => {
                  const active = massForm.removeResourceKeys.has(o.key);
                  return (
                    <label key={o.key} className={`picker-pill${active ? " active-remove" : ""}${o.live ? "" : " pill-dead"}`}>
                      <input type="checkbox" checked={active} onChange={() => toggleMassKey("removeResourceKeys")(o.key)} style={{ margin: 0 }} />
                      <span className="picker-pill-name">{o.name}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <div className="st-mass-note">
            Blank fields are left as they are.
          </div>
        </div>
      )}

      {!massMode && (
        <div className={IS_MOBILE && filtersShown ? "st-filters m-open" : "st-filters"}>
        <div className="st-panel-top">
          {IS_MOBILE && (
            <button className={`m-filters-toggle${filtersActive ? " active" : ""}${excludeMode ? " m-excluding" : ""}`} onClick={() => setFiltersShown(v => !v)}>
              {excludeMode ? "Excluding" : "Filters"} <Caret open={filtersShown} />
            </button>
          )}
          <div className="st-pills">
            <button className={`st-pill${!excludeMode ? " active" : ""}`} onClick={() => setExcludeMode(false)}>Include</button>
            <button className={`st-pill st-pill--exclude${excludeMode ? " active" : ""}`} onClick={() => setExcludeMode(true)}>Exclude</button>
          </div>
          <button className={`st-chart-filter${chartFilter ? " active" : ""}`} style={{ marginLeft: "auto" }}
            title="Highlight the filtered todos in the Time and Category charts"
            onClick={() => onChartFilter(!chartFilter)}>{IS_MOBILE ? "Filter Overview Charts" : "Filter Charts"}</button>
          <button onClick={clearFilters} disabled={!filtersActive}>Clear</button>
          {findControl()}
          <button className="st-edit-toggle" style={{ marginLeft: 0 }} onClick={enterMass}>Edit</button>
        </div>
        <div className="st-field">
          <div className="st-field-label">Date range</div>
          <div className="st-field-row">
            <input type="date" className="st-input" value={dateFrom} onChange={editDate(setDateFrom)} />
            <span className="st-affix">-</span>
            <input type="date" className="st-input" value={dateTo} onChange={editDate(setDateTo)} />
            <div className="st-pills">
              {[{ label: "All", days: null }, { label: "7d", days: 7 }, { label: "30d", days: 30 }, { label: "90d", days: 90 }].map(({ label, days }) => (
                <button key={label} className={`st-pill${preset === label ? " active" : ""}`} onClick={() => applyPreset(label, days)}>{label}</button>
              ))}
            </div>
          </div>
        </div>
        <div className="st-field">
          <div className="st-field-label">Unit</div>
          <div className="st-field-row">
            <FilterDropdown sheetTitle="Unit"
              label={pickedUnit(unitOptions, unitFilter)?.name ?? "All"}
              active={unitFilter !== "all"}
              value={unitFilter}
              groups={[{ items: [{ value: "all", label: "All units" }, ...unitOptions.map(u => ({
                value: u.value, label: u.name, alt: u.alt,
                names: u.names.length > 1 ? u.names.map(n => ({ value: n.value, label: n.name })) : undefined,
              }))] }]}
              onSelect={setUnitFilter} />
          </div>
        </div>
        <div className="st-field">
          <div className="st-field-label">Study time</div>
          <div className="st-field-row">
            <div className="st-pills">
              <button className={`st-pill${minutesOp === ">=" ? " active" : ""}`} onClick={() => setMinutesOp(">=")}>≥</button>
              <button className={`st-pill${minutesOp === "<=" ? " active" : ""}`} onClick={() => setMinutesOp("<=")}>≤</button>
            </div>
            <input
              className="st-input st-input--minutes"
              value={minutes}
              onChange={e => { const v = e.target.value; if (v === "" || /^\d+$/.test(v)) setMinutes(v); }}
              placeholder="0"
              inputMode="numeric"
            />
            <span className="st-affix st-affix--min">min</span>
          </div>
        </div>
        <div className="st-field">
          <div className="st-field-label">Description / Details</div>
          <div className="st-field-row">
            <input
              type={IS_MOBILE ? "search" : undefined}
              className="st-search-input"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search todo history..."
              size={1}
            />
            <div className="st-pills">
              {SEARCH_SCOPES.map(s => (
                <button key={s.key} className={`st-pill${scopes.has(s.key) ? " active" : ""}`} onClick={() => toggleScope(s.key)}>
                  {s.label}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="st-field">
          <div className="st-field-label">Resource / Deck / Notebook</div>
          <div className="st-field-row">
            {(() => {
              const sections = buildTagSections(todoStats, allGroups, planResources);
              const selected = tagFilter ? sections.flatMap(s => s.items).find(it => it.value === tagFilter) : null;
              return (
                <FilterDropdown sheetTitle="Resource / Deck / Notebook"
                  label={selected ? selected.label : "All"}
                  active={!!tagFilter}
                  value={tagFilter ?? "all"}
                  groups={[{ items: [{ value: "all", label: "All" }] }, ...sections.map(s => ({ title: s.title, items: s.items }))]}
                  onSelect={v => setTagFilter(v === "all" ? null : v)} />
              );
            })()}
          </div>
        </div>
        <div className="st-field">
          <div className="st-field-label">Day of week</div>
          <div className="st-field-row">
            <div className="st-pills st-pills--tight">
              <button className={`st-pill${dayFilter.has("all") ? " active" : ""}`} onClick={() => toggleDay("all")}>All</button>
              {weekOrder().map(i => WEEKDAY_LABELS[i]).map(d => (
                <button key={d} className={`st-pill${dayFilter.has(d) ? " active" : ""}`} onClick={() => toggleDay(d)}>{d}</button>
              ))}
            </div>
          </div>
        </div>
        <div className="st-field st-field--cats">
          <div className="st-field-label">Categories</div>
          <div className="st-field-row">
            <div className="st-pills">
              <button className={`st-pill${catFilter.has("all") ? " active" : ""}`} onClick={() => toggleCat("all")}>All</button>
              {cats.map(({ label: c, bit }) => {
                const active = catFilter.has(bit);
                const col = catColors[c] || GRAY;
                return (
                  <button key={bit} className="st-pill" onClick={() => toggleCat(bit)}
                    style={active ? { background: col, borderColor: col, color: "var(--t-btn-fg)" } : {}}>
                    {c}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        {IS_MOBILE && unitPick && !excludeMode && (
          <div className="m-unit-total"><span>Unit total</span><span><b>{visibleUnits.toLocaleString()}</b> {unitLabel(unitPick.name, unitPick.plural, visibleUnits)}</span></div>
        )}
        </div>
        )}

      <div className="st-todo-list">
        {visible.length === 0
          ? <div className="empty-bubble">No todos match your filters.</div>
          : (allDays ? days : days.slice(0, 15)).map(day => (
          <div key={day.date} className="st-day-group">
            <div className="st-day-divider"><span>{fmtDayLabel(day.date)}</span></div>
            {day.rows.map(r => {
          const isOpen    = !!expanded[r.id];
          const isEditing = editingId === r.id;
          const cats      = parseCategories(r.category);
          return (
            <div key={r.id} id={`st-todo-${r.id}`}
              ref={isEditing ? showWhole : undefined}
              className={`st-todo-row${findCurrentId === r.id ? " st-todo-row--find" : ""}`}>
              <div className="st-todo-collapsed" onClick={() => { if (!isEditing) toggle(r.id); }}>
                <div className="st-todo-line">
                  {massMode && (
                    <input type="checkbox" className="st-select-check" checked={selectedIds.has(r.id)}
                      onClick={e => e.stopPropagation()}
                      onChange={() => toggleSelect(r.id)} />
                  )}
                  <span className="st-todo-text" title={IS_MOBILE ? undefined : r.text}>{cutText(r.text, 160)}</span>
                  <span className="t-caret"><Caret open={isOpen} /></span>
                </div>
                {!isOpen && (
                <div className={`st-todo-tags${IS_MOBILE && !r.unit_label ? " m-inline-time" : ""}`}>
                  {IS_MOBILE ? (
                    <span className="m-cat-discs">{cats.map(c => <CatDisc key={c} label={c} color={catColors[c] || GRAY} />)}</span>
                  ) : cats.map(c => (
                    <span key={c} className="st-pill-tag" style={{ background: catColors[c] || GRAY, color: "var(--t-btn-fg)" }}>{c}</span>
                  ))}
                  {!IS_MOBILE && <span className="st-todo-meta-right">
                    {r.unit_label && (
                      <span className="st-meta-pill st-meta-pill--unit st-todo-unit" title={fmtUnit(r.num_value, r.unit_label, r.unit_plural, r.num_fraction)}>
                        {fmtUnit(r.num_value, r.unit_label, r.unit_plural, r.num_fraction)}
                      </span>
                    )}
                    <span className="st-meta-pill st-meta-pill--time">{fmtTime(r.time_spent_minutes)}</span>
                  </span>}
                  {IS_MOBILE && <CardFoot facts={unitFact(r)} time={fmtTime(r.time_spent_minutes)} />}
                </div>
                )}
              </div>

              {isOpen && !isEditing && (
                <div className="st-todo-expanded">
                  <div className="st-todo-section st-todo-summary">
                    {cats.length > 0 && (
                      <div className={`st-todo-summary-cats${IS_MOBILE && r.unit_label ? " m-beside-unit" : ""}`} style={IS_MOBILE && r.unit_label && cats.length > 5 ? { "--m-per-row": Math.ceil(cats.length / 2) } : undefined}>
                        <div className="st-todo-section-label">Categories</div>
                        <div className="st-todo-section-pills">
                          {cats.map(c => (
                            IS_MOBILE ? <CatDisc key={c} label={c} color={catColors[c] || GRAY} /> : <span key={c} className="st-pill-tag" style={{ background: catColors[c] || GRAY, color: "var(--t-btn-fg)" }}>{c}</span>
                          ))}
                        </div>
                      </div>
                    )}
                    <div className="st-todo-summary-meta">
                      {r.unit_label && (
                        <div className="st-todo-summary-field">
                          <div className="st-todo-section-label">Units</div>
                          <span className={`st-meta-pill st-meta-pill--unit st-todo-unit${IS_MOBILE && r.unit_label.length > 24 ? " m-unit-long" : ""}`} title={fmtUnit(r.num_value, r.unit_label, r.unit_plural, r.num_fraction)}>
                            {fmtUnit(r.num_value, r.unit_label, r.unit_plural, r.num_fraction)}
                          </span>
                        </div>
                      )}
                      <div className="st-todo-summary-field">
                        <div className="st-todo-section-label">Time</div>
                        <span className="st-meta-pill st-meta-pill--time">{fmtTime(r.time_spent_minutes)}</span>
                      </div>
                    </div>
                  </div>
                  {(r.resources.length > 0 || r.groups.length > 0) && (
                    <div className="st-todo-section">
                      <div className="st-todo-section-label">Resources / Decks / Notebooks</div>
                      <div className="st-item-bars">
                        {[...r.resources]
                          .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
                          .map((res, i) => <ResourceCard key={`res-${i}`} res={res} />)}
                        {/* Decks lead notebooks, each alphabetical, so the order matches a plan's todo */}
                        {[...r.groups]
                          .sort((a, b) => (a.group_type === "notebook" ? 1 : 0) - (b.group_type === "notebook" ? 1 : 0)
                            || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
                          .map(g => {
                            const live = g.group_id != null ? allGroups.find(x => x.id === g.group_id) : null;
                            return (
                              <ItemBar key={`g-${g.row_id}`} name={g.name}
                                family={g.group_type === "notebook" ? "notebook" : "deck"}
                                pageNumber={g.group_type === "notebook" ? g.page_number : null}
                                onOpen={live ? () => onOpenDeck(live, g.group_type === "notebook" ? g.page_id : null) : undefined} />
                            );
                          })}
                      </div>
                    </div>
                  )}
                  {r.details && (
                    <div className="st-todo-section">
                      <div className="st-todo-section-label">Details</div>
                      <p className="st-todo-notes"><Linkify text={r.details} /></p>
                    </div>
                  )}
                </div>
              )}

              {isOpen && !isEditing && (
                <div className="st-todo-foot st-todo-foot--actions">
                  <button onClick={() => startEdit(r)}>Edit</button>
                  <ConfirmDelete name={r.text} ask={<>The entry of <b>{fmtDate(r.date)}</b> will be deleted from your stats. Delete?</>} onConfirm={() => deleteRow(r.id)} />
                </div>
              )}

              {isEditing && editForm && (
                <div className="st-todo-expanded st-todo-expanded--editing" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div>
                    <div style={{ fontSize: 11, color: "var(--t-text-3)", marginBottom: 4 }}>Description</div>
                    <input
                      maxLength={NAME_MAX}
                      value={editForm.text}
                      autoFocus
                      onKeyDown={editKey(r)}
                      onChange={e => setEditForm(f => ({ ...f, text: e.target.value }))}
                      style={{ width: "100%", boxSizing: "border-box", padding: "5px 9px", border: "1px solid var(--t-border-2)", background: "var(--t-surface)", color: "var(--t-text)", fontSize: 13 }}
                    />
                  </div>
                  <div>
                    <CategoryPicker label="Categories" labelStyle={{ fontSize: 11, color: "var(--t-text-3)", marginBottom: 4 }}
                      planId={planId}
                      categoryMap={editForm.categoryMap}
                      onChange={bit => setEditForm(f => ({ ...f, categoryMap: { ...f.categoryMap, [bit]: !f.categoryMap[bit] } }))}
                    />
                  </div>
                  <div className={IS_MOBILE ? "m-edit-trio" : undefined} style={{ display: "flex", gap: 10 }}>
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: 11, color: "var(--t-text-3)", marginBottom: 4 }}>Date</div>
                      <input
                        type="date"
                        value={editForm.date}
                        min={MIN_DATE}
                        max={today ?? undefined}
                        onKeyDown={editKey(r)}
                        onChange={e => setEditForm(f => ({ ...f, date: e.target.value }))}
                        style={{ width: "100%", boxSizing: "border-box", padding: "5px 9px", border: "1px solid var(--t-border-2)", background: "var(--t-surface)", color: "var(--t-text)", fontSize: 13 }}
                      />
                    </div>
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: 11, color: "var(--t-text-3)", marginBottom: 4 }}>Time (minutes)</div>
                      <input
                        type="number" min="0" max={MAX_MINUTES} step="1"
                        value={editForm.timeSpent}
                        onKeyDown={editKey(r)}
                        onChange={e => { const timeSpent = capMinutes(e.target.value, setToast); setEditForm(f => ({ ...f, timeSpent })); }}
                        style={{ width: "100%", boxSizing: "border-box", padding: "5px 9px", border: "1px solid var(--t-border-2)", background: "var(--t-surface)", color: "var(--t-text)", fontSize: 13 }}
                      />
                    </div>
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: 11, color: "var(--t-text-3)", marginBottom: 4 }}>Units (optional)</div>
                      <UnitPicker
                        planId={planId}
                        value={editForm.numValue}
                        variantId={editForm.variantId}
                        setToast={setToast}
                        onUnitsChanged={onDeleted}
                        onChange={({ value, variantId }) => setEditForm(f => ({ ...f, numValue: value, variantId }))}
                      />
                    </div>
                  </div>
                  {(() => {
                    const keptResources = r.resources.filter(x => editForm.resources.includes(x.row_id));
                    const addableResources = planResources.filter(pr => !keptResources.some(k => k.resource_id === pr.id));
                    if (keptResources.length === 0 && addableResources.length === 0) return null;
                    return (
                      <div>
                        <div style={{ fontSize: 11, color: "var(--t-text-3)", marginBottom: 4 }}>Resources</div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          {keptResources.map(res => {
                            const dead = !planResources.some(pr => pr.id === res.resource_id);
                            const drop = () => setEditForm(f => ({ ...f, resources: f.resources.filter(id => id !== res.row_id) }));
                            return (
                              <label key={res.row_id} className={`picker-pill active-resource${dead ? " pill-dead" : ""}`}>
                                <input type="checkbox" checked onChange={drop} style={{ margin: 0 }} />
                                <span className="picker-pill-name">{res.name}</span>
                              </label>
                            );
                          })}
                          {addableResources.map(pr => (
                            <label key={pr.id} className={`picker-pill${editForm.addResourceIds.includes(pr.id) ? " active-resource" : ""}`}>
                              <input type="checkbox" checked={editForm.addResourceIds.includes(pr.id)}
                                onChange={() => setEditForm(f => ({
                                  ...f,
                                  addResourceIds: f.addResourceIds.includes(pr.id)
                                    ? f.addResourceIds.filter(x => x !== pr.id)
                                    : [...f.addResourceIds, pr.id],
                                }))}
                                style={{ margin: 0 }} />
                              <span className="picker-pill-name">{pr.name}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                    );
                  })()}
                  {(() => {
                    // Decks lead notebooks, each alphabetical, matching the read-only view and a plan's todo
                    const byGroup = (a, b) => (a.group_type === "notebook" ? 1 : 0) - (b.group_type === "notebook" ? 1 : 0)
                      || a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
                    const keptGroups = r.groups.filter(x => editForm.groups.includes(x.row_id)).sort(byGroup);
                    const keptLiveIds = keptGroups.filter(x => x.group_id != null).map(x => x.group_id);
                    const addableGroups = allGroups.filter(g => !keptLiveIds.includes(g.id)).sort(byGroup);
                    if (keptGroups.length === 0 && addableGroups.length === 0) return null;
                    return (
                      <div>
                        <div style={{ fontSize: 11, color: "var(--t-text-3)", marginBottom: 4 }}>Decks / Notebooks</div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          {keptGroups.map(info => {
                            const dead = info.group_id == null;
                            const drop = () => setEditForm(f => ({ ...f, groups: f.groups.filter(id => id !== info.row_id) }));
                            return (
                              <label key={info.row_id} className={`picker-pill ${info.group_type === "notebook" ? "active-notebook" : "active-deck"}${dead ? " pill-dead" : ""}`}>
                                <input type="checkbox" checked onChange={drop} style={{ margin: 0 }} />
                                <span className="picker-pill-name">{info.name}</span>
                                {info.group_type && <GroupTypeBadge type={info.group_type} />}
                              </label>
                            );
                          })}
                          {addableGroups.map(g => {
                            const active = editForm.addGroupIds.includes(g.id);
                            const fam = g.group_type === "notebook" ? " active-notebook" : " active-deck";
                            return (
                              <label key={g.id} className={`picker-pill${active ? fam : ""}`}>
                                <input type="checkbox" checked={active}
                                  onChange={() => setEditForm(f => ({
                                    ...f,
                                    addGroupIds: active
                                      ? f.addGroupIds.filter(x => x !== g.id)
                                      : [...f.addGroupIds, g.id],
                                  }))}
                                  style={{ margin: 0 }} />
                                <span className="picker-pill-name">{g.name}</span>
                                <GroupTypeBadge type={g.group_type} />
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()}
                  {(() => {
                    const nbs = [];
                    const seen = new Set();
                    r.groups.filter(g => g.group_type === "notebook" && g.group_id != null && editForm.groups.includes(g.row_id))
                      .forEach(g => { if (!seen.has(g.group_id)) { seen.add(g.group_id); nbs.push({ id: g.group_id, name: g.name }); } });
                    allGroups.filter(g => g.group_type === "notebook" && editForm.addGroupIds.includes(g.id))
                      .forEach(g => { if (!seen.has(g.id)) { seen.add(g.id); nbs.push({ id: g.id, name: g.name }); } });
                    if (nbs.length === 0) return null;
                    return (
                      <div>
                        <div style={{ fontSize: 11, color: "var(--t-text-3)", marginBottom: 4 }}>Notebook pages (optional)</div>
                        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                          {nbs.map(nb => (
                            <div key={nb.id} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                              <span style={{ fontSize: 13, color: "var(--t-text-2)", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{nb.name}</span>
                              <NotebookPageTag notebookId={nb.id} pageId={editForm.pageByGroup[nb.id] ?? null}
                                onChange={pid => setEditForm(f => ({ ...f, pageByGroup: { ...f.pageByGroup, [nb.id]: pid } }))} />
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })()}
                  <div style={{ fontSize: 11, color: "var(--t-text-3)", fontStyle: "italic" }}>
                    Resources, decks, and notebooks that have been deleted can be removed here, but they cannot be added back.
                  </div>
                  <div>
                    <div style={{ fontSize: 11, color: "var(--t-text-3)", marginBottom: 4 }}>Details (optional)</div>
                    <textarea
                      value={editForm.details}
                      onChange={e => setEditForm(f => ({ ...f, details: e.target.value }))}
                      rows={3}
                      style={{ width: "100%", boxSizing: "border-box", padding: "5px 9px", border: "1px solid var(--t-border-2)", background: "var(--t-surface)", color: "var(--t-text)", fontSize: 13, resize: "vertical", fontFamily: "inherit" }}
                    />
                  </div>
                </div>
              )}

              {isEditing && editForm && (
                <div className="st-todo-foot st-todo-foot--actions">
                  <button className="primary" onClick={() => saveEdit(r)}>Save</button>
                  <button onClick={cancelEdit}>Cancel</button>
                </div>
              )}
            </div>
          );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

// Root

// Plans still in play lead, then the disabled and deleted ones together, each group
// alphabetical, and the page opens on whichever one this puts first
function orderPlanPills(active, deleted) {
  return [
    ...active.map(p => ({ ...p, dead: p.is_disabled ? "disabled" : null })),
    ...deleted.map(p => ({ ...p, dead: "deleted", deleted: true })),
  ].sort((a, b) => (a.dead ? 1 : 0) - (b.dead ? 1 : 0)
    || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

export default function Stats({ setToast, onNavigateToGroup, returnContext, onConsumeReturnContext }) {
  const [activePlans,    setActivePlans]   = useState([]);
  const [deletedPlans,   setDeletedPlans]  = useState([]);
  // Opens on the last plan straight away, so its stats load alongside the plan list
  const [selectedPlanId, setSelectedPlanId] = useState(() => returnContext?.selectedPlanId ?? (getLastPlan() || null));
  const planCats = usePlanCategories(selectedPlanId);
  const [countSlot, setCountSlot] = useState(null);
  // Deleted plan whose tab × is awaiting delete confirmation
  const [confirmDelId,   setConfirmDelId]  = useState(null);
  const [groupStats,     setGroupStats]    = useState([]);
  const [todoStats,      setTodoStats]     = useState([]);
  const [streakInfo,     setStreakInfo]    = useState({ streak: 0, studied_today: false, longest: 0 });
  const [contentTab,     setContentTab]    = useState(() => returnContext?.contentTab ?? "todos");
  // Phones split the page into Overview (tiles and charts) and the list tabs
  const [mView, setMView] = useState(() => returnContext?.contentTab ? "list" : "overview");
  const [today,          setToday]         = useState(null);
  const [loading,        setLoading]       = useState(true);
  const [allGroups,      setAllGroups]     = useState([]);
  const [planDecks,      setPlanDecks]     = useState([]);
  const [deckMasks,      setDeckMasks]     = useState({});
  const [planResources,  setPlanResources] = useState([]);
  // The plan's whole unit list, so the todo filter's spelling search can reach every alternate
  // name a unit carries, not only the ones that happen to appear in its logged rows
  const [allUnits,       setAllUnits]      = useState([]);
  // The plan whose stats are in state, so a plan still loading shows nothing rather than zeros
  const [loadedPlanId,   setLoadedPlanId]  = useState(null);
  // The todo filters can narrow the Time and Category charts, off on each visit
  const [chartFilter,    setChartFilter]   = useState(false);
  const [visibleTodoKey, setVisibleTodoKey] = useState(null);

  // Either "plans" or "stats", whichever couldn't be read
  const [failed, setFailed] = useState(null);
  const loadPlans = () => {
    loggedInvoke("get_current_date").then(setToday).catch(e => logError("catch", e));
    return Promise.all([
      loggedInvoke("get_plans"),
      loggedInvoke("get_deleted_plan_ids"),
      loggedInvoke("get_groups"),
    ]).then(([ps, deleted, gs]) => {
      const dp = deleted.map(([id, name]) => ({ id, name }));
      setActivePlans(ps);
      setDeletedPlans(dp);
      setAllGroups(gs);
      const pills = orderPlanPills(ps, dp);
      const firstId = returnContext?.selectedPlanId ?? pills.find(p => p.id === getLastPlan())?.id ?? pills[0]?.id ?? null;
      if (firstId !== wantedPlanId.current) { setSelectedPlanId(firstId); setLoadedPlanId(null); }
      if (returnContext) onConsumeReturnContext();
      setLoading(false);
      setFailed(null);
    }).catch(e => { logError("catch", e); setLoading(false); setFailed("plans"); });
  };
  useEffect(() => {
    loadPlans();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- pages unmount on tab change, so the return context is read once
  }, []);

  useEffect(() => {
    if (selectedPlanId == null) setAllUnits([]);
  }, [selectedPlanId]);
  useLastPlan(selectedPlanId);

  // Keep the open tab on a side that has data, so a hidden tab never leaves an empty panel
  useEffect(() => {
    if (contentTab === "decks" && groupStats.length === 0 && todoStats.length > 0) setContentTab("todos");
    else if (contentTab === "todos" && todoStats.length === 0 && groupStats.length > 0) setContentTab("decks");
    // A plan with no stats has no list tabs, so phones fall back to its overview
    if (IS_MOBILE && groupStats.length === 0 && todoStats.length === 0) setMView("overview");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only rebalances the tab when the stats change
  }, [groupStats, todoStats]);

  const openDeck = (group, pageId = null) => {
    onNavigateToGroup(group, {
      menu: "stats",
      label: "Stats",
      statsContext: { selectedPlanId, contentTab },
    }, pageId);
  };

  // The plan picked last, so a slow load for an earlier pick can't overwrite it
  const wantedPlanId = useRef(null);
  wantedPlanId.current = selectedPlanId;

  const loadStats = (planId) => {
    if (!planId) return undefined;
    return Promise.all([
      loggedInvoke("get_group_stats",     { planId }),
      loggedInvoke("get_todo_stats", { planId }),
      loggedInvoke("get_plan_streak",     { planId }),
      loggedInvoke("get_resources",       { planId }),
      // A deck in the plan that hasn't been studied has no stat rows, so its card comes
      // from plan membership instead
      loggedInvoke("get_plan_srs_groups", { planId }),
      loggedInvoke("get_deck_categories", { planId }),
      loggedInvoke("get_units", { planId }),
    ]).then(([gs, ts, si, res, srs, masks, units]) => {
      if (wantedPlanId.current !== planId) return;
      setAllUnits(units);
      setGroupStats(gs);
      setTodoStats(ts);
      setStreakInfo(si);
      setPlanResources(res);
      setPlanDecks(srs.map(([g]) => g).filter(g => g.group_type === "deck"));
      setDeckMasks(masks);
      setLoadedPlanId(planId);
      setFailed(null);
    }).catch(e => {
      logError("catch", e);
      if (wantedPlanId.current !== planId) return;
      setLoadedPlanId(planId);
      setFailed("stats");
    });
  };

  const refreshStats = () => {
    loadStats(selectedPlanId);
  };
  useCategoryChanges(refreshStats);

  const saveDeckMask = async (keys, category) => {
    setDeckMasks(m => ({ ...m, ...Object.fromEntries(keys.map(k => [k, category])) }));
    try {
      await Promise.all(keys.map(key => loggedInvoke("set_deck_category", { planId: shownPlanId, deckKey: key, category })));
    } catch (e) { logError("catch", e); setToast("Couldn't save that deck's categories.", "error"); refreshStats(); }
  };

  const deleteDeletedPlan = (planId) => once(async () => {
    try {
      await loggedInvoke("delete_deleted_plan_stats", { planId });
      const freshDeleted = await loggedInvoke("get_deleted_plan_ids");
      const dp = freshDeleted.map(([id, name]) => ({ id, name }));
      setDeletedPlans(dp);
      if (selectedPlanId === planId) {
        const next = orderPlanPills(activePlans, dp)[0]?.id ?? null;
        setSelectedPlanId(next);
      }
      setToast("Plan stats deleted.");
    } catch(e) {
      logError("catch", e);
      setToast("Couldn't delete those plan stats.", "error");
    }
  });

  useEffect(() => {
    if (!selectedPlanId) {
      setGroupStats([]);
      setTodoStats([]);
      setStreakInfo({ streak: 0, studied_today: false, longest: 0 });
      setPlanResources([]);
      return;
    }
    loadStats(selectedPlanId);

  }, [selectedPlanId]);

  const planDeleted = deletedPlans.some(p => p.id === selectedPlanId);
  // The plan whose stats are on screen, which trails the picker until the next plan loads
  const shownPlanId = loadedPlanId ?? selectedPlanId;
  const planDisabled = activePlans.some(p => p.id === shownPlanId && p.is_disabled);
  // A disabled plan can't be studied, so it reads like a deleted one: no live streak
  const planDormant = deletedPlans.some(p => p.id === shownPlanId) || planDisabled;
  const totalDays = totalPlanDays(groupStats, todoStats, today, planDormant);
  const metrics = computeMetrics(groupStats, todoStats, totalDays);
  const avgDailyFace = {
    label: "Avg. Daily Time",
    value: metrics.avgDailyStudy !== null ? fmtTime(metrics.avgDailyStudy) : "-",
    color: metrics.avgDailyStudy !== null ? "var(--t-time)" : GRAY,
  };
  // A dormant plan's charts freeze on its last studied day, so ranges count back from there
  const lastStudied = [...groupStats, ...todoStats].reduce((m, r) => (m === null || r.date > m ? r.date : m), null);
  const chartToday = planDormant && lastStudied ? lastStudied : today;
  // Deck and todo minutes logged today for the selected plan
  const todayMins = today
    ? groupStats.filter(r => r.date === today).reduce((s, r) => s + r.time_spent_minutes, 0)
      + todoStats.filter(r => r.date === today).reduce((s, r) => s + r.time_spent_minutes, 0)
    : 0;
  const retColor = metrics.avgRetention !== null ? retentionColor(metrics.avgRetention) : GRAY;
  const atRisk = streakInfo.streak > 0 && !streakInfo.studied_today;

  const planPills = orderPlanPills(activePlans, deletedPlans);
  // Only the first load hides the page, a plan switch keeps the last plan up until the next arrives
  const ready = !loading && (selectedPlanId == null || loadedPlanId !== null);
  const glance = ready && selectedPlanId && today && (
    <span className={`t-summary-chip st-glance${todayMins === 0 ? " st-glance--none" : ""}`}>
      <span className="t-summary-part">{fmtTime(todayMins)} today</span>
      <span className="t-summary-part">{fmtTotal(metrics.studyMins + metrics.todoMins)} total</span>
    </span>
  );
  const noPlans = !loading && !failed && planPills.length === 0;
  const chartTodos = chartFilter && contentTab === "todos" && todoStats.length > 0 && visibleTodoKey !== null
    ? (() => { const ids = new Set(visibleTodoKey ? visibleTodoKey.split(",").map(Number) : []); return todoStats.filter(r => ids.has(r.id)); })()
    : null;

  return (
    <>
      <div className="st-root">
        <div className="st-body">
          <div className="st-plan-bar" style={ready || failed ? undefined : { visibility: "hidden" }}>
            {planPills.length > 0 ? (
              <span className="st-plan-pick">
                <SelectMenu className="st-plan-select" sheetTitle="Plan" value={selectedPlanId}
                  onChange={(v) => { setSelectedPlanId(v); setConfirmDelId(null); }}
                  groups={[
                    { label: null, options: planPills.filter(p => !p.dead).map(p => ({ value: p.id, label: p.name })) },
                    { label: "Disabled", options: planPills.filter(p => p.dead === "disabled").map(p => ({ value: p.id, label: p.name })) },
                    { label: "Deleted", options: planPills.filter(p => p.dead === "deleted").map(p => ({ value: p.id, label: p.name })) },
                  ].filter(g => g.options.length > 0)} />
                {planDeleted && (
                  <button className="st-plan-x" title="Delete all stats for this plan"
                    onClick={() => setConfirmDelId(selectedPlanId)}>×</button>
                )}
                {planDeleted && confirmDelId === selectedPlanId && (
                  <AskPopup title={planPills.find(p => p.id === selectedPlanId)?.name} danger
                    onYes={() => { deleteDeletedPlan(confirmDelId); setConfirmDelId(null); }} onNo={() => setConfirmDelId(null)}>
                    All stats of this deleted plan will be gone for good. Delete?
                  </AskPopup>
                )}
              </span>
            ) : null}
            {!IS_MOBILE && !failed && glance}
          </div>

          {noPlans && (
            <EmptyState title="No plans yet">Head to Plans and press <AddGlyph family="plans" /> to create your first study plan.</EmptyState>
          )}
          {failed && <LoadFailed what="stats" onRetry={() => once(() => failed === "plans" ? loadPlans() : loadStats(selectedPlanId))} />}
          {/* Hidden rather than unmounted so chart and filter choices survive a plan switch */}
          <div className={IS_MOBILE ? `m-stats-view m-stats-view--${mView}` : undefined} style={noPlans || failed ? { display: "none" } : ready ? undefined : { visibility: "hidden" }}>
          <div className="st-metrics">
            <MetricCard
              label="Avg. Retention"
              value={metrics.avgRetention !== null ? `${Math.round(metrics.avgRetention * 100)}%` : "-"}
              color={metrics.avgRetention !== null ? retColor : GRAY}
            />
            <MetricCard faces={[
              { label: IS_MOBILE ? "New Cards" : "New Cards Studied", value: metrics.newCardsStudied.toLocaleString(), color: "var(--t-blue)" },
              { label: IS_MOBILE ? "Total Cards" : "Total Cards Studied", value: metrics.totalCardsStudied.toLocaleString(), color: "var(--t-blue)" },
            ]} />
            <MetricCard label="Todos Done"    value={metrics.todosDone.toLocaleString()}     color="var(--t-yellow)" />
            <MetricCard faces={[
              ...(IS_MOBILE ? [avgDailyFace] : []),
              { label: "Deck Time", value: fmtTime(metrics.studyMins), color: "var(--t-time)" },
              { label: "Todo Time", value: fmtTime(metrics.todoMins), color: "var(--t-time)" },
              { label: "Total Time", value: fmtTime(metrics.studyMins + metrics.todoMins), color: "var(--t-time)" },
            ]} />
            {!IS_MOBILE && <MetricCard {...avgDailyFace} />}
            {/* A dormant plan can't be studied, so only the longest streak says anything */}
            {planDormant ? (
              <MetricCard
                label="Longest Streak"
                value={`${streakInfo.longest.toLocaleString()}d`}
                color={streakInfo.longest === 0 ? GRAY : "var(--t-green)"}
              />
            ) : (
              <MetricCard faces={[
                {
                  label: "Current Streak",
                  value: `${streakInfo.streak.toLocaleString()}d`,
                  color: streakInfo.streak === 0 ? GRAY : atRisk ? AMBER : "var(--t-green)",
                },
                {
                  label: "Longest Streak",
                  value: `${streakInfo.longest.toLocaleString()}d`,
                  color: streakInfo.longest === 0 ? GRAY : "var(--t-green)",
                },
              ]} />
            )}
            <MetricCard
              label="Total Days"
              value={totalDays !== null ? `${totalDays.toLocaleString()}d` : "-"}
              color={totalDays !== null ? "var(--t-time)" : GRAY}
            />
          </div>

          <ChartPanel groupStats={groupStats} todoStats={todoStats} today={chartToday} cats={planCats} deckMasks={deckMasks} onDeckMask={saveDeckMask} filteredTodos={chartTodos} />

          {(groupStats.length > 0 || todoStats.length > 0) && (
          <div className="st-tabs">
            {IS_MOBILE && (
            <button className={`st-tab st-tab--overview${mView === "overview" ? " active" : ""}`}
              onClick={() => setMView("overview")}>
              Overview
            </button>
            )}
            <button className={`st-tab st-tab--todos${contentTab === "todos" && todoStats.length > 0 && (!IS_MOBILE || mView === "list") ? " active" : ""}`}
              disabled={todoStats.length === 0} title={todoStats.length === 0 ? "No todo history yet" : undefined}
              onClick={() => { if (IS_MOBILE) setMView("list"); setContentTab("todos"); }}>
              Todos
            </button>
            <button className={`st-tab st-tab--decks${contentTab === "decks" && groupStats.length > 0 && (!IS_MOBILE || mView === "list") ? " active" : ""}`}
              disabled={groupStats.length === 0} title={groupStats.length === 0 ? "No deck history yet" : undefined}
              onClick={() => { if (IS_MOBILE) setMView("list"); setContentTab("decks"); }}>
              Decks
            </button>
            {IS_MOBILE && mView === "overview" && glance && <div className="m-tabs-glance">{glance}</div>}
            <div className="st-tabs-slot" ref={setCountSlot} />
          </div>
          )}

          {contentTab === "decks" && groupStats.length > 0 && (
            <DeckSessionsTab
              groupStats={groupStats}
              planDecks={planDecks}
              planId={selectedPlanId}
              onDeleted={refreshStats}
              setToast={setToast}
              countSlot={countSlot}
            />
          )}
          {contentTab === "todos" && todoStats.length > 0 && (
            <TodosTab
              todoStats={todoStats}
              today={today}
              onDeleted={refreshStats}
              setToast={setToast}
              allGroups={allGroups}
              planResources={planResources}
              allUnits={allUnits}
              onOpenDeck={openDeck}
              planId={selectedPlanId}
              cats={planCats}
              countSlot={countSlot}
              chartFilter={chartFilter}
              onChartFilter={setChartFilter}
              onVisibleIds={setVisibleTodoKey}
            />
          )}
          </div>
        </div>
      </div>
    </>
  );
}

