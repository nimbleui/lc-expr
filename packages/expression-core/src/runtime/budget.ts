/**
 * 预算账本（§5.2 BudgetConsumer / ExecutionStats）。
 * 一次执行只有一个实例（生命周期 = executionId）；lambda 回调、Provider 读取、
 * 函数调用、异步记账全部复用同一实例，禁止子预算重置（F-63）。
 * 唯一构造点在 engine.createContext 内部，不在入参里。
 * 内部越限以抛出 ExpressionError  plain 对象表达，由解释器边界统一收口为 Result；
 * span 归属由捕获方按附录 E 第 5 列补齐（账本自身不持有 AST）。
 */
import type { ExpressionError } from '../errors/diagnostic';
import { makeError } from '../errors/diagnostic';
import type { ExecutionLimits } from './limits';

/**
 * 一次执行的资源与耗时汇总（§5.2 冻结形状，九项逐字同名，不改名、不取子集、不加项）。
 *
 * 唯一产出点是 BudgetConsumer.snapshot() 的浅拷贝，写入全部发生在账本闭包内部，调用方不得自造：
 * 伪造的 stats 会让 §13.3 的可观测性对账与附录 D.5 的审计统计失去与真实消耗的同源性。
 * 三个消费面共用它：§13.1 的 ExecutionTrace.stats、§7.6.1 的 result.stats（跨边界只回传本类型，
 * 账本实例本身不过界）、§13.3 的执行量指标。
 * 一条强不变量：不得用 Trace 事件条数反推这里的任何计数——事件受 maxTraceEvents 截断，
 * stats 不受（附录 D.5、§13.1 末段）。八个计数都是非负整数，单位随字段而异，见逐条说明。
 */
