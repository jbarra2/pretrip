// A small in-memory cache for answers from outside services (routes and
// forecasts).
//
// - Each answer is kept for ttlMs.
// - A load still running is shared by every caller that asks for it meanwhile.
// - A failure is not kept, so the next ask tries again.
// - At most `max` answers are held. The oldest is pushed out first, and an
//   answer loaded again counts as new.

export function ttlCache<T>(now: () => Date, ttlMs: number, max: number) {
  const entries = new Map<string, { at: number; value: Promise<T> }>();
  return async function get(key: string, load: () => Promise<T>): Promise<{ value: T; cached: boolean }> {
    const t = now().getTime();
    const hit = entries.get(key);
    // A clock that went back makes the entry unknown-aged: load again.
    if (hit && t >= hit.at && t - hit.at < ttlMs) return { value: await hit.value, cached: true };
    entries.delete(key);
    const value = load();
    entries.set(key, { at: t, value });
    // Oldest first: a Map keeps the order entries were added in.
    while (entries.size > max) entries.delete(entries.keys().next().value as string);
    value.catch(() => {
      if (entries.get(key)?.value === value) entries.delete(key);
    });
    return { value: await value, cached: false };
  };
}
