/**
 * 三类缓存键构造与依赖版本对账（§8.4 / §4.5.2 / §4.5.3，第三阶段批 2）。
 *
 * 冻结构成（下界，超集方向保守）：
 *  - Parse Cache 键 = sourceHash + languageVersion + compilerVersion，**刻意不含 runtimeVersion**
 *    （L2327：词法/语法产物只由源码与编译器决定；T2-CACHE-05 反向断言）。本实现另加 profile：
 *    parser 用 profile 判 await 诊断（非 async-read 报 ASYNC_NOT_ALLOWED），跨 profile 复用
 *    成功条目会漏诊断——加键只增 miss 不增 stale hit，是安全方向（ADR-0004 登记）。
 *  - Compile Cache 键 = 绑定八项逐项覆盖（§4.5.1 不变式，T2-CACHE-05 机器判）：
 *    sourceHash / languageVersion / compilerVersion / runtimeVersion / profile /
 *    registryFingerprint / policyFingerprint / contextFingerprint。另加 expectedType
 *    键成分防「同源码不同结果约束」跨约束复用（约束参与分析结论，ADR-0004 登记）。
 *    expressionId 刻意**不入键**：自动 id 由 idFactory 逐次生成，入键会让同源编译永不命中；
 *    宿主显式指定身份时的防误用由引擎命中侧身份检查承担（显式 id 与缓存产物不等 → 按 miss
 *    重编译，ADR-0004 登记）。
 *  - Result Cache 键 = 编译键 + 租户隔离键 + 依赖版本三元组 + pure 布尔 + 授权面指纹。
 *    pure 入键、purityReasons 全文不入键（T2-PURE-01⑥：函数改名只动原因串不动 pure，
 *    结果缓存不得被整片打挂）；runtimeVersion 经编译键传递（F-67）。
 *    **授权面指纹是本实现追加的安全键成分**：结果命中跳过逐读 Capability 检查（§5.1 控制点 5
 *    在 readPath 内），同租户不同授权面的两个 grant 若共享条目，会把特权用户的计算结果
 *    交给无权用户——按 D.3「授权等价类分片」口径，取 grant 的授权面（namespaces/functions/
 *    capabilities/propertyRules/profile/policyVersion）规范化哈希，**不含 subjectId/tenantId**
 *    （逐用户签发会把基数变成用户数×表达式数，D.3 禁令；租户由独立键成分承载）。
 *
 * 编码同源：全部经 canonicalSerialize（按键升序的确定性序列化，D.4「三处复用同一实现」
 * 取向）+ sha256Hex（小写 hex）。键构造器从包出口导出，供 T2-CACHE-05 对键构成做机器判。
 */
import { canonicalSerialize } from '../runtime/values';
import { sha256Hex } from '../security/sha256';
import type { TypeRef } from '../types';
import type { ExpressionProfile } from '../types';
import type { CapabilityGrant } from '../security/policy';
import type { DependencyDescriptor } from '../dependency/tracker';
import type { ScopeProvider } from '../scope/provider';

/**
 * Parse Cache 键（§8.4 第一行 + L2327 刻意差异）。
 * 四个成分里 profile 是实现追加（见文件头注）；runtimeVersion 刻意缺席——
 * 把三类缓存用同一串版本键一刀切会让每次语义修复额外作废全部解析缓存（L2327 原话）。
 *
 * @param sourceHash 源码 SHA-256（小写 hex，与产物绑定第一项同源）
 * @param languageVersion 宿主声明的 DSL 版本（EngineOptions.languageVersion）
 * @param compilerVersion 编译器实现版本（COMPILER_VERSION 常量）
 * @param profile 编译档（await 诊断依赖它，跨档不复用）
 */
export function parseCacheKey(sourceHash: string, languageVersion: string, compilerVersion: string, profile: ExpressionProfile): string {
  return sha256Hex(canonicalSerialize(['parse', sourceHash, languageVersion, compilerVersion, profile]));
}