export interface ExecutionStats {
  /**
   * 已进入的求值节点数，单位是"步"，与 limits.maxSteps 同尺同位，越限判定即读它。
   * 计数时序：解释器每次进入 evalNode 的第一件事是控制点 1（consumeStep），**先累加后比较**，
   * 所以越限那一步也在账内，失败执行的 steps 可以等于甚至超过上限，这是有意的（便于复盘卡在第几步）。
   * 现状必须如实说：本字段是"运行期实际进入的节点数"，与另两把尺不同源，三者互不相等——
   * ① 编译期 analyze 用 §4.4.3 的 countNodes 加"回调数 × 体节点数"预估 steps（附录 D.2 口径）；
   * ② 本字段只数真正走到控制点的节点，静态成员链被 foldStaticChain 折成一次最深读取，
   *    链上中间的 Member 与根 Identifier 不产生控制点，故实测恒不大于预估；
   * ③ Trace 的 eval 事件数只覆盖成功产出的节点（抛出的那次没有事件）。
   * 该分歧的根因是文档 §13.1 示例与规范条互斥（复审登记的 F-82），实现取了示例一侧，
   * 未经收敛前不得在注释或用例里宣称 steps 等于 Σ 节点数。
   */
  steps: number;
  /**
   * 函数调用次数，单位是"次"，与 limits.maxFunctionCalls 同尺，由 consumeFunction 累加。
   * 计数时序：§7.3 校验链项 1~4（存在性、版本、参数、能力）全部通过之后、真正 execute 之前加一，
   * 因此被前置校验拒掉的调用不计数；异步函数同样在**入队前**扣减（§10.2 规则 8 第 ② 步），
   * 去重命中而共享同一 Promise 的每个调用方也各计一次（规则 3）。
   * 高阶函数自身只计这一次，其 lambda 回调不计入本字段（走 callbackInvocations），
   * 这个分工正是"一次 map 绕过 maxFunctionCalls"的封堵点（§5.2 预算原则）。
   */
  functionCalls: number;
  /**
   * 累计函数成本，单位是 cost units（§6.2 元数据 cost 的无量纲单位，非毫秒非字节），
   * 与 limits.maxFunctionCost 同尺，由 consumeFunction 逐次累加 def.cost。
   * 计数时序与 functionCalls 同一次调用内完成：先累加两条额度，再依次判次数与成本，
   * 故"次数未超但成本爆表"时次数也已入账。
   * 现状与文档有差：附录 D.2 的公式是 `definition.cost + Σ 回调次数 × cost(lambda 体)`，
   * 实现只累加前者，lambda 体的成本在运行期不写入本字段（回调侧只走 callbackInvocations），
   * 于是含高阶调用的执行里实测成本低于按公式的静态预估，按实际行为登记，未假称符合 D.2。
   */
  functionCost: number;
  /**
   * lambda 回调实调次数，单位是"次"，与 limits.maxCallbackInvocations 同尺。
   * 计数时序：解释器/内置高阶原语在**每次真正调用回调之前**先判单次上界
   * min(LambdaSpec.maxInvocations, maxCallbackInvocations)，再调 consumeCallback 累加总量，
   * 越限抛 LAMBDA_INVOCATION_LIMIT 时该次已入账。
   * 与 steps 的关系是包含而非相加：一次回调体内每个节点还会各计一步，所以
   * 本字段小、steps 大是正常形态，不得互为校验。
   * 批量预扣（一次传大于 1 的 count）同样是入账值，账本不区分逐个与批量。
   */
  callbackInvocations: number;
  /**
   * Provider 读取次数，单位是"次"，一次 = §5.4 规则 4 折叠后的一条完整最深路径，由 consumeRead 累加。
   * 计数时序按 ADR-0002 第 9 条钉死：Capability 判定先于 fetch（未授权的读取根本不到账本，不计），
   * 放行后调 Provider.read，**取到值并过完 §9.1 消费侧复校才扣减**——字节数只有取回后才可知。
   * 三类不计/少计的情形：memo 命中不重复计费（值只读一次，版本仍每次复核）；
   * denied 不计；missing 计一次但字节加 0。
   * 现状细节：消费侧 validateValue 失败时在扣减之前抛出，故"读到一个非法值"这次尝试不占额度，
   * 与 maxContextReads 的字面语义略有出入，按实际行为记录。
   */
  contextReads: number;
  /**
   * 已物化的上下文数据总量，单位是 byte，且按**规范化序列化后的 UTF-8 字节数**计（附录 D.5 唯一口径，
   * 明确禁止用 JSON.stringify 的长度或宿主内存占用近似）。与 limits.maxMaterializedBytes 同尺，
   * 越界报的是 CONTEXT_TOO_LARGE 而非 EXECUTION_LIMIT，故本字段也是那枚错误 details.consumed 的来源。
   * 计数时序与 contextReads 完全同点（同一次 consumeRead 调用内累加），因此"读次数为零而字节非零"
   * 不可能出现；missing 读取贡献 0 字节，快照形态的装配体积走 maxSnapshotBytes、不进本账。
   */
  materializedBytes: number;
  /**
   * 本次执行到达过的最大求值栈深度，单位是"层"，是观测水位而非消耗量（没有对应的上限字段可扣减，
   * 上限是 limits.maxDepth）。
   * 计数时序特殊：checkDepth 在**比较之前**更新水位，所以越限的那一层也会被记进来，
   * 于是本字段可以大于 maxDepth——这正是刻意顺序，失败执行同样要能回答"最深钻到第几层"（§13.3）。
   * 深度值由解释器的 evalDepth 维护（含 lambda 体嵌套、可选链续读与命中支），账本只接受传入的数字；
   * 一次节点求值都没发生（例如在绑定复校阶段就被拒）时保持初值 0。
   */
  maxDepthReached: number;
  /**
   * 本次执行已耗挂钟时间，单位是毫秒，定义为 `clock() - startedAt`，其中 startedAt 是账本构造时刻
   * （clock 来自 EngineOptions.clock，缺省 Date.now，一致性测试靠注入假时钟驱动，§18.5）。
   * 刷新时序只有两处：throwIfAborted 判超时之前、snapshot() 返回之前。由此有两个必须知道的读数性质：
   * ① CANCELLED 分支在刷新之前抛出，所以取消错误携带的是上一次轮询的旧值；
   * ② 本字段是累加式读数而非分段耗时，两次 snapshot 之差才是区间耗时。
   * 它是 TIMEOUT 的判定输入（与 limits.timeoutMs 比较，严格大于才触发），也是 §13.3"执行耗时"与
   * §7.6.1 入站 stats 对账的同一枚数，账本之外不得改写。
   */
  elapsedMs: number;
  /**
   * 本次结果来自哪一层缓存，取值三选一：`none` 未命中任何缓存、`compile` 命中编译产物缓存、
   * `result` 命中结果缓存（§8.4 的两类缓存与 §4.5.2 的缓存键）。
   * 第三阶段批 2：写入入口是 markCacheHit（受控单点，engine.evaluateSync 结果命中路径调用）；
   * 未调用时恒 'none'。与 CompileResult.cacheHit 同形不同域——两枚枚举的差集恰为
   * 'parse' 与 'result' 两个成员（T2-WORKER-09⑦ 双向断言），实现不得用一枚枚举覆盖两个载体。
   */
  cacheHit: 'none' | 'compile' | 'result';
}

