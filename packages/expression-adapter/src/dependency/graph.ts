/**
 * 平台侧依赖图（§8.2/§8.3，F-52/F-60/F-74；§19 第二阶段硬交付）。
 *
 * 归属裁定：Core 只交付 DependencyDescriptor 与 DependencyTracker（读侧），图、反向索引、
 * 拓扑排序与环检测全部在平台侧（本模块）。DEPENDENCY_CYCLE 由本模块构造，**不经过 Core 任何管线**
 * （F-74 四条口径：compile/evaluate 永不返回该码、不产出 Diagnostic、phase='semantic' 读作
 * 「编译期结论、发布前必须解决」的分类归属、必填字段填满且 expressionId 取环路起点）。
 *
 * 契约衔接（ADR-0003 登记）：冻结的 register(expressionId, deps) 只携带读侧依赖，
 * 而 §8.2 示意图与 cyclePath=['expr-a','expr-b','expr-a'] 要求表达式间成环可判——环必须经
 * 「A 写路径 p、B 读 p」的写侧信息才能成立。故本实现给 register 增加**可选第三参 writes**
 * （写目标清单）；两参调用与冻结签名完全兼容，不传 writes 的表达式只做读侧登记、不参与环的写边。
 *
 * 租户隔离（§8.3 规则 5）：一个实例就是一个租户的图——工厂要求显式 tenantId，
 * 实例间不共享任何边/队列/索引；跨租户复用实例属宿主装配错误，本层不做跨实例判据。
 *
 * 降级口径（§8.3 规则 6）：增量调度可以不接（宿主拿 invalidate 返回做全量重算也行），
 * 但 register 的成环检查不可豁免——本模块的环检测是发布前检查，不依赖运行时。
 */
import type { DependencyDescriptor, ExpressionError, Result } from '@lowcode-expr/core';
import { err, makeError, ok } from '@lowcode-expr/core';

/** 一条数据路径坐标（命名空间 + 路径段），写目标与失效入口共用。 */
export interface DataPath {
  /** 命名空间名（§3.3）。 */
  readonly namespace: string;
  /** 路径段序列：字符串键与数组下标混排（§5.4 折叠后的完整实际路径）。 */
  readonly path: readonly (string | number)[];
}

/**
 * 平台侧依赖图实例接口：冻结四方法（§8.3 L2288–2297）+ 写侧/轮次扩展。
 * 扩展方法不改变冻结签名的行为：两参 register、单条 invalidate 的语义与文档逐字一致。
 */
export interface PlatformDependencyGraph {
  /**
   * 注册静态依赖边（唯一静态输入 = 编译产物 dependencies，§8.3 规则 2）。
   * 成环即整批拒绝（不写入半条边）：返回 DEPENDENCY_CYCLE（phase='semantic'，retryable=false，
   * details.cyclePath 为 'a > b > a' 串，expressionId 取环路起点——字典序最小，T2-DEP-06④）。
   * 同一 expressionId 重复注册按**替换**处理（重编译/动态补边场景，ADR-0003 登记）。
   * @param writes 可选写目标：本表达式计算结果提交到的数据路径（§8.2 示意图的右半段）
   */
  register(expressionId: string, deps: readonly DependencyDescriptor[], writes?: readonly DataPath[]): Result<void>;
  /**
   * 写入入口（Adapter 在数据写入成功后调用；调用前必须已推进 version——§8.3 规则 1 的写侧顺序）。
   * 命中判据 = 双向前缀（F-60）：依赖路径以 p 为前缀，或 p 以依赖路径为前缀；全等匹配判失败。
   * 命中是**直接命中**（依赖路径与 p 有前缀关系），不做传递闭包——写者重算后的写回路径
   * 由宿主再次 invalidate 传播（轮内去抖保证同一表达式一轮只返回一次）。
   * 返回本轮需重算的表达式，已按拓扑序（写者先于读者）；轮内已返回过的表达式不再重复返回（规则 3 防自激）。
   */
  invalidate(namespace: string, path: readonly (string | number)[]): readonly string[];
  /**
   * 批量写入入口（第三阶段批 3 扩展，§8.3 规则 3「同一轮多条 invalidate 合并为一次重算队列
   * 并按拓扑序执行」的调度器载体）：多个写目标的命中**并集**按全图拓扑序一次性返回。
   * 刻意不是逐条 invalidate 结果的 concat——跨队列拼接会破坏全局拓扑序（写者落在读者之后），
   * 配合轮内抑制会产生「读者先算、写者后算、读者被抑制不再重算」的 glitch。
   * 轮内抑制与单条 invalidate 同口径（roundReturned 共享）；冻结四方法签名与行为不变。
   * @param writes 本轮初始写目标清单（宿主已逐条推进 version）
   */
  invalidateMany(writes: readonly DataPath[]): readonly string[];
  /** 反向索引查询（影响分析、诊断用）：双向前缀命中集合，按 expressionId 字典序返回。 */
  dependentsOf(namespace: string, path: readonly (string | number)[]): readonly string[];
  /** 显式环检测：无环 null；有环返回闭合环路（首尾同一 expressionId，起点字典序最小）。 */
  detectCycle(): readonly string[] | null;
  /**
   * 开启一轮重算（§8.3 规则 3 的批量去抖载体）：轮内多条 invalidate 的命中合并进同一队列，
   * 已返回的表达式在本轮内不再返回——重算结果写回触发的 invalidate 不会把同一表达式再拉进队列。
   */
  beginRound(): void;
  /** 关闭本轮：清空轮内已返回集合。未开启轮次时每条 invalidate 自成一轮（无跨调用抑制）。 */
  endRound(): void;
}

