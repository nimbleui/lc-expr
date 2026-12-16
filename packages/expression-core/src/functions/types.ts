/**
 * 函数系统契约类型（§6.2 / §6.5）。
 * execute 与 executeHigherOrder 互斥（§6.5 规则 0）；
 * LambdaHandle 是编译期产出的不透明句柄，不进入 §9.1 值域、不参与值校验。
 */
import type { ExpressionProfile, ExpressionValue, NodeId, Result, TypeRef } from '../types';
import type { ExpressionError } from '../errors/diagnostic';
import type { BudgetConsumer } from '../runtime/budget';
import type { CapabilityView } from '../security/policy';

/**
 * 函数信任等级（§6.3.1 三级枚举），决定实现体的执行环境路由，同时是 §6.4 指纹的输入字段（附录 D.4）。
 *
 * `builtin`：随 Core 发布的官方函数，Core 进程内执行，独占声明 higherOrder 的资格（§6.5 决策）；
 * `platform`：平台受信任的服务端/客户端函数，平台受控运行时执行，须登记所有者/版本/权限/审计，
 *   Worker 内是否可见另由 rpcProxy 决定（§7.6.1），且禁止声明 higherOrder；
 * `isolated-extension`：附录 F 七项约束下的隔离执行，**V1.0 不开放注册**——AC-03 未收敛前
 *   该取值的定义在注册校验里被 `REGISTRY_INVALID`（`details.reason='ac-03-pending'`）整条拒绝，
 *   降级口径见 ADR-0001 第 2 节，故实际入库的快照只可能出现前两级。
 * 取值是字符串精确匹配，注册校验只放行上述三字面值（其余值 → `trust-invalid`）。
 */
export type FunctionTrust = 'builtin' | 'platform' | 'isolated-extension';

/**
 * 单个形参的声明（§6.2 元数据表的 `params` 行），注册校验器逐字段强制，非法声明在装配期整条拒绝。
 *
 * 强制的不变量（`registry.validateDefinition`）：同一函数内 name 唯一、`required` 必须是布尔、
 * `type` 必须是 §9.2 的 TypeRef 形状、`patternPolicy` 只允许 `literal`/`glob` 两值——
 * `regex` 不在取值域内（§7.3.1），JS 侧或反序列化绕过类型层时仍须运行时拒绝（`pattern-policy-invalid`）。
 * 本声明只描述"值参数"：lambda 位不由 TypeRef 的某个取值表达（§9.2 无 lambda 类型），
 * 而由 `higherOrder.paramIndexes` 的索引标记，故这里的 TypeRef 始终落在 §9.1 值域内。
 */
export interface FunctionParameter {
  /**
   * 形参名，只服务于诊断定位与静态判据，**不参与实参绑定**——DSL 没有具名实参语法（§3.1 全是位置调用），
   * 解释器一律按参数位下标取 `params[i]`。写入方是注册者，消费点两处：同函数内的唯一性判据
   * （`registry.validateDefinition` 的 `param-duplicate`）、错误的定位信息（项 4 的空值/类型不符把
   * 它写进 `details.param`，装配期的 `pattern-policy-invalid` 同理）。
   * 非字符串或重名都在装配期整条拒绝、函数不入库；大小写敏感，也不做 NFKC 归一（§4.2.2 的归一
   * 只作用于数据键与标识符，注册表名不在其列）。
   */
  name: string;
  /**
   * 该位的期望类型，取值域是 §9.2 的 TypeRef 形状（any / unknown / primitive / array / object / union，
   * 另有仅供签名使用的 function 与 promise 两腿）。消费点分两路：编译期 analyzer 按参数位取它做
   * 实参的 expectedType（§9.2 推导），运行期 interpreter 项 4 的 `argumentTypeOk` 据它拒类型不符
   * （`INVALID_ARGUMENT` + `details.param`）。
   * lambda 位不走值类型比对：命中 `higherOrder.paramIndexes` 的参数位在求值前就分流成
   * `LambdaHandle`，因此本字段在 lambda 位上只是文档性描述。实现现状需如实登记：标准库清单
   * （functions.manifest.json）把十个原语的 lambda 位声明成 `kind: 'function'` 的形状，
   * 与 §9.2"function 成员只用于函数签名"的口径靠在一起使用，不产生判定，也不被注册校验拒绝。
   * 形状非法（缺失或非对象）在注册期报 `param-invalid`。
   */
  type: TypeRef;
  /**
   * 该位是否必填。**没有宽松缺省**：`typeof p.required !== 'boolean'` 直接报 `param-invalid`，
   * 于是"漏写字段被当成可选参数放行"这条 fail-open 路径不存在。消费点三处：项 4 的个数判定
   * （实参数少于必填位数、或多于声明位数都判 `INVALID_ARGUMENT`，故必填位不可跳过而尾部可省略）、
   * 项 4 的空值判定（与 `nullable` 联合生效，见下一条），以及注册期与 `higherOrder.paramIndexes`
   * 的跨字段约束——lambda 位必须为 true，否则 `lambda-param-optional`（省略的箭头无从物化）。
   * 它进 §6.4 指纹：必填性改变调用合法性，属必须让存量产物失效的那类变更。
   */
  required: boolean;
  /**
   * 该位是否接受 null / undefined，缺省等价 false（`fingerprintOf` 显式按 false 归一，
   * 使"不写"与"写 false"得到同一指纹）。缺省方向是**收紧**：默认拒空值，符合 §7.5.1 的 fail-closed 取向。
   * 生效有前置条件——只有 `required: true` 的位才会被读它（interpreter 的判空条件是
   * `p.required && !p.nullable`），给可选位写 false 不改变任何行为；`any` / `unknown` 两档类型
   * 同样跳过判空（附录 A.7 的 `toString(null)` 一类是定义内语义），因此声明宽类型等于自愿放弃这道防线。
   * 注册校验不复检它的类型（只查 required），非布尔值按真值参与判定而不报错——属实现现状。
   */
  nullable?: boolean;
  /**
   * 模式串参数的处理策略（§7.3.1），取值域封闭为 `literal` 与 `glob` 两值，**`regex` 不是成员**：
   * V1.0 既不可声明也不可在运行期按正则处理（引入正则的前置条件见 §7.3.1 末段）。
   * 缺省等价 `literal`，方向是收紧：判据写成 `p.patternPolicy === 'glob'` 的正向匹配，
   * 漏写或写错都得不到"按模式解释"的能力。消费点只有运行期一处——值为 'glob' 且实参是字符串时
   * 才调 `ctx.budget.checkPattern()`，产出 `PATTERN_DENIED`（产生式之外的构造，不可重试）或
   * `PATTERN_TOO_COMPLEX`（规模超限，可重试）；`literal` 恒通过，这是 §7.3.1 的反向断言
   * （把 `*`、`?` 当非法字符拒绝等于把安全判定做成输入校验）。
   * 该字段是 §6.4 指纹的强制输入（D.4：两种策略的成本与拒绝行为不同）；越界取值——含 JS 侧或
   * 反序列化绕过类型层——在装配期报 `pattern-policy-invalid`（附 `details.param`）。
   */
  patternPolicy?: 'literal' | 'glob';
}

