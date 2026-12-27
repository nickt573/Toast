// Open editors register how to save themselves, so leaving by any route can save them first
const savers = new Set();

export function registerSaver(save) {
  savers.add(save);
  return () => { savers.delete(save); };
}

// False when an editor couldn't save, so its text would be lost by leaving
export async function saveOpenEdits() {
  const results = await Promise.all([...savers].map((save) => save()));
  return !results.includes(false);
}
