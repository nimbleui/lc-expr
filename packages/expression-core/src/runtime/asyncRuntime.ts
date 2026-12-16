/**
 * 受控异步运行时（§10.2，F-54/F-64）。引擎级单例：同一引擎 createContext 出的任意两个
 * 上下文 Object.is(a.asyncRuntime, b.asyncRuntime) 恒真；不同引擎各持一张队列与去重表。
 * execute 只在 schedule 的 run 回调内触发（规则 8）；超时先 abort 再返回 TIMEOUT（规则 1）。
 * 配额两层取更严：执行层按 executionId 分桶（ctx.limits），进程层用引擎生效 limits。
 */
import type { Result } from '../types';
import { err, ok } from '../types';
import { makeError } from '../errors/diagnostic';
import { newAbortController } from '../globals';
import type { ExecutionLimits } from './limits';

/**
 * 受控异步运行时的对外契约（§10.2 的调度与闸门载体，F-54 定契约、F-64 定载体）：
 * 由 §5.3 引擎在装配期构造一次，投影进每个 ExecutionContext.asyncRuntime（§5.2），
 * 同一引擎的任意两个上下文 Object.is 恒真、不同引擎各持一张队列与去重表（§7.7 隔离）。
 * 四个方法覆盖异步执行的四条不变量：唯一发起点（schedule，规则 8）、唯一 yield 点的宿主侧
 * （ADR-0002 第 11 条）、提交闸门（canCommit，规则 4、9）、登记生命周期（begin / end，规则 9）。
 * 刻意不含取消与等待接口——取消是宿主 signal 的职责，等待由解释器 await schedule 的返回值完成，
 * 多给一个入口就会绕过配额与去重判定。
 */
export interface AsyncRuntime {
  /**
   * 登记「本次执行是当前有效执行」（§10.2 规则 9，F-64 的提交闸门状态源）。
   * 唯一调用点是 §5.3 evaluateAsync 入口，且必须早于任何 schedule——顺序反了闸门就看不见后来者。
   * 归属键取 (tenantId, expressionId) 而非 executionId：判定对象天然是"同一目标的新旧两次执行"，
   * 横跨多次执行，单次上下文既登记不到对手也活不到对手结束，所以这张表只能挂在引擎级运行时上。
   * 取代语义：后到者覆盖登记，被取代者此后 canCommit 恒 false、结果静默丢弃（规则 4 只记 Trace 不报错）。
   * 本方法只撤提交权、不抢占资源：旧执行的在飞任务继续占用两层并发额度直到自然结算。
   * 附录 E 未为"漏 begin"设错误码，未登记一律按过期执行处理，由 G.4 的 T2-ASYNC-08 断言。
   *
   * @param input 登记三元组：executionId 为本次 createContext 产出的一次性标识（end 用它注销）；
   *              tenantId 取 ctx.tenantId（§7.7 隔离面，跨租户互不影响）；expressionId 为表达式定义标识，
   *              与 tenantId 一起构成归属键。三者都不可为空串，否则不同执行会被并到同一归属键互相取代
   */
  begin(input: {
    /**
     * 一次性执行标识：§5.3 createContext 经引擎 idFactory() 现取，调用方原样透传 ctx.executionId。
     * 本方法把它写成 active 归属键的取值位（取代判定与 canCommit 复核都读它），end 再按同一值注销。
     * 实现不校验非空与首次性：空串或复用旧 id 会把不同执行并进同一取值槽，让正常结果被静默撤权。
     * 三元组只服务 begin 这一个签名、无第二处复用点，提升为导出 interface 会扩大 §5.2 之外的公共面，
     * 故按匿名内联形状出现。
     */
    readonly executionId: string;
    /**
     * 租户标识，取 ctx.tenantId——§7.7 隔离面的可信来源（DSL 无法指定）。与 expressionId 一起
     * 经 JSON 编码合成归属键，即"同一目标的新旧两次执行"的判定粒度；begin 不复校它与 grant /
     * SecurityPolicy 的一致性（该检查在 createContext），传错会让跨租户执行互相取代，
     * 提交闸门反成干扰通道。
     */
    readonly tenantId: string;
    /**
     * 表达式定义标识：归属键的目标维，与 tenantId 合成后决定"谁取代谁"（§10.2 规则 9）。
     * 同键的后进执行覆盖 active 登记，被覆盖者 canCommit 恒 false、结果静默丢弃（规则 4 只记 Trace
     * 不报错）；不同 expressionId 互不干涉。空串不报错，但会把所有未填 id 的表达式折进同一条取代链。
     */
    readonly expressionId: string
  }): void;
  /**
   * 执行结算（成功 / 失败 / 取消）后注销登记，防止表项随执行数无界增长（§10.2 规则 9，§8.4 内存口径同理）。
   * 只在归属键的当前登记仍是本 executionId 时才动 active 表——取代场景下不得误删后来者，
   * 否则新执行的 canCommit 会凭空变 false、正常结果被丢弃（G.4 T2-ASYNC-06 ③）。
   * 顺带清掉该执行在执行层配额、状态位与分桶计数上的全部表项；在飞任务不 abort，
   * 它们仍按各自的超时/取消路径结算，只是结算后无处可提交。
   *
   * @param executionId 与 begin 同源的一次性执行标识；未登记过的 id 走幂等路径（各 Map 删不到东西即返回）
   */
  end(executionId: string): void;
  /**
   * 异步工作的唯一发起点（§10.2 规则 8 的第 ③ 步，F-64）：§7.3 校验链项 1~9 通过后，解释器只能经本方法
   * 启动异步函数的 execute，禁止在外面先发请求再把已启动的 Promise 交进来——那样只约束了等待、
   * 约束不了发起，maxAsyncConcurrency / maxAsyncTasks 与去重键同时失效。
   * 入队前按顺序判四件事：disposed → ENGINE_DISPOSED；task.signal 已 aborted → CANCELLED；
   * 同 dedupeKey 在飞 → 直接共享前者的 Promise（规则 3）；两层任务额度取更严者 → ASYNC_BUDGET_EXCEEDED。
   * 并发有余立即 start，否则入 FIFO 队列由 pump 唤醒。
   *
   * @param task 调度描述：executionId 决定归属执行与用哪一层额度分桶；dedupeKey 为调用方按规则 3
   *             算出的合并键（缺省键含 tenantId、函数名与参数规范化序列化，故只能在真正调用前算出），
   *             省略即不参与合并；signal 是宿主侧取消源，运行时只做单向监听；timeoutMs 已由上游取
   *             min(limits.timeoutMs, SecurityPolicy.maxExecutionTime, 流程级外层预算)（规则 1），
   *             ≤0 会立刻在下一个宏任务触发超时，本方法不复校该最小值
   * @param run 唯一允许启动 execute 的回调，收到的 signal 是运行时自己的控制器产物（宿主 signal 与超时
   *            两条来源的合并），不是 task.signal 本身；回调抛异常按 RUNTIME_ERROR 入账（不冒泡出本方法）
   * @returns Promise 包裹的 Result：成功值即 run 的解析值；失败码为 TIMEOUT（先到点）/ CANCELLED
   *          （宿主 abort、排队期间被放弃或 dispose）/ ASYNC_BUDGET_EXCEEDED（额度）/
   *          RUNTIME_ERROR（抛或拒且非诊断对象）/ ENGINE_DISPOSED。全部走 error 分支返回，
   *          不抛异常穿越边界（规则 6）；被取代不会让本方法报错——闸门在 canCommit（规则 4、9）
   */
  schedule<T>(task: {
    /**
     * 归属执行的标识，与 begin / end 同源：本实现据它取执行层上限（未 registerExecution 则回落
     * engineLimits）、加减 inflight / queued 分桶、并把超时状态关联到该执行的状态行（§10.2 规则 2）。
     * 未 begin 过的 id 照常调度，只是结果过不了提交闸门——四条结算路径都不为"未登记"报错。
     */
    readonly executionId: string;
    /**
     * §10.2 规则 3 的合并键，由调用方在真正发起前算出（缺省键含 tenantId、函数名与参数规范化序列化，
     * 运行时不参与构造）。undefined 即不参与合并：不查表、不写表，重复调用各占一份并发额度；
     * 空串是合法键值，缺省请传 undefined 而非空串。命中在飞键值时直接返回发起方的 Promise——
     * 跟随方的 signal 与 timeoutMs 都不参与竞速，命运完全跟随发起方。跨租户合并的禁止由键内容保证。
     */
    readonly dedupeKey?: string;
    /**
     * 宿主侧取消源，单向消费（规则 1）：进方法先读 aborted——已置位即 CANCELLED 早退、不入队；
     * 否则由 start 挂一次性监听转发给运行时自建的控制器。运行时永不回写本 signal，超时与 dispose
     * 只动内部控制器。该形状只在 schedule 签名出现，与内部 QueueEntry 字段重合但为入参只读视图，
     * 刻意不共用命名类型，免得宿主借具名类型摸到条目本体。
     */
    readonly signal: AbortSignal;
    /**
     * 超时预算，单位毫秒。规则 1 要求的 min(limits.timeoutMs, SecurityPolicy.maxExecutionTime,
     * 流程级外层预算) 由调用方在上游合成完毕，本方法不复校取小、也不校验最小值；非正数不报错，
     * 语义是"下一个宏任务即超时"。到点先置该执行状态行的 timedOut 再 abort，满足先中断再返回。
     */
    readonly timeoutMs: number;
  }, run: (signal: AbortSignal) => Promise<T>): Promise<Result<T>>;
  /**
   * 提交闸门（§10.2 规则 4、9）：异步结果注入命名空间或写组件属性前必须过这一次判定，
   * 判完到写入之间不得再让出——先判闸门后写值、再推 version、再 invalidate（§8.3 规则 1）。
   * 三个 false 条件：引擎已 dispose；本执行已被同归属键的后到者取代（或从未 begin）；
   * 已记录到超时。取消不在这里判——取消走 abort 让任务自己结算，闸门只表达"还有没有提交资格"。
   *
   * @param executionId 待判定的执行标识，必须与 begin 时一致
   * @returns 仍可提交为 true；过期/被取代/未登记/已 dispose 为 false。调用方据 false 静默丢弃结果，
   *          不得报错（否则每次输入都在控制台留一条噪声，规则 4）
   */
  canCommit(executionId: string): boolean;
}