/**
 * 高阶函数的注册期声明（§6.5）：解释器据此做 lambda 位置准入、参数类型检查、回调预算与越权判定。
 *
 * 只有 `trust: 'builtin'` 的定义可以携带它（§6.5 决策），非 builtin 一律 `higher-order-trust` 拒绝；
 * 携带它就必须只提供 `executeHigherOrder`（§6.5 规则 0 的入口互斥，否则 `entry-mismatch`）。
 * 装配期逐字段强制的判据见 `registry.validateDefinition`：paramIndexes 非空且指向必填参数位、
 * arity ∈ 1|2|3、nested 恒 false、maxInvocations 有限非负、evaluationOrder 二值。
 * 注意 `argumentTypes` 与 `returns` 在装配期不做形状校验（登记为文档未强制项）：它们是编译期
 * §6.5 规则 2 与 §9.2 静态检查的输入，形状错误表现为 `TYPE_MISMATCH` 而非注册拒绝。
 */
export interface LambdaSpec {
  /**
   * 哪些参数位接收箭头函数，元素是 `FunctionDefinition.params` 的下标（不是源码实参下标）。
   * 消费点三处：编译期 analyzer 判箭头出现位是否被声明（未声明 → `LAMBDA_NOT_ALLOWED`，§6.5 规则 1）、
   * 运行期 interpreter 据此把该位物化成 `LambdaHandle` 而不是求值成值（§6.5 规则 0）、
   * 以及管道阶段的位序换算（注入首参占参数位 0，源码实参 i 对应参数位 i+1，两侧用同一偏移）。
   * 注册判据：非空整数数组、每项落在 `[0, params.length)`、命中位 `required` 必须为 true。
   * 判据全部走 `includes`，故它是集合语义：不排序、不去重，重复下标不报错也不额外提高预算。
   */
  paramIndexes: readonly number[];
  /**
   * 箭头体的形参个数，取值域 1 | 2 | 3，对应 §6.5 的 (item) / (item, index) / (acc, item) 三种回调形态。
   * 唯一判定发生在编译期：analyzer 比 `arg.params.length`，不等报 `LAMBDA_ARITY_MISMATCH`
   * 并带 expected/actual（§6.5 规则 2）；`LambdaInvoker.invoke` 刻意不复查个数——实参不足时对应形参
   * 自然绑为 undefined，多余实参被忽略，重复拒绝只会让四端在"谁先报错"上分叉。
   * 它与 `paramIndexes` 无必然联系（一个原语可有多个 lambda 位共用同一 arity），但约定
   * `argumentTypes` 的长度与它一致；短于 arity 时缺失位落为 unknown（见 argumentTypes 行）。
   */
  arity: 1 | 2 | 3;
  /**
   * 逐位传入 lambda 体的实参类型，索引与箭头的形参序对齐，是 §6.5 规则 2 的编译期输入。
   * 唯一消费点是 analyzer 为箭头体建作用域时按位绑定参数类型（`spec.argumentTypes[j] ?? unknown`），
   * 供体内表达式推类型；运行期 invoke 不读它——实参由原语构造，合法性由 §9.1 值域与体内控制点保证。
   * **装配期不校验它的形状**（§6.2 未在此处强制，登记于 `validateDefinition` 末段），
   * 于是写错的后果是编译期 `TYPE_MISMATCH` 或 unknown 放行，而不是注册拒绝。
   * 数组可以是空表（arity 大于长度时尾部补 unknown），但不为空是标准库的一致写法。
   */
  argumentTypes: readonly TypeRef[];
  /**
   * lambda 体的期望返回类型。编译期由 analyzer 用可赋值性比对推导出的体类型，不兼容报
   * `TYPE_MISMATCH`（span 归属 badOperand，§6.5 规则 2）；体类型推不出（unknown）时不判——
   * 第一阶段没有完整静态检查（ADR-0001 §3 的延期口径），这条宽松属实现现状而非 §9.2 的放行。
   * `sortBy` 的键类型、`groupBy` 的组名类型都取此值；`reduce` 的累加器类型不依赖它而由**初值类型**推导。
   * 与 argumentTypes 同样不在装配期校验形状。它进 §6.4 指纹，改期望返回属 §14.2 的破坏性变更。
   */
  returns: TypeRef;
  /**
   * 单次函数调用的回调次数上限，单位是"次"（不是时间、也不是节点数）。它不单独生效：
   * 解释器与编译期成本估算都取 `min(maxInvocations, limits.maxCallbackInvocations)`
   * （§6.5 规则 4 的交集口径）——前者按本次调用的回调序号判、超限报 `LAMBDA_INVOCATION_LIMIT`
   * （retryable=true，details 带 cap 与 callbackIndex，**绝不静默截断**返回部分聚合值），
   * 后者由 `budget.consumeCallback()` 跨调用点累计。体内每个节点的步数另由 `consumeStep()` 计。
   * 注册判据：有限且 >= 0；0 合法，语义是"该原语一次都不许回调"。
   * 标准库十个原语统一给 50000，实际生效上界通常是 D.1 各 Profile 的 `maxCallbackInvocations`。
   */
  maxInvocations: number;
  /**
   * 回调的求值次序声明，二值：`sequential` 按索引升序逐个求值、异常即中止（§6.5 规则 5，
   * 是附录 A.8 通则在一个构造上的实例）；`stable-parallel` 保留给未来并行且保序的原语。
   * 现状必须如实登记：**第一阶段没有任何消费点读它做分支**——原语循环恒按升序写死，
   * 优化器未排期（ADR-0001 §3），标准库十条也全是 `sequential`。它目前只在装配期被验二值性
   * （越界报 `lambda-spec-invalid`）并作为 §6.4 指纹输入存在，改它会换指纹但不会换行为，
   * 因此不得据它声称 §4.1 的"不得重排 sequential"已经实现。
   */
  evaluationOrder: 'sequential' | 'stable-parallel';
  /**
   * 是否允许嵌套高阶调用。V1.0 恒为 false（§6.5 末段"不做嵌套高阶"），且判据写成
   * `spec.nested !== false`——漏写（undefined）与写 true 同样在装配期报 `lambda-nested-forbidden`，
   * 属"必须显式声明才放行"的收紧式缺省。消费点在编译期：analyzer 见到本位为 false 且当前作用域栈
   * 已在某个 lambda 体内时，对箭头实参报 `LAMBDA_NOT_ALLOWED`（§6.5 规则 1 的嵌套腿）。
   * 运行期不再判它：句柄的求值材料虽带 spec，但嵌套已在产物生成前挡下，且第一阶段未接线第二道防线。
   */
  nested: boolean;
}