/** 图节点键：表达式节点与数据路径节点二分（环检测与拓扑序共用同一张有向图）。 */
function exprKey(id: string): string { return 'e:' + id; }
function pathKey(ns: string, path: readonly (string | number)[]): string { return 'p:' + ns + ':' + JSON.stringify(path); }

/** 双向前缀命中（F-60）：命名空间相等且任一侧是另一侧的前缀。 */
function prefixHit(dep: DataPath, ns: string, path: readonly (string | number)[]): boolean {
  if (dep.namespace !== ns) return false;
  const a = dep.path, b = path;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true; // 前 n 段全等 ⇒ 短侧是长侧前缀（含全等）
}

/** 环路归一（T2-DEP-06④）：旋转到字典序最小 expressionId 起点；两邻接方向取次小者保证四端确定。 */
function normalizeCycle(ids: readonly string[]): readonly string[] {
  // ids 是 DFS 栈截出的环（不含重复闭合点），先找最小起点
  let start = 0;
  for (let i = 1; i < ids.length; i++) {
    if (ids[i] < ids[start]) start = i;
  }
  const rotated = [...ids.slice(start), ...ids.slice(0, start)];
  // 方向归一：环可顺/逆时针遍历，取第二个节点字典序较小的方向（文档只冻结起点，方向是补充确定性口径）
  if (rotated.length > 2) {
    const fwd = rotated[1];
    const bwd = rotated[rotated.length - 1];
    if (bwd < fwd) rotated.splice(1, rotated.length - 1, ...rotated.slice(1).reverse());
  }
  return Object.freeze([...rotated, rotated[0]]);
}

/**
 * 构造一个租户的依赖图实例。tenantId 仅作审计归属标签（§7.7），不参与边判据；
 * 空串拒绝（fail-closed：租户 ID 必须来自可信平台上下文）。
 */
