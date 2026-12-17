/**
 * 平台侧增量调度器（§8.3 计算策略，第三阶段批 3；§19 第三阶段「依赖分析和增量计算」的调度腿）。
 *
 * 归属与分工：Core 只交付 descriptor+tracker（读侧记录），图与环检测在第二阶段已交付
 * （dependency/graph.ts，ADR-0003 B4）；本模块是图之上的**传播编排**——把「宿主写入 →
 * invalidate → 拓扑序重算 → 写回 → 再 invalidate」的环收成一个 propagate 调用。
 * 数据写入与 version 推进**不在本模块**：§8.3 规则 1 的写侧顺序（先 version 后 invalidate）
 * 是宿主契约，recompute 回调返回写回目标时宿主必须已完成写入+推版本（本层无法核验版本，
 * 只消费 invalidate 的命中结果；结果缓存的新鲜度复核在 Core 侧按依赖版本三元组做，批 2）。
 *
 * 冻结底线（§8.3 规则 3/6）：一轮一次（轮内已返回的表达式不再返回，防抖动与自激）、
 * 拓扑序（写者先于读者）、成环拒绝在 register（发布前检查，不依赖运行时）。
 * 未冻结自由度（ADR-0004 登记）：推/拉策略、glitch-freedom 强度——本实现取「宿主驱动推模型」：
 * 初始写目标一次 invalidateMany 取全局拓扑队列，重算写回逐条 invalidate 追加（直接命中，
 * 传递传播靠写回环承接，ADR-0003 B4 口径）。**残余 glitch 窗口如实登记**：动态边未补注册前，
 * 拓扑序不含该边，读者可能先于写者重算——规则 2 的「补边前命名空间级扩大失效」只保证不漏
 * 失效、不保证序；宿主应在首轮前注册静态依赖，动态补边改善后续轮次。
 *
 * 异步落地链（§10.1 规则 9，F-64）：canCommit → 注入命名空间 → version → invalidate →
 * 拓扑序重算。本模块承担最后两腿（invalidate → 重算）；canCommit 闸门与值注入属宿主/AsyncRuntime
 * （Core 第一阶段已交付），过期执行的结果不得进入 propagate 的 initialWrites（宿主在 canCommit
 * 为 false 时丢弃，§10.2 规则 4「不报错只记 Trace」）。
 */
import type { DependencyDescriptor, Result } from '@lowcode-expr/core';
import type { DataPath, PlatformDependencyGraph } from './graph';

/**
 * 宿主重算回调的返回形状：一次表达式重算的副作用摘要。
 * writes 与 actualDeps 都是「已发生事实」的回传，不是给调度器的指令——
 * 数据写入/version 推进/求值全在宿主侧完成，调度器只据此编排传播与补边。
 */
export interface RecomputeOutcome {
  /**
   * 本次重算的写回目标（宿主已写入数据并推进 version）。调度器对每条调 invalidate
   * 把直接命中的读者追加进队列；空数组 = 纯读表达式，传播到此支为止。
   */
  writes: readonly DataPath[];
  /**
   * 实际读取依赖（可选，动态补边用，§8.3 规则 2）：表达式含 dynamic 依赖时，宿主从
   * tracker.getDependencies() 取本次执行的实际读取路径回传。调度器据此替换式重注册
   * （graph.register 同 id 按替换，ADR-0003 B4），并在补边前按命名空间级扩大失效。
   * 缺省 = 不补边（静态依赖表达式无需回传）。
   */
  actualDeps?: readonly DependencyDescriptor[];
}

/** 调度器装配选项。 */
export interface SchedulerOptions {
  /** 本租户的依赖图实例（一实例一租户，§8.3 规则 5；跨租户复用属宿主装配错误） */
  graph: PlatformDependencyGraph;
  /**
   * 重算回调：宿主对表达式求值并把结果写回数据层（先推 version 再返回 writes）。
   * 回调抛出异常时 propagate 原样上抛（平台装配边界 fail-closed，不吞异常不降级全量）。
   */
  recompute: (expressionId: string) => RecomputeOutcome;
  /**
   * 单轮传播的重算次数上限（fail-closed 第二道闸：图已在 register 拦环，DAG 传播必然终止，
   * 本上限防宿主回调违约——如写回目标恒命中未处理表达式——导致的无限循环）。
   * 缺省 1000；非正整数拒绝（RangeError，平台装配边界，FlowBudget 同先例）。
   */
  maxRecomputes?: number;
}