/**
 * 句柄的品牌键：模块级唯一 Symbol，不导出注册表、不出 Core 进程边界，
 * 因此宿主侧无法构造出带合法 branding 的对象（§4.4.1 不变量 2、6 的"宿主不可伪造"落点）。
 */
export const brandHandle = Symbol('expression.lambdaHandle');

/**
 * 编译期/执行期产出的不透明 lambda 句柄（§6.5 规则 0）：箭头函数不是值，只有它可以到达 `executeHigherOrder`。
 *
 * 它**不进入 §9.1 值域、不参与值校验、不参与结果缓存键**，也不可被函数返回、存进对象或跨 Worker 传递（§7.6.1）。
 * 解释器为每次调用新建一个句柄对象，并在私有 WeakMap 里绑定「箭头节点 + 定义时环境 + LambdaSpec +
 * 集合来源」；宿主拿到的只是这个壳，伪造或复用别的对象身份只会查不到绑定 → `LAMBDA_NOT_ALLOWED`。
 */
export interface LambdaHandle {
  /**
   * 品牌槽位：值恒为字符串 `'lambda'`，但**没有任何代码读它的值**——唯一的判定是 interpreter 的
   * `isHandle` 做 `brandHandle in a` 成员测试，所以起作用的是"这个键在不在"而不是"值是什么"。
   * 它不进 §9.1 值域、不进 JSON、不过值校验，缺它就不算句柄，会被当成普通对象送去比对
   * TypeRef 并判 `INVALID_EXPRESSION_VALUE`。
   * 真正的不可伪造性不在这一位：`brandHandle` 经 index.ts 对外导出（实现现状），宿主理论上能造出
   * 带合法 branding 的对象；防线是求值材料表 `lambdaBindings`——查不到本次发放记录即
   * `LAMBDA_NOT_ALLOWED`（§4.4.1 不变量 2、6 的落点）。
   */
  readonly [brandHandle]: 'lambda';
  /**
   * 句柄背后那个 ArrowFunctionNode 的节点 id，由 `makeLambdaHandle` 从箭头节点写入。
   * 它**不是**查求值材料的键：绑定按句柄的**对象身份**索引，因此同一箭头节点被重复投递
   * （管道或多轮求值）会得到 nodeId 相同、彼此独立计额的两枚句柄。
   * 实际消费点只有两处观测用途：call 轨迹把句柄实参记成 function 类型（值类型里没有这一档），
   * 以及异步实参的 dedupeKey 把句柄塌缩成 `{ lambda: nodeId }`，让"同一箭头"在一次产物内可判
   * （id 的稳定性由 §4.4.1 不变量 8 保证）。不参与任何准入判定。
   */
  readonly nodeId: NodeId;
}

/**
 * lambda 调用协议（§6.5）：内置高阶原语把箭头体逐次交回解释器求值的唯一入口，求值权不外移给宿主闭包。
 * 实例由解释器随 `HigherOrderContext` 注入，只对声明了 `higherOrder` 的 builtin 原语可见。
 */
export interface LambdaInvoker {
  /**
   * 求值一次 lambda 体，等价于在 lambda 的词法环境上跑一次 §5.1 统一控制点（§6.5 规则 4/5/6）。
   *
   * 每次调用的固定动作：先按 `min(spec.maxInvocations, limits.maxCallbackInvocations)` 判上限（取交集，
   * 不是各自独立生效）→ `ctx.budget.consumeCallback()` → 记录一条 callback 轨迹 → 以实参构造箭头参数作用域
   * 并同步驱动箭头体求值。记账全部落在本次执行的同一个 `ExecutionContext.budget` 实例上（§5.2 F-63），
   * 不立子账本；取消与深度复用体内部 `evalNode` 的 `throwIfAborted()`/`checkDepth()` 控制点，
   * 本方法自身不再额外设检查点。同步驱动意味着体内出现异步工作即 `ASYNC_NOT_ALLOWED`（§6.5 规则 7）。
   * 失败**包进 Result 而不抛出**：原语据此决定是中止整个调用（sequential fail-fast）还是按声明传播，
   * 错误已带 `span`（箭头体）与 `details.callbackIndex`（规则 6）。
   *
   * @param handle 本次要执行的句柄，必须来自同一次调用的 `executeHigherOrder` 实参位；
   *        未在绑定表里登记过（伪造、跨调用复用、执行已结束）时返回 `LAMBDA_NOT_ALLOWED`
   * @param args 传给箭头体的实参，按 `LambdaSpec.argumentTypes` 顺序、长度为 `arity`（1~3 个已校验的
   *        §9.1 值，如 `map` 的 item、`reduce` 的 acc/item）；多传被忽略、少传时对应形参绑定为 undefined，
   *        个数本身的校验归编译期 §6.5 规则 2（`LAMBDA_ARITY_MISMATCH`），本方法不重复拒绝
   * @param meta 迭代元信息，目前只有 `index`（本次是第几次回调，0 起）：用于 `LAMBDA_INVOCATION_LIMIT`
   *        的 `details.callbackIndex`、轨迹定位与依赖 origin 的下标段；不参与求值，越界只影响诊断归因
   * @returns `ok(箭头体的求值结果)`，值已按 §9.1 形状由体内控制点保证；
   *          `err(ExpressionError)` 携带 `LAMBDA_INVOCATION_LIMIT` / `LAMBDA_NOT_ALLOWED` /
   *          `ASYNC_NOT_ALLOWED` 或体内原语义错误（`code` 保留、`retryable=false`），由调用方转成函数调用错误
   */
  invoke(
    handle: LambdaHandle,
    args: readonly ExpressionValue[],
    meta: {
      /**
       * 迭代元信息里当前唯一的字段：本次回调在集合遍历中的下标，0 起、单位"次"，由内置原语
       * （map / filter / reduce 等）在自己的循环里写入，Core 实现只读不回写。用途全在判额与归因：
       * 达到 min(spec.maxInvocations, limits.maxCallbackInvocations) 即 LAMBDA_INVOCATION_LIMIT
       * （§6.5 规则 4，details.callbackIndex 与本位同源），并参与 callback 轨迹定位与集合元素
       * origin 的下标段拼接；不参与箭头体求值。按实现现状如实登记：契约不校验负数与非整数——
       * 调用方全是 Core 内置原语，写坏只会扭曲归因，不构成绕过面。meta 整串只在本签名出现，
       * 命名 interface 会把 §6.5 协议碎片抬进导出面，故保持匿名内联。
       */
      readonly index: number
    },
  ): Result<ExpressionValue>;
}