export function createDependencyGraph(tenantId: string): PlatformDependencyGraph {
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    throw new TypeError('tenantId must be a non-empty string');
  }

  /** 每表达式的登记态：读侧描述符 + 写目标。替换式重注册整枚覆盖。 */
  interface Entry { deps: readonly DependencyDescriptor[]; writes: readonly DataPath[]; }
  const entries = new Map<string, Entry>();
  /** 轮内已返回集合（规则 3 防自激）；null 表示不在轮中。 */
  let roundReturned: Set<string> | null = null;

  /** 由当前登记态构建有向邻接表：写者 → 写路径 → 读者（数据流方向即重算拓扑方向）。 */
  function buildAdjacency(extra?: { id: string; entry: Entry }): Map<string, string[]> {
    const adj = new Map<string, string[]>();
    const addEdge = (from: string, to: string) => {
      const list = adj.get(from);
      if (list) list.push(to); else adj.set(from, [to]);
      if (!adj.has(to)) adj.set(to, []);
    };
    const all: Array<[string, Entry]> = [...entries.entries()];
    if (extra) {
      // 试装：同 id 旧登记先剔除（替换语义），新登记加入——环检测在试装副本上做，不动真图
      const filtered = all.filter(([id]) => id !== extra.id);
      filtered.push([extra.id, extra.entry]);
      return buildFrom(filtered);
    }
    return buildFrom(all);

    function buildFrom(list: Array<[string, Entry]>): Map<string, string[]> {
      const readers = new Map<string, string[]>(); // pathKey → 读者表达式键
      for (const [id, entry] of list) {
        const ek = exprKey(id);
        if (!adj.has(ek)) adj.set(ek, []);
        for (const dep of entry.deps) {
          const pk = pathKey(dep.namespace, dep.path);
          const rs = readers.get(pk);
          if (rs) rs.push(ek); else readers.set(pk, [ek]);
        }
        for (const w of entry.writes) {
          addEdge(ek, pathKey(w.namespace, w.path));
        }
      }
      for (const [pk, rs] of readers) {
        for (const ek of rs) addEdge(pk, ek);
      }
      return adj;
    }
  }

  /** DFS 找环：返回表达式投影的闭合环路（归一后），无环 null。 */
  function findCycle(adj: Map<string, string[]>): readonly string[] | null {
    const color = new Map<string, 0 | 1 | 2>(); // 白/灰/黑
    const stack: string[] = [];
    let found: readonly string[] | null = null;
    const keys = [...adj.keys()].sort(); // 确定性遍历序
    for (const root of keys) {
      if (found) break;
      if ((color.get(root) ?? 0) !== 0) continue;
      // 迭代 DFS（深图不爆栈）：帧 = [节点, 子节点游标]
      const frames: Array<[string, number]> = [[root, 0]];
      color.set(root, 1);
      stack.push(root);
      while (frames.length > 0 && !found) {
        const [node, idx] = frames[frames.length - 1];
        const children = adj.get(node) ?? [];
        if (idx >= children.length) {
          color.set(node, 2);
          frames.pop();
          stack.pop();
          continue;
        }
        frames[frames.length - 1][1] = idx + 1;
        const next = children[idx];
        const c = color.get(next) ?? 0;
        if (c === 0) {
          color.set(next, 1);
          stack.push(next);
          frames.push([next, 0]);
        } else if (c === 1) {
          // 回边：栈上 next 首次出现处到栈顶即环；投影出表达式节点（路径节点不参与 cyclePath）
          const at = stack.indexOf(next);
          const loop = stack.slice(at);
          const ids = loop.filter((k) => k.startsWith('e:')).map((k) => k.slice(2));
          if (ids.length >= 2) { found = normalizeCycle(ids); }
          else if (ids.length === 1) {
            // 自环（表达式读写同一路径）：单表达式环，cyclePath = a > a
            found = Object.freeze([ids[0], ids[0]]);
          }
        }
      }
    }
    return found;
  }

  /** 全图拓扑序（Kahn，字典序 tie-break 保证确定）：写者先于读者。环不可能存在（register 已拦）。 */
  function topoOrder(): string[] {
    const adj = buildAdjacency();
    const indeg = new Map<string, number>();
    for (const [node, children] of adj) {
      if (!indeg.has(node)) indeg.set(node, 0);
      for (const c of children) indeg.set(c, (indeg.get(c) ?? 0) + 1);
    }
    const ready = [...indeg.entries()].filter(([, d]) => d === 0).map(([k]) => k).sort();
    const order: string[] = [];
    while (ready.length > 0) {
      const node = ready.shift()!;
      order.push(node);
      for (const c of adj.get(node) ?? []) {
        const d = (indeg.get(c) ?? 0) - 1;
        indeg.set(c, d);
        if (d === 0) {
          // 插入保持有序（规模小，线性插入足够；图规模受表达式数约束）
          const at = ready.findIndex((k) => k > c);
          if (at === -1) ready.push(c); else ready.splice(at, 0, c);
        }
      }
    }
    return order.filter((k) => k.startsWith('e:')).map((k) => k.slice(2));
  }

  /** 命中集合：双向前缀 + dynamic 命名空间级扩大（§8.3 规则 2「补边前不得漏失效」）。 */
  function hits(ns: string, path: readonly (string | number)[]): Set<string> {
    const out = new Set<string>();
    for (const [id, entry] of entries) {
      let hit = false;
      for (const dep of entry.deps) {
        if (prefixHit({ namespace: dep.namespace, path: dep.path }, ns, path)) { hit = true; break; }
        // dynamic 描述符：具体路径未补全前按命名空间级扩大失效范围（宁可扩大不能漏报，§5.4 规则 6）
        if (dep.dynamic && dep.namespace === ns) { hit = true; break; }
      }
      if (hit) out.add(id);
    }
    return out;
  }

  return {
    register(expressionId, deps, writes = []): Result<void> {
      if (typeof expressionId !== 'string' || expressionId.length === 0) {
        throw new TypeError('expressionId must be a non-empty string');
      }
      if (!Array.isArray(deps) || !Array.isArray(writes)) {
        throw new TypeError('deps and writes must be arrays');
      }
      for (const dep of deps) {
        if (dep === null || typeof dep !== 'object' || typeof dep.namespace !== 'string'
          || !Array.isArray(dep.path) || typeof dep.dynamic !== 'boolean' || dep.access !== 'read') {
          throw new TypeError('malformed DependencyDescriptor');
        }
      }
      for (const w of writes) {
        if (w === null || typeof w !== 'object' || typeof w.namespace !== 'string' || !Array.isArray(w.path)) {
          throw new TypeError('malformed DataPath in writes');
        }
      }
      const entry: Entry = { deps: [...deps], writes: [...writes] };
      // 试装副本上检环：成环整批拒绝，真图零写入（§8.3「不写入半条边」）
      const cycle = findCycle(buildAdjacency({ id: expressionId, entry }));
      if (cycle) {
        const error: ExpressionError = makeError('DEPENDENCY_CYCLE', 'semantic',
          'dependency cycle detected at publish-time registration',
          { details: { cyclePath: cycle.join(' > ') } });
        error.expressionId = cycle[0]; // F-74④：expressionId 取环路起点（归一后字典序最小）
        return err(error);
      }
      entries.set(expressionId, entry);
      return ok(undefined);
    },

    invalidate(namespace, path): readonly string[] {
      const hit = hits(namespace, path);
      if (roundReturned) {
        for (const id of roundReturned) hit.delete(id); // 轮内已返回 ⇒ 不再重复（防自激）
      }
      const order = topoOrder().filter((id) => hit.has(id));
      if (roundReturned) {
        for (const id of order) roundReturned.add(id);
      }
      return Object.freeze(order);
    },

    invalidateMany(writes): readonly string[] {
      // 并集命中（复用单条 invalidate 的同一把 hits 尺），再按全图拓扑序过滤——
      // 与逐条 concat 的差异是跨写目标的全局序（规则 3 的「合并为一队列按拓扑序」）
      const hit = new Set<string>();
      for (const w of writes) {
        for (const id of hits(w.namespace, w.path)) hit.add(id);
      }
      if (roundReturned) {
        for (const id of roundReturned) hit.delete(id);
      }
      const order = topoOrder().filter((id) => hit.has(id));
      if (roundReturned) {
        for (const id of order) roundReturned.add(id);
      }
      return Object.freeze(order);
    },

    dependentsOf(namespace, path): readonly string[] {
      return Object.freeze([...hits(namespace, path)].sort());
    },

    detectCycle(): readonly string[] | null {
      return findCycle(buildAdjacency());
    },

    beginRound(): void {
      roundReturned = new Set();
    },

    endRound(): void {
      roundReturned = null;
    },
  };
}