/** 一轮传播的结果报告（观测面，宿主用于审计与对账）。 */
export interface PropagationReport {
  /** 实际重算的表达式，按执行序（拓扑序 + 写回追加序） */
  processed: readonly string[];
  /** 动态补边成功次数（替换式重注册） */
  supplemented: number;
  /**
   * 补边成环拒绝记录（fail-closed：register 整批拒绝，旧登记保留，传播继续——
   * 环是发布前检查的判定域，运行期补边撞环不中断本轮重算，宿主据本记录拒绝发布该表达式）。
   */
  cycleRejections: readonly { expressionId: string; cyclePath: string }[];
}

/** 增量调度器实例接口。 */
export interface IncrementalScheduler {
  /**
   * 触发一轮传播：初始写目标（宿主已推进 version）→ 拓扑序重算 → 写回传播 → 队列空。
   * 全程包在 graph.beginRound/endRound 里（规则 3 去抖载体）；endRound 在 finally，
   * 回调抛出也不泄漏轮状态。空入参 = 空轮（processed 空）。
   * @throws RangeError 重算次数超过 maxRecomputes（宿主回调违约的 fail-closed 闸）
   */
  propagate(initialWrites: readonly DataPath[]): PropagationReport;
}

/**
 * 构造一个租户的增量调度器。maxRecomputes 装配期校验（非正整数拒绝）；
 * graph/recompute 必填，缺失即 TypeError（平台装配边界，不进附录 E 码集合）。
 */
export function createIncrementalScheduler(opts: SchedulerOptions): IncrementalScheduler {
  if (opts === null || typeof opts !== 'object') throw new TypeError('SchedulerOptions required');
  if (typeof opts.recompute !== 'function') throw new TypeError('recompute callback required');
  const graph = opts.graph;
  if (graph === null || typeof graph !== 'object' || typeof graph.invalidateMany !== 'function') {
    throw new TypeError('graph with invalidateMany required');
  }
  const maxRecomputes = opts.maxRecomputes ?? 1000;
  if (!Number.isInteger(maxRecomputes) || maxRecomputes < 1) {
    throw new RangeError('maxRecomputes must be a positive integer');
  }

  return {
    propagate(initialWrites): PropagationReport {
      const processed: string[] = [];
      const cycleRejections: { expressionId: string; cyclePath: string }[] = [];
      let supplemented = 0;
      graph.beginRound();
      try {
        // 初始队列：多写目标命中并集按全图拓扑序（invalidateMany，规则 3 的合并语义）
        const queue: string[] = [...graph.invalidateMany(initialWrites)];
        while (queue.length > 0) {
          if (processed.length >= maxRecomputes) {
            throw new RangeError(`propagation exceeded maxRecomputes=${maxRecomputes} (host recompute contract violation)`);
          }
          const id = queue.shift()!;
          const outcome = opts.recompute(id);
          processed.push(id);
          // 动态补边（规则 2）：替换式重注册 + 补边前命名空间级扩大失效。
          // 顺序刻意在写回 invalidate 之前：扩大失效先把「可能漏掉的读者」拉进队列，
          // 再让写回传播叠加——两者都经轮内抑制去重，不会重复重算。
          if (outcome.actualDeps !== undefined) {
            const r: Result<void> = graph.register(id, outcome.actualDeps, outcome.writes);
            if (r.ok) {
              supplemented++;
              // 补边前命名空间级扩大（规则 2）：actualDeps 只对含动态读取的表达式回传，
              // 其命名空间即「发生过动态读取」的命名空间——补进来的精确边是静态的（dynamic=false），
              // 不得按 d.dynamic 过滤（那样扩大永不触发）；同命名空间的其他静态读者一并拉进队列。
              const nsExpanded = new Set<string>();
              for (const d of outcome.actualDeps) {
                if (!nsExpanded.has(d.namespace)) {
                  nsExpanded.add(d.namespace);
                  queue.push(...graph.invalidate(d.namespace, []));
                }
              }
            } else {
              cycleRejections.push({ expressionId: id, cyclePath: String(r.error.details?.cyclePath ?? '') });
            }
          }
          // 写回传播：宿主已写数据+推版本，逐条 invalidate 取直接命中追加队列
          for (const w of outcome.writes) {
            queue.push(...graph.invalidate(w.namespace, w.path));
          }
        }
        return { processed: Object.freeze(processed), supplemented, cycleRejections: Object.freeze(cycleRejections) };
      } finally {
        graph.endRound();
      }
    },
  };
}