// How often somebody does the small things nobody pays a row for: marking read, writing, reacting.
//
// ⚠️ Counted in memory, so each copy of the Worker counts for itself and forgets when it ends. It
// stops an app gone wrong and a careless script. What must hold is counted in the database: db.ts,
// countToday.

const MINUTE = 60_000, MOST_KNOWN = 5000;
const counted = new Map<string, { from: number; times: number }>();

/** Counts one more in this minute, or says that is enough. */
export function inPace(characterId: number, what: string, perMinute: number, now = Date.now()): boolean {
  const key = `${characterId} ${what}`, had = counted.get(key);
  if (!had || now - had.from >= MINUTE) {
    if (counted.size >= MOST_KNOWN) counted.clear();
    counted.set(key, { from: now, times: 1 });
    return true;
  }
  return ++had.times <= perMinute;
}