/**
 * 宿主函数入口 `execute` 的上下文（§6.2）：解释器在本次执行开始时投影给函数的一份只读视图。
 *
 * 装配点唯一（interpreter 内构造），五个槽位都是**同一次执行**的身份与账本：signal 来自
 * `ExecutionContext.signal`（未提供时用永不中止的占位信号），budget/capability 直接复用实例引用。
 * 刻意不提供的东西与提供同等重要：没有 `schedule`（F-64，函数体内自行发起异步工作会绕开 §10.2 记账）、
 * 没有 `ExecutionContext`/scope/Provider（数据只能经 `capability` 授权的受控读取，§5.4）、
 * 没有跨调用的可变状态。`capability` 只是判定用的只读视图（`canRead*`/`hasCapability` 返回布尔），
 * 不携带读取通道——宿主函数因此无法自行取数据，字段级注释见下方各行。
 */
export interface FunctionContext {
  /**
   * 本次执行的取消信号，由 interpreter 从 `ExecutionContext.signal` 原样投影；宿主未提供时填一枚
   * 模块级共享的"永不置位"常量信号，因此本字段在函数体内恒可直读、无须判 undefined。
   * 消费语义只有一个布尔：`budget.throwIfAborted()` 与 asyncRuntime 的竞速分支读 `aborted`
   * （已置位 → `CANCELLED`，retryable=true；该判定排在超时判定之前，取消优先于 TIMEOUT 归因）。
   * 异步函数拿到的**不是这一枚**：§10.2 规则 8 第 ④ 步在 run 回调里换成任务子 controller 的 signal
   * （超时、宿主取消、dispose 三条来路都收敛到它），所以把取消往下游传要用入参给的这枚而非缓存 ctx.signal。
   * 只有布尔、没有 reason：Core 不读取消原因（§5.2）。
   */
  readonly signal: AbortSignal;
  /**
   * 租户标识，由 `createContext` 的入参提供（可信平台上下文，DSL 无法指定，§7.7）。
   * 它有一道一致性检查而非纯透传：createContext 要求它同时等于 `SecurityPolicy.tenantId` 与
   * `grant.tenantId`，任一侧不符即 `CONTEXT_INVALID`（details.field 为 tenantId）——这是 §7.7
   * 隔离在 Core 内的落点。除此之外 Core 不用它做授权判定：命名空间/函数/字段的准入全走
   * `capability` 视图，函数体内据它自行放行属越权实现。
   * 另一个真实消费点是异步 dedupeKey 的首段，保证跨租户同参数不合并（§10.2 规则 3）。
   */
  readonly tenantId: string;
  /**
   * 本次执行的唯一标识，由 `createContext` 每次调用现取引擎级 `idFactory()` 生成
   * （§5.3 的装配期注入；input 里没有这一位，宿主不能逐次指定，只能换生成器）。
   * 消费点全在异步与观测侧：`asyncRuntime.registerExecution/begin/end` 按它建执行级配额与
   * "当前有效执行"登记，过期结果不提交而是以 `CANCELLED` 丢弃（§10.2 规则 4），
   * dedupeKey 与 §13.1 Trace 也按它归轮。函数体内只应把它当相关性 ID：它在一次执行内是常量，
   * 跨执行无任何关联，拿来当缓存键或幂等键都属误用。
   */
  readonly executionId: string;
  /**
   * 本次执行的预算账本，与 `ExecutionContext.budget` 是**同一个实例**（F-63）：构造本对象时直接复用引用，
   * 投影而非新建，`Object.is(fnCtx.budget, ctx.budget)` 必须为真。原因写在契约里——若函数拿到一本新账，
   * 函数体内的循环就能自带额度、绕过 `maxFunctionCalls` / `maxFunctionCost` / `maxCallbackInvocations`。
   * 消费面只有记账与只读判定两类（consumeFunction / consumeCallback / consumeRead / throwIfAborted /
   * checkPattern），高阶原语每一轮回调都落在这里（§6.5 规则 4），契约上没有重置或取剩余额度的通道。
   */
  readonly budget: BudgetConsumer;
  /**
   * 授权判定的只读视图（§7.5 的 CapabilityView），复用 ExecutionContext 的实例。
   * 它只有四个谓词方法（canReadNamespace / canCallFunction / canReadProperty / hasCapability，均返回布尔），
   * **不携带读取通道**：宿主函数想取数据必须经表达式里的路径读取由解释器折叠执行（§5.4 规则 4），
   * 因此"函数自行扫表"在契约层就没有入口，宿主也就无法凭视图绕过字段级授权。
   * grant 的 `capabilities` 缺省视为空集，故视图缺失或过期时任何判定都为假（§7.5.1 的 fail-closed）。
   * 本槽位所在的对象还承载一条**刻意缺席**：没有 `asyncRuntime`（F-64，与 §5.2 的槽位互为正反）——
   * 调度入口只投影给解释器，函数体内自行 schedule 会绕开 §10.2 规则 2 的在飞记账与规则 3 的去重键。
   */
  readonly capability: CapabilityView;
  /**
   * lambda 调用入口（§6.5）。类型上标为可选是 §6.2 的口径："仅高阶函数可用"，
   * 普通函数只以本类型被调用、编译器不给它必选的 invoker（收窄见 HigherOrderContext）。
   * 实现现状需如实登记：interpreter 构造共享的 fnCtx 时就把 invoker 填了进去，
   * 同步 `execute` 收到的正是该对象，故运行期本槽位对普通函数也有值。这不构成绕过——
   * invoke 的前置条件是一枚已登记的 `LambdaHandle`，而句柄只在 `higherOrder.paramIndexes`
   * 命中且实参是箭头节点时发放，普通函数的实参位拿不到句柄，伪造对象身份查不到绑定。
   */
  readonly lambda?: LambdaInvoker;
}

/**
 * 高阶原语专用上下文（§6.2）：与 `FunctionContext` 的唯一差别是把可选的 `lambda` 收窄为必选，
 * 让原语体内无需判空即可调用 `invoke`。普通函数拿不到它（注册校验的入口互斥保证其 `execute`
 * 只以 `FunctionContext` 被调用，`lambda` 槽位仍是可选），因此"能否把实参位交回解释器"在类型层就与
 * `trust: 'builtin'` + `higherOrder` 声明绑定，构成 §6.5 决策的类型化防线。
 */
