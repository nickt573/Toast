const HOLD_MS = 300;
const SETTLE_MS = 50;

let running = false;

export const actionRunning = () => running;

// The one rule for every action in the app: while one runs, no other press counts, and it runs
// for at least the hold and until the screen shows its result
export async function once(fn, hold = HOLD_MS) {
  if (running) return undefined;
  running = true;
  const started = performance.now();
  try { return await fn(); } finally {
    setTimeout(() => { running = false; }, Math.max(SETTLE_MS, hold - (performance.now() - started)));
  }
}

// Lets a question inside an action be answered, then takes the lock back for the rest of it
export async function whileAsking(ask) {
  const inside = running;
  const opened = setTimeout(() => { running = false; }, HOLD_MS);
  try { return await ask(); } finally {
    clearTimeout(opened);
    running = inside;
  }
}

document.addEventListener("click", (e) => {
  if (!running || !e.isTrusted) return;
  e.preventDefault();
  e.stopPropagation();
}, true);