/**
 * 引擎内部视角的异步运行时（§10.2 之外的装配与收尾通道，F-64）：同一实例的第二种投影形态，
 * 只在引擎侧流转，不进 ExecutionContext、不下发宿主函数（§6.2 的 FunctionContext 刻意无该槽位，F-64）。
 * 与对外 AsyncRuntime 的差集只有两个方法——registerExecution 建立"执行层额度"（规则 2 的两层配额之一），
 * dispose 保证无悬空 Promise（§5.3 生命周期约束）。拆成两个接口是为了让 Core 之外的引用拿不到它们：
 * 宿主若能在执行期改额度或提前 dispose，附录 D.1 的"平台配置只能整体收紧"与规则 1 的超时语义都不成立。
 */
export interface AsyncRuntimeInternal extends AsyncRuntime {
  /**
   * 执行层配额登记（createContext 时由引擎调用；接口之外的实现细节，不改冻结签名）。
   * 登记的 limits 决定该执行自己的 maxAsyncConcurrency / maxAsyncTasks 分桶上限；
   * 未登记的 id 一律回落到引擎生效 limits（见 limitsOf），也就是"执行层不比进程层更严"。
   * 与 §5.2 F-64 的两层配额口径一致：运行时实例是引擎级、账本实例是执行级，故额度按 executionId 分桶。
   *
   * @param executionId 本次 createContext 产出的执行标识，须与后续 begin / schedule / end 同源
   * @param limits 该执行的生效上限（effectiveLimits 合成的结果，已含引擎声明 ∩ Profile 基线 ∩ 策略超时
   *               ∩ 运行期收紧）；只读异步两项，其余字段本运行时不使用；同步 Profile 的异步额度恒为 0
   *               （ADR-0002 第 7 条推论），登记后 schedule 直接报 ASYNC_BUDGET_EXCEEDED
   */
  registerExecution(executionId: string, limits: ExecutionLimits): void;
  /**
   * 引擎 dispose 时的收尾（§5.3 生命周期约束、§10.2 规则 1）：置 disposed，排队任务就地以 CANCELLED
   * 结算，在飞任务只 abort 由其自身结算路径收尾——两条路都不留悬空 Promise（§5.3 明文要求）。
   * 幂等：重复调用无额外效果。"当前有效执行"表与去重表随之清空。
   */
  dispose(): void;
}

