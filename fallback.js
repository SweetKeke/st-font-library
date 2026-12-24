// Per-primary, ordered, non-recursive font fallbacks. Missing is not a reset.
export function readFallback(value) {
  if (!value || typeof value !== 'object' || typeof value.enabled !== 'boolean' || !Array.isArray(value.ids)) return undefined;
  return { ...(value.fixed === false ? {fixed:false} : {}), enabled: value.enabled, ids: [...new Set(value.ids.filter(id => typeof id === 'string' && id))] };
}

export function fallbackFor(value, ownerId, validIds, remap) {
  const fallback = readFallback(value);
  if (!fallback) return undefined;
  const ids = fallback.ids.map(id => remap ? remap.get(id) : id)
    .filter(id => id && id !== ownerId && validIds.has(id));
  return { ...fallback, ids: [...new Set(ids)] };
}

export function pruneFallbacks(entries) {
  const ids = new Set(entries.map(entry => entry.id));
  for (const entry of entries) {
    const fallback = fallbackFor(entry.fallback, entry.id, ids);
    if (fallback) entry.fallback = fallback;
    else delete entry.fallback;
  }
}
