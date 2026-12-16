/**
 * LRU 缓存载体（§8.4 缓存上限与淘汰，第三阶段批 2）。
 * 冻结判据：EngineOptions.maxCacheEntries（缺省 10000）同时约束编译缓存与结果缓存，
 * 按 LRU 淘汰，且**不得淘汰正在执行的条目**——引擎侧把编译/结果两池合建在本载体上
 * （统一插入序即跨池 LRU），「正在执行」由 pin/unpin 引用计数表达：
 * 同步执行是单线程原子段（求值期间不可能发生淘汰，无需 pin）；异步执行跨 await，
 * evaluateAsync 在 begin 后 pin 产物的编译键、finally 里 unpin（ADR-0004 裁定）。
 * 全 pin 时允许临时越限（宁可超容量也不淘汰在飞条目——越限是内存水位问题，
 * 淘汰在飞条目是正确性问题，§8.4 把后者写死为禁令）。
 * 载体未冻结（文档只冻结键构成/失效/上限/淘汰策略），Map 插入序即 LRU 序是实现自选。
 */

/**
 * 字符串键 LRU 缓存。get 刷新近用性（delete+set 移到 Map 尾），set 触发越限淘汰。
 * pin 计数可重入（同键多次 pin 需等量 unpin），对不存在的键 pin 也合法——
 * 异步执行先 pin 后查缓存时条目可能尚未写入，淘汰扫描照样跳过该键。
 */
export interface LruCache<V> {
  /** 命中返回值并刷新近用性；未命中 undefined（不刷新任何序） */
  get(key: string): V | undefined;
  /** 写入/更新并移到最近使用端；越过 maxEntries 时从最旧端淘汰未 pin 条目 */
  set(key: string, value: V): void;
  /** 在飞保护引用 +1；淘汰扫描跳过计数 > 0 的键 */
  pin(key: string): void;
  /** 在飞保护引用 -1（到 0 删除计数条目）；未 pin 的键调用为无操作 */
  unpin(key: string): void;
  /** 当前条目数（含 pin 中的条目；EngineStats.cacheSize 的对账源） */
  readonly size: number;
  /** 清空全部条目与 pin 计数（dispose 生命周期用） */
  clear(): void;
}

/**
 * 构造一个 LRU 缓存。maxEntries 必须 ≥ 1（装配期已校验，这里不再设第二道闸）。
 * 淘汰策略：从 Map 最旧端线性扫描，删除第一个未 pin 的键，循环直到 size ≤ maxEntries
 * 或剩余全 pin（后者允许临时越限，见文件头注）。最坏 O(n) 扫描只发生在连续越限写入时，
 * 低代码场景的命中主导路径是 O(1)。
 *
 * @param maxEntries 容量上限（引擎级 maxCacheEntries 生效值，编译+结果共享）
 */
export function createLruCache<V>(maxEntries: number): LruCache<V> {
  const map = new Map<string, V>();
  const pins = new Map<string, number>();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const v = map.get(key)!;
      map.delete(key);
      map.set(key, v);
      return v;
    },
    set(key, value) {
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      if (map.size <= maxEntries) return;
      for (const k of map.keys()) {
        if (map.size <= maxEntries) break;
        if ((pins.get(k) ?? 0) > 0) continue;
        map.delete(k);
      }
    },
    pin(key) {
      pins.set(key, (pins.get(key) ?? 0) + 1);
    },
    unpin(key) {
      const n = pins.get(key) ?? 0;
      if (n <= 1) pins.delete(key);
      else pins.set(key, n - 1);
    },
    get size() {
      return map.size;
    },
    clear() {
      map.clear();
      pins.clear();
    },
  };
}