/**
 * 引擎工厂与统一 API（§5.3 / §16）。
 * 装配期校验失败抛 EngineConfigError（不进附录 E）；求值期失败一律 Result。
 * 第三阶段批 2：三类缓存已交付（§8.4，cache/ 模块）——Parse/Compile/Result 键构成见 cache/keys.ts，
 * 编译+结果共享 LRU 上限（maxCacheEntries），cacheHit 两枚枚举各归其载体（T2-WORKER-09⑦ 差集不变）。
 * compile 的上下文通道经 EngineOptions.scope 可选注入（ADR-0002 第 1 条）。
 */
import type { ExpressionProfile, Result, TypeRef } from './types';
import { ALL_PROFILES, err, ok } from './types';
import type { Diagnostic, ExpressionError } from './errors/diagnostic';
import { EngineConfigError, makeDiagnostic, makeError } from './errors/diagnostic';
import { lex } from './lexer/lexer';
import { parse } from './parser/parser';
import type { ExpressionNode } from './ast/nodes';
import { astDepth, childrenOf, countNodes, preorder } from './ast/children';
import { parseNode } from './ast/parseNode';
import { analyze } from './compiler/analyzer';
import type { AnalysisOutput } from './compiler/analyzer';
import type {
  CompiledExpression, CompileOptions, CompileResult, ExpressionAnalysis, ParseResult, PurityReason, ValidateOptions,
} from './compiler/artifact';
import { COMPILER_VERSION, CORE_API_VERSION, RUNTIME_VERSION, createIdFactory } from './compiler/artifact';
import type { FunctionRegistrySnapshot } from './functions/types';
import { isRegistrySnapshot } from './functions/registry';
import { RESERVED_WORDS } from './lexer/lexer';
import type { CapabilityGrant, SecurityPolicy, SecurityPolicySnapshot } from './security/policy';
import { createCapabilityView, freezePolicySnapshot, policySnapshotFingerprint, validatePropertyRules } from './security/policy';
import { sha256Hex } from './security/sha256';
import { canonicalSerialize, valueTag } from './runtime/values';
import type { ExecutionLimits } from './runtime/limits';
import { effectiveLimits, ENGINE_BASELINE, LIMIT_FIELDS, strictestBaseline } from './runtime/limits';
import { createBudget } from './runtime/budget';
import type { ExecutionStats } from './runtime/budget';
import { createAsyncRuntime } from './runtime/asyncRuntime';
import type { AsyncRuntimeInternal } from './runtime/asyncRuntime';
import type { ExecutionContext } from './runtime/context';
import { createInterpreter } from './runtime/interpreter';
import { createTraceRecorder } from './runtime/trace';
import type { TraceRecorder } from './runtime/trace';
import type { ScopeProvider, ScopeSnapshot } from './scope/provider';
import { snapshotBytes, snapshotProvider } from './scope/provider';
import { createReadMemo } from './scope/memo';
import type { DependencyTracker } from './dependency/tracker';
import { createDependencyTracker } from './dependency/tracker';
import { createLruCache } from './cache/lru';
import {
  parseCacheKey, compileCacheKey, resultCacheKey, collectDepVersions, recheckDepVersions, grantAuthFingerprint,
} from './cache/keys';
import type { CompileKeyParts, DepVersion } from './cache/keys';
import type { ExpressionValue } from './types';

/**
 * 编译+结果共享池的条目判别联合（第三阶段批 2）。两类值形状不同但共用一个 LRU 序：
 * compile 条目持产物+分析+全量诊断（命中即整份返回，免二次 analyze）；
 * result 条目持冻结值+写入时刻的依赖版本三元组（命中前逐条复核，L917）。
 * 值是引擎私有中间形状，不导出——公共面只有 CompileResult/Result 两枚冻结载体。
 */
type MainCacheEntry =
  | { kind: 'compile'; artifact: CompiledExpression; analysis: AnalysisOutput; diagnostics: readonly Diagnostic[] }
  | { kind: 'result'; value: ExpressionValue; depVersions: readonly DepVersion[] };

/** Parse Cache 条目：只收无 error 的成功产物（失败不缓存，诊断序列随源码+档固定）。 */
interface ParseCacheEntry {
  /** 语法树根（成功 parse 必非 null；节点 id 在树内唯一，跨编译共享同一棵树不违反不变量 8） */
  ast: ExpressionNode;
  /** lex+parse 两段的全量诊断（成功条目里只可能是 warning/hint） */
  diagnostics: readonly Diagnostic[];
}

/**
 * 由产物字段重建编译缓存键（结果缓存键的第一成分）。产物携带绑定八项全集，
 * checkBindings 已在求值入口逐项复校与本引擎常量一致，故重建键与编译期键必然相等——
 * 这是「结果缓存挂在编译键下」的成立前提（§4.5.2 键成分传递）。
 * expectedType 追加成分同样从产物取（缺省键不存在 → undefined → 编码同编译期）。
 * expressionId 不入键（自动 id 逐次生成，入键会让同源编译永不命中）；显式身份的防误用
 * 在 compileInternal 命中侧检查（显式 id 与缓存产物不等 → 按 miss 重编译）。
 */
function compileKeyOfArtifact(expr: CompiledExpression): string {
  const parts: CompileKeyParts = {
    sourceHash: expr.sourceHash,
    languageVersion: expr.languageVersion,
    compilerVersion: expr.compilerVersion,
    runtimeVersion: expr.runtimeVersion,
    profile: expr.profile,
    registryFingerprint: expr.registryFingerprint,
    policyFingerprint: expr.policyFingerprint,
    contextFingerprint: expr.contextFingerprint,
    expectedType: expr.expectedType,
  };
  return compileCacheKey(parts);
}

/**
 * 引擎装配选项（§5.3 冻结接口 + ADR-0002 第 1 条的可选 scope 扩展）。
 * 不存在"关闭安全"的开关（§7.1）：policy 与 registry 必填，limits 只允许收紧附录 D 基线。
 */
export interface EngineOptions {
  /**
   * DSL 语言版本串：§14.1 七类版本项里**唯一由宿主声明**的一项，写入方是宿主装配代码
   * （§16.1 示例传 '1.0'）。消费点三处：compile 原样抄进产物 CompiledExpression.languageVersion
   * （§4.5 绑定八项之一）、loadArtifact 的版本复校与本引擎常量逐字比对、checkBindings 在每次
   * evaluate 入口再比一次，不符一律 VERSION_MISMATCH（phase='artifact'，附录 E 该行）。
   * 诚实记录：本实现不校验它的格式、连非空都不判（policy 侧反而严判 tenantId 与 policyVersion）——
   * 文档未冻结版本号格式，Phase 1 按"不透明串 + 严格相等"处理，改一个字符即作废全部产物是既定后果。
   * runtimeVersion 与 coreApiVersion 刻意不在本接口出现（F-67：可注入就等于让宿主宣布"按旧语义跑"）。
   */
  readonly languageVersion: string;
  /**
   * 函数集合，只接受 §6.4 的不可变快照（§6.4 规则 2/3：Core 不持有全局可变 Registry，创建时不隐式注册）。
   * 工厂用 isRegistrySnapshot 做运行期探测，不过即抛 EngineConfigError('registry-not-snapshot')——
   * 类型层的 FunctionRegistrySnapshot 挡不住 JS 侧绕过来的可变 Builder 对象。
   * 三个消费面：编译期 analyze 按 definitions 建索引做 §5.4.1 与 §7.3 的函数准入；fingerprint 写进产物
   * 并作为绑定项在 loadArtifact / checkBindings 两侧比对（不符 → VERSION_MISMATCH）；version 投影进
   * EngineStats.registryVersion。每个执行上下文共享同一引用（ctx.registry 即本字段），没有按执行换快照的通道。
   */
  readonly registry: FunctionRegistrySnapshot;
  /**
   * 平台侧静态策略（§7.5），必填——不存在"关闭安全"的开关（§7.1）。联合类型是刻意的（F-59）：
   * 主线程传 SecurityPolicy（含 userId/permissions 两个 RBAC 字段），Worker 与流程服务端传
   * §7.6.1 init.policy 下发的 SecurityPolicySnapshot；RBAC 字段不过边界且 Core 不读它们，
   * 而联合让 options.policy.userId 在类型层就写不出来，不是靠约定。
   * 装配期四条判据与各自的 EngineConfigError 原因：tenantId 非空（policy-missing-tenant）、
   * policyVersion 非空（policy-version-missing，F-58）、已是快照则按 D.3 复算 fingerprint 并比对
   * （policy-fingerprint-mismatch，F-59 信任对端下发而不是采信自述）、allowedProperties 的 glob 合法
   * （provider-invalid）；不通过则引擎根本构造不出来。运行期消费点：compilePolicyFingerprint 的输入、
   * 缺省命名空间集、createContext 的租户一致性与 createCapabilityView。
   */
  readonly policy: SecurityPolicy | SecurityPolicySnapshot;
  /**
   * 引擎级执行预算收紧声明：键集等于 ExecutionLimits 的 21 个字段（附录 D.1 主表行，逐字同名），
   * 逐键可选，未给的键取该 Profile 的基线。语义是"整体收紧"而不是"按 Profile 覆写"：
   * 装配期对每个显式给出的键取 strictestBaseline(field)（六列矩阵的最小值）比对，超过即抛
   * EngineConfigError('limits-relaxed', field/baseline/requested)，**不静默 clamp**——静默收紧会让
   * 配置方看不到自己的声明被拒，平台容量账与附录 G.2 基线就对不上（D.1 末段）。
   * 唯一消费通道是 limitsFor(profile) 与 createContext 的 effectiveLimits，解析/编译/执行三处同源；
   * 运行期 limitsOverride 比它更宽时按最小值静默生效（§7.5.1 与装配判据不同源，不构成"交集还是并集"的分叉）。
   * 推论（ADR-0002 第 7 条）：五个同步 Profile 的异步额度恒为 0，故本字段只能把异步配额收紧到 0。
   */
  readonly limits?: Partial<ExecutionLimits>;
  /**
   * 编译缓存与结果缓存的条目上限（引擎级容量，不是单次执行预算；§8.4 与附录 D.1 引擎级基线表，缺省 10000）。
   * 诚实记录现状：第一阶段不交付任何缓存（ADR-0001 §3 延期项），本字段在实现里**没有任何读取点**，
   * 也不参与装配校验——两个 Worker 字节项都有"超基线即拒绝"，唯独它没有，传一个大于基线的值既不报错
   * 也不产生任何效果。随第三阶段缓存交付时，D.1 的基线判据与 §14.2 项 5 的"不静默 clamp"要一并补上。
   */
  readonly maxCacheEntries?: number;
  /**
   * 跨边界整条 WorkerMessage 信封的字节上限（规范化序列化后按 UTF-8 计，计量口径 D.5），
   * 缺省与推导见附录 D.1 引擎级基线表：4 MB 分片 + 4 MB 固定开销 = 8 MB，载体是 ENGINE_BASELINE。
   * 放引擎级而不是 ExecutionLimits 的三条理由（F-65）：① 无累计语义（BudgetConsumer 没有也不该有
   * consumeBytes）；② 判定权不得交给对端（随 eval.limits 传输等于让发起侧决定本进程内存上限）；
   * ③ 与 Profile 无关，是传输属性而非能力属性。装配期超过基线 → EngineConfigError('limits-relaxed')。
   * 诚实记录：Worker 协议本体属第二阶段（ADR-0001 §3），第一阶段只有装配期校验，没有运行期判定侧，
   * WORKER_RESULT_TOO_LARGE 在 union 内但无触发点。
   */
  readonly maxWorkerMessageBytes?: number;
  /**
   * 单个 `eval.chunks[namespace]` 分片的字节上限，缺省 D.1 引擎级基线 4 MB（取最宽 Profile 的
   * maxMaterializedBytes，保证"不因传输而比主线程更早失败"；调小任一侧都要重做这条核对）。
   * 同样只允许收紧，超基线报同一个 'limits-relaxed' 由 field 区分，不另立码。
   * 另有一条跨字段不变量：本字段 > maxWorkerMessageBytes 时构造期抛
   * EngineConfigError('worker-limits-inverted', field='maxWorkerChunkBytes', baseline=整条上限,
   * requested=分片上限)——该组合下任何分片都必然让信封超限，属"配置写了却永远传不出结果"的静默失效
   * （G.4 T2-CONFIG-05 还要求反向断言两者都不配时构造成功）。分片语义只存在于请求向，
   * 响应向的结果回包与 read 应答没有分片，只受上一条约束（§7.6.1 规则 2）。
   */
  readonly maxWorkerChunkBytes?: number;
  /**
   * 毫秒时间戳来源，缺省 `Date.now()`；仅测试与宿主注入假时间用，表达式层不可见
   * （§6.1：FunctionContext 没有 clock 槽位，函数无法据此产出不确定值，§18.5 的四端一致才成立）。
   * 三个消费点共享同一只：createBudget（startedAt 基线与 elapsedMs = clock() - startedAt、超时判定）、
   * createCapabilityView（grant.expiresAt 的到期判定，每次现读不缓存）、createAsyncRuntime
   * （形参收下但当前实现未使用，只在 dispose 里 void 掉，异步额度靠账本侧的读数推进）。
   * 不要求单调，也不校验返回值类型：注入可回拨的时钟会让耗时与超时判定一起漂移，属测试面自负。
   */
  readonly clock?: () => number;
  /**
   * 标识符生成器，缺省为闭包内自增的 `id-<n>`（从 1 起，**跨引擎实例会重复**：同进程两个引擎都从
   * id-1 开始，所以它只在单实例内可比）。两个消费点：compile 在 CompileOptions.expressionId 缺省时
   * 取用（§13.3 表达式 ID、§14.1 存储关联键），createContext 每次执行生成 executionId
   * （§13.2 身份三件套之一，同时是 §10.2 规则 4"当前有效执行"登记表的键）。
   * 不校验非空、格式与唯一性，也不在产物复用或执行并发时改名；宿主若拿它做跨实例审计键需自行加前缀。
   */
  readonly idFactory?: () => string;
  /**
   * ADR-0002：§5.4.1/D.6 要求 compile 结论依赖上下文（namespaces()/schema()），
   * 但冻结的 EngineOptions/CompileOptions 均无上下文通道。最小扩展：装配期可选注入
   * ScopeProvider；缺省时 compile 以 policy.allowedNamespaces 为命名空间集、schema 视为未声明。
   */
  readonly scope?: ScopeProvider;
}

