// An amount and its unit ride together: both filled or both empty. This resolves the two
// inputs into what the backend stores, or an error the caller shows and stops on. Kept out
// of UnitPicker.jsx so that file exports only its component, which keeps Fast Refresh happy.
export const MAX_AMOUNT = 999;
const overMax = `A unit amount can be at most ${MAX_AMOUNT}.`;

// Holds each typed number to the cap, with the message to show when one was over it
export function capAmount(typed) {
  const capped = typed.split("/").map(s => Number(s) > MAX_AMOUNT ? String(MAX_AMOUNT) : s).join("/");
  return { value: capped, error: capped === typed ? null : overMax };
}

// Splits a typed "a/b" into its value and its text, which is kept as typed for display
function parseFraction(value) {
  if (typeof value !== "string" || !value.includes("/")) return { value, fraction: null };
  const parts = value.split("/").map(s => s.trim());
  const [a, b] = parts;
  // Exactly one number on each side, so 1/2/3 or 3/ is refused rather than read as part of it
  const num = parts.length === 2 && a !== "" ? Number(a) : NaN;
  const den = parts.length === 2 && b !== "" ? Number(b) : NaN;
  if (!(num > 0) || !(den > 0)) return { error: "A fraction needs a number above 0 on top and bottom, like 11/19." };
  if (a.length > 4 || b.length > 4) return { error: "Keep each side of a fraction to 4 digits, like 11/19." };
  if (num / den > MAX_AMOUNT) return { error: overMax };
  return { value: String(num / den), fraction: `${a}/${b}` };
}

export function resolveUnitPair(value, variantId) {
  const { value: parsed, fraction, error } = parseFraction(value);
  if (error) return { error };
  value = parsed;
  const hasValue = value !== "" && value !== null && value !== undefined && !Number.isNaN(parseFloat(value));
  const num = hasValue ? parseFloat(value) : null;
  const hasUnit = variantId !== null && variantId !== undefined;
  if (hasValue && num <= 0) return { error: "A unit amount has to be more than 0." };
  if (hasValue && !hasUnit) return { error: "Pick a unit for the amount you entered." };
  if (hasUnit && !hasValue) return { error: "Enter an amount to go with the unit." };
  return { numValue: num, numFraction: hasValue ? fraction : null, variantId: hasUnit ? variantId : null };
}

export function dropBlankPreset(value, variantId, presetId) {
  const blank = value === "" || value === null || value === undefined;
  return blank && presetId != null && variantId === presetId ? null : variantId;
}
