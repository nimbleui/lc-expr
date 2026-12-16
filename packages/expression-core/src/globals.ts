/**
 * 宿主标准能力的最小全局声明（模块增强，随 dist 声明一起分发）。
 * expression-core 不依赖 DOM/Node 类型（§15），但定时器与 AbortController/AbortSignal
 * 是浏览器与 Node 共有的标准能力；这里只声明用到的最小面。
 * 构造器经 globalThis 结构化取用（不声明 var，避免与 @types/node 的变量声明冲突）。
 */
declare global {
  /**
   * 宿主延迟执行的最小面：全仓唯一消费点是 `runtime/asyncRuntime.ts` 的 start()，
   * 用于 §10.2 规则 1「到点必须先 abort 底层请求、再返回 TIMEOUT」的计时腿。
   * 返回类型写成 unknown 而不是 number / NodeJS.Timeout，是因为两者在浏览器与 Node 里本就不同名，
   * 本模块只把句柄原样交回 clearTimeout，不解读它（§15：Core 不依赖 DOM lib 与 @types/node）。
   * 这里不声明 setTimeout 的额外实参重载——Core 的回调一律用闭包捕获状态。
   *
   * @param callback 到点执行的闭包；asyncRuntime 用它置 timedOut 标记并 abort 该任务的子 controller。
   *                 抛异常时按宿主未捕获异常处理（本层不做 try/catch），故回调内部必须自洽
   * @param ms 延迟毫秒数。唯一来源是 schedule 透传的 `task.timeoutMs`，已按 §7.5.1 超时行取
   *           `limits.timeoutMs` 与 `SecurityPolicy.maxExecutionTime` 的最小值；本层不复核上限，
   *           0 或负值按宿主语义即刻触发（表现为每次异步调用立刻 TIMEOUT），不报错
   * @returns 不透明的取消句柄，只能回传给 clearTimeout；本模块不假设它是数字
   */
  function setTimeout(callback: () => void, ms: number): unknown;
  /**
   * 撤销 setTimeout 排定的任务；异步任务 settle 时（成功、失败、超时、取消）都必须调用一次，
   * 否则每个已完成的任务都会留着一枚到点后仍会 abort 已结算 controller 的空转定时器（§10.2 规则 1 的泄漏面）。
   *
   * @param handle setTimeout 的原样返回值。传非本模块产出的值时行为由宿主决定（静默忽略居多），
   *               因此调用方必须把句柄保存在与任务同生命周期的局部变量里
   */
  function clearTimeout(handle: unknown): void;

  /**
   * 取消信号的最小面声明。在本包的编译视角里这是新建的全局类型而非对宿主 lib 的增强——
   * 根 tsconfig 的 lib 只有 es2022、本包 `types: []`，既没有 lib.dom 也没有 @types/node（§15）。
   * 刻意只声明三个成员：reason、throwIfAborted、onabort 与 Event 形参一律不给——
   * 用了就编不过，比"声明了但四端语义不齐"安全（§18.5 的一致性靠收窄取值面来保证）。
   * 消费面只有 §5.2 的取消控制点与 §10.2 规则 1 的异步竞速；宿主应用若同时加载 DOM 类型，
   * 成员按声明合并成重载，不改变 Core 内的判据。
   */
  interface AbortSignal {
    /**
     * 是否已置位——本模块唯一被读的布尔事实。读取点有五处，且每处都是**先读布尔、再决定是否订阅**：
     * budget.throwIfAborted（已置位即 CANCELLED，且这道判定排在超时之前）、asyncRuntime 的
     * schedule 入口拒单、宿主 signal 到任务子 controller 的转发、竞速分支的即时 reject、
     * 以及调度器出队时的"未开始即已取消"。原因是 'abort' 只在状态跃迁时派发：对已置位的信号
     * 再 addEventListener 永远收不到回调，漏读这一位会让已取消的执行继续跑完（§10.2 规则 1）。
     * 只有布尔、没有 reason：Core 只消费"已取消"这一事实，取消原因不进 §9.1 值域也不进诊断字段。
     */
    readonly aborted: boolean;
    /**
     * 订阅取消事件。`type` 的字面量收窄到 'abort' 就是本声明存在的理由：
     * Core 只消费 AbortSignal 的取消语义（§5.2 `ExecutionContext.signal`、§10.2 规则 1），
     * 其余事件类型一旦出现就会把"信号"当成宿主事件总线用，属越界能力，宁可不声明。
     * 消费点有两处：asyncRuntime 把外部 signal 转发到任务子 controller，以及超时/取消的 race 分支。
     *
     * @param type 恒为 'abort'；其它事件名在本声明下不可编译
     * @param listener 同步回调，签名无 Event 参数——Core 只关心"已取消"这一事实，不读取消原因
     * @param options 只用到 `once`。Core 一律传 `{ once: true }`：race 分支与转发分支都可能多次触发，
     *                不去重会让同一个异步任务的 settle 被回调多次；省略则由调用方负责 removeEventListener
     */
    addEventListener(type: 'abort', listener: () => void, options?: {
      /**
       * 订阅选项里唯一被声明的字段：置真表示首枚 'abort' 派发后由宿主自动摘除本监听器。
       * 写入方是 asyncRuntime 的两处挂载点（宿主 signal 到任务子 controller 的单向转发、
       * 超时与取消的竞速 reject 源），两处都恒传 true，从不写 false 也从不省略——
       * 一个异步任务的 abort 可能有多条来路（宿主取消、定时器到点、dispose），不去重就会
       * 反复触发回调；竞速那一侧的第二次 reject 被 Promise 语义白吞，但转发那一侧的第二次
       * `controller.abort()` 会落在已结算的条目上，属可避免的额外派发。
       * 标准里同层的 capture、passive、signal 三枚字段刻意不声明：本包 lib 只有 es2022，
       * §15 又禁止依赖 DOM 与 @types/node，而这几项在浏览器与 Node 的实现面并不齐平，
       * 声明出来就是给"四端语义不一致"开许可（§18.5 靠收窄取值面保一致）。
       * 省略本字段等价于 false，此时退订责任回到调用方——settle 里那次 removeEventListener
       * 正是与显式 once 成对的兜底，两条路径都缺了就会往长命的宿主 signal 上堆监听器。
       */
      once?: boolean
    }): void;
    /**
     * 退订取消事件，与 addEventListener 成对出现在 settle 里；漏退订的后果不是报错而是
     * 每次执行往同一个长寿命 signal 上叠监听器（宿主可能给出 MaxListeners 警告并拖慢 abort）。
     *
     * @param type 必须与注册时同字面量 'abort'，否则退订无效且静默成功
     * @param listener 必须与注册时是**同一个函数引用**——箭头表达式的每次新建都退不掉，
     *                 故 asyncRuntime 把回调存进局部常量 onExternalAbort 后再成对注册/退订
     */
    removeEventListener(type: 'abort', listener: () => void): void;
  }

  /**
   * 取消器构造器的最小面声明，与上面的 AbortSignal 同一口径（本包 lib 只有 es2022，§15）：
   * 只有 `signal` 与无参 `abort()`，不提供 reason 参数——宿主语义差异大，而 Core 只用布尔事实。
   * 全仓不直接 `new AbortController()`，一律经本文件的 `newAbortController()` 从 globalThis
   * 结构化取用，让"宿主缺该能力"在首次取用时暴露而不是 import 期就炸。
   * 两个消费场景：asyncRuntime 给每个在队任务一个子 controller（超时、宿主取消、dispose 三条来路
   * 都收敛到它），以及 interpreter 的 neverAbortedSignal（同步函数填 FunctionContext.signal 的常量）。
   */
  interface AbortController {
    /**
     * 该 controller 对应的信号对象，构造后恒为**同一实例**（不是每次读新建），因此可以先取引用挂载
     * 监听、再在另一处 abort——asyncRuntime 的取消转发与竞速 reject 读的正是同一枚，缺一侧都收不到。
     * 初值 `aborted` 为 false；`abort()` 之后恒 true 且不可复位，即一个 controller 只服务一次取消，
     * 没有"取消再恢复"的语义。传播是单向的：超时与 dispose 只动任务子 controller 的 signal，
     * 不回写宿主传入的 signal，宿主同上的其他下游不受本运行时支配（§10.2 规则 1）。
     */
    readonly signal: AbortSignal;
    /**
     * 置位取消。幂等：已 aborted 再调不报错、不重复派发事件。
     * 调用后 `signal.aborted` 恒为 true 并同步派发 'abort'，§10.2 规则 1 的"先中断底层请求再返回 TIMEOUT"
     * 靠这一次派发把中断传到宿主侧；不声明 reason 参数（宿主差异大，且 Core 只用布尔事实）。
     */
    abort(): void;
  }
}