/**
 * 引擎级累计计数（§5.3 / §13.3）。进程内单调递增，与单次执行的 ExecutionStats（§5.2）不同层；
 * 只读快照，不暴露可变内部结构。runtimeVersion/coreApiVersion 是实现的自证投影，宿主不可注入（F-67）。
 */
export interface EngineStats {
  /**
   * compile() 的调用次数：dispose 之后的调用**不**计入（引擎已不接受工作，短路在自增之前），
   * 其余调用无论成功失败各计一次。§13.3 把它列为编译面的引擎级聚合。
   * 文档口径是"含缓存未命中后的实际编译次数"，第一阶段无缓存（ADR-0001 §3），于是它恒等于真编译次数。
   */
  compileCount: number;
  /**
   * 编译被拒次数，判据是 CompileResult.success 为假，即诊断里存在 error 级条目
   * （§13.2 的编译面通道，不走 Result 也不产生错误码对象）。一次编译只加一，不按诊断条数放大；
   * 只有 warning 的结果不计。装配期拒绝抛的 EngineConfigError 不落这里——那是构造期的另一条通道。
   */
  compileRejected: number;
  /**
   * loadArtifact 的拒绝总数，"按码分桶前的总数"（§4.4.2 九项重校验）：ARTIFACT_INVALID 与
   * VERSION_MISMATCH 两类、九项里任何一项不过都走同一个 reject 出口加一。
   * 本字段不区分码也不区分判据项，逐次归因要看 ExpressionError.code 与 details.field（§13.3 错误码行）。
   */
  artifactLoadRejected: number;
  /**
   * 当前缓存条目数（§8.4 淘汰后的驻留量，容量上界是 EngineOptions.maxCacheEntries；
   * G.2 的 120MB 常驻内存指标依赖该上界生效）。第三阶段批 2 起为编译+结果共享 LRU 池的
   * 实时条目数（stats() 现取）；Parse Cache 是独立池、不计入本字段（§8.4 上限只约束编译+结果两池，
   * D.1 同口径；Parse 池另按同值上限自治，ADR-0004 登记）。
   */
  cacheSize: number;
  /**
   * 缓存命中次数，与 cacheSize / cacheMisses 同属 §8.4 的对账口径，也是 G.2 性能基线里命中率的分子。
   * 计数口径（ADR-0004）：编译缓存查询只计 compile() 公共入口（validate/analyze 复用缓存但不计数，
   * 保「未命中一次对应一次真编译」与 compileCount 的对账等式）；结果缓存查询计 evaluateSync 的
   * 每次可缓存求值（pure 且依赖版本可采集且授权面指纹在案）。Parse 命中不入本计数——
   * 它的观测面是 CompileResult.cacheHit='parse'（两枚 cacheHit 不混用，T2-WORKER-09⑦）。
   * 注意它与 CompileResult.cacheHit 不是一个量：后者是单次编译的结论，本字段是引擎生命周期内的累计。
   */
  cacheHits: number;
  /**
   * 缓存未命中次数；cacheHits + cacheMisses = 被计数口径覆盖的缓存查询次数（见 cacheHits 注释）。
   * 编译缓存未命中一次对应一次真编译（与 compileCount 对账，G.4 T2-CACHE 系列的观测入口）；
   * 结果缓存未命中对应一次真求值。版本复核失败按未命中计（条目视同不存在）。
   */
  cacheMisses: number;
  /**
   * 求值次数。自增点在 evaluateSync / evaluateAsync 通过 checkBindings **之后**：被绑定复校拒绝的调用
   * 不算一次求值（§13.3 的口径是"真实执行过"），dispose 短路同样不计。它是 evaluateAborted 的分母，
   * 同步与异步两条路径共用这一个计数，不分支。第三阶段批 2 起结果缓存命中也计一次
   * （命中是通过绑定复校的求值请求，只是执行体被缓存取代；steps=0 由 L2194 豁免）。
   */
  evaluateCount: number;
  /**
   * 被中止的求值次数，按码分桶：CANCELLED（signal 取消 / 被后到执行取代）、TIMEOUT（超过生效
   * timeoutMs）、EXECUTION_LIMIT（附录 D 任一预算耗尽）三者命中任一即加一（§5.1 控制点）。
   * 两条求值路径同一套判据；"跑完但失败"的结果（类型错、函数抛错、值非法）不计在这里。
   */
  evaluateAborted: number;
  /**
   * 越权访问次数：结果为 ACCESS_DENIED（§7.5 Capability 判定链不过）或 UNSAFE_PROPERTY
   * （§7.2.3 危险键名与字段级授权不过）时加一，两条求值路径同口径。
   * §13.3 把它作为错误码行的引擎级聚合；装配期与编译期的策略拒绝（EngineConfigError、SEM_ 前缀诊断）
   * 都不落在这里，三类通道互斥。
   */
  accessDenied: number;
  /**
   * 上下文过大次数。唯一写入点是 createContext 走快照形态 scope 那条腿时 snapshotBytes 超过生效
   * maxSnapshotBytes（§5.4 规则 3 的装配期拒绝，同批返回 CONTEXT_TOO_LARGE，details 带 bytes 与 limit
   * 两个读数；D.1 基线按 Profile 从 64KB 到 512KB 不等）。
   * 诚实记录：Provider 通道在求值过程中的物化超限（maxMaterializedBytes）不增加本计数，
   * 它只在 ExecutionStats 与 Trace 里可见——两者不是同一个观测面。
   */
  contextTooLarge: number;
  /**
   * 装配期那份 §6.4 快照的 version 串：构造时读一次存入 stats，之后不重读（快照本身不可变，
   * 引擎也没有换注册表的通道）。用途是 §14.2 的变更关联——审计与差分报告要能指出这批结果用的哪版函数集合。
   * 诚实记录：格式文档未冻结，Phase 1 由 Builder 自定（registry 侧只判非空）；
   * "函数集合是否真的变了"的判定靠 registryFingerprint，而不是这个字符串。
   */
  registryVersion: string;
  /**
   * 附录 D 基线表的版本号。诚实记录：本实现写死常量 'D.1-v1'，不与 options.limits 的实际取值联动，
   * 因此它的含义是"读的是哪一版基线表"而不是"生效上限的代次"——两个 limits 不同的引擎本字段仍相同。
   * 文档未冻结其格式与递增判据；改动 D.1 任何数值时必须同步改这个常量，否则 §18.5 差分报告里的预算
   * 口径与基线表脱钩。
   */
  limitsVersion: string;
  /**
   * 本引擎生效的**解释执行语义版本**（§14.1，F-67），是 Core 常量 RUNTIME_VERSION 的只读投影；
   * 宿主不可注入——EngineOptions 没有该字段，多出来的键按装配期处理。可观测来源唯一（§13.3 版本行）。
   * 作用有二：① §13.3 审计与 §18.5 差分报告必须能标出这批结果是哪个语义算的；
   * ② 它与产物的 runtimeVersion（绑定第八项）不一致时，运维能在同一份 stats 里看到两端读数，
   * 不必等 VERSION_MISMATCH 才知道是滚动发布造成的。
   */
  runtimeVersion: string;
  /**
   * 公共 TypeScript API 版本（§14.1 七类之一，F-67 定载体），自 Core 常量 CORE_API_VERSION 只读投影。
   * 刻意**不进**产物绑定、不进 Worker 握手、不进任何指纹：API 面是编译期约束（宿主 Adapter 与 Core
   * 一同构建），绑进产物只会让"新增一个无关可选参数"作废全量缓存。只用于发布物标注、§13.3 审计与
   * §14.2 的 ADR 对账；递增判据与 coreVersion 的关系见 §14.1 末段。
   */
  coreApiVersion: string;
}

/**
 * 引擎对外 API（§5.3 冻结接口，逐方法语义见 §5.3 接口注释与 §16 使用示例）。
 * 公共 API 只暴露稳定类型，不外泄 Lexer/Parser 内部实现类（§5.3 生命周期约束末段）；
 * 编译面失败走 Diagnostic[]，执行面失败一律走 Result<ExpressionError>（§13.2）。
 */
