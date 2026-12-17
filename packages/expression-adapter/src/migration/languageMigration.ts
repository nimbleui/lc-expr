/**
 * DSL 版本迁移工具（§14.1「升级前必须执行兼容性检测、表达式重编译、静态诊断和回归测试；禁止在未验证
 * 情况下批量重写历史表达式」/ §14.2 Major 变更治理 / §19 第四阶段「DSL 版本迁移」）。
 *
 * 职责分两步，读写分离：
 *  1. `planLanguageMigration(request)` —— **只读**规划：对租户内旧版本定义逐条做
 *     ① 兼容性检测（版本解析 + 升级级别 + 逐定义版本关系）；
 *     ② 目标版本重编译（以 toLanguageVersion 装配一台 Core 引擎逐条 compile）；
 *     ③ 静态诊断（编译诊断全量保留 + §14.1 类型缺口：要求 expectedType 的档位缺声明）；
 *     ④ 回归测试（可选用例：按目标版本产物执行，与期望值/期望错误码逐条比对）。
 *     产出冻结的 `LanguageMigrationReport`，**不写任何存储、不改任何定义**。
 *  2. `applyLanguageMigration(store, report, options)` —— 写入：必须 `confirm === true` 且报告
 *     `canApply === true`；逐条回读定义做乐观并发复核（版本仍等于报告记录值、非 frozen），
 *     写回 languageVersion 与 `metadata.lastCompiledArtifactHash`，并 `snapshotRevision` 留修订记录。
 *     任何一条失败即返回 Result 错误（不吞错）。
 *
 * 口径：
 *  - 租户隔离（§7.7）：请求 tenantId 必须等于每条定义的 tenantId、target.policy.tenantId，
 *    不一致直接拒绝（RangeError），不做跨租户混合规划；
 *  - 错误码集合封闭（53 码）：规划阶段不新增码，诊断复用 `ARTIFACT_INVALID`；写入失败返回
 *    `ARTIFACT_INVALID` + `details.field`；
 *  - 冻结定义（frozen）不可原地改（§11.5）：规划标 `frozen` 阻断并给出编译/回归诊断，写入拒绝；
 *  - 版本号格式按 `languageVersion.ts` 的数字点分口径，解析失败标 `unsupported-version` 阻断，
 *    不猜测、不降级为字符串比较；
 *  - 回归用例的上下文用 `snapshotProvider` 快照形态（`data` 命名空间 → 根值、`versions` 命名空间 → 版本），
 *    授权由用例自带 `grant` 提供（profile/tenant 必须与定义/请求一致，否则该用例按 context-error 记失败）；
 *  - 默认要求每条受影响定义至少一条回归用例（§14.1「禁止在未验证情况下批量重写」），
 *    可通过 `requireRegressionForAffected: false` 显式放宽（报告仍如实列出 `regression-missing` 与否）。
 */
import {
  ALL_PROFILES, createExpressionEngine, err, makeError, ok, snapshotProvider,
} from '@lowcode-expr/core';
import type {
  CapabilityGrant, CompiledExpression, Diagnostic, ExecutionContext, ExecutionLimits, ExpressionProfile,
  ExpressionValue, FunctionRegistrySnapshot, Result, ScopeProvider, SecurityPolicy, SecurityPolicySnapshot,
} from '@lowcode-expr/core';
import type { ExpressionDefinition } from '../config/definition';
import { validateExpressionDefinition } from '../config/definition';
import type { ExpressionStore } from '../config/store';
import type { LanguageUpgradeKind } from './languageVersion';
import { classifyLanguageUpgrade, compareLanguageVersions, parseLanguageVersion } from './languageVersion';

// ---------- 类型面 ----------

/** 单条定义的迁移判定状态；除 ready / skipped 外均为阻断态。 */
export type LanguageMigrationStatus =
  /** 目标版本编译通过、类型齐备、回归全部通过：可迁移。 */
  | 'ready'
  /** 定义已是目标版本：不受本次升级影响。 */
  | 'skipped'
  /** 定义形状非法（validateExpressionDefinition 报错）：阻断。 */
  | 'invalid-definition'
  /** 目标版本编译失败（存在 error 级诊断）：阻断。 */
  | 'compile-error'
  /** 缺少 expectedType 类型缺口（§14.1「pure-sync 等场景必填」）：阻断。 */
  | 'needs-expected-type'
  /** 冻结定义不可原地修改（§11.5，变更须产生新版本）：阻断。 */
  | 'frozen'
  /** 定义版本高于目标版本（不支持降级）：阻断。 */
  | 'newer-version'
  /** 定义当前 languageVersion 无法解析：阻断。 */
  | 'unsupported-version'
  /** 回归用例期望不符：阻断。 */
  | 'regression-failed'
  /** 受影响定义没有回归用例（§14.1 禁止未验证批量重写）：阻断。 */
  | 'regression-missing';

