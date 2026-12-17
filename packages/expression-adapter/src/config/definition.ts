/**
 * 统一表达式配置模型（§14.1，§19 第二阶段「统一表达式配置模型」项）。
 *
 * ExpressionDefinition 是持久化的事实来源；CompiledExpression 只是可重建缓存（§14.1 L2969：
 * 产物落库不得作为执行输入绕过 §4.4.2 重校验）。本模块交付：定义类型与五值状态枚举、
 * 持久化边界的 fail-closed 校验、旧 mode → profile 的**只读**迁移规划（L2967：转换工具必须
 * 只读产出诊断报告，实际写入需人工确认）、产物过期判定（lastCompiledArtifactHash vs sourceHash）。
 *
 * 通道选择（ADR-0003 登记，与 compileBinding 先例同形）：定义形状非法走 ARTIFACT_INVALID
 * （phase='artifact'，params.kind='definition' + field）——附录 E 无 CONFIG_* 码（装配期配置
 * 错误走 EngineConfigError，持久化定义校验无冻结码），不新增错误码，复用 53 码集合。
 */
import type { DependencyDescriptor, Diagnostic, ExpressionProfile, TypeRef } from '@lowcode-expr/core';
import { ALL_PROFILES, makeDiagnostic } from '@lowcode-expr/core';

/**
 * §11.5 八状态发布流程在**定义层**的五值投影（L2610 冻结映射）。
 * 两套枚举不得各自扩展：新增状态必须同时改本枚举与 functions/governance 的 PublishState。
 */
export type ExpressionDefinitionStatus =
  /**
   * 含义：草稿，对应发布流程的「草稿」。
   * 触发位置：设计器保存未提交校验的定义。
   * 作用：可自由编辑；不可被任何执行面调用（未发布）。
   */
  | 'draft'
  /**
   * 含义：校验中，对应「静态校验 / 权限审核 / 测试」三阶段的合并投影。
   * 触发位置：提交校验后、发布前。
   * 作用：编辑受限（源改动应回到 draft 重走校验）；不可调用。
   */
  | 'validating'
  /**
   * 含义：已发布，对应「发布」。
   * 触发位置：发布流程走完。
   * 作用：唯一可被运行期正常调用的活跃态（frozen 亦可调用，见下）。
   */
  | 'published'
  /**
   * 含义：版本冻结，对应「版本冻结」。
   * 触发位置：发布后锁定版本。
   * 作用：不可修改（变更产生新版本/新 revision）；仍可调用——冻结锁的是内容不是可用性。
   */
  | 'frozen'
  /**
   * 含义：已下线，对应「下线」。
   * 触发位置：下线动作（保留审计并使相关缓存失效，§11.5）。
   * 作用：不可调用；历史 revision 可经「回滚」动作重新置为 published（回滚是动作不是状态）。
   */
  | 'retired';

/** 五值封闭清单（校验与遍历共用唯一出处）。 */
export const DEFINITION_STATUSES: readonly ExpressionDefinitionStatus[] =
  ['draft', 'validating', 'published', 'frozen', 'retired'];

/**
 * §14.1 冻结的表达式定义（L2936–2965 逐字字段）。
 * 原模型的 mode/returnType 已废除：profile 取代 mode（§3.4 映射表），expectedType 取代 returnType。
 */
export interface ExpressionDefinition {
  /** expressionId 稳定来源（§4.5）：落库/提交闸门取代键都取它，不用引擎缺省生成的 id。 */
  readonly id: string;
  /** 必填：§7.7 五个隔离面的存储层前提。 */
  readonly tenantId: string;
  /** 归属页面/模块，便于批量重编译与影响分析。 */
  readonly namespacePath?: string;
  /** 人类可读名。 */
  readonly name?: string;
  /** 事实来源。 */
  readonly source: string;
  /** 取代 mode（§3.4 映射表）。 */
  readonly profile: ExpressionProfile;
  /** 取代 returnType（§9.2）；pure-sync 等场景必填（宿主约定，Core 不强制）。 */
  readonly expectedType?: TypeRef;
  /** DSL 语法/语义版本（七类版本之一，载体见 §14.1 版本表）。 */
  readonly languageVersion: string;
  /** 变量 Schema 版本：只用于排障与审计，生效判定靠 contextFingerprint（D.6）。 */
  readonly schemaVersion: string;
  /** 五值状态（§11.5 投影）。 */
  readonly status: ExpressionDefinitionStatus;
  /** 仅表示运行开关，不作为安全手段（§4.2.5）：授权仍由 §7.5 判定链强制。 */
  readonly enabled: boolean;
  /** 责任人，审计与回滚归属。 */
  readonly owner: string;
  /** 治理元数据。 */
  readonly metadata: {
    readonly description?: string;
    /** 统一类型 DependencyDescriptor（废除旧 Dependency）。 */
    readonly dependencies?: readonly DependencyDescriptor[];
    readonly createdAt?: number;
    readonly updatedAt?: number;
    readonly lastValidatedAt?: number;
    /** 与产物 sourceHash 对比判断是否过期（isDefinitionStale）。 */
    readonly lastCompiledArtifactHash?: string;
  };
}