export interface ExpressionEngine {
  /**
   * 装配选项的只读投影（§5.3 冻结形状），供宿主与 Adapter 回读自己声明的配置。
   * 工厂给的是 `Object.freeze({ ...options })`：浅拷贝——顶层键改不动，嵌套的 limits / policy /
   * registry / scope 仍是同一引用，其不可变性来自 §6.4 快照与 §5.2 策略快照本身已冻结，而不是来自本字段。
   * 判定链一律读闭包内的原始 options（含构造期校验用的那一份），所以本字段不参与任何校验与求值：
   * 绕过类型层改它也改不动引擎行为，只做展示。policy 的联合类型在本字段上同样生效，
   * 因此 `engine.options.policy.userId` 写不出来（F-59 的类型层防线）。
   */
  readonly options: Readonly<EngineOptions>;
  /**
   * 只做词法 + 语法，不碰 Registry/Scope/策略（§4.1 流水线前两级的独立出口，编辑器输入中用）。
   * 依据 §5.3 与 §13.2：本方法永不抛异常，问题全部以诊断形式返回。
   * Profile 固定按 pure-sync 取上限（解析面与能力无关），因此 condition 里合法但 pure-sync
   * 上限更紧的超长源码会在这里就被拒——这是刻意的保守方向（ADR-0002 第 7 条"只允许收紧"）。
   *
   * @param source 表达式源码原文；长度超过 limits.maxSourceLength（附录 D.1）时只回
   *               SEM_SOURCE_TOO_LARGE 一条诊断，不进入词法扫描（不消耗 token 预算）
   * @returns ast（有 error 级诊断时为 null）+ diagnostics；diagnostics 非空但全是 warning 时
   *          ast 仍可用，调用方必须按 severity 判而不是按数组长度判
   */
  parse(source: string): ParseResult;
  /**
   * 完整编译：lex → parse → analyze → 产物信封装配（§4.1 四级全走，产物字段见 §4.5）。
   * 依据 §4.5.1：产物写入 sourceHash / 三枚指纹 / pure+purityReasons，供执行期绑定复校。
   * 第一阶段无编译缓存（ADR-0001 §3），cacheHit 恒 'none'；不做常量折叠式 AST 重写。
   *
   * @param source 表达式源码；受 limits.maxSourceLength 约束，超限在 lex 之前短路
   * @param options 编译选项：profile 必填（产物绑定项，§4.5.1）；expectedType 参与 §11.4 结果约束；
   *                expressionId 缺省由引擎 idFactory 生成（§14）；recompile/schemaVersion 属缓存面，
   *                第一阶段不消费（ADR-0001 §3）
   * @returns success（等价于 diagnostics 内无 error）+ artifact（失败为 null）+ 全量诊断 + cacheHit；
   *          即使 success=false 也尽量累积到能定位的第一处 error，不承诺报出全部后续问题
   */
  compile(source: string, options: CompileOptions): CompileResult;
  /**
   * 从已持久化的产物信封恢复可执行对象：必须先过 §4.4.2 九项重校验（第 ① 项形状表见 §4.4）。
   * 依据 §4.5.1：加载期不复用编译期的信任——形状、kind 白名单、Span 包含关系、深度/节点数、
   * 版本与三枚指纹、纯度字段自洽（pure 与 purityReasons 互证）逐项复校，任何一项不过即拒绝。
   *
   * @param input 宿主存储层读出的未知对象（JSON 反序列化结果）；本方法在类型层就拒绝"调用方保证形状"的假设
   * @returns Result：成功为可执行的 CompiledExpression（其 analysis 已重算并登记进 WeakMap）；
   *          失败为 ARTIFACT_INVALID（形状/预算/复校不过）或 VERSION_MISMATCH（版本与指纹漂移），
   *          phase='artifact'，永不抛异常
   */
  loadArtifact(input: unknown): Result<CompiledExpression>;
  /**
   * 执行上下文的唯一构造入口（§5.2 / §5.3，F-63/F-64）。
   * 依据 §7.5.1 fail-closed：缺字段直接 CONTEXT_INVALID，不补默认值。
   * 入参刻意没有 budget 与 asyncRuntime：账本必须与生效 limits 同源（注入账本＝注入一个可以不抛错的
   * 预算判定，附录 D 全部限额随之失效）；运行时是引擎级单例，注入等于注入提交闸门（§10.2 规则 4）。
   *
   * @param input profile + grant + scope + expression + traceId + tenantId 六项必填（缺一即
   *              CONTEXT_INVALID，details.missing 列出字段名）；profile 必须等于 expression.profile，
   *              否则 PROFILE_MISMATCH；tenantId 必须等于策略租户（§7.7 隔离前提）；
   *              scope 接受 ScopeProvider 或 ScopeSnapshot 两种形态（快照按 maxSnapshotBytes 折入，
   *              超限记 contextTooLarge 并返回 CONTEXT_TOO_LARGE）；limitsOverride 只允许比
   *              引擎/策略基线更紧（§7.5.1 取最小值，不抛错）；signal 与 tracker 可选，
   *              tracker 缺省时新建
   * @returns Result<ExecutionContext>：成功对象已挂上 capability 视图、账本、ReadMemo 与
   *          引擎级 asyncRuntime，并已登记为该 executionId 的"当前有效执行"；失败为结构化 ExpressionError
   */
  createContext(input: {
    /**
     * 六项必填之一（§3.4）：本次执行请求的能力档位，由宿主按场景逐次传入而不是装配期定死。
     * 消费点四处：与 expression.profile 的等值判定（不等 → PROFILE_MISMATCH，phase='artifact'）、
     * 与 grant.profile 的等值判定（不等 → CONTEXT_INVALID，details.field='grant.profile'）、
     * 生效 limits 的选列依据（附录 D.1 按档位给一行基线，五个同步档的异步额度恒 0，ADR-0002 第 7 条），
     * 以及原样投影进 ctx.profile 供求值与函数语言层准入再读一次。
     * 取值域是 pure-sync / condition / template / transform / validator / async-read 六枚字面量，
     * 但本入参**没有**白名单判定：档位取不到基线行时逐字段 Math.min 得 NaN，于是该执行的全部预算
     * 比较恒假（等同关掉附录 D 限额）而不报 CONTEXT_INVALID——与 §3.4"Profile 是安全边界的组成部分"
     * 的期望有距离，已如实记入本轮报告。
     * 形状内联而不抽成具名接口：§5.3 把它写在方法签名上、只为这一枚参数存在，命名即给 Core
     * 增加一个宿主可依赖的导出类型（§5.3 生命周期约束末段）。
     */
    profile: ExpressionProfile;
    /**
     * 六项必填之二（§7.5）：主体级授权快照，由平台侧从登录态与页面上下文取出后随每次执行传入，
     * 引擎只读不改。三处消费：grant.tenantId 与策略租户比对（不等 → CONTEXT_INVALID，
     * details.field='tenantId'）、grant.profile 与本次档位比对、validatePropertyRules 校
     * propertyRules 的形状与 glob（不过即把该错误原样回抛），通过后交 createCapabilityView 折成
     * ctx.capability 的四层判定链（策略上界 ∩ grant ∩ 字段规则 ∩ 到期）。
     * fail-closed 口径（§7.5.1）：缺字段不补全权默认对象，空数组读作"无授权"而不是"无限制"。
     * 它刻意不参与 policyFingerprint（ADR-0002 第 2 条：编译期拿不到 grant），故同一产物可跨 grant
     * 复用，授权差异只在运行期由视图拦截；按授权等价类分片缓存属第三阶段（ADR-0001 §3）。
     */
    grant: CapabilityGrant;
    /**
     * 六项必填之三：上下文数据源，§5.4 的 ScopeProvider 与 §5.2 的 ScopeSnapshot 二选一（联合形态
     * 是刻意的，快照来自 Worker 信封与跨边界回传，Provider 来自宿主实时上下文）。两形态共同的消费点
     * 是 namespaces()，用于两条互斥判定：与 Registry 函数同名 → REGISTRY_INVALID（phase='semantic'，
     * details.name），命中保留字 → SEM_RESERVED_NAME；两形态都不像 → CONTEXT_INVALID，details.field='scope'。
     * 只有快照腿做字节上界：snapshotBytes 超过 maxSnapshotBytes 时 stats.contextTooLarge 加一并返回
     * CONTEXT_TOO_LARGE（details 带 bytes 与 limit）；snapshotProvider 包装失败的错误也原样包进 err。
     * Provider 腿的物化超限发生在求值期（§5.4 规则 3 与 5），构造期看不到，别把本字段当"入口即校验大小"。
     */
    scope: ScopeProvider | ScopeSnapshot;
    /**
     * 六项必填之四：compile 或 loadArtifact 产出的产物（§4.5 信封）。本方法只读它两枚字段——
     * profile 参与档位一致性判定，expressionId 抄进 ctx.expressionId（§13.2 身份三件套之一）。
     * 其余绑定项不在这里校：sourceHash、三枚指纹、三条版本轴由 evaluateSync/evaluateAsync 入口的
     * 绑定复校逐次复核（§4.5.1），不符给 VERSION_MISMATCH 或 PROFILE_MISMATCH，phase='artifact'。
     * 诚实记录：也没有"产物是否归属本引擎实例"的判定——手工拼装或另一台引擎的产物只要 profile
     * 对得上就能建上下文，绑定复校才是实际防线；analyses WeakMap 未命中时求值侧会现场补算分析。
     * 缺失、null 或空串都落必填缺失通道（CONTEXT_INVALID，details.missing 含 expression）。
     */
    expression: CompiledExpression;
    /**
     * 六项必填之五（§13.2 身份三件套之一）：一次用户交互/事件链的关联键，由宿主生成并可在同链的
     * 多次 createContext 间复用；引擎不生成也不校验其格式，任意非空字符串都收（文档未冻结 ID 语法，
     * Phase 1 只当不透明关联键）。空串、null、undefined 三者一律按必填缺失拒（details.missing 含 traceId）。
     * 消费点两处：原样投影进 ctx.traceId，以及作为 TraceRecorder 的构造首参（轨迹与其中每条节点记录
     * 都挂这条 traceId，§13.1），因此它是 §18.5 四端差分与 §13.3 审计对齐同一次交互的唯一把手。
     * 与 executionId 分工明确：后者由引擎 idFactory 每次新建、一次上下文一枚，两者不可互换。
     */
    traceId: string;
    /**
     * 六项必填之六：宿主声明本次执行所属租户（§7.7 数据隔离前提），与装配期策略做双向等值判定——
     * input.tenantId 或 grant.tenantId 任一处不等于 policy.tenantId 即 CONTEXT_INVALID
     * （details.field='tenantId'，phase='execute'），不做大小写或空白归一，也没有"缺省继承策略租户"
     * 的通道（§5.3 入参注释明令 fail-closed，缺字段直接拒）。
     * 运行期只消费 ctx.tenantId 这一份投影：能力判定链与三枚指纹都不读它。它与 grant.tenantId
     * 同时出现属刻意的冗余校验——跨边界协议里租户只由 grant 承载（§7.6.1），信封不单独传租户字段。
     */
    tenantId: string;
    /**
     * 可选的运行期收紧声明（§7.5.1）：键集取 ExecutionLimits 的任意子集，逐键与档位基线、
     * 引擎级 options.limits、policy.maxExecutionTime 一起取最小值，折进 ctx.limits 与同一份账本，
     * 因此它是"比上游更窄"的唯一合法通道；写得比上游更宽时静默按最小值生效，既不抛错也不出诊断
     * （与装配期 EngineOptions.limits 的 EngineConfigError('limits-relaxed') 刻意不同源）。
     * 缺省（不传）表示本执行不额外收紧；传空对象效果等同缺省。timeoutMs 有第二个上界来源恒参与取小，
     * 所以本字段再大也压不过策略的 maxExecutionTime。
     * 诚实记录：不校验取值类型与符号，NaN 或负数会进 Math.min 把该字段拉成不可比较的值，
     * 使这道预算判定恒假，属宿主侧自负的注入面。
     */
    limitsOverride?: Partial<ExecutionLimits>;
    /**
     * 可选取消信号（AbortSignal），由 createContext 在非 undefined 时原样写进 ctx.signal——
     * 缺省形态是"键不存在"而不是"值为 undefined"，宿主可用 in 判定。两个消费者：createBudget 持其引用，
     * 在每个控制点轮询 aborted 位（真即 CANCELLED，phase='execute'、retryable=true，附录 E 该行）；
     * 以及函数侧的 FunctionContext.signal（§6.2，缺省时替换为永不取消的信号，宿主函数无需判空）。
     * 语义是**协作式**取消：账本不注册监听器（故无须解绑、不随执行数泄漏），也打断不了正在空转的
     * 同步循环——硬中断要靠可终止 Worker，属第二阶段交付（ADR-0001 §3）。
     */
    signal?: AbortSignal;
    /**
     * 可选依赖追踪器（§8.1）：传入则复用宿主那本，缺省时 createDependencyTracker() 新建一本，
     * 结果挂 ctx.tracker。唯一写入者是求值期的读取边界——readPath 在 ok 与 missing 两分支都调
     * recordRead(ns, path, version, dynamic) 记录读取事实（§5.4 规则 4 的必经控制点），dynamic
     * 的来源是"路径是否含计算键段"（ADR-0002 第 4 条）。
     * 不变量是"一次执行一本"：跨执行复用会把两次执行的读取并成同一集合，让 §8.2 反向索引超报，
     * 而引擎既不检测也不重置它。诚实记录：§5.3 冻结的入参六项里没有 tracker，本字段是实现扩展，
     * 只为测试与平台侧预置存在；Core 只记录事实，永不产出 DEPENDENCY_CYCLE（该码由平台侧构图给出）。
     */
    tracker?: DependencyTracker;
  }): Result<ExecutionContext>;
  /**
   * 同步求值（§5.1 统一控制点 + §10.1 同步/异步隔离）。
   * 依据 ADR-0002 第 11 条：解释器是单一生成器实现，本方法用同步驱动——一旦触到 yield 点
   * （异步函数调度）立即 ASYNC_NOT_ALLOWED，不做"偷偷等完"。
   *
   * @param expr 产物；先过 checkBindings（§4.5.1 五条绑定：profile / 三个版本 / 三枚指纹）
   * @param ctx createContext 产出的上下文；其 limits 是本步预算的唯一来源
   * @returns Result<ExpressionValue>：成功为附录 A 语义下的值（可能是 undefined，与"求值失败"可区分）；
   *          失败为 ExpressionError（超时/取消/预算耗尽/越权等），phase 按附录 E 归属；
   *          计数副作用写进 stats（evaluateCount 与按码分桶的 evaluateAborted/accessDenied）
   */
  evaluateSync(expr: CompiledExpression, ctx: ExecutionContext): Result<import('./types').ExpressionValue>;
  /**
   * 异步求值（§10.2 九条控制契约）。
   * 依据 §10.2 规则 9 与 §5.3：必须先进入解释器前 `asyncRuntime.begin()` 登记"当前有效执行"，
   * 结算时 `end()`；同一 (tenantId, expressionId) 的后到执行取代前到者，被取代者此后 canCommit()
   * 为 false、结果静默丢弃。发起点只有 schedule() 的 run 回调（规则 8），顺序反了并发上限与去重同时失效。
   *
   * @param expr 产物；同样先过 checkBindings
   * @param ctx 上下文；其 profile 必须允许异步（async-read），否则上游 schedule 路径给 ASYNC_NOT_ALLOWED
   * @returns Promise<Result<ExpressionValue>>：Promise 本身永不 reject——取消、超时、预算耗尽都以
   *          Result.error 结算（§13.2）；begin/end 配对放在 finally，保证异常路径不漏登记
   */
  evaluateAsync(expr: CompiledExpression, ctx: ExecutionContext): Promise<Result<import('./types').ExpressionValue>>;
  /**
   * 只出诊断、不出产物（编辑器与 CI 校验用，§5.3 / §12.1）。
   * stage='parse' 时等价于 parse() 的诊断集，其余取值走与 compile 完全相同的判据链，
   * 因此"validate 干净而 compile 失败"只可能是实现缺陷。
   *
   * @param source 表达式源码；上限与截断行为同 compile
   * @param options 编译选项 + stage（'parse' | 'compile' | 'full'，缺省按 compile 处理）
   * @returns 诊断数组（含 error/warning/hint，不裁剪）；引擎已 dispose 时返回单条 ENGINE_DISPOSED
   *          诊断（phase='artifact'），因为本方法返回类型装不下异常（§5.3 生命周期约束）
   */
  validate(source: string, options: ValidateOptions): readonly Diagnostic[];
  /**
   * 只要分析结论、不要产物（§4.5.3 纯度推导与 §8.1 依赖面的独立出口，编辑器提示/依赖预取用）。
   *
   * @param source 表达式源码；与 compile 同一套 lex/parse/analyze 前置校验
   * @param options 编译选项（profile 决定命名空间与函数准入，expectedType 参与推断收敛）
   * @returns ExpressionAnalysis：依赖描述符、涉及的命名空间、所需能力标签、推断类型、
   *          pure 标志与 estimatedCost（附录 D.2 口径）+ 诊断；解析/分析失败时不抛异常，
   *          而是返回空依赖 + inferredType={kind:'unknown'} + pure=false 的保守结果，
   *          失败原因只在 diagnostics 里
   */
  analyze(source: string, options: CompileOptions): ExpressionAnalysis;
  /**
   * 引擎级累计计数只读快照（§13.3 可观测性与 §8.4 缓存治理的数据来源）。
   * 与单次执行的 ExecutionStats（§5.2）不同层：本表进程内单调递增。
   * 第一阶段无缓存，cacheSize/cacheHits/cacheMisses 恒 0（ADR-0001 §3），字段保留以稳定 API。
   *
   * @returns 浅拷贝快照（调用方改不到内部对象）；引擎 dispose 后仍可调用，返回最后一次数据（不抛错）
   */
  stats(): EngineStats;
  /**
   * 释放引擎级资源：唯一动作是 dispose AsyncRuntime（在飞任务先 abort 再结算、
   * "当前有效执行"表清空，§10.2 规则 1 / F-64，不得留悬空 Promise）。
   * 依据 §5.3 生命周期约束：必须幂等，重复调用不抛错。
   */
  dispose(): void;
}

