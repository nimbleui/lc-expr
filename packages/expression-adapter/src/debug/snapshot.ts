/**
 * 调试快照治理服务（§13.4 六项治理约束，第三阶段批 4；T2-TENANT-01~03 的快照腿）。
 *
 * 第二阶段已交付的载体（config/store.ts ExpressionDebugSnapshotRow + save/get）覆盖六项中的
 * 四项骨架：显式写入（调用方决定）、保留期限（expiresAt 拒返）、租户隔离（行带 tenant_id）、
 * 禁原文（payload 标量约定）。本模块补齐缺载体的治理面：
 *  ① 显式启用并授权——构造必传 authorize 回调，capture/view 逐次判定，无默认开启通道；
 *  ② 字段脱敏策略——内置敏感键 denylist 恒脱敏 + 策略追加键 + 摘要截断（策略形状文档未冻结，
 *     ADR-0004 登记）；
 *  ③ 最大容量——maxSnapshotsPerTenant 超限淘汰最旧（createdAt），过期条目在访问/写入时清理；
 *  ④ 访问审计——view 记录创建者之外的查看者/租户/访问时间（行类型 SnapshotAccessAuditRow）；
 *  ⑤ 按租户清理——purgeTenant 清快照与访问审计（§7.7 隔离面联动）。
 *  ⑥ 禁原文——payload 只收标量；值级摘要经脱敏+截断；密钥/令牌类键恒替换 '[REDACTED]'。
 *
 * 值级调试准入线（§13.1 L2693/L2717）：生产不得默认启用完整值级调试——capture 缺省
 * valueLevel=false 只收结构信息（路径/类型标签）；valueLevel=true 才合并宿主回传的值级摘要，
 * 且仍经脱敏策略。「显式授权的 Debug Snapshot」= authorize 回调放行 + valueLevel 显式置真，
 * 两者缺一不产全值载荷。Core 侧 trace.ts 的 summary 写点不在本批触碰（F-82 交界）。
 *
 * 存储归属：本服务自带内存存储（行形状与 ExpressionDebugSnapshotRow 兼容），持久化到
 * ExpressionStore/数据库属宿主集成面（ADR-0003 B5 同口径：SQL DDL 与驱动属平台部署面）。
 * 拒绝码复用 53 码集合（ADR-0003 B3 先例）：授权不过 → ACCESS_DENIED（security）；
 * 形状非法 → ARTIFACT_INVALID（details.kind='debug-snapshot' + field）。不新增错误码。
 */
import type { Result } from '@lowcode-expr/core';
import { err, makeError, ok } from '@lowcode-expr/core';
import type { ExpressionDebugSnapshotRow } from '../config/store';

/**
 * 内置敏感键 denylist（§13.4 项 6「禁止把密钥、访问令牌和敏感个人数据原文保存」的实现侧词表）。
 * 匹配口径：键名转小写后**包含**任一内置词即命中（userPassword / X-Auth-Token 一类复合键
 * 不得漏网）；策略追加键走全等（大小写不敏感）。词表与匹配口径文档未冻结，ADR-0004 登记。
 */
const BUILTIN_DENY_SUBSTRINGS = ['password', 'token', 'secret', 'authorization', 'cookie'] as const;

/** 脱敏后的占位串（不含原值任何片段）。 */
const REDACTED = '[REDACTED]';

/** 字段脱敏策略（§13.4 项 2；形状未冻结，ADR-0004 登记）。 */
export interface RedactionPolicy {
  /** 追加敏感键（全等匹配，大小写不敏感）；内置 denylist 恒生效不可关闭 */
  extraDenyKeys?: readonly string[];
  /** 字符串摘要最大长度（缺省 64）；超长截断加 '…'，数值/布尔原样（宿主已摘要化） */
  maxSummaryLength?: number;
}

/** 服务装配选项。authorize 必填——无默认授权（§13.4 项 1 显式启用）。 */
export interface DebugSnapshotOptions {
  /**
   * 授权判定：tenantId + 主体（capture 传 creator，view 传 viewer）→ 是否放行。
   * 宿主接平台权限系统；本服务不内置任何「默认放行」路径。
   */
  authorize: (tenantId: string, subject: string) => boolean;
  /** 每租户快照容量上限（缺省 100）；超限淘汰最旧 createdAt（§13.4 项 3 超限自动清理） */
  maxSnapshotsPerTenant?: number;
  /** 保留期限毫秒（缺省 24h）；expiresAt = 写入时刻 + retentionMs，过期拒返并清理 */
  retentionMs?: number;
  /** 脱敏策略（缺省：仅内置 denylist + 64 字符截断） */
  policy?: RedactionPolicy;
  /** 时刻来源（缺省 Date.now；一致性测试注入假时钟） */
  clock?: () => number;
}