export interface HigherOrderContext extends FunctionContext {
  /**
   * 把父接口的可选槽位收窄为**必选**，这是 §6.5 决策在类型层的唯一落点：原语体内
   * `context.lambda.invoke(...)` 无须判空即可调用，而普通函数的 `FunctionContext.lambda` 仍是可选。
   * 运行期取值与父接口同一槽位是同一实例（interpreter 用扩展 fnCtx 的方式补出这一位），
   * 语义、预算与失败口径全部见 `FunctionContext.lambda`，此处只改必选性、不引入第二种 invoker。
   * 收窄只在类型层成立：JS 侧把普通上下文断成本类型照样过得去，真正的防线是句柄发放与绑定表。
   */
  readonly lambda: LambdaInvoker;
}

/**
 * 一个可注册函数的完整元数据 + 实现体（§6.2），既是 Builder 的唯一入库单元，也是 §6.4 指纹的输入形状。
 *
 * 入库前逐字段强制（`registry.validateDefinition`，任一违反 → `REGISTRY_INVALID` + `details.reason`，
 * 装配期拒绝、函数根本不入库，不产出 Diagnostic）：name 是扁平名（§3.3 函数不带命名空间前缀）且非 §4.2.2
 * 保留字；version 非空且同名单调递增；params/returns 形状合法；pure/async 为布尔、cost 有限非负；
 * allowedProfiles 非空且逐项属 §3.4 的 Profile 集，`async: true` 时只能是 `['async-read']`（§10.1）；
 * trust 合法且 `isolated-extension` 在 AC-03 收敛前被拒（附录 F 末段）；requiredCapabilities 逐标签过
 * §6.3.2 的表达能力域；`execute` 与 `executeHigherOrder` 恰好提供一个（§6.5 规则 0）。
 * 消费方分两处：编译期 `analyzer` 按 name 建索引做 §5.4.1 步骤 2 与 §7.3 项 2/3 的准入，
 * 执行期 interpreter 用它跑 §7.3 的九项校验；`description`/`category` 只作治理与编辑器展示，不参与判定。
 */
