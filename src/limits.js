export const MAX_MINUTES = 1440;

// Reads a whole number box as typed, cutting decimals, and holds it to its max with a warning
export function capWhole(typed, max, message, setToast) {
  const text = String(typed).replace(",", ".");
  const n = Math.abs(Math.trunc(Number(text)));
  if (text.trim() === "" || Number.isNaN(n)) return "";
  if (n <= max) return String(n);
  setToast(message, "warn");
  return String(max);
}

export const capMinutes = (typed, setToast) =>
  capWhole(typed, MAX_MINUTES, `Study time can be at most ${MAX_MINUTES.toLocaleString()} minutes, a full day.`, setToast);

export const capOrder = (typed, count, setToast) =>
  capWhole(typed, count, `The order can be at most ${count.toLocaleString()} here.`, setToast);

export const NAME_MAX = 120;
export const UNIT_NAME_MAX = 60;

// A typed name without its outer spaces, empty when nothing in it would show
export function cleanName(typed) {
  const name = (typed ?? "").trim();
  return /[^\s\p{Cc}\p{Cf}\p{Z}\u115F\u1160\u2800\u3164\uFFA0]/u.test(name) ? name : "";
}

export const MIN_DATE = "2000-01-01";

// The warning for a date an entry can't have, or null when it is fine
export function dateProblem(date, today) {
  if (!date) return "Pick a date.";
  if (date < MIN_DATE) return "Pick a date from the year 2000 or later.";
  if (today && date > today) return "An entry can't be dated in the future.";
  return null;
}

// A number box takes "e" and signs as valid typing, then reads as empty, so they never get in.
// A comma reads as empty too, so it goes in as the decimal point it stands for
export function digitsOnly() {
  // iPhones drop the comma before the page is told, and only the key press still names it
  let key = null;
  document.addEventListener("keydown", (e) => { key = e.key; }, true);
  document.addEventListener("beforeinput", (e) => {
    if (e.target.type !== "number" || e.inputType !== "insertText") return;
    const typed = e.data || key;
    if (/^[eE+-]$/.test(typed)) e.preventDefault();
    if (typed === ",") { e.preventDefault(); document.execCommand("insertText", false, "."); }
  }, true);
  // Pasted text the box can't read leaves it, so the box never shows something else than it saves
  document.addEventListener("input", (e) => {
    if (e.target.type === "number" && e.inputType === "insertFromPaste" && e.target.validity.badInput) e.target.value = "";
  }, true);
}
