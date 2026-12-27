let showHint = null;

// The app hands over its toast so hints hidden in title attributes can be shown on touch
export function setHintToast(fn) {
  showHint = fn;
}

export function hint(text) {
  showHint?.(text);
}