export interface FunctionDefinition {
  /**
   * 扁平函数名：Registry 的主键，也是 §5.4.1 步骤 2 未知名判定、§7.3 项 1 存在性判定与
   * 产物 resolvedCalls 索引的唯一查找键。形状判据（装配期）：匹配标识符正则且不属于 §4.2.2 保留字，
   * 违反报 `name-invalid`；带命名空间前缀（如 `utils.fmt`）在形状这一步就被拒——§3.3 规定函数不挂
   * 命名空间。大小写敏感、不做模式匹配、无重载：同 name 只保留版本更新的一条，调用恒按名解析最新版。
   * 它进 §6.4 指纹，且是快照内排序的键（`fingerprintOf` 按它取字典序）。
   */
  name: string;
  /**
   * 函数自身版本串，承担"实现体变了但指纹看不出来"这件事的全部治理责任：`execute` 是闭包、
   * 无法稳定哈希、不进指纹，所以改实现必须升 version，否则存量产物与结果缓存继续复用旧结果
   * （附录 D.4 末段 / 附录 G.4 `T2-REG-01`）。入库判据：非空字符串（否则 `version-missing`），
   * 且相对同 name 已入库版本严格递增——点分逐段数值比较（`1.9.0 → 1.10.0` 不被字典序误判），
   * 相等报 `version-conflict`、倒退报 `version-not-increasing`。版本号语法文档未冻结，
   * 第一阶段只保证"可比较、单调"；带非数字后缀的段无法参与大小判定，只靠字符串全等挡冲突。
   * 运行期消费点：§13.1 call 轨迹的 version 字段与 `resolveFunction` 的显式版本匹配通道
   * （ADR-0002 第 3 条：引擎调用路径按名解析，不逐调用比版本，故 `FUNCTION_VERSION_MISMATCH` 需显式入参才可达）。
   */
  version: string;
  /**
   * 人类可读说明：§12 编辑器悬浮提示与 §11.5 自定义函数管理的展示文本，不参与任何准入判定。
   * 判据只有"必须是字符串"（非字符串与缺字段同报 `metadata-missing`），空串合法。
   * 有一条规范义务落在这里而不是类型上：§7.3.1 要求 `replace()` / `split()` 与 JS 同名 API 的差异
   * （精确串替换/分隔、不做正则）必须在 description 显式声明，且注册校验"要求参数名与文档标注一致"
   * 以防实现层"看起来像正则"——本仓库未做这项一致性机器判定，属人工评审面（实现现状）。
   * 刻意不进 §6.4 指纹：改文案不该让存量产物集体失效。
   */
  description: string;
  /**
   * 治理分组标签（§6.1 的基础/字符串/数组/对象/数学/比较/业务/平台是推荐词表，不是封闭枚举），
   * 供 §11.5 管理面与编辑器分组展示。Core 内除"必须是字符串"（`metadata-missing`）外无任何消费点，
   * 也不进 §6.4 指纹输入集（附录 D.4 十三元组里没有它）——写错、写空或改动都不影响准入、预算与缓存。
   * 它不是权限维度：函数能否被调用只看 `allowedProfiles` + `trust` + `requiredCapabilities` 三条链。
   */
  category: string;
  /**
   * 形参声明表，**数组顺序即参数位语义**（无具名实参，§3.1 全是位置调用）。逐字段强制见
   * FunctionParameter 与 `registry.validateDefinition`：非数组报 `params-invalid`，元素名重复报
   * `param-duplicate`，逐项类型/必填/模式策略非法报 `param-invalid` / `pattern-policy-invalid`。
   * 消费点集中在 §7.3 项 4 与项 9（个数、空值、类型、模式串），以及 `higherOrder.paramIndexes`
   * 的下标值域与 lambda 位必填判定。空数组合法（无参函数），此时任何实参都判个数超限。
   * 注意冻结深度：`buildSnapshot` 只逐项 `Object.freeze` 定义本身，`params` 是浅冻结下的可变内层数组。
   */
  params: FunctionParameter[];
  /**
   * 返回类型声明（§9.2 TypeRef）。三处消费层层收紧：编译期参与调用点的推导与 expectedType 下传；
   * 运行期 §7.3 项 6 先比可赋值性，不符报 `INVALID_EXPRESSION_VALUE`（phase 'function'，
   * details 带 name），再按 §9.1 值模型与 `limits` 规模复核；异步函数的解包结果同样走这道。
   * 判据只到"必须是非空对象"（否则 `params-invalid`），**形状不做深校验**（实现现状）。
   * 它进 §6.4 指纹，改返回类型属 §14.2 的破坏性变更，必须伴随 version 递增。
   */
  returns: TypeRef;
  /**
   * 纯声明（§6.3.2 的 `pure` 语义）：相同输入恒得相同输出、无外部可观察副作用，不得访问时间/随机/网络/存储/隐式全局。
   * **缺省问题的答案是"没有缺省"**：判据是 `typeof def.pure === 'boolean'`，漏写或写成字符串一律
   * 整条拒绝（`flags-invalid`），因此不存在"漏声明被当纯函数放行"的 fail-open 路径。
   * 消费点在编译期：analyzer 对 `pure: false` 的调用打不纯码 `function:<name>` 进 purityReasons，
   * 产物 `pure` 恒等于"purityReasons 为空"（§4.5.3 的准入判据）；高阶调用还受 §6.5 规则 8 传染——
   * 体内出现非纯函数、`now()`、随机或动态路径即整体非纯。
   * 现状口径要写清：结果缓存属第三阶段交付（ADR-0001 §3，cacheHit 恒 'none'），
   * 所以本字段第一阶段只落进产物与分析对账，尚无缓存决策读它。
   * 注意 `pure` 是声明属性、**不是能力标签**：把它写进 `requiredCapabilities` 报 `pure-not-a-capability`。
   */
  pure: boolean;
  /**
   * 是否异步函数，同样必须是显式布尔（与 pure 共用 `flags-invalid`，无宽松缺省）。
   * 它是准入链上牵动最多的开关：注册期要求 `allowedProfiles` 恰为 `['async-read']`
   * （违反报 `async-profile-isolation`，§10.1 的异步隔离在装配期就收紧）；编译期非 async-read
   * Profile 的调用与 lambda 体内的异步调用都报 `ASYNC_NOT_ALLOWED`；运行期项 7 再复查一次 Profile，
   * 项 11 走 `asyncRuntime.schedule` 的五步时序，`execute` 只在 run 回调内被触发。
   * `execute` 返回 Promise 当且仅当本位为真；同步函数返回 thenable 由解释器判 `ASYNC_NOT_ALLOWED`。
   * 与 pure **没有交叉判据**：`async: true` 配 `pure: true` 也能入库，但 analyzer 仍打 `'async'`
   * 不纯码、按非纯处理（声明与判定分叉，登记待复核）。
   */
  async: boolean;
  /**
   * 三级信任等级（§6.3.1），语义是"实现体在哪个环境执行"。入库判据只放 `builtin` 与 `platform`：
   * `isolated-extension` 在 AC-03 收敛前整条拒绝（`ac-03-pending`，附录 F 末段 / ADR-0001 §2），
   * 其余取值报 `trust-invalid`；另有专属耦合——携带 `higherOrder` 的定义必须 `builtin`
   * （违反报 `higher-order-trust`，§6.5 决策：求值权不外移）。
   * **执行环境路由第一阶段未接线**：Core 内除上述两条装配期判定与指纹输入外，没有任何代码读本字段
   * 做分支，`platform` 函数的 `execute` 与 `builtin` 一样在本进程同步调用；所有者/权限/审计登记
   * 属 §11.5 管理面，也不在 Core。故不得据它声称已实现 §6.3.1 的执行环境隔离。
   */
  trust: FunctionTrust;
  /**
   * 允许调用本函数的 Profile 集合（§3.4 六值，ALL_PROFILES 为封闭清单），是 §7.5.1 函数判定链的首项
   * （语言层准入，含 §10.1 的异步隔离）。装配期判据三条：必须是数组且非空、逐项落在 ALL_PROFILES、
   * `async: true` 时恰为 `['async-read']`；违反报 `profiles-invalid` / `async-profile-isolation`。
   * 空表在语义上等价"哪都不许调"，但契约选择"必填非空"而不是允许空表，免得把拒绝写成一种隐式配置。
   * 消费点是 §6.2 承诺的双重校验：编译期 analyzer 不含当前 Profile 即 `PROFILE_NOT_ALLOWED`（Diagnostic 通道），
   * 运行期 interpreter 项 2 再判一次同码（ExpressionError 通道），产物被直接投递也躲不过第二道。
   * 判定是 `includes` 集合语义，书写顺序无语义；入指纹前会排序，避免换行顺序白白改变指纹。
   */
  allowedProfiles: ExpressionProfile[];
  /**
   * 函数索取的能力标签清单（§6.3.2 表达能力域），逐项是精确字符串、大小写敏感、不支持 `read:*` 通配。
   * 装配期取值域：`read:<ns>` 的 ns 必须是 §5.4 规则 7 冻结的 11 个保留命名空间之一
   * （否则 `read-capability-unregistered`）、`async` 标签要求 `def.async` 为真（否则
   * `async-capability-mismatch`）、`write:state` / `network` / `storage` 三个动作域标签禁入
   * （`action-capability-forbidden`——动作能力一旦能从函数元数据索取，§7.5 的授权面就被绕过）、
   * 其余一律 `capability-unknown`；非数组报 `capabilities-invalid`。
   * **缺省方向要分清**：空数组是放行，但它放的是"该函数自证不需要额外能力"；§7.5.1 的 fail-closed
   * 针对的是授权侧缺输入（grant.capabilities 缺省即空集 → 非空清单一律拒绝），两者不冲突。
   * 消费点两处：编译期 analyzer 把调用到的标签去重聚合成产物的 `requiredCapabilities`，
   * 那只是平台侧授权预检与 §13.3 归因的静态视图（执行路径不复读，也不进 D.3 的 policyFingerprint——
   * 入指纹的是授权侧 `CapabilityGrant.capabilities`，见附录 D.3）；真正的准入在运行期 interpreter 项 3，
   * 先 `canCallFunction`，再对本清单**逐项** `hasCapability()`，缺一即 `ACCESS_DENIED`（details 带具体标签）。
   */
  requiredCapabilities: string[];
  /**
   * 一次调用的函数成本，单位是"成本点"（无量纲整数语义，与附录 D 的 `maxFunctionCost` 同轴）。
   * 判据：`Number.isFinite(cost)` 且 >= 0，否则 `cost-invalid`；0 合法（表示不占函数成本额度），
   * 负数与非有限值（NaN/Infinity）都拒绝——预算一旦能被 Infinity 表达就等于没有预算。
   * 消费点两处：运行期 `ctx.budget.consumeFunction(def.cost)`（§7.3 项 5，异步函数排在 schedule
   * **之前**，否则排队数量能绕过成本闸门），编译期按 D.2 估 `Σ def.cost + 回调数 × 体成本`。
   * 它只覆盖函数调用本身：lambda 体的步数与回调数是同一本账上的另外两条目（§6.5 规则 4）。
   * 数值来源是 §18.4 压测校准与 §6.1 的标准库清单，不允许由表达式源码放宽（§5.2 预算原则）。
   */
  cost: number;
  /**
   * 高阶声明（§6.5）。缺省（不写）即"普通函数"，方向是**收紧**：analyzer 与 interpreter 都以
   * "有没有这个对象"决定箭头能否出现在实参位——未声明的函数收到箭头一律编译期
   * `LAMBDA_NOT_ALLOWED`（§6.5 规则 1，不做"隐式忽略"），运行期也不会有任何位被物化为句柄。
   * 三条强制耦合：必须 `trust: 'builtin'`（`higher-order-trust`）、必须提供
   * `executeHigherOrder` 且不得提供 `execute`（两处都判 `entry-mismatch`）、`paramIndexes`
   * 命中的参数位必须必填（`lambda-param-optional`）。
   * 它是 §6.4 指纹输入，缺省时在指纹里归一为 null，于是"不写本字段"与"写一个合法的空 spec"
   * 得到不同指纹（后者还会被 `lambda-spec-invalid` 的空表判据拒在库外）。
   */
  higherOrder?: LambdaSpec;
  /**
   * Worker/服务端跨边界代理声明（§7.6.1）：未声明的 `platform` 函数在 Worker 内视为不存在。
   * 该字段是 §6.4 指纹的强制输入（附录 D.4 理由二），否则主线程与 Worker 可在同一指纹下
   * 持有不同的可用集合，握手校验失去意义。`timeoutMs` 只作代理调用的上限，不改变 §10.2 的在飞记账。
   */
  rpcProxy?: {
    /**
     * Worker/服务端代理目标的寻址标识：§7.6.1 规则 6 只约定代理调用必须携带
     * tenantId+executionId 并由服务端复判 Capability，字符串格式文档未冻结，Phase 1 决定，
     * Core 不解析也不校验内容。实现现状：跨边界执行链路第一阶段未接线（ADR-0001 把 Worker
     * 协议整体排到第二阶段），本字段当前唯一消费者是 §6.4 指纹的规范化行（registry 侧缺省
     * 归一为 null），声明与否直接改变 registryFingerprint，进而牵动产物绑定、缓存键与握手。
     * 两员只服务本字段位，命名会把它升成 §6.2 公共契约的独立类型，故匿名内联。
     */
    readonly endpoint: string;
    /**
     * 代理调用的等待上限，单位毫秒。外层注释已冻结其定位——只作代理调用上限、不改变 §10.2 的
     * 在飞记账；实现现状是第一阶段没有任何运行期读取点（无 Worker 通道，超时不会触发），
     * 与 §10.2 规则 1 的 timeoutMs 取小口径也无合成关系，文档未冻结该合成，留待第二阶段定夺。
     */
    readonly timeoutMs: number
  };
  /**
   * 普通函数入口（§6.2）：args 全部是已通过 §9.1 值校验与 §7.3 项 4 参数校验的 ExpressionValue，
   * lambda 位永远投不到这里（§6.5 规则 0）。返回 Promise 当且仅当 `async: true`，
   * 且实际执行由 `asyncRuntime.schedule` 驱动（§10.2 规则 8 五步时序），体内不得自行发起异步工作。
   * 结果仍要过 §7.3 项 6 的返回类型与 ExpressionValue 契约复核，实现体不得静默强转入参。
   */
  execute?: (args: readonly ExpressionValue[], context: FunctionContext) =>
    ExpressionValue | Promise<ExpressionValue>;
  /**
   * 高阶原语专用入口（F-53，§6.5 规则 0）：与 `execute` 互斥，且只有携带 `higherOrder` 的
   * `trust: 'builtin'` 定义可以声明。`higherOrder.paramIndexes` 指向的实参位投 `LambdaHandle`
   * （不透明句柄，不进 §9.1 值域），其余位仍是已求值的 ExpressionValue；循环写在 Core 原语内，
   * 每轮回调经 `context.lambda.invoke` 交回解释器，因此必须**同步**返回（规则 7 禁异步）。
   */
  executeHigherOrder?: (
    args: readonly (ExpressionValue | LambdaHandle)[],
    context: HigherOrderContext,
  ) => ExpressionValue;
}