/**
 * 队列条目：一次已经或等待启动的调度请求，start 与 pump 之间传递的全部状态。
 * 生命周期很短——start 后由 settle 一次性摘除；dedupeKey 命中时后来的调用方根本不产生条目。
 * resolve 先占位成空函数，由外层 new Promise 的执行体回填，因此构造到 resolve 可用之间无异步窗口。
 * started 只作写入标记（幂等判据由调用点的队列/集合位置承担），没有读取方。
 */
interface QueueEntry {
  /**
   * 归属执行的标识，由 schedule 原样取自入参 task，写入者在构造点、消费者在三处：
   * limitsOf(executionId) 取该执行的执行层上限、counts(executionId) 加减 inflight / queued 分桶计数、
   * execState.get(executionId) 读 timedOut 位以区分 TIMEOUT 与 CANCELLED（§10.2 规则 1、2）。
   * 必须与 begin 用过同一个 id，否则超时会被判成取消、额度记进引擎级缺省桶；空串不特殊处理，
   * 只意味着所有未填 id 的调度共用一个桶（调用方是解释器，不存在该形态）。
   */
  executionId: string;
  /**
   * 去重合并键（§10.2 规则 3）：同键的在飞任务只启一次，后来方共享前者的 Promise。
   * 由调用方在真正发起前算出（缺省键含 tenantId、函数名与参数规范化序列化，只有解释器算得出），
   * 本运行时不参与构造。undefined 表示不参与合并——此时 schedule 不查表、start 的 settle 也不删表项，
   * 故省略键的重复调用会各占一份并发额度。跨租户合并的禁止由键内容保证，实现不再复判。
   */
  dedupeKey?: string;
  /**
   * 宿主侧取消源，单向输入（规则 1）：start 时若已 aborted 就立刻中断内部控制器，否则挂一次性的
   * abort 监听器把它转发给 controller，并在 settle 里显式摘除，避免长命 signal 上堆积已结算条目。
   * pump 出队时也读它——排队期间被取消的条目就地以 CANCELLED 结算、根本不启动。
   * 反向不成立：超时与 dispose 只动内部控制器，不回写本 signal，宿主的其他下游不受支配。
   */
  signal: AbortSignal;
  /**
   * 超时预算，单位毫秒。值是上游已经合成完的最终读数：规则 1 要求的 min(异步函数 timeoutMs,
   * SecurityPolicy.maxExecutionTime, 流程级外层预算) 在 §5.2 / §7.5 侧完成，本字段直进 setTimeout，
   * 运行时不再取小、也不校验最小值。非正数不报错，语义是"下一个宏任务即超时"；
   * 到点先置该执行状态表的 timedOut 再 abort，满足"先中断再返回"（规则 1）。
   */
  timeoutMs: number;
  /**
   * 唯一允许启动异步函数 execute 的回调（规则 8 第 ④ 步）。只在 start 内被调用恰好一次，
   * 收到的实参是 entry.controller.signal（运行时合并后的取消源），不是宿主 signal 本身。
   * 同步抛异常就地按 RUNTIME_ERROR 结算且不冒泡；返回的 Promise 与 abort 竞速，不等宿主响应取消。
   * 值校验与提交闸门都不在这里做（规则 8 第 ⑤ 步、规则 9 属解释器侧）。
   */
  run: (signal: AbortSignal) => Promise<unknown>;
  /**
   * 把 Result 交付给 schedule 调用方的兑现函数：构造时先占位成空函数，由外层 new Promise 的
   * 执行体立即回填，因此从构造到可用之间没有异步窗口。settle 是唯一调用点，四条结算路径
   * （正常解析 / 竞速拒绝 / run 同步抛 / 排队期放弃）都须经它，否则调用方的 await 永不落定。
   * 入参已是定形的 Result，本字段不改写它，只负责投递；重复兑现被 Promise 语义吞掉，不构成第二道错误。
   */
  resolve: (r: Result<unknown>) => void;
  /**
   * 运行时自己持有的中止控制器（§10.2 规则 8 的产物）：三条中断来源都落到它——超时定时器、
   * 宿主 signal 的转发、dispose 的收尾；它的 signal 才是交给 run 的实参。
   * abort 只表示"本运行不再等待该任务"，不保证宿主已停止请求；宿主若不响应取消，请求会继续在后台跑，
   * 但额度与去重表项已在 settle 摘除（见 start 的两条不精确说明）。
   */
  controller: AbortController;
  /**
   * 启动标记：start 的第一行置 true，表示该条目已占用在飞额度。当前实现没有任何读取方——
   * 幂等判据由条目在 queue / inflight 集合中的位置承担，故它是纯写入的调试字段（如实登记，非缺陷修复项）。
   * 语义上等价于"inflight 集合已含本条目"，两者由 start 的相邻两行同步建立，不存在中间态。
   */
  started: boolean;
}