/**
 * 判别 policy 注入形态（§5.3 / F-59 两种形态联合）。
 *
 * 判据用"有 fingerprint 且没有 userId"而不是"有 policyVersion"：两者共有 policyVersion，
 * 只有 SecurityPolicy 带 §7.5 的 RBAC 字段（userId/permissions），快照在 §7.7 最小化时被剥掉。
 * 结构判别而不是品牌字段，是为了让 Worker 端 postMessage 收到的普通对象也能被正确归类
 * （跨边界没有原型链可用）。
 *
 * @param x 宿主注入的 EngineOptions.policy，联合类型两侧之一
 * @returns true 表示已是 §7.6.1 init.policy 下发的 SecurityPolicySnapshot（工厂将复验而非重算）
 */
function isSnapshot(x: SecurityPolicy | SecurityPolicySnapshot): x is SecurityPolicySnapshot {
  return 'fingerprint' in x && !('userId' in x);
}

/**
 * 运行期窄化 ScopeProvider（§5.4 接口四个方法的形状探测）。
 *
 * 为什么必须运行期探测而不是靠类型断言：createContext 的入参是宿主 Adapter 造的
 * （§7.2.1），跨边界后类型已被擦除；漏探测会让"只实现了一半的 provider"在求值中途
 * 抛 TypeError，把可归因的装配错误变成不可归因的执行崩溃。四个方法名齐全才算 Provider。
 *
 * @param x 待判定的未知对象
 * @returns true 表示可按 §5.4 的 read/schema/namespaces/version 协议调用
 */
function isScopeProvider(x: unknown): x is ScopeProvider {
  if (typeof x !== 'object' || x === null) return false;
  const p = x as ScopeProvider;
  return typeof p.namespaces === 'function' && typeof p.read === 'function'
    && typeof p.schema === 'function' && typeof p.version === 'function';
}

/**
 * 判别 ScopeSnapshot 形态（§5.4 的"一次性数据快照"入参，与 ScopeProvider 并列）。
 *
 * 判据只到"两个容器字段在场"：快照的每个值还要经 §7.2.1 值规范化与 maxSnapshotBytes 预算，
 * 那些判据属于 snapshotProvider（会给出结构化错误），不在类型探测里做，否则失败原因无法归因。
 * 与 isScopeProvider 的先后是刻意的：调用方先试 Provider，因此同时带 read() 与 values 的对象
 * 按活的 Provider 处理。
 *
 * @param x createContext 的 input.scope
 * @returns true 表示可按 §5.4 快照通道包装成只读 Provider
 */
function isScopeSnapshot(x: unknown): x is ScopeSnapshot {
  return typeof x === 'object' && x !== null && 'values' in x && 'versions' in x;
}

/**
 * D.6：contextFingerprint 输入集合（冻结）。
 *
 * 口径逐字照 D.6：命名空间**名单排序**后，逐个取 schema 的类型摘要（未声明记 '__none__'，
 * 不能省略，否则"新增一个声明"与"什么都没变"会得到同一指纹），再整体 canonicalSerialize
 * 走 D.4 的 SHA-256。排序与 canonical 序列化共同保证跨端、跨进程可复现（§18.5）。
 * 编译期与执行期各算一次：不等即 VERSION_MISMATCH，不静默降级（§4.5.1）。
 *
 * @param scope 参与判定的 Provider；只用 namespaces() 与 schema() 两个方法，绝不触发 read()
 *              （编译期读数据会把"编译"变成一次有副作用的上下文访问，§5.4 规则 1）
 * @returns 64 位小写十六进制摘要
 */
export function contextFingerprintOf(scope: ScopeProvider): string {
  const names = [...scope.namespaces()].sort();
  const rows = names.map(ns => {
    const t = scope.schema(ns);
    return { namespace: ns, schemaTypeHash: t === undefined ? '__none__' : sha256Hex(canonicalSerialize(t)) };
  });
  return sha256Hex(canonicalSerialize({ namespaces: names, schemas: rows }));
}

/**
 * ADR-0002 第 2 条：编译期 policyFingerprint = 策略侧指纹 + profile。
 *
 * 附录 D.3 的输入集合含 CapabilityGrant 侧字段，但 compile 阶段还没有 grant（grant 在
 * createContext 才出现），冻结的 CompileOptions 也没有该通道。取舍：把 grant 侧授权挪到
 * 运行期由 CapabilityView 交集强制（fail-closed 不减弱），编译期指纹只承诺"策略+Profile"绑定；
 * 按授权等价类分片的缓存键属第三阶段（ADR-0001 §3）。
 *
 * @param policy 引擎装配期收敛出的 SecurityPolicySnapshot（其 fingerprint 已按 D.3 算好）
 * @param profile 本次编译的 Profile；同一策略在不同 Profile 下必须得到不同指纹，否则 §4.5.1 的
 *                "跨 Profile 复用产物"就无从拦截
 * @returns 64 位小写十六进制摘要，写入产物并在 loadArtifact / checkBindings 两侧对称复算
 */
function compilePolicyFingerprint(policy: SecurityPolicySnapshot, profile: ExpressionProfile): string {
  return sha256Hex(canonicalSerialize({ policy: policy.fingerprint, profile }));
}

/**
 * 判定一条字符串是否落在 §4.5.3 冻结的 purityReason 闭集内（loadArtifact 第 ⑥⑨ 项复校用）。
 *
 * 为什么要在加载期复校而不是信任产物：purityReasons 决定"结果缓存是否准入"，
 * 一个伪造的 'function:...' 之外取值会让不可缓存的表达式进入缓存键空间（§4.5.2 / §8.4）。
 * 'function:<name>' 只要求非空名字（名字合法性由 Registry 复校那一路负责，不在此重复判据）；
 * 'lambda:<段路径>' 的段必须是十进制无的前导零索引，因为它是 childrenOf 的下标链（§4.4.3）。
 *
 * @param r 产物里的单条 purityReason 原始值（未经信任的 unknown 已在调用处收窄为 string）
 * @returns true 表示该取值属于闭集：'async' | 'dynamic-path' | 'unversioned-scope' | 'profile-async' |
 *          'function:' 前缀 | 'lambda:' + 点分数字索引
 */
function validPurityReason(r: string): r is PurityReason {
  if (r === 'async' || r === 'dynamic-path' || r === 'unversioned-scope' || r === 'profile-async') return true;
  if (r.startsWith('function:')) return r.length > 'function:'.length;
  if (r.startsWith('lambda:')) {
    const path = r.slice('lambda:'.length);
    return path.length > 0 && path.split('.').every(seg => /^(0|[1-9][0-9]*)$/.test(seg));
  }
  return false;
}

/**
 * 引擎工厂：每个租户/场景一个实例（§5.3 工厂注释 / §16.1 / §7.7 多租户口径）。
 *
 * 装配期按固定顺序做五类校验，任一不过即抛 EngineConfigError（**不进附录 E**，因为构造发生在
 * §13.2 八阶段管线之前，套进 ExpressionError 会逼出一个不存在的 PipelinePhase 取值）：
 *   ① registry 必须是 §6.4 的不可变快照；② policy 必须有 tenantId 与非空 policyVersion（F-58，
 *   补空串会让 D.3 的 policyFingerprint 退化成常量哈希）；③ 已是快照则按 D.3 复算 fingerprint
 *   并比对（F-59：Worker 的快照来自对端，复验而不是信任）；④ allowedProperties 的 glob 规则合法；
 *   ⑤ limits / 两个 Worker 字节上限只允许收紧，倒置或放宽都在构造期失败——**不做静默 clamp**，
 *   否则平台容量账（配置写 200ms、实际跑 50ms）与附录 G.2 基线永远对不上。
 * 快照冻结后随实例常量存在，因此 §4.5.2 缓存键里的 policyFingerprint 在引擎生命周期内不变（§14.2）。
 *
 * @param options 装配选项；本函数只读取不持有可变引用（返回的 engine.options 是浅拷贝冻结对象）
 * @returns ExpressionEngine：闭包内持有 policy / compileScope / analysis 与 recorder 两张 WeakMap /
 *          引擎级 AsyncRuntime 单例 / stats 累加器；调用 dispose() 后全部方法转为 ENGINE_DISPOSED 返回
 * @throws EngineConfigError（reason ∈ §5.3 冻结的七个取值之一）——唯一允许抛异常的公共入口
 */
