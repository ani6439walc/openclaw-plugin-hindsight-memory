const MAX_TRACKED_SESSIONS = 10_000;
export function setCappedMapValue<K, V>(map: Map<K, V>, key: K, value: V) {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_TRACKED_SESSIONS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}
export function readCached<K, V>(map: Map<K, V>, key: K) {
  const value = map.get(key);
  if (value !== undefined) setCappedMapValue(map, key, value);
  return value;
}
