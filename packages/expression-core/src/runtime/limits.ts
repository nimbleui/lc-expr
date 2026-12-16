/**
 * 执行预算基线（附录 D.1，冻结表）与生效上限合成。
 * 平台配置只能整体收紧、不能放宽（D.1 表头）：EngineOptions.limits 任一字段超过
 * 「全部 Profile 基线的最小值」即构造期抛 EngineConfigError(limits-relaxed)，不静默 clamp；
 * 运行期 limitsOverride 比上游更宽时按最小值静默生效（§7.5.1，不抛错）。
 */
import type { ExpressionProfile } from '../types';
import { ALL_PROFILES } from '../types';

/**
 * 单次执行的资源上限载体（§5.2 冻结形状，与附录 D.1 主表的 21 行一一对应，逐字同名）。
 *
 * 语义是"生效上限"而非"配置值"：由 effectiveLimits 把 Profile 基线、引擎声明、策略超时、
 * 运行期收紧合成后产出，交给 BudgetConsumer 只读消费（§5.2 预算原则，载体是 ExecutionContext.limits）。
 * 单位混合，比较与记账时不可互换：时间类为毫秒；maxMaterializedBytes / maxSnapshotBytes 为 UTF-8 字节；
 * maxSourceLength / maxTokenCount / maxStringLength 及各类"个数"为 UTF-16 code unit 或元素计数（附录 D.1 单位条）。
 * 引擎级三项（maxCacheEntries / maxWorkerChunkBytes / maxWorkerMessageBytes）刻意不在本类型里——
 * 它们与 Profile 无关、且不允许随 eval.limits 传输（F-65，见 ENGINE_BASELINE）。
 */