/** 回归用例期望结果：ok + 值，或 error + 错误码。 */
export type RegressionExpectation =
  | { readonly kind: 'ok'; readonly value: unknown }
  | { readonly kind: 'error'; readonly code: string };

/** 单条回归用例：对某定义的某组上下文数据断言目标版本产物结果。 */
export interface MigrationRegressionCase {
  /** 用例标识（可选；缺省 `${expressionId}#<全局序号>`）。 */
  readonly id?: string;
  /** 关联的定义 id（必须存在于请求的 definitions 中）。 */
  readonly expressionId: string;
  /** 执行授权（必填；grant.tenantId / grant.profile 与请求/定义一致才会成功建上下文）。 */
  readonly grant: CapabilityGrant;
  /** 命名空间 → 根值（快照形态上下文；缺省空表）。 */
  readonly data?: Readonly<Record<string, unknown>>;
  /** 命名空间 → 版本号（缺省空表，按 0 处理）。 */
  readonly versions?: Readonly<Record<string, number>>;
  readonly expected: RegressionExpectation;
}

/** 单条回归用例的执行结果（期望/实际均以规范化文本表示，便于报告比对）。 */
export interface MigrationRegressionResult {
  readonly caseId: string;
  readonly expressionId: string;
  readonly passed: boolean;
  /** 期望文本：`ok:<canonicalJson>` 或 `error:<CODE>`。 */
  readonly expected: string;
  /** 实际文本：`ok:<canonicalJson>` / `error:<CODE>` / `context-error:<CODE>`。 */
  readonly actual: string;
}

/** 单条定义的迁移规划条目（冻结）。 */
export interface LanguageMigrationEntry {
  readonly expressionId: string;
  readonly status: LanguageMigrationStatus;
  readonly previousLanguageVersion: string;
  readonly targetLanguageVersion: string;
  /** 是否属于"旧版本待升级"（previous < target）；unsupported / newer / skipped 为 false。 */
  readonly affected: boolean;
  /** 目标版本编译诊断（含 warning；形状非法时为定义校验诊断）。 */
  readonly diagnostics: readonly Diagnostic[];
  /** 编译成功时的产物 sourceHash（可写回 metadata.lastCompiledArtifactHash）。 */
  readonly artifactSourceHash?: string;
  /** 机器可读问题清单（如 `expected-type-missing` / `frozen-definition` / `regression-failed:<caseId>`）。 */
  readonly issues: readonly string[];
  readonly regression: readonly MigrationRegressionResult[];
  /** 人类可读主因（首条问题或编译首错码）。 */
  readonly reason?: string;
}

/** 规划报告汇总计数。 */
export interface LanguageMigrationSummary {
  readonly total: number;
  readonly affected: number;
  readonly ready: number;
  readonly skipped: number;
  readonly blocked: number;
  readonly byStatus: Readonly<Record<string, number>>;
  readonly regressionTotal: number;
  readonly regressionFailed: number;
}

/** 只读迁移规划报告（`readOnly: true`；写入须走 applyLanguageMigration + confirm）。 */
export interface LanguageMigrationReport {
  readonly tenantId: string;
  readonly fromLanguageVersion: string;
  readonly toLanguageVersion: string;
  readonly upgradeKind: LanguageUpgradeKind;
  /** 是否满足写入前提：升级级别合法（patch/minor/major）且无任何阻断项。 */
  readonly canApply: boolean;
  /** 阻断原因清单：报告级原因 + `${expressionId}:${status}` 条目级原因。 */
  readonly blocking: readonly string[];
  readonly entries: readonly LanguageMigrationEntry[];
  readonly summary: LanguageMigrationSummary;
  readonly readOnly: true;
}