/**
 * 持久化边界校验（fail-closed）：定义来自存储/导入 JSON，TypeScript 类型在边界外不存在。
 * 返回诊断数组（空 = 合法）；全部 error 级，不用 warning 兜底（§13.2 规则 8 取向）。
 * 判据：必填字符串非空、profile ∈ 六档、status ∈ 五值、enabled 布尔、metadata 对象、
 * expectedType 若在场必须是对象（TypeRef 形状的深度校验归编译面，本层不重复）。
 */
export function validateExpressionDefinition(def: ExpressionDefinition): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];
  const reject = (field: string, message: string) =>
    diags.push(makeDiagnostic('ARTIFACT_INVALID', 'artifact', message, { params: { kind: 'definition', field } }));

  if (def === null || typeof def !== 'object') {
    reject('definition', 'definition must be an object');
    return diags;
  }
  for (const field of ['id', 'tenantId', 'source', 'languageVersion', 'schemaVersion', 'owner'] as const) {
    const v = def[field];
    if (typeof v !== 'string' || v.length === 0) reject(field, `definition.${field} must be a non-empty string`);
  }
  if (!ALL_PROFILES.includes(def.profile)) reject('profile', 'definition.profile must be one of the six profiles');
  if (!DEFINITION_STATUSES.includes(def.status)) reject('status', 'definition.status must be one of the five statuses');
  if (typeof def.enabled !== 'boolean') reject('enabled', 'definition.enabled must be a boolean');
  if (def.metadata === null || typeof def.metadata !== 'object') reject('metadata', 'definition.metadata must be an object');
  if (def.expectedType !== undefined && (def.expectedType === null || typeof def.expectedType !== 'object')) {
    reject('expectedType', 'definition.expectedType must be a TypeRef when present');
  }
  return diags;
}

/**
 * 产物过期判定（§14.1 metadata.lastCompiledArtifactHash 的消费点）：
 * 定义的最近编译产物哈希与当前产物 sourceHash 不等 ⇒ 源码或语义已变，产物过期。
 * 未记录哈希（undefined）视为过期——没有对账依据时不得声称新鲜（fail-closed 取向）。
 */
export function isDefinitionStale(def: ExpressionDefinition, artifactSourceHash: string): boolean {
  return def.metadata.lastCompiledArtifactHash !== artifactSourceHash;
}

/** 旧模式定义（§3.4 映射表左列；mode/returnType 已废除，仅迁移期存在）。 */
export interface LegacyModeDefinition {
  readonly id: string;
  readonly mode: 'value' | 'object' | 'array' | 'boolean' | 'template' | 'transform' | 'validator' | 'condition' | 'async';
  readonly returnType?: TypeRef;
}

/** 迁移规划报告（只读，L2967：实际写入需人工确认，禁止无回归批量重写）。 */
export interface ModeMigrationReport {
  /** 可机械转换的条目：mode → profile 映射结果。 */
  readonly migrated: ReadonlyArray<{ id: string; profile: ExpressionProfile; expectedType?: TypeRef }>;
  /** 需人工补齐的缺口：object/array/value 类绑定缺 expectedType（§3.4 映射表要求补）。 */
  readonly gaps: ReadonlyArray<{ id: string; reason: string }>;
}

/** §3.4 L216–224 冻结的 mode → profile 映射（唯一出处）。 */
const MODE_MAP: Readonly<Record<LegacyModeDefinition['mode'], ExpressionProfile>> = Object.freeze({
  value: 'pure-sync', object: 'pure-sync', array: 'pure-sync',
  boolean: 'condition', template: 'template', transform: 'transform',
  validator: 'validator', condition: 'condition', async: 'async-read',
});

/**
 * 旧 mode 迁移规划（只读）：value/object/array → pure-sync 且必须补 expectedType；
 * 缺 returnType 的进 gaps 而不是静默放行（§14.1 L2967「类型缺口」报告义务）。
 * 本函数不写任何存储、不改任何定义——写入是人工确认后的独立动作（§14.2 Major 流程）。
 */
export function planModeMigration(legacy: readonly LegacyModeDefinition[]): ModeMigrationReport {
  const migrated: Array<{ id: string; profile: ExpressionProfile; expectedType?: TypeRef }> = [];
  const gaps: Array<{ id: string; reason: string }> = [];
  for (const item of legacy) {
    const profile = MODE_MAP[item.mode];
    if (profile === undefined) {
      gaps.push({ id: item.id, reason: `unknown legacy mode: ${String(item.mode)}` });
      continue;
    }
    const needsType = item.mode === 'value' || item.mode === 'object' || item.mode === 'array';
    if (needsType && item.returnType === undefined) {
      gaps.push({ id: item.id, reason: `mode '${item.mode}' requires expectedType (returnType missing)` });
      continue;
    }
    migrated.push({ id: item.id, profile, expectedType: item.returnType });
  }
  return Object.freeze({ migrated: Object.freeze(migrated), gaps: Object.freeze(gaps) });
}