/**
 * Registry 的不可变快照（§6.4）：Engine 唯一可接受的注入形态，装配期由 `isRegistrySnapshot` 把守
 * （非冻结对象 → `EngineConfigError('registry-not-snapshot')`）。创建后不再变化，注册/注销一律重建新快照（§6.4 规则 1、2）。
 *
 * `fingerprint` 是 §4.5.1 产物绑定八项与 §4.5.2 编译缓存键的 `registryFingerprint`，也进 §7.6.1 Worker 握手，
 * 三处必须复用同一实现（附录 D.4 冻结口径）：输入为按 name 字典序排列的
 * `(name, version, params 类型串, params[].patternPolicy, returns, pure, async, trust, allowedProfiles,
 * requiredCapabilities, cost, higherOrder, rpcProxy)` 规范化序列化后的 SHA-256 小写 hex。
 * **实现体不在指纹内**（闭包无法稳定哈希），所以同 name 改实现必须升 `version`，否则存量产物与结果缓存
 * 会继续复用旧结果而指纹毫无变化（附录 D.4 末段 / 附录 G.4 `T2-REG-01`）。
 */
export interface FunctionRegistrySnapshot {
  /**
   * 快照序号（**不是**函数版本，两者无关）。文档未冻结字符串格式，第一阶段取 `reg-<全局快照计数>`，
   * 而计数是 registry 模块级变量、跨 Builder 共享，因此它既不标识快照内容、也不参与任何比对：
   * 内容相同的两次 `buildSnapshot()` 得到不同 version 但相同 fingerprint。
   * 唯一消费点是 `createContext` 把它抄进 `ExecutionContext.registryVersion`，再落进 §13.3 的
   * 可观测性字段用于日志与告警定位；缓存失效与产物绑定看的是 fingerprint，不是这里。
   */
  readonly version: string;
  /**
   * 64 字符小写 hex 的 SHA-256 摘要（附录 D.4 冻结的算法与输入集合），是"这一批函数可用"的规范化身份。
   * 三个消费点复用同一实现：§4.5.1 产物绑定（编译期写进产物的 registryFingerprint，校验期不等即
   * `VERSION_MISMATCH` 拒绝复用）、§4.5.2 编译缓存键、§7.6.1 Worker 握手（第二阶段交付）。
   * 输入集按 name 字典序、逐项规范化序列化，`patternPolicy` / `nullable` / `higherOrder` / `rpcProxy`
   * 的缺省值显式归一，故"不写字段"与"写缺省值"同指纹；实现体不在内（见 version 行的升版要求）。
   * 已知偏差（见 `fingerprintOf` 的注释，未登记 ADR）：本实现把 `params[].required` 与 `nullable`
   * 也塞进了元组（15 项 vs D.4 的 13 项），严格按文档实现的另一端会算出不同值，
   * 因此不得把本字段当作"已符合 D.4"的凭据引用。装配期的 `isRegistrySnapshot` 只看类型与顶层冻结、
   * **不复算**本值，骗过那道门不等于骗得过绑定比对。
   */
  readonly fingerprint: string;
  /**
   * 快照持有的定义全集。数组顺序是 Builder 插入序、**无语义**：消费方（analyzer 建索引、
   * interpreter 取 def、`resolveFunction` 查找）一律按 name 匹配，`fingerprintOf` 内部另按字典序排序，
   * 故顺序不影响比对结果。空数组是合法快照，引擎据它得到"任何函数调用都是 `UNKNOWN_FUNCTION`"的语义
   * （§6.4 规则 3：创建引擎时不隐式注册任何函数）。
   * 冻结程度是**浅**的：外层数组与每个定义对象都 `Object.freeze`，但 `params` / `allowedProfiles` /
   * `requiredCapabilities` 等内层数组未递归处理，持有内层引用的注册者仍能改写——
   * 防的是替换快照成员，不防就地改动字段内容（改动会让语义与已算出的指纹脱钩，属装配期违约）。
   */
  readonly definitions: readonly FunctionDefinition[];
}