/** 目标版本运行时装配（用于以 toLanguageVersion 编译/执行旧定义）。 */
export interface LanguageMigrationTarget {
  readonly registry: FunctionRegistrySnapshot;
  readonly policy: SecurityPolicy | SecurityPolicySnapshot;
  readonly scope: ScopeProvider;
  readonly limits?: Partial<ExecutionLimits>;
  readonly maxCacheEntries?: number;
  readonly clock?: () => number;
  readonly idFactory?: () => string;
}

/** 迁移规划请求。 */
export interface LanguageMigrationRequest {
  readonly tenantId: string;
  readonly fromLanguageVersion: string;
  readonly toLanguageVersion: string;
  /** 待扫描定义（必须全部属于 tenantId，id 唯一；通常取 store.listDefinitions(tenantId)）。 */
  readonly definitions: readonly ExpressionDefinition[];
  readonly target: LanguageMigrationTarget;
  readonly regressionCases?: readonly MigrationRegressionCase[];
  /** 要求 expectedType 的档位集合（缺省 ['pure-sync']，§14.1「pure-sync 等场景必填」）。 */
  readonly requireExpectedTypeProfiles?: readonly ExpressionProfile[];
  /** 是否要求每条受影响定义至少一条回归用例（缺省 true，§14.1 禁止未验证批量重写）。 */
  readonly requireRegressionForAffected?: boolean;
}

/** 写入选项：confirm 必须显式为 true（人工确认闸门，§14.1 L2967 / §14.2 Major 流程）。 */
export interface LanguageMigrationApplyOptions {
  readonly confirm: boolean;
  /** 修订作者（非空串，写入 expression_revision.author）。 */
  readonly author: string;
  readonly clock?: () => number;
}

/** 写入结果。 */
export interface LanguageMigrationApplyResult {
  readonly tenantId: string;
  readonly fromLanguageVersion: string;
  readonly toLanguageVersion: string;
  readonly updated: readonly string[];
  readonly skipped: readonly string[];
  readonly updatedAt: number;
}

// ---------- 工具 ----------

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object';
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

/** 规范化 JSON 文本：对象键排序、数组保序、undefined 显式化、-0 归一 0（回归值比对用）。 */
function canonicalJson(value: unknown): string {
  if (value === undefined) return '"<undefined>"';
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'number') {
    const n = value as number;
    if (Object.is(n, -0)) return '0';
    if (!Number.isFinite(n)) return JSON.stringify(`<number:${String(n)}>`);
    return JSON.stringify(n);
  }
  if (t === 'boolean' || t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(`<${t}>`);
}

function validateRequest(request: LanguageMigrationRequest): void {
  if (!isObject(request)) throw new TypeError('LanguageMigrationRequest must be an object');
  if (!isNonEmptyString(request.tenantId)) throw new TypeError('request.tenantId must be a non-empty string');
  if (!isNonEmptyString(request.fromLanguageVersion)) {
    throw new TypeError('request.fromLanguageVersion must be a non-empty string');
  }
  if (!isNonEmptyString(request.toLanguageVersion)) {
    throw new TypeError('request.toLanguageVersion must be a non-empty string');
  }
  if (!Array.isArray(request.definitions)) throw new TypeError('request.definitions must be an array');
  const target = request.target;
  if (!isObject(target)) throw new TypeError('request.target must be an object');
  if (!isObject(target.registry)) throw new TypeError('request.target.registry is required');
  if (!isObject(target.policy)) throw new TypeError('request.target.policy is required');
  if (!isObject(target.scope)) throw new TypeError('request.target.scope is required');
  if (target.policy.tenantId !== request.tenantId) {
    throw new RangeError('request.target.policy.tenantId must equal request.tenantId');
  }
  if (request.requireExpectedTypeProfiles !== undefined) {
    if (!Array.isArray(request.requireExpectedTypeProfiles)) {
      throw new TypeError('request.requireExpectedTypeProfiles must be an array');
    }
    for (const p of request.requireExpectedTypeProfiles) {
      if (!ALL_PROFILES.includes(p)) throw new RangeError(`unknown profile in requireExpectedTypeProfiles: ${String(p)}`);
    }
  }
  if (request.requireRegressionForAffected !== undefined && typeof request.requireRegressionForAffected !== 'boolean') {
    throw new TypeError('request.requireRegressionForAffected must be a boolean');
  }
  const ids = new Set<string>();
  for (const def of request.definitions) {
    if (!isObject(def) || !isNonEmptyString(def.id)) {
      throw new TypeError('each definition must be an object with a non-empty string id');
    }
    if (def.tenantId !== request.tenantId) {
      throw new RangeError(`definition ${def.id} belongs to another tenant (${String(def.tenantId)})`);
    }
    if (ids.has(def.id)) throw new RangeError(`duplicate definition id: ${def.id}`);
    ids.add(def.id);
  }
  if (request.regressionCases !== undefined) {
    if (!Array.isArray(request.regressionCases)) throw new TypeError('request.regressionCases must be an array');
    for (const rc of request.regressionCases) {
      if (!isObject(rc)) throw new TypeError('each regression case must be an object');
      if (!isNonEmptyString(rc.expressionId)) {
        throw new TypeError('regression case.expressionId must be a non-empty string');
      }
      if (!ids.has(rc.expressionId)) {
        throw new RangeError(`regression case references unknown expressionId: ${rc.expressionId}`);
      }
      if (!isObject(rc.grant)) throw new TypeError('regression case.grant is required');
      if (rc.data !== undefined && !isObject(rc.data)) throw new TypeError('regression case.data must be an object');
      if (rc.versions !== undefined) {
        if (!isObject(rc.versions)) throw new TypeError('regression case.versions must be an object');
        for (const [k, v] of Object.entries(rc.versions)) {
          if (typeof v !== 'number' || !Number.isFinite(v)) {
            throw new RangeError(`regression case.versions.${k} must be a finite number`);
          }
        }
      }
      if (!isObject(rc.expected)) throw new TypeError('regression case.expected is required');
      if (rc.expected.kind === 'ok') {
        if (!('value' in rc.expected)) throw new TypeError('regression case.expected.value is required for kind=ok');
      } else if (rc.expected.kind === 'error') {
        if (!isNonEmptyString(rc.expected.code)) {
          throw new TypeError('regression case.expected.code must be a non-empty string for kind=error');
        }
      } else {
        throw new RangeError('regression case.expected.kind must be "ok" or "error"');
      }
    }
  }
}