/**
 * 单次执行的预算账本契约（§5.2 冻结接口，逐字同名同义，不改名、不取子集、不加项）。
 *
 * 十个方法分两类语义：consume* 是「记账 + 判定」（累加在前、比较在后，越限那一次的消耗仍留在账本里），
 * check* 是「判定为主、最多留一个观测水位」（不消耗额度）。
 * 两者都不返回布尔，一律以抛出 ExpressionError 表达拒绝（附录 E 口径），由解释器边界收口成 Result。
 * 账本不持有 AST，所以产出的错误不带 span，归属由捕获方按附录 E 第 5 列补齐。
 */
export interface BudgetConsumer {
  /**
   * 累加执行步数：§5.1 控制点 1 的唯一计数入口，解释器每进入一个节点调用一次。
   *
   * 依据 §7.4「执行量 maxSteps」与附录 D.2 的 steps 公式（Σ 节点数，lambda 体按每次回调重计）。
   * 先加后判：越限那一步也已计入 stats.steps，snapshot 因此能还原"卡在第几步"。
   * 本方法不判时间、不判深度，那是 throwIfAborted 与 checkDepth 的职责。
   *
   * @param count 本次计入的步数，缺省 1；由调用方按节点数给出。无下界校验——传 0 或负数不会被拒，
   *              只会让 maxSteps 的消耗水位按该值偏移，调用方不得用它绕过预算
   * @throws EXECUTION_LIMIT（phase 'execute'，details.limit='maxSteps'）当累计值严格大于上限
   */
  consumeStep(count?: number): void;
  /**
   * 函数调用记账：一次调用同时累加「次数」与「成本」两条额度，是 §7.3 校验链项 5 的执行点。
   *
   * 依据 §7.4（maxFunctionCalls / maxFunctionCost）与附录 D.2 的 cost 公式
   * （definition.cost + Σ callbacks × lambda 体成本）。高阶函数本身只记这一次，
   * 其回调另走 consumeCallback，两者共用同一账本（§6.5 规则 4）——这正是"一次 map 绕过
   * maxFunctionCalls"的封堵点。不校验函数存在性、版本、参数与能力（§7.3 项 1~4 在调用方）。
   *
   * @param cost 函数元数据声明的成本（§6.2 cost 字段，cost units），非负整数，须取自 Registry 快照；
   *             传 NaN 会让 stats.functionCost 变 NaN，此后所有比较恒为 false，成本上限随之失效
   * @throws EXECUTION_LIMIT（phase 'execute'）先判 maxFunctionCalls 再判 maxFunctionCost，
   *         details.limit 指明是哪条额度耗尽
   */
  consumeFunction(cost: number): void;
  /**
   * lambda 回调计数：§6.5 高阶遍历额度的唯一入口，解释器在每次真正调用回调前扣一次。
   *
   * 依据 §7.4「Lambda 回调 maxCallbackInvocations」与附录 D.2 的 callbacks 公式
   * （min(LambdaSpec.maxInvocations, maxCallbackInvocations, 输入集合长度)，上界由调用方算好后传入，
   * 账本只看到实际发生的那一次）。刻意不复用 EXECUTION_LIMIT：附录 E 给它独立的 phase 'function'
   * 与 retryable=true，便于宿主把"数据量偏大、降量可重试"与"表达式本身超预算"分流。
   *
   * @param count 本次计入的回调次数，缺省 1；批量预扣可一次计入多次，同样无下界校验
   * @throws LAMBDA_INVOCATION_LIMIT（phase 'function'，details.limit='maxCallbackInvocations'）
   */
  consumeCallback(count?: number): void;
  /**
   * Provider 读取记账：一次读取累加 1 次读取数与其物化字节数，§5.4 规则 4「计费」步的执行点。
   *
   * 依据 §7.4（maxContextReads / maxMaterializedBytes）与附录 D.2（字节 = Provider.read 返回值
   * 规范化序列化后的 UTF-8 字节数）。两个码分工不同：次数上限报 EXECUTION_LIMIT，
   * 字节上限报 CONTEXT_TOO_LARGE（retryable=true，附录 E，裁数据后可重试）。
   * 何时不扣减：denied 与 memo 命中的读取根本不会调到这里（ADR-0002 第 9 条——授权先于 fetch，
   * 未授权读取不计 contextReads，缓存命中不重复计费）；missing 读取按 0 字节扣一次次数。
   *
   * @param bytes 本次读取值的 UTF-8 字节数（readPath 的 canonicalBytes 结果），missing 传 0；
   *              不得传估值，字节水位与 §5.4 规则 3 的物化账本会随之失真
   * @throws EXECUTION_LIMIT（details.limit='maxContextReads'）或 CONTEXT_TOO_LARGE
   *         （details.limit='maxMaterializedBytes'），两者 phase 均为 'execute'，次数判定先于字节判定
   */
  consumeRead(bytes: number): void;
  /**
   * 递归深度判定：解释器在控制点序列里用当前求值栈深度调用，同时更新历史最大深度水位。
   *
   * 依据 §7.4「递归 maxDepth」。与 consume* 的区别是深度不是消耗量、不做扣减；
   * 但它有副作用——maxDepthReached 的更新发生在比较之前，所以越限的那一层也会被记进水位（观测用途，
   * §13.3 的 ExecutionStats 九项之一）。判定用严格大于，等于上限合法。
   *
   * @param depth 当前求值栈深度，单位为"层"，来自解释器的 evalDepth（含 lambda 体嵌套、
   *              可选链续读与三元命中支）；基线 pure-sync/condition/validator 48，其余 64（附录 D.1）
   * @throws EXECUTION_LIMIT（phase 'execute'，details.limit='maxDepth'）
   */
  checkDepth(depth: number): void;
  /**
   * 集合规模判定：数组长度进入求值或产出之前的一次上限守卫（数组字面量、函数返回的数组）。
   *
   * 依据 §7.4「数组 maxArrayLength」。不扣减额度、也不记水位，是纯守卫：逐个遍历的真实消耗由
   * consumeStep 与 consumeCallback 承担。附录 D.1 末段明确"长度合法不等于可全量遍历"，
   * 有效上限取各维度最小值，故本方法通过不代表 map 能跑完。
   * 对象属性数不在本方法判定（走 §9.1 值校验的 maxObjectProperties），两码分工不要混用。
   *
   * @param size 元素个数（非负整数），来源是 array.length 或构造前已知的元素数；
   *              基线 2000（condition/validator）到 50000（transform）不等（附录 D.1）
   * @throws EXECUTION_LIMIT（phase 'execute'，details.limit='maxArrayLength'）当严格大于上限
   */
  checkCollection(size: number): void;
  /**
   * 字符串规模判定：字面量求值、§5.1 控制点 6 的产出校验与函数侧拼接/切片结果的长度守卫。
   *
   * 依据 §7.4「字符串 maxStringLength」。同样不扣减、不记水位；超限只拒这一次产出，
   * 此前已消耗的步骤仍留在账本里。单位是 UTF-16 code unit（附录 D.1 单位条），
   * 与 maxMaterializedBytes 的 UTF-8 字节口径不同，不可互换使用。
   *
   * @param size 字符串长度（s.length，非负整数）；基线 10000（condition/validator）至 200000
   *             （template/transform/async-read）
   * @throws EXECUTION_LIMIT（phase 'execute'，details.limit='maxStringLength'）
   */
  checkString(size: number): void;
  /**
   * 模式串校验的唯一入口：§7.3 校验链项 9 的执行点，按「先规模、后产生式」的固定顺序判定（F-75）。
   *
   * 依据 §7.3.1 的三码分工表与附录 E 的 PATTERN_TOO_COMPLEX / PATTERN_DENIED 两行，两者互斥：
   * 规模超限（长度 > maxPatternLength，或段数 > maxGlobSegments）报 PATTERN_TOO_COMPLEX
   * （retryable=true，降量可重试）；出现 glob 产生式之外的构造报 PATTERN_DENIED
   * （retryable=false，它索取的是未授权的模式能力，降量无用）。顺序不可颠倒——
   * 先判产生式会让"又长又含非法构造"的输入拿到可重试的码，重试后仍然失败。
   * 本方法不扣减任何额度，也不做 ReDoS 行为判定（V1.0 没有 regex 策略，§7.3.1）。
   *
   * @param pattern 待校验的模式串；仅当参数声明 patternPolicy='glob' 时由解释器传入。
   *                literal 策略不得调用本方法（§7.3.1 的反向断言：无模式解释即无拒绝路径）
   * @throws PATTERN_TOO_COMPLEX 或 PATTERN_DENIED，两者 phase 均为 'security'
   */
  checkPattern(pattern: string): void;
  /**
   * 取消与超时的轮询点：解释器每进一个节点（§5.1 控制点 2）调一次，把外部 AbortSignal
   * 与挂钟超时折算成同一个抛出。
   *
   * 依据 §5.2 预算原则与附录 E 的 CANCELLED / TIMEOUT 两行（都 retryable=true、span 归属 whole）。
   * 副作用：顺带刷新 stats.elapsedMs（= clock() 减去账本创建时刻），所以观测到的耗时是
   * "上次判定到目前为止"的累加值。判定顺序先取消后超时——取消是显式指令，优先于时间推断。
   * 这是协作式检查：Core 不抢占同步死循环（Promise.race 断不掉同步代码，§5.2），
   * 硬超时靠可终止 Worker，而 Worker 协议在第二阶段交付（ADR-0001 §3）。
   *
   * @throws CANCELLED（signal.aborted 为真）或 TIMEOUT（elapsedMs 严格大于 timeoutMs）
   */
  throwIfAborted(): void;
  /**
   * 取当前消耗汇总，供 §13.3 可观测性、§13.1 的 ExecutionTrace.stats 与 §7.6.1 的 result.stats。
   *
   * 先刷新 elapsedMs 再返回浅拷贝：八个计数都是原始值，拷贝后调用方拿到的副本不随后续执行变化。
   * 不抛错、不判定，因此可在失败路径上安全调用（超时/取消的诊断仍需带 stats）。
   * 附录 D.5 与 §13.3 强调不得用 Trace 事件条数反推这些计数——事件会被截断，stats 不会。
   * cacheHit 经 markCacheHit 写入（第三阶段批 2；未调用时恒 'none'）。
   *
   * @returns ExecutionStats 的拷贝：steps / functionCalls / functionCost / callbackInvocations /
   *          contextReads / materializedBytes / maxDepthReached / elapsedMs / cacheHit
   */
  snapshot(): ExecutionStats;
  /**
   * 结果缓存命中的受控写入点（第三阶段批 2，§8.4）。本方法是 cacheHit 槽位预留的
   * 「缓存交付时只加写入点、不改冻结形状」路径（见 ExecutionStats.cacheHit 字段注释）：
   * ExecutionStats 九项字段集不变（T2-BUDGET 双向差集对账不受影响），BudgetConsumer
   * 增一个方法属 coreApiVersion Minor（§14.1 新增可选项）。
   * 唯一调用点是 engine.evaluateSync 的结果命中路径（版本复核通过 + throwIfAborted 之后）；
   * 解释器不调用——真执行路径的 cacheHit 恒 'none'。'compile' 腿在本实现无调用点
   * （编译命中不产生执行，观测面在 CompileResult.cacheHit），保留取值域完整以符冻结枚举。
   * 不判定、不抛错、不消耗任何预算（命中路径 steps=0，L2194 豁免）。
   *
   * @param hit 命中层位；取值域与 ExecutionStats.cacheHit 逐字相同（'none' 允许但无调用点传它）
   */
  markCacheHit(hit: 'none' | 'compile' | 'result'): void;
}

