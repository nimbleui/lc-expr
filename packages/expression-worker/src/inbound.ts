/**
 * §7.6.1 硬性约束 8「入站载荷由接收侧复校」（F-80）——三条判据的机器实现。
 *
 * 为什么必须运行期判：postMessage 走结构化克隆，TypeScript 类型在接收侧不存在，
 * value/stats 都只是发送侧的自述（T2-WORKER-09⑥：as 断言下畸形值照样编译通过）。
 *
 * 分码边界（L2204）：字段齐全但载荷内容非法（值模型/数值域/枚举域）→ INVALID_EXPRESSION_VALUE；
 * 结构本身不合规（未知 type、缺必填字段、code 不在 53 码集合、phase 越界）→ WORKER_PROTOCOL_MISMATCH。
 * 同一条消息两类问题都有时按结构判——结构都不成立就谈不上载荷内容。
 *
 * 处置六条（调用方承载，本模块只给判据）：整条丢弃、INVALID_EXPRESSION_VALUE + 四键标量 details、
 * span 省略（规则 9 第 1 级 none）、回传读数不进本端账本、不重放不降级重算、不 terminate 实例。
 */
import type { ExecutionLimits, ExecutionStats } from '@lowcode-expr/core';
import { ALL_ERROR_CODES, ERROR_META, validateValue } from '@lowcode-expr/core';

/** 入站违规描述：field 是违规字段名，reason 二分（值模型 / 读数域），全标量可进 details。 */
export interface InboundViolation {
  readonly field: string;
  readonly reason: 'value-model' | 'stats-range';
}

/**
 * 判据一：入站 value 过 §9.1 规则 1~4，规模判定用**本次执行下发的 eval.limits**
 * （不采信对端自述的 limits——判定权不得交回对端，F-65 理由②同源）。
 * 复用 Core 的 validateValue 同一实现（§9.1 规则 8 第⑤入口），不另写一份值判据。
 */
export function checkInboundValue(value: unknown, limits: ExecutionLimits): InboundViolation | null {
  const violation = validateValue(value, limits);
  return violation ? { field: 'value', reason: 'value-model' } : null;
}

/** stats 九项 ↔ eval.limits 上限项的对账表（L2190–2202 逐行；行集合 = keyof ExecutionStats）。 */
const STATS_LIMIT_PAIRS: ReadonlyArray<{ field: keyof ExecutionStats; limit: keyof ExecutionLimits }> = [
  { field: 'steps', limit: 'maxSteps' },
  { field: 'functionCalls', limit: 'maxFunctionCalls' },
  { field: 'functionCost', limit: 'maxFunctionCost' },
  { field: 'callbackInvocations', limit: 'maxCallbackInvocations' },
  { field: 'contextReads', limit: 'maxContextReads' },
  { field: 'materializedBytes', limit: 'maxMaterializedBytes' },
  { field: 'maxDepthReached', limit: 'maxDepth' },
];

/** ExecutionStats.cacheHit 的封闭取值域（不得与 CompileResult.cacheHit 的 'parse' 混用，T2-WORKER-09⑦）。 */
const EXEC_CACHE_HITS: readonly string[] = ['none', 'compile', 'result'];

/**
 * 判据二：入站 stats 过域与上限对账，九项一个不漏。
 * - 七个计数项：有限非负整数且 ≤ eval.limits 对应上限（steps 在 cacheHit:'result' 时可为 0，不要求 ≥1；
 *   functionCost 不判 ≥ functionCalls——cost:0 是合法注册）；
 * - elapsedMs：有限且 ≥0，允许非整数，**不设上界**（对端墙钟，本端没有能判它非法的量）；
 * - cacheHit：三值封闭域。
 * 缺字段按违规判（行集合与 keyof ExecutionStats 双向差集为空是机器判据，T2-WORKER-09②）。
 */
export function checkInboundStats(stats: unknown, limits: ExecutionLimits): InboundViolation | null {
  if (stats === null || typeof stats !== 'object') return { field: 'stats', reason: 'stats-range' };
  const s = stats as Record<string, unknown>;
  for (const { field, limit } of STATS_LIMIT_PAIRS) {
    const v = s[field];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > limits[limit]) {
      return { field, reason: 'stats-range' };
    }
  }
  const elapsed = s.elapsedMs;
  if (typeof elapsed !== 'number' || !Number.isFinite(elapsed) || elapsed < 0) {
    return { field: 'elapsedMs', reason: 'stats-range' };
  }
  if (typeof s.cacheHit !== 'string' || !EXEC_CACHE_HITS.includes(s.cacheHit)) {
    return { field: 'cacheHit', reason: 'stats-range' };
  }
  return null;
}

/** error 分支复校结论：ok / structural（→WORKER_PROTOCOL_MISMATCH）/ content（→INVALID_EXPRESSION_VALUE）。 */
export type InboundErrorVerdict = 'ok' | 'structural' | 'content';

const PIPELINE_PHASES: readonly string[] = ['lex', 'parse', 'semantic', 'type', 'security', 'artifact', 'execute', 'function'];

/**
 * 判据三：入站 error 按 §13.2 必填字段与取值域判——
 * code ∈ 附录 E 53 码、phase ∈ PipelinePhase 且落在该码 ERROR_META.phases 内、
 * retryable 与附录 E 该行一致（以上结构面）；details 只能是标量（内容面，§13.2 规则 3）。
 */
export function checkInboundError(error: unknown): InboundErrorVerdict {
  if (error === null || typeof error !== 'object') return 'structural';
  const e = error as Record<string, unknown>;
  if (typeof e.code !== 'string' || !(ALL_ERROR_CODES as readonly string[]).includes(e.code)) return 'structural';
  const meta = ERROR_META[e.code as keyof typeof ERROR_META];
  if (typeof e.phase !== 'string' || !PIPELINE_PHASES.includes(e.phase)) return 'structural';
  if (!(meta.phases as readonly string[]).includes(e.phase)) return 'structural';
  if (e.retryable !== meta.retryable) return 'structural';
  if (typeof e.message !== 'string') return 'structural';
  if (e.details !== undefined) {
    if (e.details === null || typeof e.details !== 'object') return 'content';
    for (const v of Object.values(e.details as Record<string, unknown>)) {
      const t = typeof v;
      if (t !== 'string' && t !== 'number' && t !== 'boolean') return 'content';
    }
  }
  return 'ok';
}