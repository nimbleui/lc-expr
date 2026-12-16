/**
 * 执行上下文（§5.2，F-47/F-59/F-63/F-64）。
 * 所有字段必须由引擎工厂构造，调用方不得手拼；
 * budget 与 asyncRuntime 都不在 createContext 入参里（可注入即 fail-open）。
 */
import type { ExpressionProfile } from '../types';
import type { FunctionRegistrySnapshot } from '../functions/types';
import type { CapabilityView, SecurityPolicySnapshot } from '../security/policy';
import type { DependencyTracker } from '../dependency/tracker';
import type { ReadMemo } from '../scope/memo';
import type { ScopeProvider } from '../scope/provider';
import type { BudgetConsumer } from './budget';
import type { AsyncRuntime } from './asyncRuntime';
import type { ExecutionLimits } from './limits';
import type { ExecutionTrace } from './trace';

/**
 * 一次求值所需的全部运行时输入（§5.2 冻结形状，F-47/F-59/F-63/F-64 的载体）。
 *
 * **唯一构造入口是 §5.3 引擎工厂的 createContext**，调用方不得手拼：缺必填字段一律先返回
 * CONTEXT_INVALID（details.missing 列出字段名），禁止用"默认全权对象"补齐（§7.5.1 明令，
 * 那是旧 §16 示例最危险的实现路径）。identity 四项（executionId / traceId / tenantId /
 * expressionId）是 §13.2 运行期错误契约与 §11.5、§14.1 执行审计的前置条件——它们在
 * FunctionContext 之前不存在时，运行期错误无法回溯到一次具体执行。
 * readonly 的分布（四个 identity 加 budget、asyncRuntime）照抄契约，不是实现遗漏：
 * scope/registry/security/capability/tracker/memo/profile/limits 非只读是 §5.2 的原样形状，
 * 但解释器与函数侧一律只读消费，改写它们不构成受支持的能力。
 */
