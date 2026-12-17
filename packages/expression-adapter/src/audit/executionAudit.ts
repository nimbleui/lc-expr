/**
 * 执行审计落盘桥接与保留期治理（§14.1 `expression_execution_audit` 写入契约 / 附录 D.5 / §13.4）。
 *
 * 分工：
 *  - 采样决策在 `@lowcode-expr/server`：失败/拒绝/超预算 100% 记录，成功按 traceId 采样（D.5）；
 *  - 本模块只做两件事：① 把运行时审计条目映射成存储行并写入 `ExpressionStore.recordAudit`；
 *    ② 按保留期计算截断时刻并调用 `ExpressionStore.purgeAudit` 清理过期行。
 * 结构兼容：`ExecutionAuditEntryLike` 与 `@lowcode-expr/server` 的 `ServerAuditEntry` 同形，
 * 因此无需 adapter → server 的运行时依赖（server 的 `audit.sink` 可直接接 `createExecutionAuditSink(store)`）。
 * 脱敏：落盘载荷只含 `ok / sampled` 两个布尔标量，不含数据值原文、消息正文或用户标识（§13.4 / D.5）。
 */
import type { ExpressionExecutionAuditRow, ExpressionStore } from '../config/store';

/** 运行时审计条目形状（与 `ServerAuditEntry` 结构同形）。 */
export interface ExecutionAuditEntryLike {
  readonly tenantId: string;
  readonly expressionId: string;
  readonly executionId: string;
  readonly traceId: string;
  /** 失败/拒绝码；成功采样记录取 `'OK'`。 */
  readonly code: string;
  readonly ok: boolean;
  readonly sampled: boolean;
  /** 记录时刻（毫秒 epoch），写入行的 `createdAt`。 */
  readonly at: number;
}

/** 审计落盘 sink：可直接传给服务端运行时 `audit.sink`。 */
export type ExecutionAuditSink = (entry: ExecutionAuditEntryLike) => void;

/** 审计保留期治理选项。 */
export interface AuditRetentionOptions {
  /** 保留期（毫秒，>= 0）：`createdAt < now - retentionMs` 的行视为过期。 */
  readonly retentionMs: number;
  /** 当前时刻来源，缺省 `Date.now`。 */
  readonly clock?: () => number;
}

/** 审计保留期治理句柄（按租户清理，§7.7 隔离面联动）。 */
export interface AuditRetention {
  readonly retentionMs: number;
  /** 当前截断时刻（`clock() - retentionMs`）。 */
  cutoff(): number;
  /** 清理单租户过期审计行，返回删除条数。 */
  sweep(tenantId: string): number;
  /** 批量清理多个租户（同一截断时刻，去重 tenantIds），返回删除总条数。 */
  sweepAll(tenantIds: readonly string[]): number;
}

/**
 * 把运行时审计条目映射为 `expression_execution_audit` 行。
 * 必备列口径：`tenantId` / `code` 必须非空串；`executionId` 列必须存在且为字符串，但**允许空串**——
 * 请求在进入执行前失败（rejected / compile-error / context-error）时运行时没有 executionId，
 * 此时行以 `traceId` 关联，不得因缺 executionId 丢掉这类 100% 必记的失败审计。
 * 结构非法（非对象、字段类型不符）→ TypeError；`at` 非有限数或为负 → RangeError
 * （结构非法不得静默落一行坏数据）。
 */
export function toExecutionAuditRow(entry: ExecutionAuditEntryLike): ExpressionExecutionAuditRow {
  if (entry === null || typeof entry !== 'object') throw new TypeError('audit entry must be an object');
  for (const field of ['tenantId', 'code'] as const) {
    const v = entry[field];
    if (typeof v !== 'string' || v.length === 0) {
      throw new TypeError(`audit entry.${field} must be a non-empty string`);
    }
  }
  if (typeof entry.executionId !== 'string') throw new TypeError('audit entry.executionId must be a string');
  if (typeof entry.expressionId !== 'string') throw new TypeError('audit entry.expressionId must be a string');
  if (typeof entry.traceId !== 'string') throw new TypeError('audit entry.traceId must be a string');
  if (typeof entry.ok !== 'boolean' || typeof entry.sampled !== 'boolean') {
    throw new TypeError('audit entry.ok and audit entry.sampled must be booleans');
  }
  if (typeof entry.at !== 'number' || !Number.isFinite(entry.at) || entry.at < 0) {
    throw new RangeError('audit entry.at must be a finite non-negative number');
  }
  return Object.freeze({
    tenantId: entry.tenantId,
    executionId: entry.executionId,
    expressionId: entry.expressionId,
    traceId: entry.traceId,
    code: entry.code,
    details: Object.freeze({ ok: entry.ok, sampled: entry.sampled }),
    createdAt: entry.at,
  });
}

/**
 * 构造审计落盘 sink：把条目映射成行后写入 store.recordAudit。
 * 可直接作为 `createServerRuntime({ audit: { sink: createExecutionAuditSink(store) } })` 的 sink。
 */
export function createExecutionAuditSink(store: Pick<ExpressionStore, 'recordAudit'>): ExecutionAuditSink {
  if (store === null || typeof store !== 'object' || typeof store.recordAudit !== 'function') {
    throw new TypeError('store with recordAudit is required');
  }
  return (entry: ExecutionAuditEntryLike): void => {
    store.recordAudit(toExecutionAuditRow(entry));
  };
}

/**
 * 构造审计保留期治理句柄（§13.4「保留期与清理策略」/ D.5「保留期与 §13.4 快照一致」）。
 * `retentionMs` 必须为有限非负数（0 表示只保留"当前时刻之后"的行）；`clock` 缺省 Date.now。
 */
export function createAuditRetention(
  store: Pick<ExpressionStore, 'purgeAudit'>,
  options: AuditRetentionOptions,
): AuditRetention {
  if (store === null || typeof store !== 'object' || typeof store.purgeAudit !== 'function') {
    throw new TypeError('store with purgeAudit is required');
  }
  if (options === null || typeof options !== 'object') {
    throw new TypeError('AuditRetentionOptions required');
  }
  const retentionMs = options.retentionMs;
  if (typeof retentionMs !== 'number' || !Number.isFinite(retentionMs) || retentionMs < 0) {
    throw new RangeError('retentionMs must be a finite non-negative number');
  }
  const clock = options.clock ?? Date.now;
  if (typeof clock !== 'function') throw new TypeError('clock must be a function');
  const cutoff = (): number => clock() - retentionMs;
  return {
    retentionMs,
    cutoff,
    sweep(tenantId: string): number {
      return store.purgeAudit(tenantId, cutoff());
    },
    sweepAll(tenantIds: readonly string[]): number {
      if (!Array.isArray(tenantIds)) throw new TypeError('tenantIds must be an array');
      const at = cutoff();
      let total = 0;
      for (const tenantId of new Set(tenantIds)) {
        total += store.purgeAudit(tenantId, at);
      }
      return total;
    },
  };
}