function freezeEntry(entry: LanguageMigrationEntry): LanguageMigrationEntry {
  return Object.freeze({
    ...entry,
    diagnostics: Object.freeze([...entry.diagnostics]),
    issues: Object.freeze([...entry.issues]),
    regression: Object.freeze([...entry.regression]),
  });
}

/**
 * 回归求值的上下文 scope：命名空间名单与 schema 沿用 `target.scope`（保证 `contextFingerprint`
 * 与目标版本编译产物一致，否则 evaluateSync 的绑定复校会以 VERSION_MISMATCH 拒绝），
 * 读取值与命名空间版本由用例自带的快照数据提供（经 snapshotProvider 规范化与值校验）。
 */
function overlayScope(
  base: ScopeProvider,
  data: Readonly<Record<string, unknown>>,
  versions: Readonly<Record<string, number>>,
): ScopeProvider {
  const snapshot = snapshotProvider({ values: data, versions });
  return {
    namespaces: () => base.namespaces(),
    read: (namespace, path) => snapshot.read(namespace, path),
    schema: (namespace) => base.schema(namespace),
    version: (namespace, path) => snapshot.version(namespace, path),
  };
}

// ---------- 规划（只读） ----------

/**
 * 生成只读语言版本迁移报告。永不修改 definitions / target / 任何存储。
 * @throws TypeError / RangeError 请求形状非法、跨租户定义、重复 id、回归用例引用未知定义
 */