export interface ExecutionContext {
  /**
   * 单次执行的唯一标识，由引擎的 idFactory 在 createContext 内部生成，**不在入参里**，
   * 因此调用方无法自选也无法复用。
   * 消费者有三处：AsyncRuntime 以它作归属键（begin/end 的"当前有效执行"判定与执行级额度分桶，
   * §10.2 规则 2、9）、§6.2 FunctionContext.executionId 原样投影它、运行期错误由 bindError 写进
   * ExpressionError.executionId（§13.2 要求运行时错误必带 identity 三项）。
   * 账本生命周期与它一一对应（F-63），审计表 expression_execution_audit 以它为查询键之一（§14.1）。
   */
  readonly executionId: string;
  /**
   * 跨端日志关联键，由宿主 Adapter 经 createContext 入参传入（六项必填之一：undefined、null
   * 与空串同样按缺失处理，回 CONTEXT_INVALID）。
   * §5.2 原注释写"由 Adapter 传入或引擎生成"，现状只实现前者——Core 不兜底生成，
   * 传空串会被当作缺字段拒绝，按实际行为登记。
   * 消费者：ExecutionTrace.traceId（§13.1，日志关联用途，不携带业务含义）、
   * ExpressionError.traceId、附录 D.5 的成功执行采样与审计落盘键。
   * 它刻意不参与任何指纹与授权：§7.7 的隔离键是 tenantId，把会话标识编进指纹会放大缓存基数。
   */
  readonly traceId: string;
  /**
   * 租户标识，由入参提供，且必须同时等于装配期策略租户与 grant.tenantId，任一不符即
   * CONTEXT_INVALID（details.field='tenantId'）——这是 §7.7 数据隔离的硬前提，跨租户拼装在此关门。
   * DSL 永远无法指定或读到它：表达式里没有任何通道能引用 ctx 自身。
   * 消费者：createCapabilityView 的授权侧、异步去重键的首段（§10.2 规则 3 禁止跨租户合并请求）、
   * FunctionContext.tenantId、缓存键的租户 scope 维度（附录 D.3 说明租户由它单独承载，
   * 故它不进 policyFingerprint）。
   */
  readonly tenantId: string;
  /**
   * 被求值表达式的稳定标识，由 createContext 从入参产物上读取（`expression.expressionId`），
   * 调用方不能给上下文单独指定一个，否则错误会指向另一条表达式。
   * 它的源头在 compile：opts.expressionId 由平台提供，缺省时引擎 idFactory 生成并写进产物（§14 持久化）。
   * 消费者：ExpressionError.expressionId（§13.1 尾注要求运行时错误必带）、
   * AsyncRuntime 的"当前有效执行"归属键对 (tenantId, expressionId)（§10.2 规则 9 的取代判定）、
   * 执行审计行。
   */
  readonly expressionId: string;
  /**
   * 上下文数据的唯一入口（§5.4 路径级 Provider），由 createContext 写入：Provider 形态原样接纳，
   * ScopeSnapshot 形态先过 maxSnapshotBytes 再适配成快照 Provider——§5.4 规则 1 只接受这两种形态，
   * 其余（宿主 Store、带方法的对象、Proxy 未剥离）一律 CONTEXT_INVALID 拒收。
   * 消费者：readPath 的 read 与 version（计费→授权→记录三步的执行点）、解释器的根名解析、
   * §5.4.1 的未知名判定与附录 D.6 的 contextFingerprint（读 namespaces() 与 schema()）。
   * 不变量：一次执行期间 `namespaces()` 与 `schema()` 必须稳定（D.6 稳定性条），执行中增删命名空间
   * 要重建引擎；namespaces() 与 Registry 名集必须互斥，交集非空报 REGISTRY_INVALID，
   * 命中保留命名空间清单报 SEM_RESERVED_NAME（§5.4 规则 7，均在装配期即拒）。
   */
  scope: ScopeProvider;
  /**
   * 函数注册表的不可变快照（§6.4），由 createContext 从 EngineOptions.registry 投影，
   * 同一引擎创建的所有上下文指向同一实例，执行期不随注册变化（Builder 与 Snapshot 分离的意义所在）。
   * 消费者：evalCall 的按名解析与 §7.3 校验链项 1~4（存在性、版本、参数、能力）、
   * §6.5 的高阶参数校验、createContext 里的命名空间/函数名互斥判定、§4.5.1 的
   * registryFingerprint 绑定复校（与产物不符报 VERSION_MISMATCH，不静默降级）。
   * 本字段只是引用，不携带授权：能不能调某函数由 capability 与 Profile 的 allowedProfiles 决定。
   */
  registry: FunctionRegistrySnapshot;
  /**
   * 静态策略的不可变快照（§7.5 的差集形态，F-59），由 createContext 从装配期冻结的 policy 投影，
   * **不在入参里**：注入策略等于让调用方自述策略层，§7.5.1 判定链第 2 层就此 fail-open。
   * Worker / 服务端侧它源自 §7.6.1 的 init.policy，两侧都以本地重算的 fingerprint 自证。
   * 消费者：capability 视图构造的策略侧、effectiveLimits 合成 timeoutMs 时读 maxExecutionTime、
   * §4.5.1 的 policyFingerprint 复校。
   * 缺省哨兵已在类型层消除：allowedProperties 在快照里由可选变必填，缺省必须显式写成空集，
   * 留 undefined 会让"未提供算全拒还是算不限制"的分叉回到判定链第 3 层。
   */
  security: SecurityPolicySnapshot;
  /**
   * 策略与授权交集之后的不可变能力视图（§7.5.1 判定链的输出形态），由 createContext 内
   * createCapabilityView(policy, grant, clock) 构造——grant 只在这一步进入运行期，
   * 不进 policyFingerprint（ADR-0002 第 2 条），也没有任何注入通道。
   * 消费者：readPath 的 canReadNamespace 与 canReadProperty（属性判定对象是折叠后的完整实际路径，
   * F-60 容器语义）、evalCall 的 canCallFunction 与 hasCapability（requiredCapabilities 逐项包含）、
   * 控制点里的到期探测（isExpired 是实现多给的一枚、不在 §7.5 契约面上，故按能力探测式可选调用）。
   * fail-closed 是默认方向：任何一层缺省都不得解释为"允许"；视图判定为空即 ACCESS_DENIED，
   * 授权在执行中到期按 CANCELLED 处理并拒绝提交结果。
   */
  capability: CapabilityView;
  /**
   * 运行期依赖追踪器（§8.1），由 createContext 写入：入参带 tracker 时复用，缺省时新建一本。
   * 注意入参通道本身是实现扩展——§5.3 冻结的 createContext 入参六项里没有 tracker，
   * 加它只为测试与平台侧预置，按实际行为登记。
   * 消费者：readPath 每次成功或 missing 读取后的 recordRead(ns, path, version, dynamic)
   * （依赖记录属第一阶段 P0 必经控制点，依赖图与增量调度不在本阶段，ADR-0001 §1）；
   * dynamic 标记的来源是"路径是否含计算键段"（ADR-0002 第 4 条）。
   * 不变量：一次执行一本，跨执行复用会把别的执行的依赖并入，使 §8.2 反向索引超报；
   * Core 只记录读取事实，永不产出 DEPENDENCY_CYCLE（该码由平台侧构造）。
   */
  tracker: DependencyTracker;
  /**
   * 单执行内的读取缓存与规模账本（§5.4 规则 2、5），由 createContext 内新建，生命周期严格等于
   * 一次 executionId，无注入通道、无缺省哨兵。
   * 消费者：readPath 的三件套——get 决定"值只读一次"、versionOf 决定"版本每次访问都复核"、
   * set 在 fetch 与校验之后写入；materializedBytes() 供 §5.4 规则 3 的物化账本对账。
   * 两条必须同时成立的性质：只 memo 值不复核版本会让 CONTEXT_UNSTABLE 永远不可达，
   * 只复核不 memo 又退化为逐次深读。memo 命中不重复计费（consumeRead 不再调用），
   * 但版本仍每次与 Provider.version 比对，漂移即 CONTEXT_UNSTABLE 并中止本次执行。
   */
  memo: ReadMemo;
  /**
   * 取消信号，可选，由 createContext 入参原样投影（仅当传入非 undefined 时才写键，
   * 缺省形态是"键不存在"而非"值为 undefined"）。
   * 消费者：createBudget 的 throwIfAborted 按位点轮询（aborted 为真即抛 CANCELLED，
   * 附录 E：phase execute、retryable=true、span 归属 whole）、§6.2 FunctionContext.signal
   * （缺省时替换为永不取消的信号，宿主函数无需判空）、异步任务的 runSignal。
   * 语义是**协作式取消**：账本不注册监听器（因此无需解绑、不随执行数泄漏），也断不掉
   * 正在跑的同步死循环——硬中断靠可终止 Worker，属第二阶段（ADR-0001 §3）。
   */
  signal?: AbortSignal;
  /**
   * 本次执行的 Profile，六个字面量之一，由 createContext 入参写入并受两条一致性校验：
   * 必须等于产物的 profile，否则 PROFILE_MISMATCH（phase artifact）；必须等于 grant.profile，
   * 否则 CONTEXT_INVALID（details.field='grant.profile'）。
   * 消费者：effectiveLimits 选基线行（同一字段跨 Profile 差一个数量级，附录 D.1）、
   * §3.4 的语法能力准入（不在 Profile 内的构造报 PROFILE_NOT_ALLOWED）、
   * §10.1 的异步隔离（`async: true` 的函数只允许 async-read，违反报 ASYNC_NOT_ALLOWED）、
   * 产物绑定的 profile 复校。
   * Profile 只约束语法构造与函数两类东西，不约束命名空间与属性（§7.5.1 的 F-73 收敛）。
   */
  profile: ExpressionProfile;
  /**
   * 本次执行的**生效**上限（不是配置值），由 createContext 调 effectiveLimits 合成：
   * Profile 基线行、EngineOptions.limits 已声明项、SecurityPolicy.maxExecutionTime（只作用于
   * timeoutMs）、limitsOverride 已声明项，逐字段取最小值（附录 D.1"有效上限 = 各维度最小值"）。
   * 消费者：createBudget 的判定阈值、values.ts 与 scope/provider.ts 的规模尺、
   * TraceRecorder 的事件配额、asyncRuntime.registerExecution 的执行级异步额度。
   * 两条不变量：它是声明载体，账本才是账（F-63 要求分字段承载），运行中改写它不会让已构造的
   * 账本重取阈值；任一字段缺失会让比较式退化为与 undefined 比较即恒 false，该维度静默变成
   * "不限制"，违反 §7.4 的 fail-closed 缺省策略，所以产出必须是全 21 项齐备的新对象。
   */
  limits: ExecutionLimits;
  /**
   * 按上面 limits 实例化的预算账本，**唯一构造点在 createContext 内部**（createBudget），
   * 刻意不在入参里：可注入即允许换一个"永不抛错"的账本，附录 D 的全部限额与 §5.1 控制点同时沦为摆设。
   * 消费者：解释器的每个控制点（consumeStep / throwIfAborted / checkDepth）、evalCall 的
   * consumeFunction、lambda 调用器的 consumeCallback、readPath 的 consumeRead、
   * §6.2 FunctionContext.budget（同一实例的投影，不是新建），结算时 snapshot() 供 Trace 与 §13.3。
   * 三条不可让：生命周期等于 executionId（禁止子预算重置）、所有消耗复用同一实例、
   * 实例不跨边界（Worker 侧自造账本，只回传 ExecutionStats）。
   */
  readonly budget: BudgetConsumer;
  /**
   * 受控异步调度的唯一入口（F-64），**引擎级单例的投影**：同一引擎 createContext 出的任意两个
   * 上下文在本字段上 Object.is 恒真。既不在 EngineOptions 也不在 createContext 入参里——
   * 可注入即允许换一个 canCommit 恒真的运行时，§10.2 规则 4 的提交闸门沦为装饰。
   * 消费者：evaluateAsync 前的 begin 与结算时的 end（同 (tenantId, expressionId) 的后到执行取代前到者）、
   * evalCall 异步分支的 schedule（发起异步工作的唯一通道，先发请求再交 Promise 会让并发额度与
   * 去重键同时失效）、dispose 时在飞与排队任务的 abort 结算。
   * 为什么不是每执行一本：maxAsyncConcurrency 约束的是本进程真正在飞的请求数，按执行拆账等于
   * 每次执行自带满额；为什么仍挂在 ctx 上：解释器只拿得到 ctx，没有槽位就会退回模块级单例，
   * 同进程多引擎串台，§7.7 与规则 3 同时失守。本字段刻意不进 FunctionContext。
   */
  readonly asyncRuntime: AsyncRuntime;
  /**
   * 本次执行的轨迹（§13.1），**由引擎在求值结算时写入**：evaluateSync / evaluateAsync 在解释器跑完后
   * 执行 `ctx.trace = recorder.finish(ctx.budget.snapshot())`。createContext 不产出该键，
   * 所以缺省（undefined）的含义是"尚未结算"，与"结算了但没有事件"（空数组配 truncated=false）
   * 是两种不同状态。
   * 消费者：宿主排障面板与 §13.4 的调试快照治理；轨迹配额来自 limits.maxTraceEvents，
   * 配额耗尽只置 truncated 不报错。
   * 契约上 Core 之外不可构造本类型：手拼一份轨迹会伪装成"控制点确实经过"的证据，
   * 而事件序列的可信度正是 §13.1 与附录 G.3 比对的前提。对应的 TraceRecorder 由引擎侧 WeakMap 持有，
   * 不占本字段。
   */
  trace?: ExecutionTrace;
}