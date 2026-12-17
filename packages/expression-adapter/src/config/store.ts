/**
 * §14.1 七张数据表的行契约 + 租户隔离存储（内存参考实现）。
 *
 * 交付边界（ADR-0003 登记）：本仓无数据库载体，交付的是**行类型 + 存储接口 + 内存实现**——
 * 行类型冻结文档点名的必备列（每张表必含 tenant_id 与审计列，L2971），SQL DDL 与持久化驱动
 * 属平台部署面，不在表达式基础设施内。内存实现承载同一套判据（租户隔离、冻结不可改、
 * 审计追加），平台可换驱动而判据不变。
 *
 * 审计写入契约（L2983）：默认只记录失败/拒绝/超预算执行，成功执行按 traceId 采样（D.5），
 * 异步批量落盘，禁止成功路径同步写库——采样与批量策略归宿主，本存储只提供追加面，
 * 不替宿主决定哪条该记（recordAudit 无条件追加，调用方按 D.5 过滤）。
 */
import type { DependencyDescriptor, ExpressionProfile, Result } from '@lowcode-expr/core';
import { err, makeError, ok } from '@lowcode-expr/core';
import type { ExpressionDefinition, ExpressionDefinitionStatus } from './definition';
import { validateExpressionDefinition } from './definition';
import type { RevisionDiff } from './history';
import { diffRevisionRows, restoreDefinitionFromRevision } from './history';

/**
 * expression_definition 行：必备列 tenant_id/profile/status/owner（L2973）+ 定义本体 + 审计列。
 * 定义本体直接复用 ExpressionDefinition（避免两份字段清单漂移），行上另加存储审计列。
 */