export function createExpressionEngine(options: EngineOptions): ExpressionEngine {
  // ---------- 装配期校验（§5.3 工厂注释） ----------
  if (!isRegistrySnapshot(options.registry)) {
    throw new EngineConfigError('registry-not-snapshot');
  }
  const policyIn = options.policy;
  if (!policyIn || typeof policyIn.tenantId !== 'string' || policyIn.tenantId.length === 0) {
    throw new EngineConfigError('policy-missing-tenant');
  }
  if (typeof policyIn.policyVersion !== 'string' || policyIn.policyVersion.length === 0) {
    throw new EngineConfigError('policy-version-missing');
  }
  let policy: SecurityPolicySnapshot;
  if (isSnapshot(policyIn)) {
    const recomputed = policySnapshotFingerprint(policyIn);
    if (recomputed !== policyIn.fingerprint) {
      throw new EngineConfigError('policy-fingerprint-mismatch');
    }
    policy = policyIn;
  } else {
    policy = freezePolicySnapshot(policyIn);
  }
  const ruleErr = validatePropertyRules(policy.allowedProperties);
  if (ruleErr) throw new EngineConfigError('provider-invalid', 'allowedProperties');

  if (options.limits) {
    for (const f of LIMIT_FIELDS) {
      const v = options.limits[f];
      if (v !== undefined) {
        const baseline = strictestBaseline(f);
        if (v > baseline) throw new EngineConfigError('limits-relaxed', f, baseline, v);
      }
    }
  }
  const maxWorkerMessageBytes = options.maxWorkerMessageBytes ?? ENGINE_BASELINE.maxWorkerMessageBytes;
  const maxWorkerChunkBytes = options.maxWorkerChunkBytes ?? ENGINE_BASELINE.maxWorkerChunkBytes;
  if (maxWorkerMessageBytes > ENGINE_BASELINE.maxWorkerMessageBytes) {
    throw new EngineConfigError('limits-relaxed', 'maxWorkerMessageBytes', ENGINE_BASELINE.maxWorkerMessageBytes, maxWorkerMessageBytes);
  }
  if (maxWorkerChunkBytes > ENGINE_BASELINE.maxWorkerChunkBytes) {
    throw new EngineConfigError('limits-relaxed', 'maxWorkerChunkBytes', ENGINE_BASELINE.maxWorkerChunkBytes, maxWorkerChunkBytes);
  }
  if (maxWorkerChunkBytes > maxWorkerMessageBytes) {
    throw new EngineConfigError('worker-limits-inverted', 'maxWorkerChunkBytes', maxWorkerMessageBytes, maxWorkerChunkBytes);
  }
  /**
   * maxCacheEntries 装配校验（§8.4 / D.1 引擎级基线，第三阶段批 2）。
   * 超基线拒绝（limits-relaxed，不静默 clamp，D.1 末条同口径）；非正整数同样拒绝——
   * reason 词表是封闭七值，无「非法值」专用腿，复用 limits-relaxed 携带 field/baseline/requested
   * 三字段供 T2-CONFIG 逐字段断言（ADR-0003 B3 复用先例同取向，ADR-0004 登记）。
   */
  const maxCacheEntries = options.maxCacheEntries ?? ENGINE_BASELINE.maxCacheEntries;
  if (!Number.isInteger(maxCacheEntries) || maxCacheEntries < 1 || maxCacheEntries > ENGINE_BASELINE.maxCacheEntries) {
    throw new EngineConfigError('limits-relaxed', 'maxCacheEntries', ENGINE_BASELINE.maxCacheEntries, maxCacheEntries);
  }
  if (options.scope !== undefined && !isScopeProvider(options.scope)) {
    throw new EngineConfigError('provider-invalid', 'scope');
  }

  const clock = options.clock ?? (() => Date.now());
  let idCounter = 0;
  const idFactory = options.idFactory ?? (() => `id-${++idCounter}`);
  const asyncRuntime: AsyncRuntimeInternal = createAsyncRuntime(
    effectiveLimits('async-read', options.limits, policy.maxExecutionTime),
    clock,
  );
  const analyses = new WeakMap<CompiledExpression, AnalysisOutput>();
  const recorders = new WeakMap<ExecutionContext, TraceRecorder>();
  /**
   * 编译+结果共享 LRU 池（§8.4「maxCacheEntries 同时约束编译缓存与结果缓存」——统一插入序
   * 即跨池 LRU，淘汰自然跨池）。键前缀 'c:'/'r:' 区分两类条目；值带 kind 判别式，
   * 取出时校验前缀与 kind 一致（不一致即实现缺陷，按未命中处置不崩边界）。
   */
  const mainCache = createLruCache<MainCacheEntry>(maxCacheEntries);
  /**
   * Parse Cache 独立池（§8.4 第一行）：上限同值自治、不计入 cacheSize（上限冻结口径只约束
   * 编译+结果两池，D.1 汇总行同口径；ADR-0004 登记）。只缓存无 error 的 lex+parse 成功产物。
   */
  const parseCache = createLruCache<ParseCacheEntry>(maxCacheEntries);
  /**
   * grant 授权面指纹按 ctx 承载（结果缓存键的安全成分，cache/keys.ts grantAuthFingerprint）。
   * 用 WeakMap 而非给 ExecutionContext 加字段：§5.2 的 ctx 形状逐字冻结，
   * recorders/analyses 已是同形先例。createContext 成功路径必写入；缺失时结果缓存整腿跳过
   * （fail-closed：无授权面证据就不共享结果）。
   */
  const authFingerprints = new WeakMap<ExecutionContext, string>();
  const statsData: EngineStats = {
    compileCount: 0, compileRejected: 0, artifactLoadRejected: 0,
    cacheSize: 0, cacheHits: 0, cacheMisses: 0,
    evaluateCount: 0, evaluateAborted: 0, accessDenied: 0, contextTooLarge: 0,
    registryVersion: options.registry.version, limitsVersion: 'D.1-v1',
    runtimeVersion: RUNTIME_VERSION, coreApiVersion: CORE_API_VERSION,
  };
  let disposed = false;

  /** compile 用上下文：装配期 scope 优先；缺省时以策略白名单为命名空间集（ADR-0002）。 */
  const compileScope: ScopeProvider = options.scope ?? {
    namespaces: () => policy.allowedNamespaces,
    read: () => ({ status: 'missing' }),
    schema: () => undefined,
    version: () => undefined,
  };

  /**
   * 取本 Profile 的生效上限（引擎级收紧值 + 策略 maxExecutionTime 一起折进 D.1 基线）。
   *
   * 依据附录 D.1"按 Profile 给基线"与 ADR-0002 第 7 条：装配判据取全部 Profile 基线的最小值，
   * 因此这里得到的永远是"不宽于基线"的一组数。解析/编译/执行三处都调它，避免各阶段自取默认值。
   *
   * @param profile 目标 Profile；决定 timeoutMs、异步额度（同步五档恒 0）等各列基线
   * @returns 合并后的 ExecutionLimits（不可变使用，调用方不得改写）
   */
  function limitsFor(profile: ExpressionProfile): ExecutionLimits {
    return effectiveLimits(profile, options.limits, policy.maxExecutionTime);
  }

  /**
   * 编译主链（§4.1 四级 + §4.5 产物装配），compile 与 validate 共用的唯一实现。
   *
   * 短路顺序即诊断归属顺序：源长 → lex → parse → analyze，每级只要出现 error 级诊断就立即返回，
   * 后续阶段不再执行（§13.2 规则 5：不拿"半个 AST"去猜语义，避免一个真实缺陷炸出一片次生码）。
   * 成功后装配产物信封，并把 analysis 记进 WeakMap，供 evaluate 复用（避免二次 analyze 漂移）。
   * 第三阶段批 2：编译缓存命中整份返回（cacheHit='compile'）；Parse 命中跳过 lex+parse
   * （cacheHit='parse'，仅当编译缓存未命中时可见）；失败分支不缓存（诊断序列含 error 的条目
   * 复用价值低且占容量，ADR-0004 登记）。account=true 时计 cacheHits/cacheMisses（仅 compile()
   * 公共入口传 true，保与 compileCount 的对账等式；validate/analyze 复用缓存但不计数）。
   *
   * @param source 表达式源码；长度先按 limitsFor(opts.profile).maxSourceLength 判，超限只给一条
   *               SEM_SOURCE_TOO_LARGE（span 覆盖整段源码，方便编辑器高亮）
   * @param opts 编译选项：profile 决定上限与函数/命名空间准入；expectedType 交给 §11.4 结果约束；
   *             expressionId 缺省走引擎 idFactory
   * @returns result（CompileResult，永不抛异常）+ analysis：analysis 为 null 表示在 AST 成形前就失败；
   *          非 null 时即使 result.success=false（分析阶段有 error）也返回，validate/analyze 需要这批诊断
   */
  function compileInternal(source: string, opts: CompileOptions, account = false): {
    /**
     * 编译面结论，形状即 §5.3 冻结的 CompileResult（success / artifact / diagnostics / cacheHit），
     * 由本函数在四个出口处现场装配：源长超限、词法或语法出 error、产物尺度自检不过（§4.4.2 第 ④ 项
     * 前移到源码通道，F-83）、以及正常装配。success 等价于"diagnostics 里没有 error 级条目"，
     * artifact 在失败分支恒为 null；cacheHit 第一阶段恒 'none'（ADR-0001 §3 不交付编译缓存）。
     * 消费点三处且各取一角：compile 整个返回给宿主并按 success 加 compileRejected、
     * validate 只摘 diagnostics、analyze 拿 diagnostics 与分析字段配对。永不抛异常（§13.2 编译面走
     * 诊断通道），dispose 判定在调用方而非这里。
     * 返回类型写成内联二元组而不是具名结果类：它是引擎闭包的私有中间形状，命名会把它推导出
     * Core 的公共面，而 §5.3 只冻结 CompileResult 一枚。
     */
    result: CompileResult;
    /**
     * 语义分析产物（§4.5.3 纯度 + §8.1 依赖 + §9.2 推断的内部载体 AnalysisOutput），
     * null 的含义被刻意收窄为"AST 没成形"：源长、词法、语法三个前置出口都给 null，
     * 因为 analyze 需要完整节点树才能跑，拿半个 AST 猜语义违反 §13.2 规则 5 的短路顺序。
     * 非 null 时它可能伴随 result.success=false（分析阶段自己报了 error），此时诊断仍然有效——
     * validate 与 analyze 要的就是这批部分结论，调用方必须按 result 判成败而不是按本字段是否为 null。
     * 另一条隐性契约：compile 的成功分支会把它记进 analyses WeakMap，让后续求值复用同一份分析，
     * 避免"编译一个结论、执行另一个结论"的漂移；因此本字段是产物绑定的旁证而非产物字段。
     */
    analysis: AnalysisOutput | null
  } {
    const diagnostics: Diagnostic[] = [];
    /**
     * Profile 取值域闸门（§3.4 六值封闭清单，ALL_PROFILES 是唯一词表）。
     *
     * 为什么必须在这里判：opts.profile 由宿主直传，`ExpressionProfile` 只是编译期标注，运行期不构成约束。
     * 漏判的后果不是"少一条诊断"，而是下一行 limitsFor → effectiveLimits 里
     * `PROFILE_BASELINES[profile]` 取到 undefined、紧接着读字段抛 **TypeError**，
     * 从 compile / validate / analyze 三个公共方法直接穿越边界，违反 §5.3
     * 「引擎任何公共方法都不得抛异常穿越边界」（loadArtifact 早就有同一把闸，见其 profile 判据）。
     * 载体沿用 F-83 把产物尺度自检前移到源码通道的先例：码 ARTIFACT_INVALID、阶段 'artifact'、
     * 标识 `{ field: 'profile' }`、无 span（附录 E 把该码的 span 冻结为 none，makeDiagnostic 会整枚丢弃）。
     * 不新增错误码：附录 E 已冻结 53 项，另立一码会让 §14.2 项 1 的三向一致与 §18.5 四端比对同时失配。
     * 位置在 limitsFor **之前**——放到之后就已经抛了，判据形同虚设。
     */
    if (typeof opts.profile !== 'string' || !ALL_PROFILES.includes(opts.profile)) {
      diagnostics.push(makeDiagnostic('ARTIFACT_INVALID', 'artifact', 'invalid compile profile', { params: { field: 'profile' } }));
      return { result: { success: false, artifact: null, diagnostics, cacheHit: 'none' }, analysis: null };
    }
    const limits = limitsFor(opts.profile);
    const wholeSpan = { start: { offset: 0, line: 1, column: 1 }, end: { offset: source.length, line: 1, column: source.length + 1 } };
    if (source.length > limits.maxSourceLength) {
      diagnostics.push(makeDiagnostic('SEM_SOURCE_TOO_LARGE', 'semantic', 'source exceeds maxSourceLength', { span: wholeSpan }));
      return { result: { success: false, artifact: null, diagnostics, cacheHit: 'none' }, analysis: null };
    }
    /**
     * 编译缓存查询（§4.5.2 键八项逐项覆盖绑定八项 + expectedType 追加成分）。
     * 三枚指纹/哈希在查询前现算——contextFingerprintOf 与 compilePolicyFingerprint 正是
     * 「Schema/策略变了键就变」的失效通道（D.6：指纹变化只使编译缓存与持久化产物失效）。
     * 命中整份返回：产物是同一对象（analyses WeakMap 条目随强引用存活），诊断浅拷贝防调用方改写。
     * 身份检查：宿主显式指定 expressionId 且与缓存产物不等 → 按 miss 重编译（防命中他人身份产物）；
     * 缺省（自动 id）共享条目——产物复用正是编译缓存的本意（§16.2 产物可缓存）。
     */
    const sourceHash = sha256Hex(source);
    const policyFp = compilePolicyFingerprint(policy, opts.profile);
    const contextFp = contextFingerprintOf(compileScope);
    const cKey = compileCacheKey({
      sourceHash, languageVersion: options.languageVersion, compilerVersion: COMPILER_VERSION,
      runtimeVersion: RUNTIME_VERSION, profile: opts.profile,
      registryFingerprint: options.registry.fingerprint, policyFingerprint: policyFp, contextFingerprint: contextFp,
      expectedType: opts.expectedType,
    });
    const compiled = mainCache.get('c:' + cKey);
    if (compiled && compiled.kind === 'compile'
      && (opts.expressionId === undefined || opts.expressionId === compiled.artifact.expressionId)) {
      if (account) statsData.cacheHits++;
      return {
        result: { success: true, artifact: compiled.artifact, diagnostics: [...compiled.diagnostics], cacheHit: 'compile' },
        analysis: compiled.analysis,
      };
    }
    if (account) statsData.cacheMisses++;
    /**
     * Parse Cache 腿（§8.4 第一行；键刻意不含 runtimeVersion，L2327/T2-CACHE-05 反向断言）。
     * 命中跳过 lex+parse 两段；只缓存无 error 的成功产物（失败分支在下方原样返回，不写入）。
     * 缓存的诊断快照是 lex+parse 两段的全量（成功条目里只可能是 warning/hint），
     * 命中时原样并入本次 diagnostics——诊断序列与真解析逐字一致（G.3 比对不因缓存分叉）。
     */
    const pKey = parseCacheKey(sourceHash, options.languageVersion, COMPILER_VERSION, opts.profile);
    const pCached = parseCache.get(pKey);
    let ast: ExpressionNode;
    let parseHit = false;
    if (pCached) {
      parseHit = true;
      diagnostics.push(...pCached.diagnostics);
      ast = pCached.ast;
    } else {
      const lexOut = lex(source, limits);
      diagnostics.push(...lexOut.diagnostics);
      if (diagnostics.some(d => d.severity === 'error')) {
        return { result: { success: false, artifact: null, diagnostics, cacheHit: 'none' }, analysis: null };
      }
      const parsed = parse(source, lexOut.tokens, limits, opts.profile, createIdFactory());
      diagnostics.push(...parsed.diagnostics);
      if (!parsed.ast || diagnostics.some(d => d.severity === 'error')) {
        return { result: { success: false, artifact: null, diagnostics, cacheHit: 'none' }, analysis: null };
      }
      ast = parsed.ast;
      parseCache.set(pKey, { ast, diagnostics: [...diagnostics] });
    }
    /**
     * 产物尺度自检（§4.4.2 第 ④ 项的同一把尺前移到源码通道，F-83）：
     * `maxAstNodes` 与 `maxDepth` 沿 §4.4.3 的 childrenOf 口径计，加载侧第 ④ 项判的就是这两个量。
     * 不在这里预判的后果是"引擎拒绝自己的产物"——一条源码可以 compile 成功、可以 evaluateSync 出值，
     * 但它的产物过不了 §4.4.2，落库与 Worker 投递（§7.6.1 边界表要求"必须满足 §4.4.2 加载重校验"）
     * 在运行一段时间后才暴露失败，等于把一个恒假的产物交给持久层。实测触发形态：
     * 成员链 `page.o` + 101 段 `.a` 得 astDepth=101 > transform 的 64（Parser 的成员后缀是循环而非递归，
     * 所以 PARSE_DEPTH_LIMIT 那把递归尺抓不到它）；管道链每阶段计 2 个节点而只花 2 枚 Token，
     * 节点数可越过 maxAstNodes 而 Token 数仍在上限内。
     * 载体刻意与加载侧同形：码 `ARTIFACT_INVALID`、阶段 `'artifact'`（附录 E 该行的归属阶段，
     * 也是 ENGINE_DISPOSED 在编译面已用过的同一取值）、标识 `{ field: 'ast' }`、无 span
     * （附录 E 第 5 列把该码冻结为 none）；两侧只有载体字段名不同——编译面是 Diagnostic.params，
     * 加载面是 ExpressionError.details，这是 §13.2 规则 9 对两种载体的既定分工，不是分叉。
     * 不新增错误码：附录 E 已冻结 53 项，
     * 另立 `SEM_AST_TOO_LARGE` 一类会让 §14.2 项 1 的三向一致与 §18.5 的四端比对同时失配。
     * 用 `limits`（引擎级收紧后的有效额度）而非 `limitsFor(profile)` 判定，方向是安全的：
     * §5.2 只允许引擎级 limits 低于 Profile 基线（否则 limits-relaxed 拒绝装配），所以编译面严于或等于
     * 加载面第 ④ 项，凡通过本闸的产物必过 §4.4.2④——这条蕴含关系由 test/boundary.test.ts 的
     * 「深链编译拒 + 额度内深链产物 loadArtifact 通过」两用例锁住。
     * 放在 analyze 之前是为了先做便宜的结构性闸门：尺度不过时无需再推类型与依赖
     * （§13.2 规则 5 的"不拿半个 AST 猜语义"同一取向，此处是"不拿必然作废的产物猜语义"）。
     */
    const astNodes = countNodes(ast);
    const astNodeDepth = astDepth(ast);
    if (astNodes > limits.maxAstNodes || astNodeDepth > limits.maxDepth) {
      diagnostics.push(makeDiagnostic('ARTIFACT_INVALID', 'artifact', 'AST exceeds the loaded-artifact node/depth budgets', { params: { field: 'ast' } }));
      return { result: { success: false, artifact: null, diagnostics, cacheHit: 'none' }, analysis: null };
    }
    const analysis = analyze({
      ast, source, profile: opts.profile,
      registry: options.registry, scope: compileScope,
      expectedType: opts.expectedType,
      maxCallbackInvocations: limits.maxCallbackInvocations,
    });
    diagnostics.push(...analysis.diagnostics);
    const success = !diagnostics.some(d => d.severity === 'error');
    if (!success) {
      return { result: { success: false, artifact: null, diagnostics, cacheHit: 'none' }, analysis };
    }
    const artifact: CompiledExpression = {
      artifactVersion: '1',
      expressionId: opts.expressionId ?? idFactory(),
      sourceHash,
      source,
      languageVersion: options.languageVersion,
      compilerVersion: COMPILER_VERSION,
      runtimeVersion: RUNTIME_VERSION,
      profile: opts.profile,
      ast,
      inferredType: analysis.inferredType,
      ...(opts.expectedType !== undefined ? { expectedType: opts.expectedType } : {}),
      dependencies: analysis.dependencies,
      requiredCapabilities: analysis.requiredCapabilities,
      diagnostics: diagnostics.filter(d => d.severity !== 'error'),
      registryFingerprint: options.registry.fingerprint,
      policyFingerprint: policyFp,
      contextFingerprint: contextFp,
      pure: analysis.pure,
      purityReasons: analysis.purityReasons,
      estimatedCost: analysis.estimatedCost,
    };
    analyses.set(artifact, analysis);
    // 编译缓存写入（成功分支唯一写入点）：全量诊断随产物入缓存，命中时整份返回。
    // 显式 expressionId 的编译不写入：键不含 id（自动 id 逐次生成，入键会让同源永不命中），
    // 单槽位若被显式身份覆写会挤掉其他身份的条目——显式身份每次真编译，自动 id 共享条目。
    // cacheHit 观测面：编译命中已在上方返回 'compile'；这里只区分 parse 命中与否（'parse'/'none'）。
    if (opts.expressionId === undefined) {
      mainCache.set('c:' + cKey, { kind: 'compile', artifact, analysis, diagnostics: [...diagnostics] });
    }
    return { result: { success: true, artifact, diagnostics, cacheHit: parseHit ? 'parse' : 'none' }, analysis };
  }

  /**
   * dispose 后编译面方法的统一返回（§5.3 生命周期约束）。
   *
   * 这几个方法的返回类型是 ParseResult / CompileResult / Diagnostic[]，装不下异常，所以只能以
   * 诊断形式表达；phase 固定 'artifact'（附录 E 对 ENGINE_DISPOSED 的归属阶段）。
   *
   * @returns 单条 error 级 ENGINE_DISPOSED 诊断（无 span：引擎已不存在可定位的源码区间）
   */
  function disposedDiag(): Diagnostic {
    return makeDiagnostic('ENGINE_DISPOSED', 'artifact', 'engine is disposed');
  }
  /**
   * dispose 后执行面方法的统一返回（§5.3 生命周期约束）。
   *
   * 与 disposedDiag 分开的理由：loadArtifact / createContext / evaluate* 走 Result<ExpressionError>，
   * phase 属 'execute'；把两者混成一个构造器会让附录 E 的"逐码单阶段归属"出现两种取值。
   *
   * @returns ENGINE_DISPOSED 的 ExpressionError（phase='execute'，调用方包进 err()）
   */
  function disposedError(): ExpressionError {
    return makeError('ENGINE_DISPOSED', 'execute', 'engine is disposed');
  }

  const engine: ExpressionEngine = {
    options: Object.freeze({ ...options }),

    /**
     * ExpressionEngine.parse 的实现（契约见接口声明处）。
     *
     * 与 compileInternal 的两处差异：不跑 analyze（因此本路径永不产出 SEM_* 码），以及词法诊断
     * 按"非空即停"处理——词法层的 fail 不传 severity，取值恒为 error，故长度判据与 §13.2 的
     * error 判据等价，不会把 warning 误读成失败。上限取 pure-sync 档（解析面与能力无关）。
     *
     * @param source 表达式源码；超 maxSourceLength 直接给 SEM_SOURCE_TOO_LARGE 且不扫描
     * @returns 词法或语法有 error 时 ast=null 并回该批诊断；否则回 AST + 语法阶段诊断（可为空数组）
     */
    parse(source): ParseResult {
      if (disposed) return { ast: null, diagnostics: [disposedDiag()] };
      const limits = limitsFor('pure-sync');
      if (source.length > limits.maxSourceLength) {
        return { ast: null, diagnostics: [makeDiagnostic('SEM_SOURCE_TOO_LARGE', 'semantic', 'source exceeds maxSourceLength')] };
      }
      const lexOut = lex(source, limits);
      if (lexOut.diagnostics.length > 0) return { ast: null, diagnostics: lexOut.diagnostics };
      const parsed = parse(source, lexOut.tokens, limits, 'pure-sync', createIdFactory());
      return { ast: parsed.ast, diagnostics: parsed.diagnostics };
    },

    /**
     * ExpressionEngine.compile 的实现（契约见接口声明处）：全部逻辑在 compileInternal，本层只做两件事。
     *
     * 计数口径：dispose 之后的调用**不**计入 compileCount（引擎已不接受工作），
     * compileRejected 按 result.success=false 计，含"只有 warning 之外还带 error"的失败；
     * 第三阶段批 2：compileCount 只计真编译（cacheHit !== 'compile'——编译缓存命中不是
     * 一次编译，Parse 命中仍要 analyze+装配，计真编译），与 cacheMisses 的编译腿对账。
     *
     * @param source 表达式源码（透传给 compileInternal）
     * @param opts 编译选项（profile 必填；expectedType/expressionId 影响产物字段）
     * @returns CompileResult；成功时产物已写入 WeakMap 的 analysis，供 evaluate 直接复用
     */
    compile(source, opts): CompileResult {
      if (disposed) return { success: false, artifact: null, diagnostics: [disposedDiag()], cacheHit: 'none' };
      const { result } = compileInternal(source, opts, true);
      if (result.cacheHit !== 'compile') statsData.compileCount++;
      if (!result.success) statsData.compileRejected++;
      return result;
    },

    /**
     * ExpressionEngine.loadArtifact 的实现（契约见接口声明处，九项口径见 §4.4.2）。
     *
     * 执行顺序刻意从"最便宜的形状判据"到"最贵的语义复校"：信封字段 → sourceHash 自证 →
     * AST 形状（parseNode 唯一入口）→ 深度/节点数/源码规模 → Span 父子包含 → 版本与三枚指纹 →
     * 纯度字段自洽 → 最后重跑 analyze。最后一步等于"由源码重新推一遍语义结论"，所以本方法的
     * 成本接近一次 compile；这是 §4.5.1 的要求（产物声明的 pure/依赖/类型必须可由源码复现），
     * 不是为了省时间做抽样。任何一项不过即 reject，不回吐半可信对象。
     *
     * @param input 宿主存储层读出的未知值；非对象直接 ARTIFACT_INVALID，不做类型断言
     * @returns Result<CompiledExpression>：成功对象的 dependencies/requiredCapabilities/inferredType
     *          全部来自复算结果（不信任信封里的同名字段），diagnostics 清空为 []
     */
    loadArtifact(input): Result<CompiledExpression> {
      if (disposed) return err(disposedError());
      /**
       * 本方法内部的统一拒绝出口（把"计数 + 造错误 + 包 Result"三件事收在一处，避免 9 项判据各写一遍）。
       * @param code ARTIFACT_INVALID（形状/预算/复校不过）或 VERSION_MISMATCH（版本与指纹漂移），二者分桶口径见 §4.4.2
       * @param message 面向日志的简短归因句（不含源码原文，§13.2 脱敏要求）
       * @param details 可选的结构化补充（field/kind 等只写字段名与类别，不写值）
       * @returns 已计一次 artifactLoadRejected 的 err(...) 结果，调用方直接 return
       */
      const reject = (code: 'ARTIFACT_INVALID' | 'VERSION_MISMATCH', message: string, details?: Record<string, string | number | boolean>): Result<CompiledExpression> => {
        statsData.artifactLoadRejected++;
        return err(makeError(code, 'artifact', message, { details }));
      };
      if (typeof input !== 'object' || input === null) return reject('ARTIFACT_INVALID', 'artifact envelope is not an object');
      const a = input as Record<string, unknown>;
      // 信封格式（§4.4.2 第 ② 项的产物侧）
      if (a.artifactVersion !== '1') return reject('ARTIFACT_INVALID', 'unsupported artifactVersion', { field: 'artifactVersion' });
      for (const f of ['expressionId', 'sourceHash', 'source', 'languageVersion', 'compilerVersion', 'runtimeVersion', 'registryFingerprint', 'policyFingerprint', 'contextFingerprint']) {
        if (typeof a[f] !== 'string') return reject('ARTIFACT_INVALID', 'missing envelope field', { field: f });
      }
      if (typeof a.profile !== 'string' || !ALL_PROFILES.includes(a.profile as ExpressionProfile)) {
        return reject('ARTIFACT_INVALID', 'invalid profile', { field: 'profile' });
      }
      const profile = a.profile as ExpressionProfile;
      const source = a.source as string;
      // ⑧ 源码一致性：由 source 重算 sourceHash
      if (sha256Hex(source) !== a.sourceHash) return reject('ARTIFACT_INVALID', 'sourceHash mismatch', { field: 'sourceHash' });
      // ①②③ 节点形状 / kind 白名单 / 字段类型（parseNode 唯一入口）
      const astResult = parseNode(a.ast);
      if (!astResult.ok) return err(astResult.error);
      const ast = astResult.value;
      // ④ 深度 / 节点数 / 源码规模
      const limits = limitsFor(profile);
      if (source.length > limits.maxSourceLength) return reject('ARTIFACT_INVALID', 'source too large', { field: 'source' });
      if (countNodes(ast) > limits.maxAstNodes) return reject('ARTIFACT_INVALID', 'too many AST nodes', { field: 'ast' });
      if (astDepth(ast) > limits.maxDepth) return reject('ARTIFACT_INVALID', 'AST too deep', { field: 'ast' });
      // ⑤ Span 落在源码边界内且父子包含（§4.4.1 不变量 3）
      for (const n of preorder(ast)) {
        if (n.span.start.offset > source.length || n.span.end.offset > source.length || n.span.start.offset > n.span.end.offset) {
          return reject('ARTIFACT_INVALID', 'span out of source bounds', { kind: n.kind, field: 'span' });
        }
        for (const c of childrenOf(n)) {
          if (!(n.span.start.offset <= c.span.start.offset && c.span.end.offset <= n.span.end.offset)) {
            return reject('ARTIFACT_INVALID', 'child span not contained in parent', { kind: n.kind, field: 'span' });
          }
        }
      }
      // ⑦ 版本与指纹（绑定八项）
      if (a.languageVersion !== options.languageVersion || a.compilerVersion !== COMPILER_VERSION || a.runtimeVersion !== RUNTIME_VERSION) {
        return reject('VERSION_MISMATCH', 'implementation version mismatch');
      }
      if (a.registryFingerprint !== options.registry.fingerprint) return reject('VERSION_MISMATCH', 'registry fingerprint mismatch');
      if (a.policyFingerprint !== compilePolicyFingerprint(policy, profile)) return reject('VERSION_MISMATCH', 'policy fingerprint mismatch');
      if (a.contextFingerprint !== contextFingerprintOf(compileScope)) return reject('VERSION_MISMATCH', 'context fingerprint mismatch');
      // ⑥⑨ 标识符/调用目标与安全策略重校验 + 纯度字段复校（§4.5.1 三条）
      if (typeof a.pure !== 'boolean' || !Array.isArray(a.purityReasons)) {
        return reject('ARTIFACT_INVALID', 'invalid purity fields', { field: 'pure' });
      }
      const reasons = a.purityReasons as unknown[];
      if (reasons.some(r => typeof r !== 'string' || !validPurityReason(r))) {
        return reject('ARTIFACT_INVALID', 'purityReasons outside the closed set', { field: 'purityReasons' });
      }
      if (a.pure !== (reasons.length === 0)) {
        return reject('ARTIFACT_INVALID', 'pure flag inconsistent with purityReasons', { field: 'pure' });
      }
      const analysis = analyze({
        ast, source, profile, registry: options.registry, scope: compileScope,
        expectedType: a.expectedType as TypeRef | undefined,
        maxCallbackInvocations: limits.maxCallbackInvocations,
      });
      if (analysis.diagnostics.some(d => d.severity === 'error')) {
        return reject('ARTIFACT_INVALID', 'artifact fails semantic/security revalidation', { field: 'ast' });
      }
      if (analysis.pure !== a.pure || canonicalSerialize(analysis.purityReasons) !== canonicalSerialize(reasons)) {
        return reject('ARTIFACT_INVALID', 'purity not reproducible from source', { field: 'purityReasons' });
      }
      const artifact: CompiledExpression = {
        artifactVersion: '1',
        expressionId: a.expressionId as string,
        sourceHash: a.sourceHash as string,
        source,
        languageVersion: a.languageVersion as string,
        compilerVersion: a.compilerVersion as string,
        runtimeVersion: a.runtimeVersion as string,
        profile,
        ast,
        inferredType: analysis.inferredType,
        ...(a.expectedType !== undefined ? { expectedType: a.expectedType as TypeRef } : {}),
        dependencies: analysis.dependencies,
        requiredCapabilities: analysis.requiredCapabilities,
        diagnostics: [],
        registryFingerprint: a.registryFingerprint as string,
        policyFingerprint: a.policyFingerprint as string,
        contextFingerprint: a.contextFingerprint as string,
        pure: a.pure,
        purityReasons: reasons as PurityReason[],
        estimatedCost: analysis.estimatedCost,
      };
      analyses.set(artifact, analysis);
      return ok(artifact);
    },

    /**
     * ExpressionEngine.createContext 的实现（契约见接口声明处，§5.2 / §5.3 / §7.5.1）。
     *
     * 校验链（缺一即返回结构化错误，绝不补默认值）：六个必填字段 → profile 与产物一致 →
     * 租户与策略/grant 双向一致 → scope 二选一形态（快照还要过 maxSnapshotBytes）→
     * §5.4 规则 7 的命名空间/函数名互斥与保留字兜底 → grant.propertyRules 合法性。
     * 通过后按"生效 limits"新建账本与能力视图，并把 executionId 登记进引擎级 AsyncRuntime。
     * 注意入参里没有 policy/budget/asyncRuntime：注入它们分别会绕过 §7.5 策略源、附录 D 限额与
     * §10.2 规则 4 的提交闸门（F-63/F-64）。
     *
     * @param input 见接口声明；其中 grant 只参与运行期能力交集（不进 policyFingerprint，ADR-0002 第 2 条），
     *              limitsOverride 比上游更宽时按最小值生效而不抛错（§7.5.1 取交集）
     * @returns Result<ExecutionContext>：成功即完成"当前有效执行"登记并挂好 TraceRecorder；
     *          失败码为 CONTEXT_INVALID / PROFILE_MISMATCH / CONTEXT_TOO_LARGE /
     *          REGISTRY_INVALID / SEM_RESERVED_NAME 之一，phase 按附录 E 归属
     */
    createContext(input): Result<ExecutionContext> {
      if (disposed) return err(disposedError());
      const missing: string[] = [];
      for (const f of ['profile', 'grant', 'scope', 'expression', 'traceId', 'tenantId'] as const) {
        const v = input[f];
        if (v === undefined || v === null || (typeof v === 'string' && v.length === 0)) missing.push(f);
      }
      if (missing.length > 0) {
        return err(makeError('CONTEXT_INVALID', 'execute', 'missing required context fields', { details: { missing: missing.join(',') } }));
      }
      /**
       * Profile 取值域闸门（§3.4），与 compileInternal 的同名判据成对：两个公共入口各自把宿主直传值
       * 挡在 limitsFor / effectiveLimits 之前，否则 `PROFILE_BASELINES[profile]` 为 undefined 时
       * 读字段抛 TypeError 穿越 §5.3 边界。本入口的载体是 CONTEXT_INVALID（附录 E 归 execute、span none），
       * 与同方法内既有的 tenant 不符 / grant.profile 不符 / scope 形状不符同一口径——
       * 都是"上下文入参不合法"，不是产物问题，故不用 ARTIFACT_INVALID。
       * 顺序刻意在 PROFILE_MISMATCH 之前：取值本身非法时先报"非法"，
       * 否则一个拼错的 Profile 会先撞上"与产物不一致"，把配置笔误误诊成绑定漂移。
       */
      if (typeof input.profile !== 'string' || !ALL_PROFILES.includes(input.profile)) {
        return err(makeError('CONTEXT_INVALID', 'execute', 'invalid context profile', { details: { field: 'profile' } }));
      }
      if (input.profile !== input.expression.profile) {
        return err(makeError('PROFILE_MISMATCH', 'artifact', 'context profile does not match artifact'));
      }
      if (input.tenantId !== policy.tenantId || input.grant.tenantId !== policy.tenantId) {
        return err(makeError('CONTEXT_INVALID', 'execute', 'tenant mismatch', { details: { field: 'tenantId' } }));
      }
      if (input.grant.profile !== input.profile) {
        return err(makeError('CONTEXT_INVALID', 'execute', 'grant profile mismatch', { details: { field: 'grant.profile' } }));
      }
      let scope: ScopeProvider;
      if (isScopeProvider(input.scope)) {
        scope = input.scope;
      } else if (isScopeSnapshot(input.scope)) {
        const limits = limitsFor(input.profile);
        const bytes = snapshotBytes(input.scope);
        if (bytes > limits.maxSnapshotBytes) {
          statsData.contextTooLarge++;
          return err(makeError('CONTEXT_TOO_LARGE', 'execute', 'snapshot exceeds maxSnapshotBytes', { details: { bytes, limit: limits.maxSnapshotBytes } }));
        }
        try {
          scope = snapshotProvider(input.scope, limits);
        } catch (x) {
          return err(x as ExpressionError);
        }
      } else {
        return err(makeError('CONTEXT_INVALID', 'execute', 'scope is neither Provider nor Snapshot', { details: { field: 'scope' } }));
      }
      // §5.4 规则 7：namespaces() 与 Registry 名集互斥；保留字兜底
      const nsList = scope.namespaces();
      const fnNames = new Set(options.registry.definitions.map(d => d.name));
      for (const ns of nsList) {
        if (fnNames.has(ns)) {
          return err(makeError('REGISTRY_INVALID', 'semantic', 'namespace collides with a function name', { details: { name: ns } }));
        }
        if (RESERVED_WORDS.has(ns)) {
          return err(makeError('SEM_RESERVED_NAME', 'semantic', 'namespace name is a reserved word', { details: { name: ns } }));
        }
      }
      const grantErr = validatePropertyRules(input.grant.propertyRules);
      if (grantErr) return err(grantErr);

      const limits = effectiveLimits(input.profile, options.limits, policy.maxExecutionTime, input.limitsOverride);
      const executionId = idFactory();
      const budget = createBudget(limits, input.signal, clock);
      const capability = createCapabilityView(policy, input.grant, clock);
      const tracker = input.tracker ?? createDependencyTracker();
      asyncRuntime.registerExecution(executionId, limits);
      const ctx: ExecutionContext = {
        executionId,
        traceId: input.traceId,
        tenantId: input.tenantId,
        expressionId: input.expression.expressionId,
        scope,
        registry: options.registry,
        security: policy,
        capability,
        tracker,
        memo: createReadMemo(),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        profile: input.profile,
        limits,
        budget,
        asyncRuntime,
      };
      recorders.set(ctx, createTraceRecorder(input.traceId, limits.maxTraceEvents, true));
      // 授权面指纹随 ctx 入表（结果缓存键的安全成分；WeakMap 承载不动 §5.2 冻结形状）
      authFingerprints.set(ctx, grantAuthFingerprint(input.grant));
      return ok(ctx);
    },

    /**
     * ExpressionEngine.evaluateSync 的实现（契约见接口声明处，§5.1 控制点 / §10.1 隔离）。
     *
     * 顺序即语义：dispose 短路 → §4.5.1 绑定复校 → 才计 evaluateCount（被绑定拒绝的调用不算一次求值，
     * §13.3 的口径是"真实执行过"）→ 取 WeakMap 里的 analysis，缺省时现场 reanalyze（覆盖
     * loadArtifact 之外手工构造的产物）→ 驱动生成器到完成。无论成败都把 Trace 结算挂到 ctx.trace
     * （§13.1：失败执行的轨迹同样是排障证据）。
     *
     * @param expr 待执行产物
     * @param ctx createContext 的返回；本方法只消费其 limits/budget/capability，不改配置
     * @returns Result<ExpressionValue>；错误码按附录 E 分桶进 stats：ACCESS_DENIED/UNSAFE_PROPERTY →
     *          accessDenied，CANCELLED/TIMEOUT/EXECUTION_LIMIT → evaluateAborted
     */
    evaluateSync(expr, ctx): Result<import('./types').ExpressionValue> {
      if (disposed) return err(disposedError());
      const binding = checkBindings(expr, ctx);
      if (binding) return err(binding);
      statsData.evaluateCount++;
      /**
       * 结果缓存腿（§8.4 第三行 / §4.5.2，第三阶段批 2）。准入三闸：
       *  ① pure === true（L2328 唯一准入；不纯表达式连查询都不发起，不占 hits/misses）；
       *  ② 依赖版本可采集（任一 version undefined → 整腿跳过，宁可少缓存不可错缓存）；
       *  ③ 授权面指纹在案（createContext 必写入；缺失即 fail-closed 跳过）。
       * 命中路径：先过 throwIfAborted（取消/超时不因缓存豁免——控制点 2 的判定在缓存查询前
       * 同样生效），再 markCacheHit('result')（budget 预留写入点），Trace 结算为空事件集
       * （缓存命中不经节点遍历，steps=0 由 L2194 豁免；覆盖集合对账 T2-AST-03⑤ 限定非命中执行，
       * F-82 交界不选边，ADR-0004 登记）。值直接复用：ExpressionValue 全量冻结（§9.1 规则 3），
       * 跨执行共享无改写风险。写入只收 ok 结果（错误不缓存：失败原因可能含瞬态授权/缺失态，
       * 缓存错误会把瞬态失败钉成永久失败，ADR-0004 登记）。
       */
      let resultKey: string | null = null;
      let depVersions: readonly DepVersion[] | null = null;
      // dynamic 依赖无需单独排除：计算键必命中 dynamic-path 不纯码（§4.5.3），pure 闸已蕴含
      if (expr.pure) {
        const auth = authFingerprints.get(ctx);
        depVersions = collectDepVersions(expr.dependencies, ctx.scope);
        if (auth !== undefined && depVersions !== null) {
          resultKey = 'r:' + resultCacheKey(compileKeyOfArtifact(expr), ctx.tenantId, depVersions, true, auth);
          const hit = mainCache.get(resultKey);
          if (hit && hit.kind === 'result' && recheckDepVersions(hit.depVersions, ctx.scope)) {
            try {
              ctx.budget.throwIfAborted();
            } catch (x) {
              return err(x as ExpressionError);
            }
            statsData.cacheHits++;
            ctx.budget.markCacheHit('result');
            const recorder = recorders.get(ctx) ?? createTraceRecorder(ctx.traceId, ctx.limits.maxTraceEvents, true);
            ctx.trace = recorder.finish(ctx.budget.snapshot());
            return ok(hit.value);
          }
          statsData.cacheMisses++;
        }
      }
      const analysis = analyses.get(expr) ?? reanalyze(expr);
      const recorder = recorders.get(ctx) ?? createTraceRecorder(ctx.traceId, ctx.limits.maxTraceEvents, true);
      const interpreter = createInterpreter(expr, ctx, { analysis, trace: recorder });
      const result = interpreter.runSync();
      ctx.trace = recorder.finish(ctx.budget.snapshot());
      if (!result.ok) {
        if (result.error.code === 'ACCESS_DENIED' || result.error.code === 'UNSAFE_PROPERTY') statsData.accessDenied++;
        if (result.error.code === 'CANCELLED' || result.error.code === 'TIMEOUT' || result.error.code === 'EXECUTION_LIMIT') statsData.evaluateAborted++;
      }
      // 结果缓存写入（L917：值与依赖版本三元组+租户同录；租户已编进键，复核在命中前逐条做）。
      // missing 读 →  provisional 结果不入缓存：静态依赖是实际读取的超集（§18.6），逐条查 memo
      // 状态即可核验——Worker 预取轮 1（missing 占位）正是此态，缓存它会让轮 2 跳过 read 复校
      // （ADR-0003 B8 的「零未命中轮才是真执行」在缓存侧的对应义务）。ReadMemo 四方法冻结
      // （L1039），不开新查询口，用既有 get 的 status 面判定。
      if (resultKey !== null && depVersions !== null && result.ok
        && !expr.dependencies.some(d => ctx.memo.get(d.namespace, d.path)?.status === 'missing')) {
        mainCache.set(resultKey, { kind: 'result', value: result.value, depVersions });
      }
      return result;
    },

    /**
     * ExpressionEngine.evaluateAsync 的实现（契约见接口声明处，§10.2 九条控制契约）。
     *
     * begin/end 的位置是硬要求：begin 在构造解释器**之前**（先登记"当前有效执行"，后到者才能取代
     * 前到者，§10.2 规则 4），end 在 finally（任何结算路径都要收口，否则规则 9 的登记会泄漏）。
     * 真正的异步发起点只有 schedule()，本方法不直接调用异步函数的 execute（规则 8）。
     *
     * @param expr 待执行产物；profile 必须是允许异步的档（async-read），否则在 schedule 处 ASYNC_NOT_ALLOWED
     * @param ctx 上下文；其 asyncRuntime 是引擎级单例，executionId 用作登记表键
     * @returns Promise<Result<ExpressionValue>>：Promise 自身不 reject，取消/超时/预算耗尽均以
     *          Result.error 结算并按码分桶计数（与 evaluateSync 同一套口径）
     */
    async evaluateAsync(expr, ctx): Promise<Result<import('./types').ExpressionValue>> {
      if (disposed) return err(disposedError());
      const binding = checkBindings(expr, ctx);
      if (binding) return err(binding);
      statsData.evaluateCount++;
      const analysis = analyses.get(expr) ?? reanalyze(expr);
      const recorder = recorders.get(ctx) ?? createTraceRecorder(ctx.traceId, ctx.limits.maxTraceEvents, true);
      // §8.4「不得淘汰正在执行的条目」：异步执行跨 await，pin 住产物的编译键直到 finally；
      // 同步执行是单线程原子段无需 pin。结果缓存不在异步腿查询（async-read 整档不纯，
      // 且异步提交闸门使缓存语义不安全，ADR-0004 登记）。
      const pinnedKey = 'c:' + compileKeyOfArtifact(expr);
      mainCache.pin(pinnedKey);
      // §5.3：先 begin 登记，再求值，结算时 end（§10.2 规则 9）
      asyncRuntime.begin({ executionId: ctx.executionId, tenantId: ctx.tenantId, expressionId: ctx.expressionId });
      try {
        const interpreter = createInterpreter(expr, ctx, { analysis, trace: recorder });
        const result = await interpreter.runAsync();
        ctx.trace = recorder.finish(ctx.budget.snapshot());
        if (!result.ok) {
          if (result.error.code === 'ACCESS_DENIED' || result.error.code === 'UNSAFE_PROPERTY') statsData.accessDenied++;
          if (result.error.code === 'CANCELLED' || result.error.code === 'TIMEOUT' || result.error.code === 'EXECUTION_LIMIT') statsData.evaluateAborted++;
        }
        return result;
      } finally {
        asyncRuntime.end(ctx.executionId);
        mainCache.unpin(pinnedKey);
      }
    },

    /**
     * ExpressionEngine.validate 的实现（契约见接口声明处）。
     *
     * 复用 compileInternal 而不是另写一套判据，是为了让"validate 干净 ⇒ compile 也干净"成为结构性
     * 事实（§12.1 编辑器诊断与 §18.1 语法测试同源）。stage='parse' 走 parse() 分支，只到语法层。
     *
     * @param source 表达式源码
     * @param opts ValidateOptions：profile 必填（决定词法预算与函数准入），stage 决定停在第几级
     * @returns 全量诊断（不按 severity 裁剪，调用方自己判 error）；dispose 后为单条 ENGINE_DISPOSED
     */
    validate(source, opts): readonly Diagnostic[] {
      if (disposed) return [disposedDiag()];
      if (opts.stage === 'parse') return this.parse(source).diagnostics;
      return compileInternal(source, opts).result.diagnostics;
    },

    /**
     * ExpressionEngine.analyze 的实现（契约见接口声明处，§4.5.3 纯度 + §8.1 依赖 + §9.2 推断）。
     *
     * 与 compile 走同一条 compileInternal，因此诊断集一致；差别只在返回载体：分析面不产产物信封。
     * 失败时回"保守空结论"而不是抛错——依赖预取与编辑器提示拿到 unknown 仍能工作（§5.3 契约分级）。
     *
     * @param source 表达式源码
     * @param opts 编译选项（profile 决定命名空间/函数准入，expectedType 参与推断收敛）
     * @returns ExpressionAnalysis：诊断永远回填；dependencies/namespaces/requiredCapabilities/
     *          inferredType/pure/estimatedCost 仅在分析真正跑起来时取实算值，否则为
     *          空集 + unknown + pure=false（dispose 后同此形态并带 ENGINE_DISPOSED）
     */
    analyze(source, opts): ExpressionAnalysis {
      if (disposed) {
        return { dependencies: [], namespaces: [], requiredCapabilities: [], inferredType: { kind: 'unknown' }, pure: false, estimatedCost: { steps: 0, functionCost: 0, callbacks: 0 }, diagnostics: [disposedDiag()] };
      }
      const { result, analysis } = compileInternal(source, opts);
      if (analysis) {
        return {
          dependencies: analysis.dependencies, namespaces: analysis.namespaces,
          requiredCapabilities: analysis.requiredCapabilities, inferredType: analysis.inferredType,
          pure: analysis.pure, estimatedCost: analysis.estimatedCost, diagnostics: result.diagnostics,
        };
      }
      return { dependencies: [], namespaces: [], requiredCapabilities: [], inferredType: { kind: 'unknown' }, pure: false, estimatedCost: { steps: 0, functionCost: 0, callbacks: 0 }, diagnostics: result.diagnostics };
    },

    /**
     * ExpressionEngine.stats 的实现（契约见接口声明处，§13.3）。
     *
     * 只给浅拷贝：调用方拿到的是数字快照，改不到累加器内部，也不暴露 WeakMap/AsyncRuntime 引用。
     * dispose 之后仍可调用（§5.3 明令不抛错），返回最后一次累计值。
     * cacheSize 现取共享池条目数（§8.4 淘汰后的驻留量；Parse 独立池不计入）。
     *
     * @returns EngineStats 快照
     */
    stats(): EngineStats {
      return { ...statsData, cacheSize: mainCache.size };
    },

    /**
     * ExpressionEngine.dispose 的实现（契约见接口声明处，§10.2 规则 1 / F-64）。
     *
     * Core 侧唯一需要释放的资源是引擎级 AsyncRuntime：在飞与排队任务先 abort 再结算，
     * "当前有效执行"表随之清空。运行期正在进行的那次执行不会拿到提交权（canCommit 转 false），
     * 因此结果不提交给组件（§5.3 生命周期约束）。
     */
    dispose(): void {
      if (disposed) return; // 幂等
      disposed = true;
      asyncRuntime.dispose();
      // 缓存随引擎生命周期释放（dispose 后引擎不再接受工作，条目无复用价值；§5.3 生命周期）
      mainCache.clear();
      parseCache.clear();
    },
  };

  /**
   * §4.5.1 产物绑定与执行校验：evaluate 前把产物与执行上下文再对齐一次，返回首个不匹配的错误。
   * 处在执行流水线的第 0 步（engine.ts 的 evaluateSync/evaluateAsync 一进来就调它，早于计步与求值）。
   *
   * 为什么要复校：CompiledExpression 是普通对象，可被调用方跨上下文/跨引擎实例复用，甚至手工拼装；
   * 只信 compile 期的校验等于把"配置期结论"当成"运行期事实"。这里六项判据都是**执行期现算**：
   * profile 一致、runtime/compiler/language 三个版本一致、registryFingerprint 一致、
   * policyFingerprint 用 compilePolicyFingerprint(ctx.security, ctx.profile) 当场重算比对
   * （ADR-0002 第 2 条：指纹在 grant 侧算，ctx 上不存指纹字段，避免"自带凭证"式绕过）、
   * contextFingerprint 用 contextFingerprintOf(ctx.scope) 当场重算（D.6）。
   * 不做的事：不检查 scope 里到底有没有某个路径、不检查 limits 是否被篡改（那些属于求值期与 §7.4）。
   *
   * @param expr 待执行产物；其 languageVersion 与 options.languageVersion（装配期冻结）比对
   * @param ctx createContext 的返回；提供 profile / registry / security / scope 四个比对源
   * @returns 匹配则 null；否则 ExpressionError（phase 一律 'artifact'，附录 E 归 artifact 桶）：
   *          profile 不符 → PROFILE_MISMATCH；版本或任一指纹不符 → VERSION_MISMATCH
   */
  function checkBindings(expr: CompiledExpression, ctx: ExecutionContext): ExpressionError | null {
    if (expr.profile !== ctx.profile) return makeError('PROFILE_MISMATCH', 'artifact', 'context profile does not match artifact');
    if (expr.runtimeVersion !== RUNTIME_VERSION || expr.compilerVersion !== COMPILER_VERSION || expr.languageVersion !== options.languageVersion) {
      return makeError('VERSION_MISMATCH', 'artifact', 'implementation version mismatch');
    }
    if (expr.registryFingerprint !== ctx.registry.fingerprint) return makeError('VERSION_MISMATCH', 'artifact', 'registry fingerprint mismatch');
    if (expr.policyFingerprint !== compilePolicyFingerprint(ctx.security, ctx.profile)) return makeError('VERSION_MISMATCH', 'artifact', 'policy fingerprint mismatch');
    if (expr.contextFingerprint !== contextFingerprintOf(ctx.scope)) return makeError('VERSION_MISMATCH', 'artifact', 'context fingerprint mismatch');
    return null;
  }

  /**
   * analyses WeakMap 未命中时的现场补算（只在 evaluateSync/evaluateAsync 的 `analyses.get(expr) ?? reanalyze(expr)` 处触发）。
   *
   * 为什么需要：analyses 只在 compile 与 loadArtifact 成功后写入，而 checkBindings 允许
   * "字段齐全但不是本实例编译出来"的产物通过（例如调用方自行拼装或换了 ctx 复用）。
   * 这类产物没有静态结论可用，只能用**当前引擎装配期冻结的** options.registry / compileScope
   * 重新跑一遍 analyze，拿到 dependencies、pure、estimatedCost 等 §13.3 需要的口径，并回填缓存，
   * 使同一产物的后续执行不再重复分析。用装配期 scope 而非 ctx.scope 是刻意的：
   * 静态结论必须与配置期同构（§5.4：数据不同不改依赖集），否则同一产物在不同数据下会算出不同指纹口径。
   * 不做的事：不因补算出的诊断而拒绝执行（执行已在进行，错误码语义由 interpreter 负责）。
   *
   * @param expr 已通过 checkBindings 但缺少静态分析的产物；profile 同时决定重算用的 maxCallbackInvocations
   * @returns AnalysisOutput（含 diagnostics/dependencies/inferredType/pure/purityReasons/estimatedCost），
   *          并以 expr 为键写入 analyses；同一产物重复调用只会算一次
   */
  function reanalyze(expr: CompiledExpression): AnalysisOutput {
    const analysis = analyze({
      ast: expr.ast, source: expr.source, profile: expr.profile,
      registry: options.registry, scope: compileScope,
      expectedType: expr.expectedType,
      maxCallbackInvocations: limitsFor(expr.profile).maxCallbackInvocations,
    });
    analyses.set(expr, analysis);
    return analysis;
  }

  return engine;
}

