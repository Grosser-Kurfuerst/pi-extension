# 技术方案：TtlLruCache

请在 `cache.ts` 中实现一个内存级的带过期时间（TTL）与容量上限（LRU 淘汰）的缓存类 `TtlLruCache<K, V>`。

## 1. 接口定义

已给出类型骨架，需保持导出名与签名不变：

```ts
export interface CacheOptions {
  maxSize: number;      // 必须为正整数（>= 1），否则构造时抛 RangeError
  defaultTtlMs: number; // 必须为正数（> 0），否则构造时抛 RangeError
  now?: () => number;   // 可选时钟函数，默认 () => Date.now()
}

export interface CacheStats {
  size: number;      // 当前未过期的有效条目数
  hits: number;      // get 命中次数
  misses: number;    // get 未命中次数（含命中但已过期）
  evictions: number; // 因容量满触发 LRU 淘汰的次数（不含过期清理）
}
```

## 2. 行为规范

1. **`set(key: K, value: V, ttlMs?: number): void`**
   - 若传入 `ttlMs`，必须为正数（`> 0`），否则抛 `RangeError`；未传时使用 `defaultTtlMs`。
   - 写入过期时间戳 `expiresAt = now() + ttl`。
   - 若 `key` 已存在：更新值与 `expiresAt`，并将其刷新为最近使用（MRU），不计入 `evictions`。
   - 若 `key` 不存在：在插入前先清理已过期条目；若清理后容量仍达到 `maxSize`，则淘汰最久未使用（LRU）的条目，且 `evictions += 1`。
2. **`get(key: K): V | undefined`**
   - 不存在：`misses += 1`，返回 `undefined`。
   - 存在但已过期（`now() >= expiresAt`）：删除该条目，`misses += 1`，返回 `undefined`。
   - 存在且未过期：刷新为最近使用（MRU），`hits += 1`，返回对应值。
3. **`has(key: K): boolean`**
   - 仅判断是否存在且未过期（过期则顺手清理），**不改变** `hits`/`misses` 计数，也**不刷新** LRU 顺序。
4. **`delete(key: K): boolean`**
   - 删除指定 key，若删除前存在且未过期返回 `true`，否则返回 `false`。
5. **`prune(): number`**
   - 主动清理全部已过期条目，返回本次清理的条目数量（不计入 `evictions`）。
6. **`stats(): CacheStats`**
   - 返回当前有效（未过期）条目数 `size` 及累计 `hits`、`misses`、`evictions`。
7. **复杂度要求**
   - `get`、`set`（不含全量过期扫描路径）、`delete` 均利用 JS `Map` 插入顺序实现 $O(1)$ 的 LRU 刷新与淘汰。