/**
 * 构造一次执行的预算账本——§5.2 BudgetConsumer 的唯一实现，也是它的唯一构造点。
 *
 * 由 §5.3 `createContext` 在内部实例化（调用方不可注入账本，F-63），生命周期等于一次 executionId：
 * lambda 回调、Provider 读取、函数调用、异步侧的成本记账全部复用这个实例，禁止子预算重置。
 * 闭包私有 stats 与 startedAt，对外只暴露十个方法；账本不持有 AST，
 * 因此产出的错误一律不带 span，由解释器 bindError 按附录 E 第 5 列在收口时补齐。
 * 越限以抛出 ExpressionError plain 对象表达（内部通道），在 §5.3 的执行边界收口为 Result，
 * 不允许异常穿越 API 边界。
 *
 * @param limits 本次执行的生效上限，取 §5.2 effectiveLimits 的输出（各维度最小值已合成完毕）。
 *               必须存在且字段齐全：某字段为 undefined 时比较式退化为 `x > undefined` 即恒 false，
 *               该维度会静默变成"不限制"，违反 §7.4 的 fail-closed 缺省策略
 * @param signal 取消信号，可为 undefined（此时 throwIfAborted 只判超时）。按 aborted 位点轮询读取，
 *               不注册监听器，因此账本无需解绑、不会随执行数泄漏
 * @param clock 毫秒时钟，来自 EngineOptions.clock（缺省 Date.now）；构造时取一次作为 startedAt 基线，
 *              之后所有 elapsedMs 都相对它计算；一致性测试与 §13.1 的耗时断言靠注入假时钟驱动（§18.5）
 * @returns 实现了 BudgetConsumer 十个方法的账本对象；仅在单执行内使用，跨执行复用会把上一次的消耗带入
 */