export interface ExecutionLimits {
  /**
   * 源码长度上限，单位是 UTF-16 code unit（附录 D.1 单位条把长度类统一记为 code unit，不是字节）。
   * 基线来自 D.1 表 maxSourceLength 行：pure-sync / condition / validator 为 2000，
   * template / transform / async-read 为 4000。
   * 消费点有两处且码不同：compileInternal 在词法扫描之前判它，越界只回一条 SEM_SOURCE_TOO_LARGE
   * （phase semantic、span 归属 whole，附录 E 该行）便短路返回，不进 lex 故不消耗 Token 预算；
   * loadArtifact 复校同一字段时报 ARTIFACT_INVALID（details.field='source'，span 归属 none）——
   * 加载侧不信任存量产物，即使当年 compile 放行。装配判据：strictestBaseline 给出六列最小值 2000，
   * EngineOptions.limits 写得更宽即构造期 EngineConfigError(limits-relaxed)（ADR-0002 第 7 条）。
   */
  maxSourceLength: number;
  /**
   * 单次词法扫描的 Token 枚数上限，单位是"枚"（元素计数，附录 D.1 长度类口径）。
   * 基线来自 D.1 表 maxTokenCount 行：2000/4000 档 Profile 对应 1024/2048 两值（pure-sync、
   * condition、validator 为 1024，template、transform、async-read 为 2048）。
   * 消费点：lexer 主循环末尾判 tokens.length 越界报 LEX_TOKEN_LIMIT（phase lex、span 归属 token，
   * 附录 E），Parser 重入词法扫模板槽时另以累计口径复核（parser.ts 的 lexedTokens 累加器，
   * 分母含外层 Token），故模板槽内的子扫描也受本字段约束。
   * §4.2.6 把这条尺钉在词法层，理由是不等解释器就能挡住解析期 DoS；越界是拒绝而非截断，
   * 绝不返回"扫到一半"的 Token 流。
   */
  maxTokenCount: number;
  /**
   * AST 节点数上限，单位是"节点"，计数口径唯一取 §4.4.3 的 countNodes（childrenOf 先序遍历的
   * 节点总数，与 preorder(root).length 恒等）。
   * 基线来自 D.1 表 maxAstNodes 行：pure-sync / condition / validator 为 512，其余三档为 1024。
   * 消费点：compileInternal 在 analyze 之前判一次、loadArtifact 的 §4.4.2 第 ④ 项再判一次，
   * 两处都报 ARTIFACT_INVALID（phase artifact、details.field='ast'、span 归属 none）。
   * 现状与文档有差：§4.2.6 的 lex/parse 枚举未给这条尺留落点，附录 E 也没有专用超限码，
   * 于是它复用产物面拒绝码；公共 parse() 入口不经过本闸门（engine.ts 已按实际行为登记）。
   */
  maxAstNodes: number;
  /**
   * 深度上限，单位是"层"。D.1 表 maxDepth 行只给一组数（pure-sync / condition / validator 为 48，
   * template / transform / async-read 为 64），但实现把它同时当作四种尺来读：解析递归深度
   * （parser.ts 越界报 PARSE_DEPTH_LIMIT）、模板 `${` 嵌套层数（lexer.ts scanSlot，越界报
   * PARSE_DEPTH_LIMIT）、AST 树高（compileInternal 与 loadArtifact 报 ARTIFACT_INVALID）、
   * 运行期求值栈深度（BudgetConsumer.checkDepth 报 EXECUTION_LIMIT）。
   * 另两处在值规范化侧用它：scope/provider.ts 的上下文数据递归、runtime/values.ts 的
   * validateValue 越界回 depth-exceeded，由调用方折成 INVALID_EXPRESSION_VALUE。
   * 一个字段服务多个判定面属现状，文档未把它们拆成不同字段，故收紧一处会连带收紧其余几处。
   */
  maxDepth: number;
  /**
   * 执行步数上限，单位是"步"，一步对应解释器一次节点进入（§5.1 控制点 1）。
   * 基线来自 D.1 表 maxSteps 行：pure-sync / condition / validator 为 5000，template 为 10000，
   * transform / async-read 为 20000。
   * 消费点唯一：BudgetConsumer.consumeStep 累加后严格大于即抛 EXECUTION_LIMIT
   * （phase execute、span 归属 node，附录 E，retryable=true）。
   * 判定尺是"实际进入的节点数"，与 D.2 的 steps = Σ 节点数在静态成员链上不等价，
   * 详见 budget.ts 中 ExecutionStats.steps 的三口径说明。
   * 装配侧：strictestBaseline 取到 5000，EngineOptions.limits 写 10000 即构造期被拒（ADR-0002 第 7 条）。
   */
  maxSteps: number;
  /**
   * 函数调用次数上限，单位是"次"。基线来自 D.1 表 maxFunctionCalls 行：
   * pure-sync / condition / validator 为 64，template 为 128，transform / async-read 为 256。
   * 消费点是 BudgetConsumer.consumeFunction（§7.3 校验链项 5 的执行点），越界报 EXECUTION_LIMIT，
   * details.limit 指明是次数还是成本那条额度先耗尽。
   * 高阶函数自身只记一次，其回调另走 maxCallbackInvocations，两者共用同一账本——这正是
   * §5.2 预算原则要求的"map 一次调用即绕过 maxFunctionCalls"封堵点。
   * 异步函数在入队之前扣减（§10.2 规则 8 第 ② 步），去重命中的每个调用方各扣一次（规则 3）。
   */
  maxFunctionCalls: number;
  /**
   * 函数累计成本上限，单位是 cost units（§6.2 元数据 cost 字段的无量纲记账单位，非毫秒非字节）。
   * 基线来自 D.1 表 maxFunctionCost 行：256 / 256 / 512 / 1024 / 256 / 1024。
   * 消费点与 maxFunctionCalls 同在 consumeFunction，先判次数再判成本，越界报 EXECUTION_LIMIT。
   * 现状：运行期只累加 Registry 快照里声明的 def.cost，附录 D.2 公式中"Σ 回调次数 × lambda 体成本"
   * 那一项尚未计入本账（回调侧只走 maxCallbackInvocations），编译期 analyze 的预估则按该公式算，
   * 于是预估与实测在含高阶调用的表达式上不同源，按实际行为登记，未假称符合 D.2。
   */
  maxFunctionCost: number;
  /**
   * lambda 回调次数上限，单位是"次"，约束一次执行内所有高阶遍历的回调总量。
   * 基线来自 D.1 表 maxCallbackInvocations 行，是六列中最不平坦的一行：pure-sync 5000、
   * condition / validator 1000、template / async-read 2000、transform 20000，
   * 故装配期 strictestBaseline 得到 1000（EngineOptions.limits 写更宽即被拒）。
   * 消费点有两层：解释器在每次实调回调前判单次上界 min(LambdaSpec.maxInvocations, 本字段)
   * 并调 consumeCallback 记总账，越界一律 LAMBDA_INVOCATION_LIMIT（phase function、retryable=true，
   * 附录 E 刻意不复用 EXECUTION_LIMIT，便于宿主把"数据量偏大"与"表达式超预算"分流）。
   * 与 D.1 末条联动：有效可遍历元素数 = min(maxArrayLength, 本字段, maxSteps / lambda 体节点数)，
   * transform 的 50000 元素在 20000 回调下必然提前拒绝。
   */
  maxCallbackInvocations: number;
  /**
   * 单次执行的 Provider 读取次数上限，单位是"次"，一次对应一条完整最深路径 read
   * （判定单元由 §5.4 规则 4 的折叠规则定义，不是成员访问的语法次数）。
   * 基线来自 D.1 表 maxContextReads 行：pure-sync / condition / validator 为 256，template 为 512，
   * transform / async-read 为 2048。
   * 消费点是 BudgetConsumer.consumeRead，越界报 EXECUTION_LIMIT（details.limit='maxContextReads'）。
   * 时序按 ADR-0002 第 9 条：Capability 判定先于 fetch，故 denied 读取不计；memo 命中不重复计费；
   * missing 也计一次（字节按 0）。附录 D.2 末段还要求 details 另给"读取次数最多的命名空间"，
   * 账本没有命名空间维度，该定位信息目前只能靠 §13.1 的 read 事件反查，属已登记缺口。
   */
  maxContextReads: number;
  /**
   * 单次执行物化的上下文数据总量上限，单位是 byte，且按**规范化序列化后的 UTF-8 字节数**计
   * （附录 D.5 明令禁止以 JSON.stringify 的长度或宿主对象内存占用近似代替）。
   * 基线来自 D.1 表 maxMaterializedBytes 行：256 KB / 256 KB / 512 KB / 4 MB / 256 KB / 1 MB
   * （KB、MB 按 1024 进位）。
   * 消费点是 BudgetConsumer.consumeRead 的第二条腿，越界报 CONTEXT_TOO_LARGE 而非 EXECUTION_LIMIT
   * （retryable=true，附录 E：裁小单值后可重试），判定顺序在读取次数之后。
   * 与引擎级 maxWorkerChunkBytes 的关系是推导关系（D.1 第二张表末段）：各分片之和必然不超过
   * 本字段的最宽档 4 MB，调小任一侧都要重做那条核对，否则同一表达式在主线程成功、在 Worker 超限。
   */
  maxMaterializedBytes: number;
  /**
   * 一次性上下文快照的允许体积上限，单位是 byte（UTF-8，计量口径同 maxMaterializedBytes，附录 D.5）。
   * 基线来自 D.1 表 maxSnapshotBytes 行：64 KB / 64 KB / 128 KB / 512 KB / 64 KB / 128 KB。
   * 消费点不在解释器循环里，而在 createContext 的装配期：入参 scope 走 ScopeSnapshot 形态时先算
   * snapshotBytes，越界直接返回 CONTEXT_TOO_LARGE（details 给 bytes 与 limit，不进入求值），
   * 依据是 §5.4 规则 3"装配阶段报错而不是执行中途 OOM"与 §7.2.1 对小上下文快照的准入条件。
   * 快照形态整体受本字段约束、逐次读取受 maxMaterializedBytes 约束，两者互不替代：
   * 一个挡装配规模，一个挡累计物化量。
   */
  maxSnapshotBytes: number;
  /**
   * 数组长度上限，单位是"元素个数"。基线来自 D.1 表 maxArrayLength 行：
   * pure-sync / template / async-read 为 10000，condition / validator 为 2000，transform 为 50000。
   * 消费点是 BudgetConsumer.checkCollection（数组字面量求值前与函数返回集合处，另见
   * expression-functions 的拼接类产出），越界报 EXECUTION_LIMIT（details.limit='maxArrayLength'）。
   * 值规范化侧 validateValue 与 snapshotProvider 用同一字段判 array-too-long，
   * 但那两处的越界后果折成 INVALID_EXPRESSION_VALUE，因为它违反的是 §9.1 值模型而非执行额度。
   * 关键不变量（D.1 末条）：长度合法不等于可全量遍历，真正能走完的元素数由本字段、
   * maxCallbackInvocations 与 maxSteps 三者取最小决定。
   */
  maxArrayLength: number;
  /**
   * 对象自有可枚举属性数上限，单位是"属性个数"。基线来自 D.1 表 maxObjectProperties 行：
   * pure-sync / template / async-read 为 256，condition / validator 为 64，transform 为 512。
   * 三条消费通道，越界后果各不相同：SafeValueFactory.finish 在对象字面量收尾时判它并报
   * EXECUTION_LIMIT（details.limit='maxObjectProperties'）；validateValue 在上下文数据与函数返回值
   * 子树上判它回 too-many-properties，由调用点折成 INVALID_EXPRESSION_VALUE；
   * snapshotProvider 在装配期判它，越界同样抛 INVALID_EXPRESSION_VALUE。
   * 刻意不经 BudgetConsumer.checkCollection——附录 D.1 把数组与对象列为两个独立控制项，
   * 混用会让 details.limit 失去指认能力。
   */
  maxObjectProperties: number;
  /**
   * 字符串长度上限，单位是 UTF-16 code unit（不是字节，故与 maxMaterializedBytes 不可互换）。
   * 基线来自 D.1 表 maxStringLength 行：pure-sync 为 100000，condition / validator 为 10000，
   * template / transform / async-read 为 200000。
   * 消费点是 BudgetConsumer.checkString（§5.1 控制点 6 的产出侧、模板拼接结果、
   * 以及函数侧的相加与切片产出），越界报 EXECUTION_LIMIT（details.limit='maxStringLength'）。
   * §4.2.6 另把"单 Token 长度"归到本字段而不另设项；现状偏差是模板字面量原文并未按它判定
   * （一条超长模板可整体成 Token 通过词法层，见 lexer.ts 模板分支的登记），按实际行为记录。
   */
  maxStringLength: number;
  /**
   * 模板字面量插值槽数上限，单位是"槽"（`${` 出现次数，§4.2.4 的模板形态）。
   * 基线来自 D.1 表 maxTemplateSlots 行：pure-sync 为 16，condition / validator 为 8，
   * template 为 64，transform / async-read 为 32。
   * 消费点只在词法层：lexer 的模板分支逐槽累加，越界报 LEX_TOKEN_LIMIT
   * （phase lex、span 归属该模板 Token，附录 E 未给槽数单独设码，复用 Token 规模超限那一条）。
   * 解释器刻意不复核——§4.2.6 把这条尺划在 lex/parse 层生效，运行期重复判定只会让同一越界
   * 出现两个阶段码。不变量：槽内的子扫描另有 Token 与深度闸门（maxTokenCount、maxDepth），
   * 故本字段只约束"几段"，不约束"每段多大"。
   */
  maxTemplateSlots: number;
  /**
   * 模式串长度上限，单位是 UTF-16 code unit（checkPattern 按 pattern.length 计，不做 NFKC 规范化）。
   * 基线来自 D.1 表 maxPatternLength 行：六列同值 256，因此 strictestBaseline 也是 256，
   * 装配期没有"按 Profile 放宽"的余地。
   * 消费点唯一：BudgetConsumer.checkPattern 的第一段（§7.3 校验链项 9、§7.3.1 的三码分工），
   * 越界报 PATTERN_TOO_COMPLEX（phase security、retryable=true）。
   * 顺序是契约的一部分：规模判定必须先于产生式判定，否则"又长又含非法构造"的输入会拿到
   * 可重试的码而重试后仍失败（F-75）。
   */
  maxPatternLength: number;
  /**
   * glob 模式串的段数上限，单位是"段"。文档未冻结"段"的定义（§7.3.1 的 glob 与 §7.5 的
   * pathPattern 是两套约定），ADR-0002 第 6 条裁定按 `.` 分隔计数，于是末尾带点的串会多出一段空段。
   * 基线来自 D.1 表 maxGlobSegments 行：六列同值 16。
   * 消费点是 checkPattern 的第二段，紧随长度判定之后，越界同样报 PATTERN_TOO_COMPLEX
   * （details 区分命中长度还是段数）。
   * 本字段与 maxObjectProperties、Provider 路径段数毫无关系，只在参数声明
   * patternPolicy='glob' 时被读；literal 策略不得调用 checkPattern。
   */
  maxGlobSegments: number;
  /**
   * 单次执行保留的 Trace 事件条数上限，单位是"条"（§13.1 的事件流长度，非字节）。
   * 基线来自 D.1 表 maxTraceEvents 行：pure-sync / template 为 256，condition / validator 为 128，
   * transform / async-read 为 512。
   * 消费点是 createTraceRecorder 的配额闸门（evaluateSync/evaluateAsync 结算时同样读它）：
   * 用满之后新事件被丢弃并置 truncated=true 且该位不回退。
   * 越界**不产出任何错误码**——这是刻意设计：轨迹是观测面而非执行面，配额耗尽不得改变求值结果。
   * 由此产生一条强不变量：事件条数不能反推预算消耗，§13.3 与附录 D.5 的统计一律读
   * ExecutionStats（截断只影响 Trace，不影响 stats）。
   */
  maxTraceEvents: number;
  /**
   * 执行超时，单位是毫秒（挂钟时间，不是 CPU 时间，也不是步数）。
   * 基线来自 D.1 表 timeoutMs 行：pure-sync / condition / validator 为 10，template 为 20，
   * transform 为 50，async-read 为 500；个位数是有意的（一次渲染帧 16 ms 内可能有上百个绑定重算）。
   * 本字段是 effectiveLimits 中唯一带额外合成项的：除基线、引擎声明、运行期 override 之外，
   * 还要与 SecurityPolicy.maxExecutionTime 取小（§7.5.1 判定链的超时行，取最小即静默忽略无效果的层）。
   * 消费点有两处：BudgetConsumer.throwIfAborted 每节点轮询一次，elapsedMs 严格大于本值报 TIMEOUT
   * （phase execute、retryable=true、span 归属 whole）；解释器把同一值作为异步任务的 deadline
   * 交给 AsyncRuntime（§10.2 规则 1 的超时先 abort）。
   * 装配判据：strictestBaseline 得到 10，故 EngineOptions.limits 写 50 会构造期抛
   * EngineConfigError(limits-relaxed)——这正是 ADR-0002 第 7 条记录的"整体收紧 = 全表 min"口径。
   * 本字段只是协作式检查的阈值，断不掉同步死循环，硬超时靠可终止 Worker（第二阶段交付，ADR-0001 §3）。
   */
  timeoutMs: number;
  /**
   * 在飞异步任务并发上限，单位是"个"（真正在跑、尚未结算的任务数）。
   * 基线来自 D.1 表 maxAsyncConcurrency 行：五个同步 Profile 恒为 0，只有 async-read 为 8。
   * 消费点在 AsyncRuntime：schedule 入队时与 pump 唤醒时都判两层（进程级用引擎
   * async-read 行的装配值、执行级用本执行的 limits），取更严者放行；额度不足时排队而非拒绝，
   * 但任务总额越界会直接回 ASYNC_BUDGET_EXCEEDED（phase execute、retryable=true，附录 E）。
   * 装配后果必须看清：strictestBaseline 对本字段恒为 0，故 EngineOptions.limits 只能把它收到 0，
   * 任何正值都判 limits-relaxed（ADR-0002 第 7 条推论——同步五档额度恒 0 使引擎级异步配额等效于开关）。
   * 每执行拆一本会让它退化成"每次执行自带满额并发"，故额度分桶而运行时实例是引擎级单例（§5.2 F-64）。
   */
  maxAsyncConcurrency: number;
  /**
   * 异步任务总额度上限，单位是"个"，口径为在飞加排队之和（与 maxAsyncConcurrency 只计在飞不同）。
   * 基线来自 D.1 表 maxAsyncTasks 行：五个同步 Profile 恒为 0，async-read 为 32。
   * 消费点在 AsyncRuntime.schedule：进程层与执行层任一层达到本值即返回 ASYNC_BUDGET_EXCEEDED；
   * 判定用大于等于而非严格大于，所以第 N 个任务就是越界的第一个，不给"多排一个"的余量。
   * 与超时、取消同属 §7.4 表的"异步任务"行，三者载体不同：并发与任务数在本类型，
   * 超时是 timeoutMs，取消走 ExecutionContext.signal。
   * 进程层用例常以 maxAsyncTasks 收紧到 0 来等效禁用异步（ADR-0002 第 7 条的推论用法）。
   */
  maxAsyncTasks: number;
}