/** capture 入参：结构信息恒收，值级摘要仅在显式授权+valueLevel 时合并。 */
export interface SnapshotCaptureInput {
  /** 租户标识（非空） */
  tenantId: string;
  /** 表达式标识（非空） */
  expressionId: string;
  /** 创建者（非空；§13.4 项 4 审计必填） */
  creator: string;
  /** 结构信息：路径 → 类型标签/脱敏摘要（§13.1 默认采集面），值必须是标量 */
  structural: Readonly<Record<string, string | number | boolean>>;
  /** 值级摘要（可选）：valueLevel=true 且授权通过才合并，仍经脱敏+截断 */
  valueSummaries?: Readonly<Record<string, string | number | boolean>>;
  /** 值级调试显式开关（缺省 false——生产不得默认启用，L2693） */
  valueLevel?: boolean;
}

/** 访问审计行（§13.4 项 4：创建者/查看者/租户/访问时间；outcome 区分命中与各类拒绝）。 */
export interface SnapshotAccessAuditRow {
  /** 租户标识 */
  readonly tenantId: string;
  /** 表达式标识 */
  readonly expressionId: string;
  /** 查看者（view 入参 viewer） */
  readonly viewer: string;
  /** 访问时刻（毫秒 epoch） */
  readonly accessedAt: number;
  /** 访问结果：ok 命中 / expired 过期 / missing 不存在 / denied 授权拒绝 */
  readonly outcome: 'ok' | 'expired' | 'missing' | 'denied';
}

/** 调试快照治理服务实例接口。 */
export interface DebugSnapshotService {
  /**
   * 写入快照：授权 → 形状校验 → 脱敏 → 过期清理 → 容量淘汰 → 存储。
   * 授权不过 → ACCESS_DENIED；形状非法 → ARTIFACT_INVALID（details.kind='debug-snapshot'）。
   */
  capture(input: SnapshotCaptureInput): Result<void>;
  /**
   * 查看快照：授权 → 租户过滤 → 过期判定 → 访问审计。
   * 跨租户/不存在/过期一律 ok(undefined)（不泄漏存在性，store 同口径）；授权不过 → err ACCESS_DENIED。
   * 每次调用（含拒绝与未命中）都落审计行。
   */
  view(tenantId: string, expressionId: string, viewer: string): Result<ExpressionDebugSnapshotRow | undefined>;
  /** 按租户清理快照与访问审计（§13.4 项 5 / §7.7）；返回清除的快照数。 */
  purgeTenant(tenantId: string): number;
  /** 访问审计查询（租户过滤，按 accessedAt 升序）。 */
  listAccessAudit(tenantId: string): readonly SnapshotAccessAuditRow[];
}

/**
 * 构造调试快照治理服务。装配校验 fail-closed：authorize 必填函数；
 * maxSnapshotsPerTenant/retentionMs/maxSummaryLength 非正数拒绝（RangeError，平台装配边界）。
 */
