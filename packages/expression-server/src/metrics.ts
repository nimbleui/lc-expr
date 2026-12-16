/**
 * 运行时性能监控聚合（§13.3 可观测字段 / §18.4 性能指标 / §19 第四阶段「安全审计和性能监控」）。
 *
 * 定位：服务端运行时每次响应（ok / compile-error / context-error / runtime-error / rejected）
 * 产出一条 ExecutionObservation；本模块按租户分桶、在每租户的环形窗口内聚合计数、错误率、
 * 延迟分位（p50 / p95 / max / avg）、预算消耗（steps / functionCalls / functionCost）与缓存命中率。
 *
 * 口径：
 *  - **按租户隔离**：每租户独立窗口，`snapshot(tenantId)` 只读本租户样本，`snapshotAll()` 返回
 *    按租户分键的快照，不产出跨租户混合数字（§7.7 隔离面）；
 *  - **有界内存**：每租户只保留最近 `maxSamplesPerTenant` 条（缺省 1000），超出淘汰最旧条目；
 *  - **分位数口径**：最近秩法（nearest-rank）——升序排序后取下标 `ceil(p·n)−1`，空样本返回 0；
 *  - **监控与审计分离**：监控记录**全部**执行（含成功），不受 D.5 成功采样率影响；审计仍按
 *    「失败/拒绝 100% + 成功按 traceId 采样」写入（`ServerAuditOptions`）。
 *  - 监控面故障不得影响求值：运行时调用 `record` 时捕获并忽略异常（与审计 sink 同口径）。
 */
import type {
  ExecutionObservation, MetricsSummary, RuntimeMetrics, RuntimeMetricsOptions,
} from './types';

const DEFAULT_MAX_SAMPLES = 1000;

/** 最近秩法分位数：p ∈ (0,1]，空序列返回 0。 */
function nearestRank(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function emptySummary(tenantId: string): MetricsSummary {
  return Object.freeze({
    tenantId,
    sampleCount: 0,
    ok: 0,
    compileError: 0,
    contextError: 0,
    runtimeError: 0,
    rejected: 0,
    errorRate: 0,
    byCode: Object.freeze({}),
    latency: Object.freeze({ p50: 0, p95: 0, max: 0, avg: 0 }),
    steps: Object.freeze({ total: 0, avg: 0 }),
    functions: Object.freeze({ calls: 0, cost: 0 }),
    cacheHits: Object.freeze({ none: 0, parse: 0, compile: 0, result: 0 }),
    cacheHitRate: 0,
  });
}

function summarize(tenantId: string, samples: readonly ExecutionObservation[]): MetricsSummary {
  const n = samples.length;
  if (n === 0) return emptySummary(tenantId);
  let ok = 0;
  let compileError = 0;
  let contextError = 0;
  let runtimeError = 0;
  let rejected = 0;
  const codeCounts = new Map<string, number>();
  let stepsTotal = 0;
  let functionCalls = 0;
  let functionCost = 0;
  const cacheHits = { none: 0, parse: 0, compile: 0, result: 0 };
  const elapsed: number[] = [];
  for (const s of samples) {
    switch (s.status) {
      case 'ok': ok += 1; break;
      case 'compile-error': compileError += 1; break;
      case 'context-error': contextError += 1; break;
      case 'runtime-error': runtimeError += 1; break;
      default: rejected += 1;
    }
    codeCounts.set(s.code, (codeCounts.get(s.code) ?? 0) + 1);
    stepsTotal += s.steps;
    functionCalls += s.functionCalls;
    functionCost += s.functionCost;
    if (s.cacheHit === 'none' || s.cacheHit === 'parse' || s.cacheHit === 'compile' || s.cacheHit === 'result') {
      cacheHits[s.cacheHit] += 1;
    } else {
      cacheHits.none += 1;
    }
    elapsed.push(s.elapsedMs);
  }
  elapsed.sort((a, b) => a - b);
  const elapsedSum = elapsed.reduce((acc, v) => acc + v, 0);
  const byCode: Record<string, number> = {};
  for (const key of [...codeCounts.keys()].sort()) byCode[key] = codeCounts.get(key)!;
  const hits = cacheHits.parse + cacheHits.compile + cacheHits.result;
  return Object.freeze({
    tenantId,
    sampleCount: n,
    ok,
    compileError,
    contextError,
    runtimeError,
    rejected,
    errorRate: (n - ok) / n,
    byCode: Object.freeze(byCode),
    latency: Object.freeze({
      p50: nearestRank(elapsed, 0.5),
      p95: nearestRank(elapsed, 0.95),
      max: elapsed[n - 1],
      avg: elapsedSum / n,
    }),
    steps: Object.freeze({ total: stepsTotal, avg: stepsTotal / n }),
    functions: Object.freeze({ calls: functionCalls, cost: functionCost }),
    cacheHits: Object.freeze(cacheHits),
    cacheHitRate: hits / n,
  });
}

/**
 * 构造运行时指标聚合器。
 * @throws RangeError `maxSamplesPerTenant` 非正整数
 */
export function createRuntimeMetrics(options: RuntimeMetricsOptions = {}): RuntimeMetrics {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('RuntimeMetricsOptions must be an object');
  }
  const maxSamples = options.maxSamplesPerTenant ?? DEFAULT_MAX_SAMPLES;
  if (typeof maxSamples !== 'number' || !Number.isInteger(maxSamples) || maxSamples <= 0) {
    throw new RangeError('maxSamplesPerTenant must be a positive integer');
  }
  const windows = new Map<string, ExecutionObservation[]>();

  const validateObservation = (obs: ExecutionObservation): void => {
    if (obs === null || typeof obs !== 'object') throw new TypeError('observation must be an object');
    if (typeof obs.tenantId !== 'string' || obs.tenantId.length === 0) {
      throw new TypeError('observation.tenantId must be a non-empty string');
    }
    for (const field of ['elapsedMs', 'steps', 'functionCalls', 'functionCost', 'at'] as const) {
      const v = obs[field];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        throw new RangeError(`observation.${field} must be a finite non-negative number`);
      }
    }
  };

  return {
    record(observation: ExecutionObservation): void {
      validateObservation(observation);
      let buf = windows.get(observation.tenantId);
      if (!buf) {
        buf = [];
        windows.set(observation.tenantId, buf);
      }
      buf.push(observation);
      if (buf.length > maxSamples) buf.splice(0, buf.length - maxSamples);
    },
    snapshot(tenantId: string): MetricsSummary {
      return summarize(tenantId, windows.get(tenantId) ?? []);
    },
    snapshotAll(): Readonly<Record<string, MetricsSummary>> {
      const out: Record<string, MetricsSummary> = {};
      for (const tenantId of [...windows.keys()].sort()) {
        out[tenantId] = summarize(tenantId, windows.get(tenantId)!);
      }
      return Object.freeze(out);
    },
    reset(tenantId?: string): void {
      if (tenantId === undefined) {
        windows.clear();
        return;
      }
      windows.delete(tenantId);
    },
  };
}