/**
 * Adapter 层的返回值收窄（§5.3 API 契约末尾）：expectedType 不符时返回 TYPE_MISMATCH **诊断语义的错误**，不抛异常。
 *
 * 为什么存在：evaluateSync/evaluateAsync 统一返回 Result<ExpressionValue>，不再用 `evaluateSync<T>(): T`
 * （§5.3 理由：泛型签名表达不了 §13.2 的结构化错误，只能靠抛异常或返回 undefined，把"算错"和"无值"混为一谈）。
 * 需要具体 `T` 的调用方就在这个函数上收窄，失败仍然是 Result 里的错误而不是 try/catch。
 * 判据与执行期 interpreter 的 argumentTypeOk 同构：any/unknown 放行；primitive 按 valueTag 比对
 * （null/undefined 另有等值兜底，实际 valueTag 已返回这两个标签，属冗余但无害的守卫）；
 * array/object 按标签；union 逐成员递归，任一成员通过即通过；function/promise 没有放行分支，一律不符。
 * 与执行期的分工：引擎自身不在 evaluate 路径上调用本函数（结果校验在 interpreter.finish 内完成），
 * 本函数只服务 Adapter 层，调用方也可以拿它对任意来源的 Result 复校。
 *
 * @param result evaluateSync/evaluateAsync（或 Adapter 自己组装）的结果；`result.ok` 为 false 时原样透传，
 *               不做二次判定，避免用类型问题盖掉真正的执行错误码
 * @param expectedType 调用方期望的 TypeRef（§9.2 类型系统），来源是产物 expr.expectedType 或 Adapter 侧的字段声明；
 *                     kind 不在 any/unknown/primitive/array/object/union 之内时按"不符"处理
 * @returns 通过则原样返回同一个 Result 对象（不复制、不改写 value）；不符返回 err(ExpressionError)，
 *          code=TYPE_MISMATCH、phase='type'（附录 E：TYPE_MISMATCH 只允许 type 相位，retryable=false）
 */
export function unwrapResult(
  result: Result<import('./types').ExpressionValue>,
  expectedType: TypeRef,
): Result<import('./types').ExpressionValue> {
  if (!result.ok) return result;
  const tag = valueTag(result.value);
  const okType = expectedType.kind === 'any' || expectedType.kind === 'unknown'
    || (expectedType.kind === 'primitive' && (expectedType.name === tag || (expectedType.name === 'null' && result.value === null) || (expectedType.name === 'undefined' && result.value === undefined)))
    || (expectedType.kind === 'array' && tag === 'array')
    || (expectedType.kind === 'object' && tag === 'object')
    || (expectedType.kind === 'union' && expectedType.members.some(m => unwrapResult(result, m).ok));
  if (!okType) {
    return err(makeError('TYPE_MISMATCH', 'type', 'result does not match expectedType'));
  }
  return result;
}

export type { ExecutionStats };