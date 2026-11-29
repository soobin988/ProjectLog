// Bound retained strings, including both blob contents and serialized tree metadata.
function createGitHubCache(maxBytes = 8 * 1024 * 1024) {
  const entries = new Map(), pending = new Map();
  let bytes = 0;
  function remove(key) { const entry = entries.get(key); if (entry) { bytes -= entry.bytes; entries.delete(key); } }
  function prune() { for (const [key, entry] of entries) if (entry.expires <= Date.now()) remove(key); }
  return {
    async getOrLoad(key, load, ttl) {
      prune();
      const hit = entries.get(key);
      if (hit) { entries.delete(key); entries.set(key, hit); return hit.value; }
      if (pending.has(key)) return pending.get(key);
      const request = Promise.resolve().then(load).then(value => {
        const size = value.length * 2;
        remove(key);
        if (size <= maxBytes) {
          while (entries.size && (bytes + size > maxBytes || entries.size >= 256)) remove(entries.keys().next().value);
          entries.set(key, { value, bytes: size, expires: Date.now() + ttl }); bytes += size;
        }
        return value;
      }).finally(() => pending.delete(key));
      pending.set(key, request);
      return request;
    },
    stats() { prune(); return { bytes, entries: entries.size, pending: pending.size, maxBytes }; }
  };
}
const configured = Number(process.env.PROJECT_LOG_GITHUB_CACHE_BYTES);
const cache = createGitHubCache(Number.isSafeInteger(configured) && configured >= 1024 * 1024 && configured <= 32 * 1024 * 1024 ? configured : undefined);
module.exports = { cache, createGitHubCache };