export function planLanguageMigration(request: LanguageMigrationRequest): LanguageMigrationReport {
  validateRequest(request);
  const tenantId = request.tenantId;
  const from = request.fromLanguageVersion;
  const to = request.toLanguageVersion;
  const requireTypeProfiles = request.requireExpectedTypeProfiles ?? (['pure-sync'] as readonly ExpressionProfile[]);
  const requireRegression = request.requireRegressionForAffected ?? true;
  const target = request.target;

  // 回归用例按 expressionId 分组（保留输入序；caseId 缺省用全局 1 基序号）
  const casesById = new Map<string, Array<{ rc: MigrationRegressionCase; index: number }>>();
  const allCases = request.regressionCases ?? [];
  allCases.forEach((rc, index) => {
    const list = casesById.get(rc.expressionId);
    if (list) list.push({ rc, index });
    else casesById.set(rc.expressionId, [{ rc, index }]);
  });

  const engine = createExpressionEngine({
    languageVersion: to,
    registry: target.registry,
    policy: target.policy,
    scope: target.scope,
    ...(target.limits !== undefined ? { limits: target.limits } : {}),
    ...(target.maxCacheEntries !== undefined ? { maxCacheEntries: target.maxCacheEntries } : {}),
    ...(target.clock !== undefined ? { clock: target.clock } : {}),
    ...(target.idFactory !== undefined ? { idFactory: target.idFactory } : {}),
  });

  const entries: LanguageMigrationEntry[] = [];
  try {
    const defs = [...request.definitions].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const targetParsed = parseLanguageVersion(to);
    for (const def of defs) {
      const previous = def.languageVersion;
      const prevParsed = parseLanguageVersion(previous);
      // ① 兼容性检测：已是目标版本 → skipped；无法解析 / 高于目标 → 阻断
      if (prevParsed !== null && targetParsed !== null && compareLanguageVersions(prevParsed, targetParsed) === 0) {
        entries.push(freezeEntry({
          expressionId: def.id,
          status: 'skipped',
          previousLanguageVersion: previous,
          targetLanguageVersion: to,
          affected: false,
          diagnostics: [],
          issues: [],
          regression: [],
        }));
        continue;
      }
      if (prevParsed === null) {
        entries.push(freezeEntry({
          expressionId: def.id,
          status: 'unsupported-version',
          previousLanguageVersion: previous,
          targetLanguageVersion: to,
          affected: false,
          diagnostics: [],
          issues: ['unsupported-version'],
          regression: [],
          reason: `definition languageVersion '${previous}' is not a numeric dotted version`,
        }));
        continue;
      }
      if (targetParsed === null) {
        entries.push(freezeEntry({
          expressionId: def.id,
          status: 'unsupported-version',
          previousLanguageVersion: previous,
          targetLanguageVersion: to,
          affected: false,
          diagnostics: [],
          issues: ['unsupported-target-version'],
          regression: [],
          reason: `target languageVersion '${to}' is not a numeric dotted version`,
        }));
        continue;
      }
      if (compareLanguageVersions(prevParsed, targetParsed) > 0) {
        entries.push(freezeEntry({
          expressionId: def.id,
          status: 'newer-version',
          previousLanguageVersion: previous,
          targetLanguageVersion: to,
          affected: false,
          diagnostics: [],
          issues: ['newer-version'],
          regression: [],
          reason: `definition languageVersion '${previous}' is newer than target '${to}'`,
        }));
        continue;
      }

      // ② 定义形状校验（持久化边界 fail-closed）
      const shapeDiags = validateExpressionDefinition(def);
      if (shapeDiags.length > 0) {
        entries.push(freezeEntry({
          expressionId: def.id,
          status: 'invalid-definition',
          previousLanguageVersion: previous,
          targetLanguageVersion: to,
          affected: true,
          diagnostics: shapeDiags,
          issues: ['invalid-definition'],
          regression: [],
          reason: shapeDiags[0].message,
        }));
        continue;
      }

      // ③ 目标版本重编译 + 静态诊断
      const compiled = engine.compile(def.source, {
        profile: def.profile,
        ...(def.expectedType !== undefined ? { expectedType: def.expectedType } : {}),
        expressionId: def.id,
        schemaVersion: def.schemaVersion,
      });
      const diagnostics = compiled.diagnostics;
      if (!compiled.success || compiled.artifact === null) {
        const firstError = diagnostics.find((d) => d.severity === 'error');
        entries.push(freezeEntry({
          expressionId: def.id,
          status: 'compile-error',
          previousLanguageVersion: previous,
          targetLanguageVersion: to,
          affected: true,
          diagnostics,
          issues: ['compile-error'],
          regression: [],
          reason: firstError ? `${firstError.code}: ${firstError.message}` : 'compile failed',
        }));
        continue;
      }
      const artifact: CompiledExpression = compiled.artifact;
      const issues: string[] = [];

      // 类型缺口（§14.1 类型缺口报告义务）
      if (requireTypeProfiles.includes(def.profile) && def.expectedType === undefined) {
        issues.push('expected-type-missing');
      }
      // 冻结定义不可原地改（§11.5）
      if (def.status === 'frozen') issues.push('frozen-definition');

      // ④ 回归测试
      const regression: MigrationRegressionResult[] = [];
      const cases = casesById.get(def.id) ?? [];
      if (requireRegression && cases.length === 0) issues.push('regression-missing');
      for (const { rc, index } of cases) {
        const caseId = rc.id ?? `${def.id}#${index + 1}`;
        const expectedText = rc.expected.kind === 'ok'
          ? `ok:${canonicalJson(rc.expected.value)}`
          : `error:${rc.expected.code}`;
        let actualText: string;
        let passed = false;
        let ctxValue: ExecutionContext | null = null;
        try {
          const scope = overlayScope(target.scope, rc.data ?? {}, rc.versions ?? {});
          const ctxResult = engine.createContext({
            profile: def.profile,
            grant: rc.grant,
            scope,
            expression: artifact,
            traceId: `migration-${def.id}-${index + 1}`,
            tenantId,
          });
          if (!ctxResult.ok) {
            actualText = `context-error:${ctxResult.error.code}`;
          } else {
            ctxValue = ctxResult.value;
            actualText = '';
          }
        } catch (e) {
          const code = isObject(e) && typeof (e as { code?: unknown }).code === 'string'
            ? (e as { code: string }).code
            : 'CONTEXT_INVALID';
          actualText = `context-error:${code}`;
        }
        if (ctxValue !== null) {
          const res = engine.evaluateSync(artifact, ctxValue);
          if (res.ok) {
            actualText = `ok:${canonicalJson(res.value as ExpressionValue)}`;
            passed = rc.expected.kind === 'ok'
              && canonicalJson(res.value) === canonicalJson(rc.expected.value);
          } else {
            actualText = `error:${res.error.code}`;
            passed = rc.expected.kind === 'error' && res.error.code === rc.expected.code;
          }
        }
        if (!passed) issues.push(`regression-failed:${caseId}`);
        regression.push(Object.freeze({
          caseId, expressionId: def.id, passed, expected: expectedText, actual: actualText,
        }));
      }

      // 状态优先级：类型缺口 → 冻结 → 回归失败 → 缺回归 → ready
      let status: LanguageMigrationStatus;
      if (issues.includes('expected-type-missing')) status = 'needs-expected-type';
      else if (issues.includes('frozen-definition')) status = 'frozen';
      else if (issues.some((i) => i.startsWith('regression-failed:'))) status = 'regression-failed';
      else if (issues.includes('regression-missing')) status = 'regression-missing';
      else status = 'ready';

      entries.push(freezeEntry({
        expressionId: def.id,
        status,
        previousLanguageVersion: previous,
        targetLanguageVersion: to,
        affected: true,
        diagnostics,
        artifactSourceHash: artifact.sourceHash,
        issues,
        regression,
        ...(issues.length > 0 ? { reason: issues.join('; ') } : {}),
      }));
    }
  } finally {
    engine.dispose();
  }

  // 报告级升级级别判定（§14.2）
  const upgradeKind = classifyLanguageUpgrade(from, to);
  const blocking: string[] = [];
  if (upgradeKind === 'invalid') blocking.push('invalid-language-version');
  else if (upgradeKind === 'downgrade') blocking.push('downgrade-not-allowed');
  else if (upgradeKind === 'same') blocking.push('no-version-change');
  for (const entry of entries) {
    if (entry.status !== 'ready' && entry.status !== 'skipped') {
      blocking.push(`${entry.expressionId}:${entry.status}`);
    }
  }

  let affectedCount = 0;
  let ready = 0;
  let skipped = 0;
  let blocked = 0;
  let regressionTotal = 0;
  let regressionFailed = 0;
  const byStatus: Record<string, number> = {};
  for (const entry of entries) {
    byStatus[entry.status] = (byStatus[entry.status] ?? 0) + 1;
    if (entry.affected) affectedCount += 1;
    if (entry.status === 'ready') ready += 1;
    if (entry.status === 'skipped') skipped += 1;
    if (entry.status !== 'ready' && entry.status !== 'skipped') blocked += 1;
    regressionTotal += entry.regression.length;
    regressionFailed += entry.regression.filter((r) => !r.passed).length;
  }

  return Object.freeze({
    tenantId,
    fromLanguageVersion: from,
    toLanguageVersion: to,
    upgradeKind,
    canApply: blocking.length === 0,
    blocking: Object.freeze(blocking),
    entries: Object.freeze(entries),
    summary: Object.freeze({
      total: entries.length,
      affected: affectedCount,
      ready,
      skipped,
      blocked,
      byStatus: Object.freeze(byStatus),
      regressionTotal,
      regressionFailed,
    }),
    readOnly: true as const,
  });
}