export function createBudget(
  limits: ExecutionLimits,
  signal: AbortSignal | undefined,
  clock: () => number,
): BudgetConsumer {
  const startedAt = clock();
  const stats: ExecutionStats = {
    steps: 0, functionCalls: 0, functionCost: 0, callbackInvocations: 0,
    contextReads: 0, materializedBytes: 0, maxDepthReached: 0, elapsedMs: 0, cacheHit: 'none',
  };

  /**
   * 组装"额度耗尽"错误，账本内所有 consume 类与 check 方法的 EXECUTION_LIMIT 分支共用它。
   *
   * 为什么 21 个控制项挤在同一个码里（附录 E 共 53 码，预算类只有 EXECUTION_LIMIT 一个）：
   * 码集是跨端契约与缓存指纹的输入，按字段拆码会让每加一个上限就改一次 union（§14.2 Major）；
   * 区分维度改由 details.limit 承载，宿主的提示与 §13.3 的分桶统计读它。
   * 纯构造函数：不改状态、不扣额度。span 有意留空——账本不持有 AST，
   * 由解释器在收口时按 §5.2 控制点所在节点补上（附录 E 该行的归属为 node）。
   *
   * @param field 被耗尽的上限字段名，取值域是 ExecutionLimits 的键（keyof 约束防拼错，
   *              同时也保证 details.effective 能按同名索引取到）
   * @param value 当前累计消耗值，写进 details.consumed；与 details.effective 成对出现，
   *              供编辑器给出"已用 X / 上限 Y"，调用方须传累计后的真实值而非本次增量
   * @returns 未绑定的 ExpressionError：code 'EXECUTION_LIMIT'、phase 'execute'、
   *          message 形如 execution budget exceeded: 字段名，retryable 由 makeError 按码表默认给出
   */
  function limitError(field: keyof ExecutionLimits, value: number): ExpressionError {
    return makeError('EXECUTION_LIMIT', 'execute', `execution budget exceeded: ${field}`, {
      details: { limit: field, effective: limits[field], consumed: value },
    });
  }

  return {
    /**
     * 实现体：先累加 stats.steps，再以严格大于比 maxSteps。
     * 越限那一步已经入账，所以 snapshot 的 steps 可能等于甚至超过上限——这是有意的，
     * 便于复盘"卡在第几步"；抛出后不做补偿性回退，也不再看后续额度。
     * 上限已是 effectiveLimits 合成的最小值（附录 D.1），本处不再复校策略超时。
     *
     * @param count 本次计入步数，缺省 1；解释器逐节点调用，实际恒为 1（§5.1 控制点 1）
     * @throws EXECUTION_LIMIT，details 为 limit / effective / consumed 三键
     */
    consumeStep(count = 1): void {
      stats.steps += count;
      if (stats.steps > limits.maxSteps) throw limitError('maxSteps', stats.steps);
    },
    /**
     * 实现体：次数与成本两条累加先全部做完，再依次判 maxFunctionCalls、maxFunctionCost。
     * 于是"次数未超但成本爆表"时次数也已入账——两条额度共享同一次调用的消耗，
     * 与附录 D.2 的 cost 公式一致；异步函数同样在入队前扣成本（§10.2 规则 8 第 ② 步），
     * 去重命中的调用方也各扣一次（§10.2 规则 3），账本侧无需区分。
     *
     * @param cost 函数声明成本，解释器从 Registry 快照的 def.cost 原样传入（§6.2 元数据）
     * @throws EXECUTION_LIMIT；两个分支的 details.limit 分别是 maxFunctionCalls 与 maxFunctionCost
     */
    consumeFunction(cost: number): void {
      stats.functionCalls += 1;
      stats.functionCost += cost;
      if (stats.functionCalls > limits.maxFunctionCalls) throw limitError('maxFunctionCalls', stats.functionCalls);
      if (stats.functionCost > limits.maxFunctionCost) throw limitError('maxFunctionCost', stats.functionCost);
    },
    /**
     * 实现体：累加后判 maxCallbackInvocations，越限不经 limitError，而是就地构造
     * LAMBDA_INVOCATION_LIMIT（phase 'function'）——附录 E 把它归在函数阶段而非执行阶段，
     * 与 §7.3 项 8 的 lambda 契约同层；details 仍取 limit / effective / consumed 三键同形，
     * 便于宿主用同一套读取逻辑处理预算类错误。不校验调用是否发生在允许的 lambda 位（§6.5 规则 1）。
     *
     * @param count 本次计入的回调次数，缺省 1；解释器在每次实调回调前计一次（§6.5 规则 4）
     * @throws LAMBDA_INVOCATION_LIMIT（retryable=true，附录 E：降量后可重试）
     */
    consumeCallback(count = 1): void {
      stats.callbackInvocations += count;
      if (stats.callbackInvocations > limits.maxCallbackInvocations) {
        throw makeError('LAMBDA_INVOCATION_LIMIT', 'function', 'lambda callback invocations exceeded', {
          details: { limit: 'maxCallbackInvocations', effective: limits.maxCallbackInvocations, consumed: stats.callbackInvocations },
        });
      }
    },
    /**
     * 实现体：contextReads 加 1、materializedBytes 累加本次字节数，然后先判次数再判字节。
     * 顺序决定错误码：一次"读了一张大表"若同时撑破两条额度，报的是 EXECUTION_LIMIT，
     * 宿主据此知道该收紧读取次数而不是裁剪单值。
     * 何时不扣减由调用方保证：memo 命中与 denied 不会走到这里（ADR-0002 第 9 条），
     * missing 传 0 字节、照计一次次数。
     * 现状与文档的差一处：附录 D.2 末段要求 details 另给"读取次数最多的命名空间"，
     * 本账本不记录命名空间维度，details 只有三键，该定位信息目前只能靠 §13.1 的 read 事件反查。
     *
     * @param bytes 本次读取值的 UTF-8 编码字节数（canonicalBytes 结果，附录 D.5 口径），missing 传 0
     * @throws EXECUTION_LIMIT（details.limit 为 maxContextReads）或 CONTEXT_TOO_LARGE
     *         （details.limit 为 maxMaterializedBytes，retryable=true），phase 均为 'execute'
     */
    consumeRead(bytes: number): void {
      stats.contextReads += 1;
      stats.materializedBytes += bytes;
      if (stats.contextReads > limits.maxContextReads) throw limitError('maxContextReads', stats.contextReads);
      if (stats.materializedBytes > limits.maxMaterializedBytes) {
        throw makeError('CONTEXT_TOO_LARGE', 'execute', 'materialized context bytes exceeded', {
          details: { limit: 'maxMaterializedBytes', effective: limits.maxMaterializedBytes, consumed: stats.materializedBytes },
        });
      }
    },
    /**
     * 实现体：先更新 maxDepthReached 水位，再判 maxDepth。
     * 水位更新在判定之前，所以越限的那一层也会被记进 stats——这是刻意顺序：
     * 失败执行同样要能回答"最深钻到第几层"（§13.3 的 ExecutionStats 九项之一）。
     * 本方法不累加任何额度，深度由解释器的调用栈自增自减维护，账本只接受一个数字。
     *
     * @param depth 当前求值栈深度（层数），来自控制点处的 evalDepth；含 lambda 体与可选链续读
     * @throws EXECUTION_LIMIT（details.limit='maxDepth'）当严格大于上限；等于上限合法
     */
    checkDepth(depth: number): void {
      if (depth > stats.maxDepthReached) stats.maxDepthReached = depth;
      if (depth > limits.maxDepth) throw limitError('maxDepth', depth);
    },
    /**
     * 实现体：单次比较 maxArrayLength，不扣减、不记水位、无副作用。
     * 只约束集合规模，不承诺能全量遍历——逐元素消耗由 consumeCallback 与 consumeStep 决定
     * （附录 D.1 末段"有效上限 = 各维度最小值"）。对象属性数不经此方法（§9.1 值校验判定）。
     *
     * @param size 数组元素个数（非负整数）；调用点是数组字面量求值前与函数返回集合处
     * @throws EXECUTION_LIMIT（details.limit='maxArrayLength'）
     */
    checkCollection(size: number): void {
      if (size > limits.maxArrayLength) throw limitError('maxArrayLength', size);
    },
    /**
     * 实现体：单次比较 maxStringLength，不扣减、不记水位。
     * 单位是 UTF-16 code unit（附录 D.1 单位条），与 maxMaterializedBytes 的 UTF-8 字节不同口径。
     * 超限只拒本次产出，此前已入账的 steps / functionCost 不回滚。
     *
     * @param size 字符串长度（s.length）；调用点为字符串字面量、§5.1 控制点 6 的产出校验、
     *             模板插值结果以及函数侧的拼接与切片产物
     * @throws EXECUTION_LIMIT（details.limit='maxStringLength'）当严格大于上限
     */
    checkString(size: number): void {
      if (size > limits.maxStringLength) throw limitError('maxStringLength', size);
    },
    /**
     * 实现体：§7.3 项 9 / §7.3.1（F-75）的三段判定，严格按"先规模后产生式"落地。
     *
     * 三段顺序固定：长度比 maxPatternLength → 段数比 maxGlobSegments → 产生式白名单。
     * 规模超限 → PATTERN_TOO_COMPLEX（retryable=true，降量可重试）；
     * glob 产生式之外的构造（** [ ] { } ( ) \ +）→ PATTERN_DENIED（retryable=false，
     * 索取的是未授权能力，降量无用）。反过来先判产生式会让"又长又非法"的输入拿到可重试的码，
     * 重试后照样失败，所以顺序本身是契约。三段都以 phase 'security' 抛出，不扣减任何额度。
     * 产生式判定只查禁止集合：单个 `*` 与 `?` 是唯二合法的通配记号，其余字符一律字面量，
     * 故本方法不会因"含星号"而拒绝（§7.3.1 的反向断言）。
     * literal 策略不做模式解释，调用方不得对 literal 参数调用本方法（恒通过的反向断言）。
     * 段数口径按 `.` 分隔计数（ADR-0002 第 6 条：文档未冻结"段"的定义，此处落定），
     * 因此末尾带点的串会多出一段空段——与 §7.5 授权用的 pathPattern 是两套互不相干的约定。
     *
     * @param pattern 待校验的模式串原文，来自已声明 patternPolicy='glob' 的实参；
     *                长度按 UTF-16 code unit 计，不做 NFKC 规范化，也不预先转义
     * @throws PATTERN_TOO_COMPLEX（details 给命中的是长度还是段数）或 PATTERN_DENIED
     *         （details.policy='glob'），两者 phase 均为 'security'
     */
    checkPattern(pattern: string): void {
      if (pattern.length > limits.maxPatternLength) {
        throw makeError('PATTERN_TOO_COMPLEX', 'security', 'pattern length exceeds maxPatternLength', {
          details: { limit: 'maxPatternLength', effective: limits.maxPatternLength, consumed: pattern.length },
        });
      }
      const segments = pattern.split('.').length;
      if (segments > limits.maxGlobSegments) {
        throw makeError('PATTERN_TOO_COMPLEX', 'security', 'pattern segment count exceeds maxGlobSegments', {
          details: { limit: 'maxGlobSegments', effective: limits.maxGlobSegments, consumed: segments },
        });
      }
      if (pattern.includes('**') || /[\[\]{}()\\+]/.test(pattern)) {
        throw makeError('PATTERN_DENIED', 'security', 'pattern constructs outside the glob grammar', {
          details: { policy: 'glob' },
        });
      }
    },
    /**
     * 实现体：先判取消再判超时，两次 clock() 取值都写回 stats.elapsedMs。
     *
     * 取消分支命中时直接抛出、不刷新 elapsedMs，所以 CANCELLED 错误携带的耗时是上一次轮询的旧值；
     * 超时分支则先刷新再比较，保证 details.elapsedMs 就是触发判定的那个数。
     * 这是协作式检查（§5.2 预算原则）：只在被调用的瞬间起作用，断不掉正在跑的同步死循环，
     * 硬超时需可终止 Worker，而 Worker 协议属第二阶段（ADR-0001 §3）。
     * timeoutMs 已是 min(limits.timeoutMs, SecurityPolicy.maxExecutionTime) 的合成结果（附录 D.1 末条、
     * §10.2 规则 1）；流程级外层预算在它之外，不归本账本（§11.2）。
     *
     * @throws CANCELLED（signal 已 aborted，无 details）或 TIMEOUT
     *         （details 为 timeoutMs 与 elapsedMs 两键），两者 phase 'execute'、retryable=true、
     *         span 归属 whole，由解释器 bindError 补成整表达式跨度
     */
    throwIfAborted(): void {
      if (signal?.aborted) {
        throw makeError('CANCELLED', 'execute', 'execution cancelled');
      }
      stats.elapsedMs = clock() - startedAt;
      if (stats.elapsedMs > limits.timeoutMs) {
        throw makeError('TIMEOUT', 'execute', 'execution timed out', {
          details: { timeoutMs: limits.timeoutMs, elapsedMs: stats.elapsedMs },
        });
      }
    },
    /**
     * 实现体：刷新 elapsedMs 后返回 stats 的浅拷贝。
     *
     * 刷新是必要的——最后一次 throwIfAborted 之后到结算之间仍可能消耗时间，
     * §13.3 的"执行耗时"与 §7.6.1 的入站 stats 对账都以本返回值为准。
     * 九个字段全是原始值，浅拷贝即完全隔离，调用方改写副本不会污染账本；
     * 反向也成立：拿到快照之后的继续执行不会反映在这份副本上。
     * cacheHit 经 markCacheHit 写入（第三阶段批 2；未调用时恒 'none'）。
     *
     * @returns ExecutionStats 拷贝，九项与 §5.2 逐字同名（不改名、不取子集、不加项）
     */
    snapshot(): ExecutionStats {
      stats.elapsedMs = clock() - startedAt;
      return { ...stats };
    },
    /**
     * 实现体：直写 cacheHit 槽位，不触碰其余八项（命中路径 steps=0 是初值而非消耗）。
     * 唯一调用点与取值口径见接口声明处注释。
     */
    markCacheHit(hit): void {
      stats.cacheHit = hit;
    },
  };
}