/**
 * 函数注册的可变装配面（§6.4）：Core 不持有全局可变 Registry（规则 2、3），Builder 只能经
 * `createRegistryBuilder()` 或 `registerStandardFunctions()` 得到，且彼此隔离；可变性止步于装配期，
 * 引擎只吃 `buildSnapshot()` 的产物，之后对本 Builder 的改动不会影响已注入的快照。
 */
export interface FunctionRegistryBuilder {
  /**
   * 校验并入库一个函数定义（§6.4 唯一入口，§6.2 元数据逐字段强制），是函数进入 Core 的必经之路。
   *
   * 判据顺序与含义见 `registry.validateDefinition`；通过后还要过版本治理：同 name 同 version 冲突、
   * 或新 version 不比已入库版本大，都拒绝且**不改动原定义**（附录 D.4 末段的单调递增要求）。
   * 与 `extend` 的差别就在这里：本方法走 `Result` 通道，失败可逐条上报给配置界面（§11.5）。
   *
   * @param definition 完整的元数据 + 实现体；非法形状（含 JS 侧绕过类型层的非布尔 `required`、
   *        `patternPolicy: 'regex'`、`nested: true` 等）在运行时校验里同样被拒，绝不部分入库
   * @returns `ok(undefined)` 表示已替换/新增该 name 的定义；`err(REGISTRY_INVALID)` 用 `details.reason`
   *          定位拒绝项（`version-conflict` / `version-not-increasing` / `entry-mismatch` …），
   *          错误经 `Result` 返回而不抛出，调用方可继续装配其余函数
   */
  register(definition: FunctionDefinition): Result<void, ExpressionError>;
  /**
   * 按「名字 + 版本」摘下一个定义（§6.4 规则 1：注销产生新快照与新 fingerprint，不就地改快照）。
   *
   * 版本作为乐观锁：只有与当前入库版本完全一致才允许删除，避免并发的配置侧在他人升版后误摘新版
   * （§14.2 变更治理）。删除后同名函数可再次 register；已注入快照的执行不受影响（§6.4 规则 2）。
   *
   * @param name 扁平函数名（大小写敏感，不做模式匹配）；未入库时得到 `UNKNOWN_FUNCTION`
   *        （`phase: 'semantic'`，§5.4.1 步骤 2 的同一码）
   * @param version 调用方认为当前生效的版本串；与入库版本不一致 → `FUNCTION_VERSION_MISMATCH`
   *        （`phase: 'function'`，`details` 带 expected/actual），本方法是附录 E 该码的两个可达产出点之一，
   *        另一个是 `resolveFunction`（ADR-0002 第 3 条）
   * @returns `ok(undefined)` 表示已移除；`err` 表示未入库或版本不符，两种情况都不改变 Builder 状态
   */
  unregister(name: string, version: string): Result<void, ExpressionError>;
  /**
   * 并入另一批定义（§16.1 的「平台标准库 + 租户函数」叠加场景），整批原子生效。
   *
   * 语义：同名同版本冲突或版本未递增时**整批拒绝**，不做后写覆盖（§6.4 规则里的冲突口径）；
   * 实现先在副本上试装、全部成功后才替换，因此失败不会留下半装状态（ADR-0002 第 8 条）。
   * 冻结签名返回 Builder 而没有 Result 通道，故失败以**抛出 ExpressionError 对象**表达——
   * 调用方（装配期代码）必须 try/catch，这是本方法与其他三个方法的唯一异常路径差异。
   *
   * @param other 定义来源，二选一：`Iterable<FunctionDefinition>`（自定义清单/反序列化结果，逐条仍走完整
   *        注册校验）或另一个 Builder（取其 `buildSnapshot().definitions`，注意这会推进对方的快照计数）。
   *        非此形状的入参会在取迭代器/definitions 时抛宿主 TypeError，属调用方违约，不做包装
   * @returns 同一个 Builder（链式调用），已并入整批定义；失败路径抛 `REGISTRY_INVALID`
   *          （`details.reason='version-conflict'` / `'version-not-increasing'`）或逐条校验错误，不返回错误值
   */
  extend(other: Iterable<FunctionDefinition> | FunctionRegistryBuilder): FunctionRegistryBuilder;
  /**
   * 冻结当前定义集为一个新快照（§6.4 规则 1、5、6）：Builder 与快照之后互不影响，可反复调用。
   *
   * 产出的 `definitions` 逐项 `Object.freeze` 并整体冻结（**浅冻结**：`params`/`allowedProfiles` 等内层数组
   * 未递归冻结，防的是宿主改快照本身，不防持有内层引用者改写），配合 `resolveFunction` 的只读查询满足
   * §6.4 规则 2「执行期间版本不可变」；每次调用都重算 `fingerprint`，所以哪怕内容相同、序号也会递增
   * （缓存键与产物绑定看指纹，不看序号）。
   *
   * @returns 新的 `FunctionRegistrySnapshot`：冻结数组 + 冻结信封，`fingerprint` 按附录 D.4 冻结输入集
   *          计算（SHA-256 小写 hex），Engine 在 `EngineOptions.registry` 之外没有其它注入通道
   */
  buildSnapshot(): FunctionRegistrySnapshot;
}