const KB = 1024;
const MB = 1024 * KB;

/** 附录 D.1 六列矩阵逐行转写（字节类按 UTF-8 byte；KB/MB 按 1024 进位）。 */
export const PROFILE_BASELINES: { readonly [P in ExpressionProfile]: ExecutionLimits } = {
  'pure-sync': {
    maxSourceLength: 2000, maxTokenCount: 1024, maxAstNodes: 512, maxDepth: 48,
    maxSteps: 5000, maxFunctionCalls: 64, maxFunctionCost: 256, maxCallbackInvocations: 5000,
    maxContextReads: 256, maxMaterializedBytes: 256 * KB, maxSnapshotBytes: 64 * KB,
    maxArrayLength: 10000, maxObjectProperties: 256, maxStringLength: 100000,
    maxTemplateSlots: 16, maxPatternLength: 256, maxGlobSegments: 16,
    maxTraceEvents: 256, timeoutMs: 10, maxAsyncConcurrency: 0, maxAsyncTasks: 0,
  },
  'condition': {
    maxSourceLength: 2000, maxTokenCount: 1024, maxAstNodes: 512, maxDepth: 48,
    maxSteps: 5000, maxFunctionCalls: 64, maxFunctionCost: 256, maxCallbackInvocations: 1000,
    maxContextReads: 256, maxMaterializedBytes: 256 * KB, maxSnapshotBytes: 64 * KB,
    maxArrayLength: 2000, maxObjectProperties: 64, maxStringLength: 10000,
    maxTemplateSlots: 8, maxPatternLength: 256, maxGlobSegments: 16,
    maxTraceEvents: 128, timeoutMs: 10, maxAsyncConcurrency: 0, maxAsyncTasks: 0,
  },
  'template': {
    maxSourceLength: 4000, maxTokenCount: 2048, maxAstNodes: 1024, maxDepth: 64,
    maxSteps: 10000, maxFunctionCalls: 128, maxFunctionCost: 512, maxCallbackInvocations: 2000,
    maxContextReads: 512, maxMaterializedBytes: 512 * KB, maxSnapshotBytes: 128 * KB,
    maxArrayLength: 10000, maxObjectProperties: 256, maxStringLength: 200000,
    maxTemplateSlots: 64, maxPatternLength: 256, maxGlobSegments: 16,
    maxTraceEvents: 256, timeoutMs: 20, maxAsyncConcurrency: 0, maxAsyncTasks: 0,
  },
  'transform': {
    maxSourceLength: 4000, maxTokenCount: 2048, maxAstNodes: 1024, maxDepth: 64,
    maxSteps: 20000, maxFunctionCalls: 256, maxFunctionCost: 1024, maxCallbackInvocations: 20000,
    maxContextReads: 2048, maxMaterializedBytes: 4 * MB, maxSnapshotBytes: 512 * KB,
    maxArrayLength: 50000, maxObjectProperties: 512, maxStringLength: 200000,
    maxTemplateSlots: 32, maxPatternLength: 256, maxGlobSegments: 16,
    maxTraceEvents: 512, timeoutMs: 50, maxAsyncConcurrency: 0, maxAsyncTasks: 0,
  },
  'validator': {
    maxSourceLength: 2000, maxTokenCount: 1024, maxAstNodes: 512, maxDepth: 48,
    maxSteps: 5000, maxFunctionCalls: 64, maxFunctionCost: 256, maxCallbackInvocations: 1000,
    maxContextReads: 256, maxMaterializedBytes: 256 * KB, maxSnapshotBytes: 64 * KB,
    maxArrayLength: 2000, maxObjectProperties: 64, maxStringLength: 10000,
    maxTemplateSlots: 8, maxPatternLength: 256, maxGlobSegments: 16,
    maxTraceEvents: 128, timeoutMs: 10, maxAsyncConcurrency: 0, maxAsyncTasks: 0,
  },
  'async-read': {
    maxSourceLength: 4000, maxTokenCount: 2048, maxAstNodes: 1024, maxDepth: 64,
    maxSteps: 20000, maxFunctionCalls: 256, maxFunctionCost: 1024, maxCallbackInvocations: 2000,
    maxContextReads: 2048, maxMaterializedBytes: 1 * MB, maxSnapshotBytes: 128 * KB,
    maxArrayLength: 10000, maxObjectProperties: 256, maxStringLength: 200000,
    maxTemplateSlots: 32, maxPatternLength: 256, maxGlobSegments: 16,
    maxTraceEvents: 512, timeoutMs: 500, maxAsyncConcurrency: 8, maxAsyncTasks: 32,
  },
};