/** 编译缓存键的入参形状：绑定八项 + expectedType 追加成分（expressionId 不入键，见文件头注）。 */
export interface CompileKeyParts {
  /** 源码 SHA-256（绑定第一项） */
  sourceHash: string;
  /** DSL 语言版本（绑定第二项，宿主声明） */
  languageVersion: string;
  /** 编译器实现版本（绑定第三项） */
  compilerVersion: string;
  /** 解释执行语义版本（绑定第八项，F-67；Parse 键刻意不含它） */
  runtimeVersion: string;
  /** 编译档（绑定第四项） */
  profile: ExpressionProfile;
  /** Registry 快照指纹（绑定第五项，§6.4 规则 5：集合变 → 指纹变 → 缓存失效） */
  registryFingerprint: string;
  /** 策略快照指纹（绑定第六项，D.3 授权等价类，不含 subjectId） */
  policyFingerprint: string;
  /** 上下文 Schema 指纹（绑定第七项，D.6；缺它 = 甲页面编译结论服务乙页面） */
  contextFingerprint: string;
  /** 结果约束（§11.1/§11.4）：参与分析结论，不同约束不得共享产物；缺省编码 null */
  expectedType?: TypeRef;
}

/**
 * Compile Cache 键（§4.5.2 八项逐项覆盖绑定八项，T2-CACHE-05 不变式）。
 * 成分顺序固定（canonicalSerialize 对数组保序），增删成分属缓存键变更——
 * 按 D.4「输入集合冻结」取向须评估全量失效规模并记 ADR。
 */
export function compileCacheKey(p: CompileKeyParts): string {
  return sha256Hex(canonicalSerialize([
    'compile',
    p.sourceHash, p.languageVersion, p.compilerVersion, p.runtimeVersion, p.profile,
    p.registryFingerprint, p.policyFingerprint, p.contextFingerprint,
    p.expectedType ?? null,
  ]));
}

/** 依赖版本三元组（§4.5.3 L917：缓存值写入时必须记录 (namespace, path, version)）。 */
export interface DepVersion {
  /** 依赖命名空间 */
  namespace: string;
  /** 依赖路径；dynamic 依赖按命名空间级记录为空路径（§5.4 规则 6 扩大失效范围） */
  path: readonly (string | number)[];
  /** 写入时刻 Provider.version 的读数（undefined 不入缓存，见 collectDepVersions） */
  version: number;
}

/**
 * 采集依赖版本三元组（结果缓存写入前置）。
 * 逐依赖调 ctx.scope.version：dynamic 依赖传空路径取命名空间级版本（L2263「无法精确表达
 * 的依赖必须扩大失效范围」——计算键的实际路径静态不可穷举，命名空间级是唯一不漏报的粒度）；
 * 静态依赖传完整路径（snapshotProvider 恒返回命名空间级、lazyProvider 透传宿主，两实现都兼容）。
 * **任一依赖版本 undefined → 返回 null（整条不入缓存）**：无法复核的条目命中即盲信，
 * 违反 L917「命中前逐条复核版本」；宁可少缓存不可错缓存（§4.5.3 未知即不纯同取向）。
 * version() 是元数据查询不是 read：不经 readPath、不消耗 maxContextReads、不 recordRead
 * （§5.4 规则 4 的计费单元是 read；L2194 只豁免了 steps，此口径 ADR-0004 登记）。
 * 结果按 (namespace, canonicalSerialize(path)) 排序去重，保证同依赖集构造同键。
 *
 * @param deps 产物静态依赖（§4.5 dependencies；执行期动态补边属平台侧调度，批 3）
 * @param scope 本次执行的上下文 Provider（版本现取，漂移即失效）
 * @returns 排序去重后的三元组；任一版本缺失返回 null
 */