/**
 * 构造引擎级受控异步运行时（§10.2，F-54 的调度入口 / F-64 的装配点）：§5.3 引擎工厂在装配期调用一次，
 * 产出的同一实例被 createContext 投影进每个 ctx.asyncRuntime（Object.is 恒真），并额外以
 * AsyncRuntimeInternal 形态暴露 registerExecution 与 dispose。不同引擎各持一张队列与去重表——
 * 模块级单例会让同进程的多个引擎（主线程 + Worker、多租户共享进程）串台，§7.7 与规则 3 的
 * "禁止跨租户合并"同时失守；每执行一套队列又会让 maxAsyncConcurrency 退化成"每次执行的并发"。
 *
 * 内部状态分六张表 + 一条 FIFO 队列：归属键表（active / execKey）、执行额度表、执行状态表、
 * 分桶计数表、去重表。配额两层取更严（规则 2）：进程层用 engineLimits 的全局在飞计数，
 * 执行层按 executionId 分桶用该执行自己的 limits；任一层超限报同一个 ASYNC_BUDGET_EXCEEDED，
 * 规则 2 要求的"由 §13.1 Trace 标注触发层"在本实现里没有落点（见 budgetExceeded）。
 * 并发计数不进 BudgetConsumer——附录 D.2 的记账公式
 * 没有异步项，塞进账本只会多出一个无法复核的 stats 字段（规则 2 末段）。
 * 本文件不做的事：不推导 timeoutMs 的最小值组合（规则 1 的 min 在调用方 limits 合成里做）、
 * 不算缺省 dedupeKey（规则 3 的键含参数序列化，只有解释器算得出）、不写 Trace 也不推 version（规则 5、9
 * 的落地属解释器与平台侧，依赖图按 ADR-0001 不在第一阶段）。
 *
 * @param engineLimits 引擎生效上限，取 async-read Profile 的 effectiveLimits 结果（§5.3 装配值，
 *                     构造期定死、运行期不得放宽）；本函数只用它的 maxAsyncConcurrency 与 maxAsyncTasks
 *                     两项作进程层阈值，其余字段忽略。异步额度为 0 等价于禁用异步（ADR-0002 第 7 条推论）
 * @param clock 引擎的时钟注入函数，与 createContext 给 budget 的是同一只（§5.3 EngineOptions.clock「仅测试注入」）。
 *              它是本运行时超时判定的**唯一时间源**：start 取一次 startedAt，此后每次判定现算
 *              `clock() - startedAt`，与 budget.throwIfAborted 的 elapsedMs 同源。
 *              setTimeout 只承担"到点唤醒"，不再是权威——否则假时钟推不动 TIMEOUT，
 *              同一引擎里账本按假时钟判超时、异步按真实定时器判超时，两条口径会互相矛盾（§18.5 四端比对）。
 *              推论：假时钟冻结时异步超时也不触发（与账本冻结时钟不报 TIMEOUT 同构），
 *              用例因此可以确定性地把假时钟推过 deadline 来驱动 TIMEOUT，不必依赖真实定时器
 * @returns AsyncRuntimeInternal：闭包持有的可变运行时，内部没有周期定时器（只有每任务一次的超时 setTimeout），
 *          生命周期 = 引擎，必须靠 dispose 收尾，否则已 begin 未 end 的表项随引擎常驻
 */