/** 引擎级基线（D.1 第二张表；载体是 EngineOptions，不是 ExecutionLimits，F-65）。 */
export const ENGINE_BASELINE = {
  maxCacheEntries: 10000,
  maxWorkerChunkBytes: 4 * MB,
  maxWorkerMessageBytes: 8 * MB,
} as const;

/**
 * 参与合成的字段全集，取 pure-sync 行的键集合做枚举（六列矩阵同形，任一行都能得到同一集合）。
 * 装配期校验与 effectiveLimits 的逐字段最小值循环都以它为唯一词表，
 * 因此新增上限字段只需改 PROFILE_BASELINES 与本类型，判定链自动覆盖；
 * 若某字段只存在于部分 Profile 行，Object.keys 的并集口径会漏它，故这里只认一行。
 */
export const LIMIT_FIELDS = Object.keys(PROFILE_BASELINES['pure-sync']) as (keyof ExecutionLimits)[];

/**
 * 「整体收紧」的装配期判据：返回某一上限字段在全部 Profile 基线里的最小值，即允许配置的最宽取值。
 *
 * 依据附录 D.1 表头"平台配置只能整体收紧，不能放宽"与 §16.1 示例口径（ADR-0002 第 7 条落定）。
 * 为什么对整张表取最小、而不是对"当前 Profile 的基线"取：EngineOptions.limits 是引擎级配置、
 * 跨 Profile 复用（同一引擎要服务六个 Profile），按单 Profile 判会让 pure-sync 悄悄拿到 transform 的额度。
 * 调用点是 §5.3 引擎工厂：任一字段超过本返回值即构造期抛 EngineConfigError(limits-relaxed)，
 * 不静默 clamp——静默收紧会让配置方看不到自己的声明被拒。
 * 推论（ADR-0002 第 7 条）：五个同步 Profile 的异步额度恒为 0，故引擎级异步配额只能收紧到 0。
 * 本函数是纯读表，不产出诊断码、不改任何状态。
 *
 * @param field 待求最严基线的字段名，取值域是 LIMIT_FIELDS（即 ExecutionLimits 的键），
 *              来自 EngineOptions.limits 中被显式声明的那一项；传入表外键会让循环取不到数值、
 *              返回 Infinity，等效于该维度不设限，故调用方只能在既有词表内取值
 * @returns 六个 Profile 基线中的最小值（number）；当且仅当 ALL_PROFILES 为空时返回 Infinity，
 *          正常运行下不会发生
 */