// ---------- 写入（人工确认） ----------

/**
 * 按只读报告执行迁移写入（§14.1 L2967：实际写入需人工确认；§14.2 Major 流程）。
 *
 * 闸门（任一不过即拒绝，不写任何行）：
 *  - `options.confirm === true`（显式人工确认）；
 *  - `report.canApply === true`（无阻断项、升级级别合法）；
 *  - 每条 ready 定义回读存储：仍存在、languageVersion 仍等于报告记录的 previousLanguageVersion
 *    （乐观并发复核，报告生成后被改动则拒绝 stale-definition）、非 frozen。
 *
 * 逐条写入：`saveDefinition`（languageVersion → to、metadata.updatedAt、lastCompiledArtifactHash）
 * 后 `snapshotRevision` 留修订记录（全量定义快照）；任一条失败立即返回该错误（Result）。
 */
export function applyLanguageMigration(
  store: Pick<ExpressionStore, 'getDefinition' | 'saveDefinition' | 'snapshotRevision'>,
  report: LanguageMigrationReport,
  options: LanguageMigrationApplyOptions,
): Result<LanguageMigrationApplyResult> {
  if (!isObject(store) || typeof store.getDefinition !== 'function'
    || typeof store.saveDefinition !== 'function' || typeof store.snapshotRevision !== 'function') {
    throw new TypeError('store with getDefinition/saveDefinition/snapshotRevision is required');
  }
  if (!isObject(report) || !Array.isArray(report.entries)) {
    throw new TypeError('LanguageMigrationReport required');
  }
  if (!isObject(options)) throw new TypeError('LanguageMigrationApplyOptions required');
  if (options.confirm !== true) {
    throw new RangeError('applyLanguageMigration requires explicit confirm: true (manual confirmation gate)');
  }
  if (!isNonEmptyString(options.author)) throw new TypeError('options.author must be a non-empty string');
  const clock = options.clock ?? Date.now;
  if (typeof clock !== 'function') throw new TypeError('options.clock must be a function');

  if (!report.canApply) {
    return err(makeError('ARTIFACT_INVALID', 'artifact', 'migration report is not applicable',
      { details: { field: 'report', reason: report.blocking[0] ?? 'blocked' } }));
  }

  const now = clock();
  const updated: string[] = [];
  const skipped: string[] = [];
  for (const entry of report.entries) {
    if (entry.status === 'skipped') {
      skipped.push(entry.expressionId);
      continue;
    }
    if (entry.status !== 'ready') {
      return err(makeError('ARTIFACT_INVALID', 'artifact', 'migration entry is not ready',
        { details: { field: 'status', expressionId: entry.expressionId, reason: entry.status } }));
    }
    const current = store.getDefinition(report.tenantId, entry.expressionId);
    if (current === undefined) {
      return err(makeError('ARTIFACT_INVALID', 'artifact', 'definition not found during migration',
        { details: { field: 'expressionId', expressionId: entry.expressionId, reason: 'definition-not-found' } }));
    }
    if (current.languageVersion !== entry.previousLanguageVersion) {
      return err(makeError('ARTIFACT_INVALID', 'artifact', 'definition changed since migration plan',
        { details: { field: 'languageVersion', expressionId: entry.expressionId, reason: 'stale-definition' } }));
    }
    if (current.status === 'frozen') {
      return err(makeError('ARTIFACT_INVALID', 'artifact', 'frozen definition cannot be migrated in place',
        { details: { field: 'status', expressionId: entry.expressionId, reason: 'frozen-definition' } }));
    }
    const next: ExpressionDefinition = {
      ...current,
      languageVersion: report.toLanguageVersion,
      metadata: {
        ...current.metadata,
        updatedAt: now,
        ...(entry.artifactSourceHash !== undefined
          ? { lastCompiledArtifactHash: entry.artifactSourceHash }
          : {}),
      },
    };
    const saved = store.saveDefinition(next);
    if (!saved.ok) return err(saved.error);
    const snap = store.snapshotRevision(report.tenantId, entry.expressionId, options.author);
    if (!snap.ok) return err(snap.error);
    updated.push(entry.expressionId);
  }

  return ok(Object.freeze({
    tenantId: report.tenantId,
    fromLanguageVersion: report.fromLanguageVersion,
    toLanguageVersion: report.toLanguageVersion,
    updated: Object.freeze(updated),
    skipped: Object.freeze(skipped),
    updatedAt: now,
  }));
}
