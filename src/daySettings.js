// Per-device settings, whether Toast rolls the date over on open and from what hour, which day
// starts the week, and whether study cards play their audio on their own
const AUTO_KEY = "day-auto-refresh";
const HOUR_KEY = "day-auto-refresh-hour";
const WEEK_START_KEY = "week-start";
const AUTOPLAY_KEY = "card-autoplay";

// 12 AM through 9 AM
export const REFRESH_HOURS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
export const hourLabel = (h) => (h === 0 ? "12 AM" : `${h} AM`);

export function getAutoRefresh() {
  try { return localStorage.getItem(AUTO_KEY) !== "0"; } catch { return true; }
}

export function setAutoRefresh(on) {
  try { localStorage.setItem(AUTO_KEY, on ? "1" : "0"); } catch { /* storage unavailable */ }
}

export function getRefreshHour() {
  try {
    const h = Number(localStorage.getItem(HOUR_KEY));
    return REFRESH_HOURS.includes(h) ? h : 0;
  } catch { return 0; }
}

export function setRefreshHour(h) {
  try { localStorage.setItem(HOUR_KEY, String(h)); } catch { /* storage unavailable */ }
}

// The last day the refresh hour has reached, so 2 AM before a 6 AM hour still rolls up to yesterday
export function rolloverUntil(now = new Date()) {
  const d = new Date(now);
  if (d.getHours() < getRefreshHour()) d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// 0 is Sunday and 1 is Monday, matching Date.getDay
export function getWeekStart() {
  try { return localStorage.getItem(WEEK_START_KEY) === "1" ? 1 : 0; } catch { return 0; }
}

export function setWeekStart(day) {
  try { localStorage.setItem(WEEK_START_KEY, String(day)); } catch { /* storage unavailable */ }
}

// Day indices, Sunday being 0, in the order the week is shown
export const weekOrder = () => {
  const start = getWeekStart();
  return [0, 1, 2, 3, 4, 5, 6].map(i => (i + start) % 7);
};

// Numeric dates read month-date-year, or date-month-year when the date goes first
const DATE_FIRST_KEY = "date-first";

export function getDateFirst() {
  try { return localStorage.getItem(DATE_FIRST_KEY) === "1"; } catch { return false; }
}

export function setDateFirst(on) {
  try { localStorage.setItem(DATE_FIRST_KEY, on ? "1" : "0"); } catch { /* storage unavailable */ }
}

// Shows a stored YYYY-MM-DD date in the chosen order, leaving anything else as it is
export function fmtDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? "");
  if (!m) return iso;
  return getDateFirst() ? `${m[3]}-${m[2]}-${m[1]}` : `${m[2]}-${m[3]}-${m[1]}`;
}

// Moves a stored YYYY-MM-DD date by whole days
export function addDays(dateStr, n) {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function getCardAutoplay() {
  try { return localStorage.getItem(AUTOPLAY_KEY) === "1"; } catch { return false; }
}

export function setCardAutoplay(on) {
  try { localStorage.setItem(AUTOPLAY_KEY, on ? "1" : "0"); } catch { /* storage unavailable */ }
}

// Whether phone keyboards may correct words, off since they rewrite other languages
const AUTOCORRECT_KEY = "autocorrect";

export function getAutocorrect() {
  try { return localStorage.getItem(AUTOCORRECT_KEY) === "1"; } catch { return false; }
}

export function setAutocorrect(on) {
  try { localStorage.setItem(AUTOCORRECT_KEY, on ? "1" : "0"); } catch { /* storage unavailable */ }
}

// Minutes studied today that reach each toast level after fresh bread
const TOAST_STEPS_KEY = "toast-steps";
export const DEFAULT_TOAST_STEPS = [1, 60, 120];
export const TOAST_STEPS_EVENT = "toast-steps-change";
export const TOAST_LEVEL_TITLES = ["Fresh bread", "Lightly toasted", "Golden brown", "Burnt"];

// The toast level a day's minutes reach, 0 being fresh bread
export const toastLevelOf = (mins, steps) => steps.filter(m => Math.round(mins) >= m).length;

const validSteps = (s) => Array.isArray(s) && s.length === 3
  && s.every((m, i) => Number.isInteger(m) && m >= 1 && (i === 0 || m > s[i - 1]));

export function getToastSteps() {
  try {
    const s = JSON.parse(localStorage.getItem(TOAST_STEPS_KEY));
    return validSteps(s) ? s : DEFAULT_TOAST_STEPS;
  } catch { return DEFAULT_TOAST_STEPS; }
}

// Returns false and saves nothing unless the steps are whole minutes rising from 1
export function setToastSteps(steps) {
  if (!validSteps(steps)) return false;
  try { localStorage.setItem(TOAST_STEPS_KEY, JSON.stringify(steps)); } catch { /* storage unavailable */ }
  window.dispatchEvent(new Event(TOAST_STEPS_EVENT));
  return true;
}