export function strictestBaseline(field: keyof ExecutionLimits): number {
  let min = Infinity;
  for (const p of ALL_PROFILES) {
    const v = PROFILE_BASELINES[p][field];
    if (v < min) min = v;
  }
  return min;
}

/**
 * 生效上限 = 各维度最小值（附录 D.1）：Profile 基线、引擎声明、策略超时、运行期收紧四者取交。
 *
 * 逐字段取 Math.min，候选集合是：本 Profile 基线行、EngineOptions.limits 中的同名项（未声明不参与）、
 * eval.limitsOverride 中的同名项（未声明不参与），另外只对 timeoutMs 追加
 * SecurityPolicy.maxExecutionTime（§10.2 规则 1 的取最小；第三项"流程级外层预算"在平台侧、不进 Core，§11.2）。
 * 于是产出恒不大于基线：运行期 override 写得比上游更宽时按最小值静默生效（§7.5.1、D.1 末条），
 * 与装配期"超过 strictestBaseline 即抛 EngineConfigError(limits-relaxed)"是两种刻意不同的后果——
 * 配置错误要在构造期响亮失败，单次执行的收紧不该打断业务。
 * 本函数不改 PROFILE_BASELINES（返回展开后的新对象），也不产出诊断码；
 * 工厂已在装配期用 strictestBaseline 挡过越界，这里的最小值合成同时是未经工厂直调时的兜底。
 * 调用点有两处：§5.3 引擎工厂以 'async-read' 行产出进程层异步配额（§10.2 规则 2 双层取更严者），
 * 以及 createContext 以本次执行的 Profile 加 override 产出 ctx.limits。
 *
 * @param profile 本次执行（或本层配额）所属 Profile，取值域是 ExpressionProfile 的六个字面量之一；
 *                传入表外值取不到基线行，会在读字段时抛 TypeError（装配期缺陷，不走 Result 通道）
 * @param engineLimits EngineOptions.limits，可为 undefined（缺省即完全按附录 D.1 基线，
 *                     对应 §7.4 的 fail-closed 缺省策略）；只取已声明字段参与取小
 * @param policyMaxExecutionTime SecurityPolicy.maxExecutionTime（毫秒，§7.5 必填），只作用于 timeoutMs；
 *                               传 NaN 会让该字段合成出 NaN，使 throwIfAborted 的比较恒为 false 而形同无超时
 * @param override 运行期 eval.limitsOverride（Partial，可为 undefined），只能收紧：
 *                  比上游宽的字段被最小值吞掉且不报错（§7.5.1 判定链的"取更严者生效"）
 * @returns 新建的 ExecutionLimits 对象，21 个字段都是本次真正生效的上限；
 *          调用方应视其只读，改它不会影响基线表，也不会影响后续执行的上限
 */
export function effectiveLimits(
  profile: ExpressionProfile,
  engineLimits: Partial<ExecutionLimits> | undefined,
  policyMaxExecutionTime: number,
  override?: Partial<ExecutionLimits>,
): ExecutionLimits {
  const base = PROFILE_BASELINES[profile];
  const out = { ...base };
  for (const f of LIMIT_FIELDS) {
    const candidates = [base[f]];
    if (engineLimits?.[f] !== undefined) candidates.push(engineLimits[f]!);
    if (override?.[f] !== undefined) candidates.push(override[f]!);
    if (f === 'timeoutMs') candidates.push(policyMaxExecutionTime);
    out[f] = Math.min(...candidates);
  }
  return out;
}