export function createAsyncRuntime(engineLimits: ExecutionLimits, clock: () => number): AsyncRuntimeInternal {
  const active = new Map<string, string>();          // (tenantId, expressionId) → executionId
  const execKey = new Map<string, string>();         // executionId → 归属键
  const execLimits = new Map<string, ExecutionLimits>();
  const execState = new Map<string, {
    /**
     * 取消标志位：begin 建表时写 false，此后由**宿主取消源**置 true——三个写入点都在取消传播路径上：
     * start 里宿主 signal 已 aborted 的立即中断分支、start 挂的 onExternalAbort 单向转发监听器、
     * pump 出队时发现 signal 已 aborted（或运行时已 disposed）的放弃分支。
     * 为什么必须写它：canCommit 的契约是"仍是当前有效执行、且未取消/未超时"（§10.2 规则 9），
     * 漏写会让 `!state.cancelled` 这一合取项恒真——宿主已经取消的执行仍能提交结果，
     * 规则 4 的"过期/取消结果静默丢弃"只剩取代与超时两条腿，取消那条腿是装饰。
     * 与 timedOut 的分工：超时走 fireTimeout 置 timedOut（结算码选 TIMEOUT），取消置 cancelled（选 CANCELLED），
     * 两枚都只在本闭包内读写，不对外暴露；dispose 不必置位——disposed 已让 canCommit 短路，且 execState 随即清空。
     */
    cancelled: boolean;
    /**
     * 超时标志位：begin 建表置 false，start 挂的定时器到点后在 abort 之前置 true——§10.2 规则 1
     * "先中断再返回"的归因顺序依赖这一次写入。消费者是竞速分支的结算码选择器：true 报 TIMEOUT，
     * false 报 CANCELLED。若 start 时该行已不存在（漏 begin 或 end 先于 start），置位落空，
     * 超时会被结算成 CANCELLED。
     */
    timedOut: boolean
  }>();
  const execCounts = new Map<string, {
    /**
     * 已 start 未 settle 的任务数，单位"条"。加在 start 第一行、减在 settle，严格配对；与进程级
     * processInflight 一起对 maxAsyncConcurrency 做两层取严（D.1 该行 async-read 为 8，其余五个
     * Profile 恒 0，即同步 Profile 禁用异步——ADR-0002 第 7 条推论）。漏减会让该执行永久占用
     * 执行层额度，兜底只有 end 的整桶删除。
     */
    inflight: number;
    /**
     * 已入队未启动的任务数，单位"条"。schedule 入队加、pump 出队减，与 inflight 之和计入
     * maxAsyncTasks（D.1 该行 async-read 为 32），判定取 ≥ 即拒。已知粗糙处：条目排队期间所属
     * 执行先 end 删桶，pump 会懒建空桶把它减成负值——不影响并发判定（只看 inflight 与进程计数），
     * 仅残留一个表项到下次同名 end。
     */
    queued: number
  }>();
  const dedupe = new Map<string, Promise<Result<unknown>>>();
  const queue: QueueEntry[] = [];
  const inflight = new Set<QueueEntry>();
  let processInflight = 0;
  let disposed = false;

  /**
   * 取某执行的分桶并发计数，首次访问懒建（§10.2 规则 2 的执行层记账）。
   * 返回的是表内对象本身而非副本，调用方直接加减即完成记账；漏配对会让该执行一直占额度，
   * 兜底只有 end 的整桶删除与 dispose 后"不再接受任何调度"，故计数必须在 settle 里成对回退。
   *
   * @param executionId 执行标识，与 registerExecution / begin 同源；空串也只是一个普通桶键
   * @returns 可变桶对象：inflight 是已 start 未 settle 的任务数，queued 是已入队未启动的任务数
   */
  function counts(executionId: string): {
    /**
     * 在飞计数（已 start 未 settle 的任务条数）。返回的是表内对象本身而非快照——start / settle /
     * schedule 就地加减即完成记账，因此读数含同批其他路径的瞬时改动，调用方不得把它当只读观测
     * 缓存跨帧使用。形状与 execCounts 的行类型同构，就地内联、不另立命名类型。
     */
    inflight: number;
    /**
     * 排队计数（已入队未启动的任务条数）。同为可变引用：schedule 队尾加一与 pump 出队减一
     * 都落在这里；end 删桶后本函数会懒建回 0/0 空桶，减到负值的已知路径见 execCounts 行注释。
     */
    queued: number
  } {
    let c = execCounts.get(executionId);
    if (!c) { c = { inflight: 0, queued: 0 }; execCounts.set(executionId, c); }
    return c;
  }

  /**
   * 取该执行的执行层上限（规则 2 的两层配额之一）。未 registerExecution 的执行回落到引擎生效 limits，
   * 效果是执行层不再比进程层更严——两层仍取更严者，故不会因此放宽总额度，只是丢掉按执行收紧的能力。
   *
   * @param executionId 执行标识；不在额度表内即走缺省分支
   * @returns 该执行登记过的 ExecutionLimits，缺省为构造期传入的 engineLimits（引用同一对象，不作拷贝）
   */
  function limitsOf(executionId: string): ExecutionLimits {
    return execLimits.get(executionId) ?? engineLimits;
  }

  /**
   * 把某执行标记为已取消（§10.2 规则 9 的提交闸门输入之一）。
   *
   * 为什么按 executionId 而不是按任务条目置位：canCommit 的判定对象是**执行**，
   * 宿主取消的语义也是"这次执行不要了"，同一执行的其余在飞任务随后也会被同一 signal 转发中断；
   * 只标记单条任务会让闸门在"部分任务已取消"时仍然放行，规则 4 的丢弃语义出现漏洞。
   * 状态行不存在（漏 begin，或 end 已先删表）时静默返回：canCommit 对不存在的行本就回 false，
   * 在这里懒建一行反而会让"未登记"与"已取消"两种状态混淆。
   * 本函数只写状态位，不 abort、不结算——中断与投递仍由调用点原有的 controller.abort / resolve 负责，
   * 避免把"撤提交权"与"中断请求"两件事耦合进一个副作用函数。
   *
   * @param executionId 被取消的执行标识，与 begin / schedule 同源
   */
  function markCancelled(executionId: string): void {
    const state = execState.get(executionId);
    if (state) state.cancelled = true;
  }

  /**
   * 构造额度拒绝结果（§10.2 规则 2 的统一出口）。进程层与执行层任一到顶都回同一个码，附录 E 不为此增设错误码，
   * 该码 retryable 为 true（降量后可重试）。
   * 与规则 2"由 §13.1 Trace 标注触发层"相比本实现有缺口：运行时不持有 TraceRecorder，message 固定、
   * details 不填，两层在结果上不可区分——只能靠调用方自己的额度读数反推（属偏差，已进交付报告）。
   *
   * @returns 恒为 Result 的 error 分支：码 ASYNC_BUDGET_EXCEEDED、phase 为 execute；
   *          details 与 span 都不填——执行 id 与租户不进用户可见文案（§13.2 规则 3 的 details 只收标量）
   */
  function budgetExceeded(): Result<never> {
    return err(makeError('ASYNC_BUDGET_EXCEEDED', 'execute', 'async concurrency/task budget exceeded'));
  }

  /**
   * 真正启动一个任务：规则 8 的第 ④ 步在此发生——run(entry.controller.signal) 是唯一能触发宿主 execute 的位置。
   * 时序上先入账再发起（inflight 集合 + 进程计数 + 执行层分桶），保证 run 回调内部若回头调 schedule
   * 也能看见自己；随后挂三件事：超时唤醒定时器（到点先问注入时钟，过期才置 timedOut 再 abort，
   * 满足规则 1 的"先中断再返回"）、宿主 signal 的单向转发、以 entry 自有控制器为源的 abort 竞速 Promise。
   * 超时与取消靠 Promise.race 抢先结算，不等宿主 Promise 落定——宿主若不响应 abort，请求会继续在后台跑，
   * 但本运行时侧的额度与去重表项已在 settle 里摘除。
   * 两条不精确处如实记录：一是 run 同步抛异常时按 RUNTIME_ERROR 结算且不冒泡；二是若 end 先于超时删掉了
   * 状态表项（state 为空），**竞速分支**仍会 abort 但结算码退化为 CANCELLED 而非 TIMEOUT
   * （落定分支不受此影响：它直接按 expired() 判，不读状态表）。
   * 本函数不做 §9.1 值校验、不判提交闸门（规则 8 第 ⑤ 步与规则 9 都在解释器侧）。
   *
   * @param entry 由 schedule 构造的队列条目；调用前必须已通过两层并发判定且未 disposed，
   *              否则其计数会与分桶表失配；entry.timeoutMs 是相对 start 时刻的时长上限，
   *              既进 setTimeout 作唤醒间隔，也进 expired() 作判定阈值；≤0 时下一个宏任务即判过期
   */
  function start(entry: QueueEntry): void {
    entry.started = true;
    inflight.add(entry);
    processInflight++;
    counts(entry.executionId).inflight++;
    const state = execState.get(entry.executionId);
    /**
     * 超时判定的时间源与判定式（§10.2 规则 1）。
     *
     * startedAt 只在 start 取一次，expired() 每次现算，口径与 budget 的 `clock() - startedAt` 同源；
     * 比较符刻意用 `>=` 而不是账本那样的严格大于：账本在节点边界轮询，晚一毫秒无妨；
     * 这里是到点判定，Date.now 的毫秒分辨率会让 setTimeout 恰好落在 deadline 上，
     * 用 `>` 会判不到，而宿主 Promise 若永不落定，任务就挂死在在飞表里（额度也永不释放）。
     * setTimeout 降级为"唤醒"：到点先问时钟再决定是否 abort，所以假时钟冻结时不会误杀任务，
     * 假时钟推过 deadline 后由下面的落定分支判 TIMEOUT——两条路都经 fireTimeout，
     * 保证"先置 timedOut 再 abort"的顺序（规则 1 的归因依赖它，竞速分支据此选 TIMEOUT 而非 CANCELLED）。
     */
    const startedAt = clock();
    /**
     * 本任务是否已越过时长上限（§10.2 规则 1 的判定式）。每次现算而不缓存结论：
     * 注入时钟可在任意时刻被推进，缓存会让"到点"停在第一次求值的那一刻。
     * 两个消费点——唤醒定时器到点时、宿主 Promise 落定时——共用同一式，避免两条路口径分叉。
     * @returns 已耗时长 ≥ entry.timeoutMs 即 true；比较符取 >= 的理由见上方块注释
     */
    const expired = () => clock() - startedAt >= entry.timeoutMs;
    /**
     * 触发超时的唯一动作序列：先置状态位再中断底层请求（规则 1"到点必须先 abort 再返回 TIMEOUT"）。
     * 顺序不可调换——竞速分支的拒绝源读 state.timedOut 选码，先 abort 会让它读到 false 而误归因成 CANCELLED。
     * state 为空（漏 begin 或 end 先于超时）时置位落空，此时竞速分支退化为 CANCELLED，落定分支仍按 expired() 判 TIMEOUT。
     */
    const fireTimeout = () => {
      if (state) state.timedOut = true;
      entry.controller.abort();
    };
    /**
     * 构造超时结算结果。抽成函数是因为落定分支的成功腿与拒绝腿都要投递同一枚错误，
     * 内联两份会让 message/phase 随改动漂移；码与 phase 按附录 E 的 TIMEOUT 行（retryable=true）。
     * @returns Result 的 error 分支，供 settle 直接投递
     */
    const timeoutResult = () => err(makeError('TIMEOUT', 'execute', 'async task timed out'));
    const timer = setTimeout(() => { if (expired()) fireTimeout(); }, entry.timeoutMs);
    /**
     * 宿主取消到内部取消的单向转发监听器（§10.2 规则 1、§7.6.1 规则 4 的取消传播）。
     * 以 once 挂载并在 settle 里显式摘除，避免长命宿主 signal 上堆积已结算条目的监听器。
     * 反向不成立：超时或 dispose 只动 entry.controller，不回写宿主 signal——
     * 宿主同一 signal 上的其他下游不受本运行时支配。
     */
    const onExternalAbort = () => { markCancelled(entry.executionId); entry.controller.abort(); };
    if (entry.signal.aborted) { markCancelled(entry.executionId); entry.controller.abort(); }
    else entry.signal.addEventListener('abort', onExternalAbort, { once: true });

    /**
     * 任务的唯一收口点：把资源侧清理与结果侧交付绑成一次不可分割的动作，四条结算路径
     * （正常解析 / 竞速拒绝 / run 同步抛 / dispose 触发的 abort）都必须经过它，缺一即漏计数。
     * 清理顺序有讲究：先摘定时器与宿主监听（防止已结算条目再被 abort 二次触发），再出集合、进程计数与
     * 执行层分桶，
     * 然后按 dedupeKey 摘合并表项（此后同键新请求会另起任务），最后 resolve 并立刻 pump 唤醒队首——
     * 让位与交付同帧完成，排队任务不必等一个宏任务才补上释放出的并发额度。
     * 注意去重表按"键"而非"条目"删：共享同一 Promise 的跟随方不会再走一次 settle。
     *
     * @param r 已定形的 Result：成功携带 race 出来的宿主值，失败携带 TIMEOUT / CANCELLED /
     *          RUNTIME_ERROR / 调用方抛出的诊断对象；本函数不改写它，只负责投递
     */
    const settle = (r: Result<unknown>) => {
      clearTimeout(timer);
      entry.signal.removeEventListener('abort', onExternalAbort);
      inflight.delete(entry);
      processInflight--;
      const c = counts(entry.executionId);
      c.inflight--;
      if (entry.dedupeKey !== undefined) dedupe.delete(entry.dedupeKey);
      entry.resolve(r);
      pump();
    };

    let p: Promise<unknown>;
    try {
      p = entry.run(entry.controller.signal);
    } catch (e) {
      settle(err(makeError('RUNTIME_ERROR', 'execute', 'async function threw')));
      return;
    }
    // 超时/取消 race：到点先 abort 再返回（规则 1），不等宿主 Promise settle
    const aborted = new Promise<never>((_, reject) => {
      /**
       * 竞速分支的拒绝源：控制器一旦被 abort（超时、宿主取消、dispose 三种来路）就以诊断对象 reject，
       * 使 Promise.race 立刻定负——这是"到点先中断再返回、不得只返回不中断"（规则 1）的实现点。
       * 码的取舍按状态表里的 timedOut 单点判定，超时优先于取消；两条 message 供 §13.1 复盘区分。
       */
      const h = () => reject(makeError(state?.timedOut ? 'TIMEOUT' : 'CANCELLED', 'execute',
        state?.timedOut ? 'async task timed out' : 'async task cancelled'));
      if (entry.controller.signal.aborted) h();
      else entry.controller.signal.addEventListener('abort', h, { once: true });
    });
    Promise.race([Promise.resolve(p), aborted]).then(
      value => {
        // 落定时再问一次时钟：假时钟推过 deadline 而真实定时器尚未唤醒时，这里是唯一能判到超时的点。
        // 顺序仍是规则 1 的"先中断再返回"——先 fireTimeout（置位 + abort）再投递 TIMEOUT。
        if (expired()) { fireTimeout(); settle(timeoutResult()); return; }
        settle(ok(value));
      },
      x => {
        if (expired()) { fireTimeout(); settle(timeoutResult()); return; }
        if (typeof x === 'object' && x !== null && 'code' in x && 'phase' in x) {
          settle(err(x as import('../errors/diagnostic').ExpressionError));
        } else {
          settle(err(makeError('RUNTIME_ERROR', 'execute', 'async function rejected')));
        }
      },
    );
  }

  /**
   * 队列推进：每次释放额度（settle）或 dispose 后调用，把队首能启动的都启动掉。
   * 判据与 schedule 完全同一条（两层并发取更严者），因此"入队时不满足、出队时被别人让出的额度救活"是同一把尺。
   * 队首不满足即 break 而不是继续扫描——刻意不做跨执行插队：否则额度紧张执行的队首会被后面的执行持续掏空，
   * 队列失去先进先出的可观测性，附录 D 的排队语义也无从断言。
   * 两条就地放弃的分支：宿主 signal 在排队期间已 aborted，或运行时已 disposed，都以 CANCELLED 结算并
   * 继续扫描下一条（它们不占 in-flight 额度，直接出队即可）。
   * 一处已知粗糙：若某条目排队期间所属执行先 end（桶被删），本函数会懒建一个空桶再把 queued 减到负值——
   * 不影响判定（并发条件只看 inflight 与进程计数），但会残留一个表项直到下次同名 end，不会跨执行误判。
   */
  function pump(): void {
    while (queue.length > 0) {
      const next = queue[0];
      const el = limitsOf(next.executionId);
      const c = counts(next.executionId);
      const concOk = processInflight < engineLimits.maxAsyncConcurrency && c.inflight < el.maxAsyncConcurrency;
      if (!concOk) break;
      queue.shift();
      c.queued--;
      if (next.signal.aborted || disposed) {
        // 排队期间被取消同样要撤提交权：这条任务从未 start，走不到 start 里的两个取消写入点
        markCancelled(next.executionId);
        next.resolve(err(makeError('CANCELLED', 'execute', 'async task cancelled before start')));
        continue;
      }
      start(next);
    }
  }

  return {
    /**
     * 实现体（契约见 AsyncRuntime.begin，§10.2 规则 9）：以 JSON 编码的 [tenantId, expressionId] 作归属键，
     * 后到者直接覆盖 active 表项——被取代者就此失去提交权，本方法不 abort 它的在飞任务、
     * 也不清它的分桶计数（资源继续按自然结算释放，规则 2 的记账因此不受取代影响）。
     * 同一 executionId 重复 begin 会把 timedOut 一并重置，调用方不得在超时后再重登同一 id。
     *
     * @param {executionId,tenantId,expressionId} 三元组解构：executionId 是本次执行的一次性标识，
     *        tenantId 与 expressionId 合成归属键。tenantId 必须来自可信上下文（§7.7，DSL 不可指定），
     *        给错会让两次不同租户的执行互相取代，把闸门变成跨租户干扰点
     */
    begin({ executionId, tenantId, expressionId }) {
      const key = JSON.stringify([tenantId, expressionId]);
      active.set(key, executionId);
      execKey.set(executionId, key);
      execState.set(executionId, { cancelled: false, timedOut: false });
    },
    /**
     * 实现体（契约见 AsyncRuntime.end）：先反查归属键，只在 active 仍指向本 executionId 时才删——
     * 被取代的旧执行收尾时不得把取代者的登记一起删掉（T2-ASYNC-06 ③ 的反向断言）。
     * 其余四张表按 executionId 无条件清理；表里没有就是空操作，所以本方法可重复调用。
     * 刻意不清 in-flight 集合与进程级计数：它们由各自的 settle 收口，此处抢先删除会让计数失配。
     *
     * @param executionId 待注销的执行标识；从未 begin / register 过的 id 直接返回，不报错
     */
    end(executionId) {
      const key = execKey.get(executionId);
      if (key !== undefined && active.get(key) === executionId) active.delete(key);
      execKey.delete(executionId);
      execState.delete(executionId);
      execLimits.delete(executionId);
      execCounts.delete(executionId);
    },
    /**
     * 实现体（契约见 AsyncRuntimeInternal.registerExecution）：只写一张执行额度表，不做校验也不建桶——
     * 桶由 counts 在首次记账时懒建，避免 createContext 为每个执行（含纯同步执行）预留两条空表项。
     * 由引擎在 createContext 成功路径上调用，因此注册时机恒早于该执行的任何 begin / schedule。
     *
     * @param executionId 新执行的标识；与后续 begin 不同源会让该执行永远按引擎额度算执行层上限
     * @param limits 该执行的生效上限，整体引用保存（不逐字段拷贝），故运行期改写会立刻影响判定；
     *               实际调用方传的是 effectiveLimits 的新建对象，不存在共享可变引用
     */
    registerExecution(executionId, limits) {
      execLimits.set(executionId, limits);
    },
    /**
     * 实现体（契约见 AsyncRuntime.schedule，§10.2 规则 8 第 ③ 步）。四道闸门按固定顺序判，
     * 且全部以 Result 的 error 分支返回、从不 reject：disposed → ENGINE_DISPOSED；
     * 宿主 signal 已 aborted → CANCELLED；命中去重表 → 直接共享在飞条目的 Promise；
     * 两层任务额度（进程层 processInflight + queue.length 对 engineLimits，执行层 inflight + queued
     * 对该执行 limits，边界取 ≥ 即拒）任一到顶 → ASYNC_BUDGET_EXCEEDED。
     * 额度判定刻意在构造条目之前，被拒的请求不留任何表项；并发有余立即 start，否则入 FIFO 队尾。
     * 去重命中有一处必须知道的语义：跟随方拿到的是发起方的 Promise，自己不再建条目，
     * 于是它的 signal 与 timeoutMs 都不参与竞速，命运完全跟随发起方——取消由跟随方自己的
     * canCommit 闸门兜住（规则 4），合并键含 tenantId 故天然不跨租户（规则 3，§7.7）。
     * 另注：本方法不校验该 executionId 是否 begin 过，未登记照样调度，只是结果永远提交不了（规则 9）；
     * 四条早退路径都在建条目之前返回，不入队列、不进去重表——只有额度判定会懒建该执行的计数桶，随 end 删除。
     *
     * @param task 调度描述（executionId 决定额度分桶与归属、dedupeKey 决定合并、signal 为单向取消源、
     *             timeoutMs 已由调用方取三者最小值）；空 dedupeKey 串会成为一个合法合并键，缺省请传 undefined
     * @param run 启动回调，只在 start 内被调一次（同条目不会重放），收到的是运行时自建的控制器 signal
     * @returns Promise<Result<T>>：成功分支是 run 的解析值原样透传（Core 不复校，值校验在解释器解包后，
     *          规则 8 第 ⑤ 步）；失败分支见上述四个码，另加 TIMEOUT / RUNTIME_ERROR。
     *          永不 reject，也永不悬空——dispose 会把排队与在飞条目全部结算掉
     */
    schedule<T>(task: {
      /**
       * 四道闸门与记账的定位参数（契约见 AsyncRuntime.schedule）：limitsOf 取执行层上限、
       * counts 取分桶，条目构造后 start / settle / pump 都按它回表。实现不因"未 begin"拒绝——
       * 照常调度，结果只是无处提交；同一 id 的调度在 end 注销后仍可再来，桶会被懒建。
       */
      readonly executionId: string;
      /**
       * 第二道闸门的查表键：非 undefined 才查 dedupe 表，命中即原样返回在飞条目的 Promise
       * （早于额度判定，被合并的请求不占额度、不建条目）；未命中则把新建条目的 Promise 写表，
       * 由 settle 按"键"而非"条目"摘除。undefined 全程不触表。
       */
      readonly dedupeKey?: string;
      /**
       * 第二道闸门读一次 aborted（已置位 → CANCELLED 早退，先于去重与额度判定）；随后原样存入
       * QueueEntry，由 start 决定挂监听还是立即中断。排队期间被 abort 不追改本方法已返回的
       * Promise——放弃发生在 pump 出队处，届时以 CANCELLED 结算。
       */
      readonly signal: AbortSignal;
      /**
       * 原样拷入 entry.timeoutMs，进 start 的 setTimeout，单位毫秒；本实现不校验、不取小
       * （min 在上游 limits 合成完成，见接口侧注释），≤0 即下一个宏任务超时。
       */
      readonly timeoutMs: number;
    }, run: (signal: AbortSignal) => Promise<T>): Promise<Result<T>> {
      if (disposed) {
        return Promise.resolve(err(makeError('ENGINE_DISPOSED', 'execute', 'engine disposed')));
      }
      if (task.signal.aborted) {
        return Promise.resolve(err(makeError('CANCELLED', 'execute', 'execution cancelled')));
      }
      if (task.dedupeKey !== undefined) {
        const shared = dedupe.get(task.dedupeKey);
        if (shared) return shared as Promise<Result<T>>; // 同键在飞合并（规则 3）
      }
      const el = limitsOf(task.executionId);
      const c = counts(task.executionId);
      const processTotal = processInflight + queue.length;
      const execTotal = c.inflight + c.queued;
      if (processTotal >= engineLimits.maxAsyncTasks || execTotal >= el.maxAsyncTasks) {
        return Promise.resolve(budgetExceeded());
      }
      const controller = newAbortController();
      const entry: QueueEntry = {
        executionId: task.executionId,
        dedupeKey: task.dedupeKey,
        signal: task.signal,
        timeoutMs: task.timeoutMs,
        run: run as (signal: AbortSignal) => Promise<unknown>,
        resolve: () => {},
        controller,
        started: false,
      };
      const promise = new Promise<Result<unknown>>(resolve => { entry.resolve = resolve; });
      if (task.dedupeKey !== undefined) dedupe.set(task.dedupeKey, promise);
      const canStart = processInflight < engineLimits.maxAsyncConcurrency && c.inflight < el.maxAsyncConcurrency;
      if (canStart) {
        start(entry);
      } else {
        c.queued++;
        queue.push(entry);
      }
      return promise as Promise<Result<T>>;
    },
    /**
     * 实现体（契约见 AsyncRuntime.canCommit，规则 4、9 的提交闸门）：四条 false 依据依次是
     * disposed、归属键当前登记不是本 id（含从未 begin 与已被取代两种）、状态表里记到过取消、记到过超时。
     * cancelled 位由 markCancelled 在三个宿主取消传播点写入（start 的立即中断分支、onExternalAbort 转发、
     * pump 出队时的放弃分支），因此"被取消的执行闸门变 false"是真实可达的判定，不再是恒真合取项。
     * 刻意不含的一条：超时或 dispose 引发的 abort **不**置 cancelled——它们各有 timedOut 与 disposed 两条
     * 独立依据，混写会让"取消"与"超时"在闸门上不可区分，规则 1 的归因顺序也就无从复核。
     *
     * @param executionId 待判定的执行标识，必须是本引擎 begin 过的同一 id；传空串只会命中"未登记"
     * @returns 仍有提交资格为 true；被取代、已取消、已超时、已注销或引擎已 dispose 为 false，
     *          调用方据此静默丢弃结果并只记 Trace（规则 4 明确不得报错）
     */
    canCommit(executionId) {
      if (disposed) return false;
      const key = execKey.get(executionId);
      if (key === undefined || active.get(key) !== executionId) return false;
      const state = execState.get(executionId);
      return state !== undefined && !state.cancelled && !state.timedOut;
    },
    /**
     * 实现体（契约见 AsyncRuntimeInternal.dispose，§5.3 生命周期约束）：先置 disposed 让闸门与后续
     * schedule 立刻关闭，再分两条路收尾——排队条目就地以 CANCELLED 结算（它们从未 start，没有计数要回退，
     * 但其 queued 水位不回收，随实例整体作废），在飞条目只 abort 交由自身 settle 路径结算，
     * 于是每个 Promise 都有归宿、不留悬空（§5.3 明文，规则 1 的"先中断再结算"）。
     * 清表覆盖 active / execKey / execState / dedupe 四张跨执行状态；in-flight 集合与分桶计数表、
     * 额度表刻意留着等各自的 settle 收尾，dispose 后这些残留不再被任何判定读取。
     * 幂等：重复调用只重跑一遍空循环，不抛错（§5.3 生命周期第一条）。
     */
    dispose() {
      disposed = true;
      for (const entry of queue) {
        entry.controller.abort();
        entry.resolve(err(makeError('CANCELLED', 'execute', 'engine disposed')));
      }
      queue.length = 0;
      // 在飞任务：先 abort，由其 settle 路径结算（不得留悬空 Promise，§5.3）
      for (const entry of inflight) entry.controller.abort();
      active.clear();
      execKey.clear();
      execState.clear();
      dedupe.clear();
    },
  };
}