export function createDebugSnapshotService(opts: DebugSnapshotOptions): DebugSnapshotService {
  if (opts === null || typeof opts !== 'object' || typeof opts.authorize !== 'function') {
    throw new TypeError('authorize callback required (no default authorization, §13.4 item 1)');
  }
  const maxSnapshots = opts.maxSnapshotsPerTenant ?? 100;
  const retentionMs = opts.retentionMs ?? 24 * 60 * 60 * 1000;
  const maxSummaryLength = opts.policy?.maxSummaryLength ?? 64;
  for (const [name, v] of [['maxSnapshotsPerTenant', maxSnapshots], ['retentionMs', retentionMs], ['maxSummaryLength', maxSummaryLength]] as const) {
    if (!Number.isInteger(v) || v < 1) throw new RangeError(`${name} must be a positive integer`);
  }
  const extraDeny = new Set((opts.policy?.extraDenyKeys ?? []).map(k => k.toLowerCase()));
  const clock = opts.clock ?? Date.now;

  const snapshots = new Map<string, ExpressionDebugSnapshotRow>(); // key: tenantId\0expressionId
  const accessAudit: SnapshotAccessAuditRow[] = [];
  const keyOf = (t: string, id: string) => t + '\u0000' + id;

  /** 敏感键判定：内置子串（小写包含）+ 策略追加键（小写全等）。 */
  function isDeniedKey(k: string): boolean {
    const lower = k.toLowerCase();
    if (extraDeny.has(lower)) return true;
    return BUILTIN_DENY_SUBSTRINGS.some(s => lower.includes(s));
  }

  /** 脱敏+截断：敏感键恒替换占位串；字符串摘要超长截断；数值/布尔原样。 */
  function redactValue(k: string, v: string | number | boolean): string | number | boolean {
    if (isDeniedKey(k)) return REDACTED;
    if (typeof v === 'string' && v.length > maxSummaryLength) return v.slice(0, maxSummaryLength) + '…';
    return v;
  }

  /** 形状校验：三个标识非空串 + structural 是标量值对象（禁嵌套/函数，§13.4 项 6 载体面）。 */
  function shapeError(field: string): Result<void> {
    return err(makeError('ARTIFACT_INVALID', 'artifact', 'debug snapshot input invalid',
      { details: { kind: 'debug-snapshot', field } }));
  }
  function isScalarRecord(v: unknown): v is Readonly<Record<string, string | number | boolean>> {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
    return Object.values(v).every(x => typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean');
  }

  /** 过期清理（写入/访问时扫本租户）：expiresAt <= now 的条目删除。 */
  function purgeExpired(tenantId: string, now: number): void {
    for (const [k, row] of snapshots) {
      if (row.tenantId === tenantId && row.expiresAt <= now) snapshots.delete(k);
    }
  }

  return {
    capture(input): Result<void> {
      if (input === null || typeof input !== 'object') return shapeError('input');
      const { tenantId, expressionId, creator } = input;
      for (const [field, v] of [['tenantId', tenantId], ['expressionId', expressionId], ['creator', creator]] as const) {
        if (typeof v !== 'string' || v.length === 0) return shapeError(field);
      }
      if (!isScalarRecord(input.structural)) return shapeError('structural');
      if (input.valueSummaries !== undefined && !isScalarRecord(input.valueSummaries)) return shapeError('valueSummaries');
      if (!opts.authorize(tenantId, creator)) {
        return err(makeError('ACCESS_DENIED', 'security', 'debug snapshot capture not authorized',
          { details: { reason: 'capture-not-authorized' } }));
      }
      const now = clock();
      // 值级准入线：valueLevel 显式置真才合并值级摘要（缺省只收结构信息，L2693/L2717）
      const payload: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(input.structural)) payload[k] = redactValue(k, v);
      if (input.valueLevel === true && input.valueSummaries !== undefined) {
        for (const [k, v] of Object.entries(input.valueSummaries)) payload[k] = redactValue(k, v);
      }
      purgeExpired(tenantId, now);
      // 容量淘汰：超限删最旧 createdAt（同刻按 expressionId 字典序，确定性）
      const tenantRows = [...snapshots.values()].filter(r => r.tenantId === tenantId)
        .sort((a, b) => a.createdAt - b.createdAt || (a.expressionId < b.expressionId ? -1 : 1));
      while (tenantRows.length >= maxSnapshots) {
        const oldest = tenantRows.shift()!;
        snapshots.delete(keyOf(oldest.tenantId, oldest.expressionId));
      }
      const row: ExpressionDebugSnapshotRow = {
        tenantId, expressionId, creator,
        expiresAt: now + retentionMs,
        payload: Object.freeze(payload),
        createdAt: now,
      };
      snapshots.set(keyOf(tenantId, expressionId), Object.freeze(row));
      return ok(undefined);
    },

    view(tenantId, expressionId, viewer): Result<ExpressionDebugSnapshotRow | undefined> {
      const now = clock();
      const audit = (outcome: SnapshotAccessAuditRow['outcome']) => {
        accessAudit.push({ tenantId, expressionId, viewer, accessedAt: now, outcome });
      };
      if (typeof tenantId !== 'string' || tenantId.length === 0
        || typeof expressionId !== 'string' || expressionId.length === 0
        || typeof viewer !== 'string' || viewer.length === 0) {
        return err(makeError('ARTIFACT_INVALID', 'artifact', 'debug snapshot view input invalid',
          { details: { kind: 'debug-snapshot', field: 'view-input' } }));
      }
      if (!opts.authorize(tenantId, viewer)) {
        audit('denied');
        return err(makeError('ACCESS_DENIED', 'security', 'debug snapshot view not authorized',
          { details: { reason: 'view-not-authorized' } }));
      }
      const k = keyOf(tenantId, expressionId);
      const existing = snapshots.get(k);
      if (existing && existing.expiresAt <= now) {
        // 过期腿必须先于 purgeExpired 判：先清再查会让「过期」退化成「不存在」，四态审计丢一态
        snapshots.delete(k);
        audit('expired');
        return ok(undefined);
      }
      purgeExpired(tenantId, now);
      const row = snapshots.get(k);
      if (!row) { audit('missing'); return ok(undefined); }
      audit('ok');
      return ok(row);
    },

    purgeTenant(tenantId): number {
      let n = 0;
      for (const [k, row] of snapshots) {
        if (row.tenantId === tenantId) { snapshots.delete(k); n++; }
      }
      for (let i = accessAudit.length - 1; i >= 0; i--) {
        if (accessAudit[i].tenantId === tenantId) accessAudit.splice(i, 1);
      }
      return n;
    },

    listAccessAudit(tenantId): readonly SnapshotAccessAuditRow[] {
      return Object.freeze(accessAudit.filter(a => a.tenantId === tenantId).sort((a, b) => a.accessedAt - b.accessedAt));
    },
  };
}