export function collectDepVersions(deps: readonly DependencyDescriptor[], scope: ScopeProvider): DepVersion[] | null {
  const seen = new Map<string, DepVersion>();
  for (const d of deps) {
    const path = d.dynamic ? [] : d.path;
    const v = scope.version(d.namespace, path);
    if (v === undefined) return null;
    const key = canonicalSerialize([d.namespace, path]);
    if (!seen.has(key)) seen.set(key, { namespace: d.namespace, path, version: v });
  }
  return [...seen.values()].sort((a, b) => {
    const ka = canonicalSerialize([a.namespace, a.path]);
    const kb = canonicalSerialize([b.namespace, b.path]);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

/**
 * 命中前逐条复核版本（L917 冻结义务）。任一条当前读数与写入记录不等（或转为 undefined）
 * 即判失效——调用方按 miss 处置并重算。复核失败的条目不删除（LRU 自然淘汰），
 * 重算成功后同键覆盖写入新版本三元组。
 *
 * @param recorded 写入时刻记录的三元组
 * @param scope 本次执行的上下文 Provider
 * @returns true = 全部版本未漂移，可命中；false = 任一漂移，按 miss 处置
 */
export function recheckDepVersions(recorded: readonly DepVersion[], scope: ScopeProvider): boolean {
  for (const r of recorded) {
    const v = scope.version(r.namespace, r.path);
    if (v === undefined || v !== r.version) return false;
  }
  return true;
}

/**
 * grant 授权面指纹（结果缓存键的安全成分，见文件头注）。
 * 取授权判定真正消费的六个面：namespaces / functions / capabilities / propertyRules /
 * profile / policyVersion；排序后规范化哈希。**刻意不含 subjectId 与 tenantId**：
 * 前者是 D.3 禁止的逐用户键成分（授权等价类内共享是刻意设计），后者由结果键的独立成分承载。
 * 两个 grant 授权面全等 ⇔ 指纹等 ⇔ 逐读 Capability 判定结果全等（createCapabilityView
 * 的交集输入就是这六个面），因此共享缓存条目不改变任何授权结论。
 *
 * @param grant createContext 入参的能力授予（引擎在 createContext 期算好存 WeakMap，
 *        避免给 §5.2 冻结的 ExecutionContext 形状加字段）
 */
export function grantAuthFingerprint(grant: CapabilityGrant): string {
  const sortStrings = (xs: readonly string[]) => [...xs].sort();
  return sha256Hex(canonicalSerialize({
    namespaces: sortStrings(grant.namespaces),
    functions: sortStrings(grant.functions),
    capabilities: sortStrings(grant.capabilities),
    propertyRules: [...grant.propertyRules]
      .map(r => canonicalSerialize(r))
      .sort(),
    profile: grant.profile,
    policyVersion: grant.policyVersion,
  }));
}

/**
 * Result Cache 键（§4.5.2 末段 + §8.4 第三行）。
 * 成分：编译键（传递八项绑定含 runtimeVersion）+ 租户 + 依赖版本三元组 + pure 布尔 + 授权面指纹。
 * **pure 是布尔不是 purityReasons 全文**（L914/T2-PURE-01⑥）；依赖版本以三元组数组整体入键
 * （版本向量聚合方式未冻结，逐三元组规范化是实现自选，ADR-0004 登记）。
 *
 * @param compileKey 该产物的编译缓存键（compileCacheKey 产物）
 * @param tenantId 租户隔离键（§7.7 禁止跨租户共享含用户数据的结果）
 * @param depVersions 写入时刻的依赖版本三元组（collectDepVersions 产物）
 * @param pure 产物纯度布尔（准入已在调用方判过，这里再入键防原因串漂移打挂缓存）
 * @param authFingerprint grant 授权面指纹（grantAuthFingerprint 产物）
 */
export function resultCacheKey(compileKey: string, tenantId: string, depVersions: readonly DepVersion[], pure: boolean, authFingerprint: string): string {
  return sha256Hex(canonicalSerialize(['result', compileKey, tenantId, depVersions, pure, authFingerprint]));
}