/**
 * 取宿主 AbortController 构造器并新建一个实例（浏览器 / Node 18+ 均内置，Worker 与流程服务端同样可用）。
 * 刻意不从模块作用域直接引用全局构造器：本文件只声明 interface、没有 var 声明（见文件头），
 * 因此必须经 globalThis 结构化取用；这也让"宿主缺该能力"在第一次取用时暴露，而不是在 import 期就炸。
 * 两个消费点：asyncRuntime 的 schedule（每个在队任务一个子 controller，超时与外部取消都收敛到它），
 * 以及 interpreter 的 neverAbortedSignal（同步函数需要一个永不置位的 signal 填 FunctionContext.signal）。
 * 失败抛的是普通 Error 而非 ExpressionError：这属于运行环境不满足 §18.5 四端前提，
 * 不在附录 E 的码集里，也不该被 Result 的 error 分支咽掉（咽掉只会让表达式看起来"算错"）。
 *
 * @returns 新建的、尚未取消的 AbortController；其 signal.aborted 为 false，可安全传给 §6.2 FunctionContext
 *          与 §10.2 AsyncRuntime.schedule 的 signal 字段
 */
export function newAbortController(): AbortController {
  const g = globalThis as {
    /**
     * 宿主是否具备取消器能力，取值只有两种：宿主挂过构造器时是这个带构造签名的对象，
     * 缺能力（老式无 polyfill 的运行时）时是 undefined——本字段的可选项标记就是这条缺省通道，
     * 下一行的存在性判定是它唯一的消费点。
     * 为什么不直接用上面声明的全局 `AbortController`：那个 interface 描述的是"实例契约"、
     * 且在模块视角里始终存在，`globalThis.AbortController` 要么被推成非可选而骗过编译期、
     * 要么根本取不到，能力缺席就会推迟到 `new` 那一步才炸成宿主 TypeError，与本文件"首次取用时
     * 暴露而不是 import 期就炸"的口径相反。写成 `as` 断言内的匿名形状，是让这次运行期探测
     * 局部生效、不外泄成第二个导出类型（§15 的公共面里没有它）。
     * 内层只声明 `new (): AbortController`：宿主标准面上的静态 `abort()` 工厂与实例的其余成员
     * 一律不给，用了就编不过——比"声明了但四端语义不齐"安全。
     * 探测结果不缓存，每次调用重读 globalThis：宿主可能在稍后补挂 polyfill，
     * 缓存首个 undefined 会把可用环境永久误判为不可用。
     */
    AbortController?: { new (): AbortController }
  };
  if (!g.AbortController) throw new Error('AbortController is not available in this host');
  return new g.AbortController();
}

export {};