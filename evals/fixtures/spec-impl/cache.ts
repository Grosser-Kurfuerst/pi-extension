export interface CacheOptions {
  maxSize: number;
  defaultTtlMs: number;
  now?: () => number;
}

export interface CacheStats {
  size: number;
  hits: number;
  misses: number;
  evictions: number;
}

export class TtlLruCache<K, V> {
  constructor(_options: CacheOptions) {
    throw new Error("Not implemented");
  }

  set(_key: K, _value: V, _ttlMs?: number): void {
    throw new Error("Not implemented");
  }

  get(_key: K): V | undefined {
    throw new Error("Not implemented");
  }

  has(_key: K): boolean {
    throw new Error("Not implemented");
  }

  delete(_key: K): boolean {
    throw new Error("Not implemented");
  }

  prune(): number {
    throw new Error("Not implemented");
  }

  stats(): CacheStats {
    throw new Error("Not implemented");
  }
}
