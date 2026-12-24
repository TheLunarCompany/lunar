/**
 * Runs `fn` once per key and keeps the result for the life of the process, so
 * use it only for data that never changes and a bounded set of keys.
 *
 * Calls that overlap share one run. A failed run is not kept: the next call
 * tries again.
 */
export function memoizeAsync<K extends string | number, V>(
  fn: (key: K) => Promise<V>,
): (key: K) => Promise<V> {
  const results = new Map<K, Promise<V>>();
  return (key) => {
    const memoized = results.get(key);
    if (memoized) return memoized;
    const result = fn(key);
    results.set(key, result);
    result.catch(() => results.delete(key));
    return result;
  };
}