export interface ExpressionDefinitionRow {
  readonly definition: ExpressionDefinition;
  /** 审计列：创建/更新时刻（毫秒 epoch）。 */
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** expression_revision 行：必备列 tenant_id/revision/author（L2974）。 */
export interface ExpressionRevisionRow {
  readonly tenantId: string;
  readonly expressionId: string;
  /** 单调递增修订号（从 1 起）。 */
  readonly revision: number;
  readonly author: string;
  /** 该修订的源码快照（回滚/对账用）。 */
  readonly source: string;
  readonly createdAt: number;
  /**
   * 全量定义快照（第四阶段批 2 新增，可选）：新写入的修订都携带，恢复时还原 profile / expectedType 等全部字段；
   * 旧数据缺省时恢复只还原 source（其余字段沿用当前定义，不猜测历史元数据）。
   */
  readonly definition?: ExpressionDefinition;
}

/** expression_function 行：必备列 tenant_id/trust/publish_state（L2975）；函数治理见 functions/governance。 */
export interface ExpressionFunctionRow {
  readonly tenantId: string;
  readonly name: string;
  readonly version: string;
  readonly trust: 'builtin' | 'platform' | 'isolated-extension';
  /** §11.5 发布流程状态（七态，回滚是动作）。 */
  readonly publishState: string;
  readonly owner: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** expression_function_revision 行：必备列 version/frozen_at（L2976）。 */
export interface ExpressionFunctionRevisionRow {
  readonly tenantId: string;
  readonly functionName: string;
  readonly version: string;
  /** 冻结时刻；未冻结为 null。 */
  readonly frozenAt: number | null;
  readonly createdAt: number;
}

/** expression_dependency 行：必备列 namespace/path/dynamic（L2977）。 */
export interface ExpressionDependencyRow {
  readonly tenantId: string;
  readonly expressionId: string;
  readonly namespace: string;
  readonly path: readonly (string | number)[];
  readonly dynamic: boolean;
  readonly createdAt: number;
}

/** expression_execution_audit 行：必备列 tenant_id/execution_id/code（L2978）；脱敏标量载荷（D.5）。 */
export interface ExpressionExecutionAuditRow {
  readonly tenantId: string;
  readonly executionId: string;
  readonly expressionId: string;
  readonly traceId: string;
  /** 失败/拒绝码；成功采样记录取 'OK'（非错误码，仅审计标签）。 */
  readonly code: string;
  /** 结构化标量载荷（不得含数据值原文，§13.4）。 */
  readonly details?: Readonly<Record<string, string | number | boolean>>;
  readonly createdAt: number;
}

/** expression_debug_snapshot 行：必备列 tenant_id/creator/expires_at（L2979）；治理六项见 §13.4。 */
export interface ExpressionDebugSnapshotRow {
  readonly tenantId: string;
  readonly expressionId: string;
  readonly creator: string;
  /** 到期时刻（毫秒 epoch）；过期后读取面拒绝返回。 */
  readonly expiresAt: number;
  /** 已脱敏载荷（禁止密钥/令牌/敏感个人数据原文，§13.4）。 */
  readonly payload: Readonly<Record<string, string | number | boolean>>;
  readonly createdAt: number;
}

/** 存储接口：租户隔离的定义/修订/依赖/审计/快照面。函数治理存储见 functions/governance。 */
export interface ExpressionStore {
  /** 校验 +  upsert（按 tenantId+id）。frozen 定义改内容拒绝（变更产生新版本，§11.5）。 */
  saveDefinition(def: ExpressionDefinition): Result<void>;
  /** 跨租户读取返回 undefined（不泄漏存在性）。 */
  getDefinition(tenantId: string, id: string): ExpressionDefinition | undefined;
  /** 按状态筛选（发布流程/批量重编译用）。 */
  listDefinitions(tenantId: string, status?: ExpressionDefinitionStatus): readonly ExpressionDefinition[];
  /** 追加修订（revision 自动递增）；冻结定义的源码修订拒绝。 */
  appendRevision(tenantId: string, expressionId: string, author: string, source: string): Result<number>;
  /** 修订历史（回滚面读它）。 */
  listRevisions(tenantId: string, expressionId: string): readonly ExpressionRevisionRow[];
  /** 按修订号取单条修订（跨租户/不存在返回 undefined）。 */
  getRevision(tenantId: string, expressionId: string, revision: number): ExpressionRevisionRow | undefined;
  /** 把当前定义整体快照为新修订（含 profile / expectedType 等全字段）；冻结定义拒绝。 */
  snapshotRevision(tenantId: string, expressionId: string, author: string): Result<number>;
  /**
   * 恢复到历史修订：以快照重建定义（status 重置为 draft、metadata.updatedAt=now），
   * 覆盖当前定义并追加一条新修订（revision 递增）。当前定义为 frozen、修订不存在、author 非法均拒绝。
   */
  restoreRevision(tenantId: string, expressionId: string, revision: number, author: string): Result<ExpressionDefinition>;
  /** 比较两个修订（源码行 diff + 字段变化）；任一修订不存在返回 undefined。 */
  diffRevisions(tenantId: string, expressionId: string, fromRevision: number, toRevision: number): RevisionDiff | undefined;
  /** 覆盖式写入静态依赖（唯一输入 = 编译产物 dependencies，§8.3 规则 2）。 */
  saveDependencies(tenantId: string, expressionId: string, deps: readonly DependencyDescriptor[]): Result<void>;
  getDependencies(tenantId: string, expressionId: string): readonly DependencyDescriptor[];
  /** 审计追加（调用方按 D.5 决定哪条该记）。 */
  recordAudit(row: ExpressionExecutionAuditRow): void;
  listAudit(tenantId: string): readonly ExpressionExecutionAuditRow[];
  /**
   * 按保留期清理审计行（§13.4 / D.5 保留期治理）：删除该租户 `createdAt < before` 的行，返回删除条数。
   * 租户隔离：只动 `tenantId` 名下；`before` 非有限数或租户为空时返回 0（fail-safe 不删）。
   */
  purgeAudit(tenantId: string, before: number): number;
  /** 调试快照写入/读取（过期拒返，§13.4 保留期限）。 */
  saveDebugSnapshot(row: ExpressionDebugSnapshotRow): void;
  getDebugSnapshot(tenantId: string, expressionId: string, now: number): ExpressionDebugSnapshotRow | undefined;
  /** 函数定义行 upsert（按 tenantId+name+version；形状非法返回 ARTIFACT_INVALID）。 */
  saveFunction(row: ExpressionFunctionRow): Result<void>;
  getFunction(tenantId: string, name: string, version: string): ExpressionFunctionRow | undefined;
  /** 列出函数行（按 tenantId 过滤，可选按 name 过滤；按 name、version 字典序）。 */
  listFunctions(tenantId: string, name?: string): readonly ExpressionFunctionRow[];
  /** 函数版本行 upsert（按 tenantId+functionName+version；冻结时 frozenAt 写时刻）。 */
  saveFunctionRevision(row: ExpressionFunctionRevisionRow): Result<void>;
  listFunctionRevisions(tenantId: string, functionName: string): readonly ExpressionFunctionRevisionRow[];
}

/**
 * 构造内存参考存储。一个实例可服务多租户（每行带 tenant_id，读取面强制租户过滤）；
 * 与依赖图「一实例一租户」的口径不同是刻意的：存储行自带租户列可过滤，图实例不携带
 * 租户判据只能按实例隔离（§8.3 规则 5 的两种落地，ADR-0003 登记）。
 * @param clock 审计时刻来源，缺省 Date.now
 */
export function createExpressionStore(clock: () => number = Date.now): ExpressionStore {
  const defs = new Map<string, ExpressionDefinitionRow>(); // key: tenantId + '\u0000' + id
  const revisions: ExpressionRevisionRow[] = [];
  const depStore = new Map<string, readonly DependencyDescriptor[]>();
  const audits: ExpressionExecutionAuditRow[] = [];
  const snapshots = new Map<string, ExpressionDebugSnapshotRow>();
  const fnRows = new Map<string, ExpressionFunctionRow>();
  const fnRevisions = new Map<string, ExpressionFunctionRevisionRow>();
  const key = (t: string, id: string) => t + '\u0000' + id;
  const fnKey = (t: string, name: string, version: string) => t + '\u0000' + name + '\u0000' + version;
  const storeError = (message: string, field: string) =>
    err(makeError('ARTIFACT_INVALID', 'artifact', message, { details: { field } }));
  const cloneDefinition = (def: ExpressionDefinition): ExpressionDefinition =>
    JSON.parse(JSON.stringify(def)) as ExpressionDefinition;
  const countRevisions = (tenantId: string, expressionId: string): number =>
    revisions.filter((r) => r.tenantId === tenantId && r.expressionId === expressionId).length;

  return {
    saveDefinition(def): Result<void> {
      const diags = validateExpressionDefinition(def);
      if (diags.length > 0) {
        return err(makeError('ARTIFACT_INVALID', 'artifact', 'expression definition invalid',
          { details: { field: String(diags[0].params?.field ?? 'definition') } }));
      }
      const existing = defs.get(key(def.tenantId, def.id));
      if (existing && existing.definition.status === 'frozen') {
        // 冻结不可改（§11.5）：内容变更必须产生新版本；仅状态迁移（frozen→retired）放行
        const contentChanged = existing.definition.source !== def.source
          || existing.definition.profile !== def.profile
          || JSON.stringify(existing.definition.expectedType) !== JSON.stringify(def.expectedType);
        if (contentChanged) {
          return err(makeError('ARTIFACT_INVALID', 'artifact', 'frozen definition cannot be modified; create a new version',
            { details: { field: 'status' } }));
        }
      }
      const now = clock();
      defs.set(key(def.tenantId, def.id), {
        definition: def,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      return ok(undefined);
    },

    getDefinition(tenantId, id) {
      return defs.get(key(tenantId, id))?.definition;
    },

    listDefinitions(tenantId, status) {
      const out: ExpressionDefinition[] = [];
      for (const row of defs.values()) {
        if (row.definition.tenantId !== tenantId) continue;
        if (status !== undefined && row.definition.status !== status) continue;
        out.push(row.definition);
      }
      return Object.freeze(out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
    },

    appendRevision(tenantId, expressionId, author, source): Result<number> {
      const row = defs.get(key(tenantId, expressionId));
      if (!row) {
        return err(makeError('ARTIFACT_INVALID', 'artifact', 'definition not found for revision',
          { details: { field: 'expressionId' } }));
      }
      if (row.definition.status === 'frozen') {
        return err(makeError('ARTIFACT_INVALID', 'artifact', 'frozen definition cannot receive new revisions',
          { details: { field: 'status' } }));
      }
      const revision = revisions.filter((r) => r.tenantId === tenantId && r.expressionId === expressionId).length + 1;
      revisions.push({ tenantId, expressionId, revision, author, source, createdAt: clock() });
      return ok(revision);
    },

    listRevisions(tenantId, expressionId) {
      return Object.freeze(revisions.filter((r) => r.tenantId === tenantId && r.expressionId === expressionId));
    },

    getRevision(tenantId, expressionId, revision) {
      return revisions.find((r) => r.tenantId === tenantId && r.expressionId === expressionId && r.revision === revision);
    },

    snapshotRevision(tenantId, expressionId, author): Result<number> {
      const row = defs.get(key(tenantId, expressionId));
      if (!row) return storeError('definition not found for revision', 'expressionId');
      if (row.definition.status === 'frozen') return storeError('frozen definition cannot receive new revisions', 'status');
      if (typeof author !== 'string' || author.length === 0) return storeError('revision author must be a non-empty string', 'author');
      const revision = countRevisions(tenantId, expressionId) + 1;
      revisions.push({
        tenantId, expressionId, revision, author,
        source: row.definition.source,
        createdAt: clock(),
        definition: cloneDefinition(row.definition),
      });
      return ok(revision);
    },

    restoreRevision(tenantId, expressionId, revision, author): Result<ExpressionDefinition> {
      const row = defs.get(key(tenantId, expressionId));
      if (!row) return storeError('definition not found for restore', 'expressionId');
      if (row.definition.status === 'frozen') return storeError('frozen definition cannot be restored in place; create a new version', 'status');
      if (typeof author !== 'string' || author.length === 0) return storeError('revision author must be a non-empty string', 'author');
      if (!Number.isInteger(revision) || revision < 1) return storeError('revision must be a positive integer', 'revision');
      const target = revisions.find((r) => r.tenantId === tenantId && r.expressionId === expressionId && r.revision === revision);
      if (!target) return storeError('revision not found', 'revision');
      const now = clock();
      const restored = restoreDefinitionFromRevision(row.definition, target, now);
      const diags = validateExpressionDefinition(restored);
      if (diags.length > 0) {
        return storeError('restored definition invalid', String(diags[0].params?.field ?? 'definition'));
      }
      defs.set(key(tenantId, expressionId), { definition: restored, createdAt: row.createdAt, updatedAt: now });
      const nextRevision = countRevisions(tenantId, expressionId) + 1;
      revisions.push({
        tenantId, expressionId, revision: nextRevision, author,
        source: restored.source, createdAt: now,
        definition: cloneDefinition(restored),
      });
      return ok(restored);
    },

    diffRevisions(tenantId, expressionId, fromRevision, toRevision): RevisionDiff | undefined {
      const from = revisions.find((r) => r.tenantId === tenantId && r.expressionId === expressionId && r.revision === fromRevision);
      const to = revisions.find((r) => r.tenantId === tenantId && r.expressionId === expressionId && r.revision === toRevision);
      if (!from || !to) return undefined;
      return diffRevisionRows(from, to);
    },

    saveDependencies(tenantId, expressionId, deps): Result<void> {
      if (!defs.has(key(tenantId, expressionId))) {
        return err(makeError('ARTIFACT_INVALID', 'artifact', 'definition not found for dependencies',
          { details: { field: 'expressionId' } }));
      }
      depStore.set(key(tenantId, expressionId), Object.freeze([...deps]));
      return ok(undefined);
    },

    getDependencies(tenantId, expressionId) {
      return depStore.get(key(tenantId, expressionId)) ?? Object.freeze([]);
    },

    recordAudit(row) {
      audits.push(row);
    },

    listAudit(tenantId) {
      return Object.freeze(audits.filter((a) => a.tenantId === tenantId));
    },

    purgeAudit(tenantId, before) {
      if (typeof tenantId !== 'string' || tenantId.length === 0) return 0;
      if (typeof before !== 'number' || !Number.isFinite(before)) return 0;
      let removed = 0;
      for (let i = audits.length - 1; i >= 0; i--) {
        const row = audits[i];
        if (row.tenantId === tenantId && row.createdAt < before) {
          audits.splice(i, 1);
          removed += 1;
        }
      }
      return removed;
    },

    saveDebugSnapshot(row) {
      snapshots.set(key(row.tenantId, row.expressionId), row);
    },

    getDebugSnapshot(tenantId, expressionId, now) {
      const row = snapshots.get(key(tenantId, expressionId));
      if (!row || row.expiresAt <= now) return undefined; // 过期拒返（§13.4）
      return row;
    },

    saveFunction(row): Result<void> {
      if (row === null || typeof row !== 'object') return storeError('function row must be an object', 'function');
      for (const field of ['tenantId', 'name', 'version', 'publishState', 'owner'] as const) {
        const v = row[field];
        if (typeof v !== 'string' || v.length === 0) return storeError(`function row.${field} must be a non-empty string`, field);
      }
      if (row.trust !== 'builtin' && row.trust !== 'platform' && row.trust !== 'isolated-extension') {
        return storeError('function row.trust invalid', 'trust');
      }
      if (!Number.isFinite(row.createdAt) || !Number.isFinite(row.updatedAt)) {
        return storeError('function row timestamps must be finite numbers', 'updatedAt');
      }
      const k = fnKey(row.tenantId, row.name, row.version);
      const existing = fnRows.get(k);
      fnRows.set(k, Object.freeze({ ...row, createdAt: existing?.createdAt ?? row.createdAt }));
      return ok(undefined);
    },

    getFunction(tenantId, name, version) {
      return fnRows.get(fnKey(tenantId, name, version));
    },

    listFunctions(tenantId, name) {
      const out: ExpressionFunctionRow[] = [];
      for (const row of fnRows.values()) {
        if (row.tenantId !== tenantId) continue;
        if (name !== undefined && row.name !== name) continue;
        out.push(row);
      }
      out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
      return Object.freeze(out);
    },

    saveFunctionRevision(row): Result<void> {
      if (row === null || typeof row !== 'object') return storeError('function revision row must be an object', 'functionRevision');
      for (const field of ['tenantId', 'functionName', 'version'] as const) {
        const v = row[field];
        if (typeof v !== 'string' || v.length === 0) return storeError(`function revision row.${field} must be a non-empty string`, field);
      }
      if (row.frozenAt !== null && !Number.isFinite(row.frozenAt)) {
        return storeError('function revision row.frozenAt must be null or a finite number', 'frozenAt');
      }
      if (!Number.isFinite(row.createdAt)) return storeError('function revision row.createdAt must be a finite number', 'createdAt');
      const k = fnKey(row.tenantId, row.functionName, row.version);
      const existing = fnRevisions.get(k);
      fnRevisions.set(k, Object.freeze({ ...row, createdAt: existing?.createdAt ?? row.createdAt }));
      return ok(undefined);
    },

    listFunctionRevisions(tenantId, functionName) {
      const out: ExpressionFunctionRevisionRow[] = [];
      for (const row of fnRevisions.values()) {
        if (row.tenantId === tenantId && row.functionName === functionName) out.push(row);
      }
      out.sort((a, b) => a.createdAt - b.createdAt || (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
      return Object.freeze(out);
    },
  };
}