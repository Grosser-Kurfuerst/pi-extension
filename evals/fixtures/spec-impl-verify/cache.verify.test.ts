import assert from "node:assert/strict";
import test from "node:test";
import { TtlLruCache } from "./cache.ts";

test("validates constructor and ttl options", () => {
  assert.throws(() => new TtlLruCache({ maxSize: 0, defaultTtlMs: 100 }), RangeError);
  assert.throws(() => new TtlLruCache({ maxSize: 1.5, defaultTtlMs: 100 }), RangeError);
  assert.throws(() => new TtlLruCache({ maxSize: 2, defaultTtlMs: 0 }), RangeError);

  const cache = new TtlLruCache<string, number>({ maxSize: 2, defaultTtlMs: 100 });
  assert.throws(() => cache.set("a", 1, -5), RangeError);
});

test("evicts least recently used entry and tracks stats", () => {
  let t = 1000;
  const cache = new TtlLruCache<string, number>({
    maxSize: 2,
    defaultTtlMs: 500,
    now: () => t,
  });

  cache.set("a", 1);
  cache.set("b", 2);
  // Touch 'a' so 'b' becomes LRU
  assert.equal(cache.get("a"), 1);
  // has() must NOT refresh LRU order or affect hits/misses
  assert.equal(cache.has("b"), true);
  assert.equal(cache.has("missing"), false);

  cache.set("c", 3);
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), 1);
  assert.equal(cache.get("c"), 3);

  assert.deepEqual(cache.stats(), {
    size: 2,
    hits: 3,
    misses: 1,
    evictions: 1,
  });
});

test("handles expiration boundary and prefers purging expired entries over LRU eviction", () => {
  let t = 0;
  const cache = new TtlLruCache<string, string>({
    maxSize: 2,
    defaultTtlMs: 100,
    now: () => t,
  });

  cache.set("short", "s", 50);
  cache.set("long", "l", 200);

  // At exact boundary t === 50, 'short' is expired
  t = 50;
  assert.equal(cache.has("short"), false);
  // Inserting 'fresh' should NOT count as an LRU eviction because 'short' expired
  cache.set("fresh", "f");
  assert.equal(cache.get("long"), "l");
  assert.equal(cache.get("fresh"), "f");
  assert.equal(cache.stats().evictions, 0);

  // Overwriting existing key does not evict
  cache.set("long", "l2", 300);
  assert.equal(cache.get("long"), "l2");
  assert.equal(cache.stats().evictions, 0);
});

test("delete and prune return accurate counts for expired vs live entries", () => {
  let t = 10;
  const cache = new TtlLruCache<string, number>({
    maxSize: 3,
    defaultTtlMs: 100,
    now: () => t,
  });

  cache.set("a", 1, 20);
  cache.set("b", 2, 50);
  cache.set("c", 3, 200);

  t = 35; // 'a' expired, 'b' & 'c' live
  assert.equal(cache.delete("a"), false);
  assert.equal(cache.delete("b"), true);
  assert.equal(cache.delete("b"), false);

  cache.set("d", 4, 10); // expires at 45
  t = 50;
  assert.equal(cache.prune(), 1);
  assert.equal(cache.stats().size, 1);
  assert.equal(cache.stats().evictions, 0);
});
