/**
 * AST Interpreter（§5.1 / §5.4 / §6.5 / §7.2 / §7.3 / 附录 A）。
 * 每个节点执行前后经过统一控制点（消耗步数 → 取消/超时 → 深度 → Trace → 语义 → 值校验），
 * 控制点是统一拦截层，不散落在各节点求值函数内；预算唯一入口是 ctx.budget。
 *
 * 单一实现、双驱动（§18.5 四端一致 / §18.6 差分）：求值器是生成器，只在「异步函数调用」
 * 这一处 yield 一个 Promise；同步驱动遇到 yield 即 ASYNC_NOT_ALLOWED（§10.1），
 * 异步驱动 await 后送回。语义代码只有一份，不存在同步/异步两份真值表。
 *
 * 折叠读取（§5.4 规则 4，F-60）：静态成员链折叠为一次最深路径 read；
 * 被「当作值使用」的节点（管道输入、实参、字面量成员、计算键对象侧）另起一次 read。
 * lambda 参数携带来源路径（provenance），体内成员访问仍走 Provider 完整路径判定。
 */
import type { ExpressionValue, NodeId, Result, TypeRef } from '../types';
import { err, ok } from '../types';
import type { ExpressionError } from '../errors/diagnostic';
import { makeError } from '../errors/diagnostic';
import type { ArrowFunctionNode, BinaryNode, CallNode, ExpressionNode, MemberNode } from '../ast/nodes';
import type { CompiledExpression } from '../compiler/artifact';
import type { AnalysisOutput } from '../compiler/analyzer';
import type { ExecutionContext } from './context';
import type { FunctionDefinition, HigherOrderContext, LambdaHandle, LambdaSpec } from '../functions/types';
import { brandHandle } from '../functions/types';
import { SafeKeyViolation } from '../security/safeKey';
import { createSafeValueFactory, looseEquals, strictEquals, tagToType, toTruth, validateValue, valueTag } from './values';
import { numberToString } from './numberFormat';
import type { Origin, ReadResult } from './readPath';
import { readContext } from './readPath';
import { accessorGet } from './accessor';
import { newAbortController } from '../globals';
import type { TraceRecorder } from './trace';

/**
 * 解释器的编译期依赖载体（§5.1 的"语义来自产物、约束来自上下文"里的产物侧）：createInterpreter 的第三参，
 * 由 §5.3 引擎在求值入口用 analyses 弱键表里的静态结论加本次执行的记录器组装。
 * 刻意只有两项——预算 / 授权 / memo / 异步运行时一律从 ctx 取（§5.2 的 ExecutionContext 是唯一载体），
 * 这样同一份产物可在不同上下文求值而不会串用上一轮的账本（§18.5 四端一致要求语义只有一条来源通道）。
 */
export interface InterpreterDeps {
  /**
   * 编译期语义分析产物（§4.5 的 AnalysisOutput），由 compile 与 loadArtifact 的成功路径写入引擎的
   * analyses 弱键表；外来产物查不到时求值入口用 reanalyze 按装配期冻结的 registry 与 scope 补算一次并回填
   * （不用 ctx.scope，以免同一产物的静态结论随数据漂移）。运行期只读、不回写。
   * 本文件实际消费 resolvedCalls 一项（Call 节点 id → 已解析 FunctionDefinition），
   * 它是 §7.3 校验链第 1 项身份判定的唯一依据、未命中即 UNKNOWN_FUNCTION。
   * 注：analyzer 产出的 lambdaSpecs 与 dependencies 不被本层读取——高阶 spec 直接取自注册定义的
   * higherOrder，依赖记录走 ctx.tracker 的运行期 read 边界（§5.4 规则 4），两者都不回查静态结论。
   */
  analysis: AnalysisOutput;
  /**
   * 本次执行绑定的轨迹记录器（§13.1），由引擎在求值入口按上下文取用、没有就现建（同一 ctx 复用同一个），
   * 其 finish 的产物才挂到 ctx.trace（§5.2 的投影位）。
   * 六类事件的产出点全在本文件：eval 与 deny 在统一控制点（§5.1 第 4 步），call 在函数调用点，
   * callback 在 lambda 投递点，exit 在两个驱动的成功与失败收口；read 由 readContext 写。
   * 配额裁剪与"不记完整值"的脱敏都在记录器与调用方各自完成，本字段不判配额、也不做二次过滤。
   */
  trace: TraceRecorder;
}

/** 生成器只在异步调用点 yield；同步驱动遇 yield 即拒绝。 */
type Eval = Generator<Promise<ExpressionValue>, ReadResult, ExpressionValue>;

/**
 * DSL 级 throw 信号（1.3.0）：携带 Throw 节点求值出的值，由最近的 Try 节点捕获。
 * 刻意不是 ExpressionError——引擎自身的拒绝（越权、除零、预算超限等）不可被表达式 try/catch 吞掉；
 * evalNode 的 catch 对 DslThrow 原样放行，只有 Try 的 handler 与驱动收口（转 RUNTIME_ERROR）处理它。
 */
class DslThrow {
  constructor(readonly value: ExpressionValue) {}
}

/**
 * 一个标识符在当前作用域里的绑定（§5.1 求值状态的最小载体）：值加它的出处。
 * §5.4 规则 8 废除"parent 链 + 可变 Map"的旧 Scope 模型后，运行期只剩这一种绑定记录，
 * 绑定面也只有箭头函数参数（§5.4.1 步骤 1）；Env 就是它的分层数组，层由 lambda 投递时压入（§6.5 规则 1）。
 */
interface Binding {
  /**
   * 绑定承载的值：字面量、已求值子表达式产出，或从 Provider 读回的子树。
   * 由压栈侧（参数位求值、lambda 实参投递）在写入时定格，此后就地替换整个 Binding 对象而非改字段；
   * 表达式默认只读（§5.4 末段），故不存在"回写绑定"的通道。
   * 消费者是 evalIdentifier 与成员链折叠：值本身要过 §9.1 控制点 6 才走到这里，越域类型不会出现在位上。
   */
  value: ExpressionValue;
  /**
   * 该值的出处（§5.4 规则 4 的折叠路径），null 表示"不来自 Provider 读取"（字面量、函数产出、
   * 由其它绑定派生）。非 null 时后续成员访问必须以它为起点继续下钻——把链追加成
   * page.user.role 再回读取边界重新计费与授权，而不是就地读对象属性（MemberNode 绕过即 F-60 要防的失真）；
   * null 时成员访问改走 §7.2.2 的 SafeObjectAccessor，不产生 contextReads。
   * 与 value 的 missing 折叠无关：取到 undefined 的 Provider 读取照样带非 null 出处，二者不可互推。
   */
  origin: Origin | null;
  /**
   * 绑定是否可变（1.3.0）：只有 `let` 声明（Var 节点）写 true，const/箭头形参/闭包形参/catch 绑定写 false。
   * Assign 求值只改写 mutable=true 的 Binding（原地更新 value/origin，闭包捕获同一 Map 故可见）；不可变绑定报 UNSPECIFIED_SEMANTICS。
   */
  mutable: boolean;
}
type Env = Map<string, Binding>[];

/**
 * 高阶参数位上箭头的求值材料（§6.5 规则 0 的"句柄与材料分离"里的材料侧）：
 * 宿主拿到的 LambdaHandle 只有品牌与 nodeId，本表才是解释器私有的一侧，由 handle 反查。
 * 存进 createInterpreter 闭包内的 lambdaBindings（WeakMap 语义的执行级生命周期，§14.2 不跨执行复用），
 * 只在原语回调投递时读取，不对外暴露。
 */
interface LambdaBinding {
  /**
   * 箭头节点本体（§4.4 的 ArrowFunction 子树），由 makeLambdaHandle 在实参投递时写入。
   * 消费点三处：params 逐个建内层绑定（缺席实参自然取 undefined，arity 一致性属编译期判据，此处不复核）、
   * body 交给 evalNode 递归求值、id 兼作 callback 事件的 nodeId 与 LAMBDA_INVOCATION_LIMIT 的诊断锚
   * （§6.5 规则 6 把体侧错误的 span 覆写成 body.span，调用点区间会让修复建议指向整行）。
   */
  node: ArrowFunctionNode;
  /**
   * 捕获时的词法环境栈（§6.5 规则 3 的捕获规则：自由变量按发放点的栈捕获，不随调用位置变化）。
   * 存的是调用处那个数组的**引用**而非快照；invoke 时以 `[...binding.env, scope]` 在栈尾追加本次内层，
   * 因此"最内层"是数组末位——查找侧自后向前扫（遮蔽按 §4.2.2 的就近优先），内层 Map 每次新建、不改写外层。
   */
  env: Env;
  /**
   * 该箭头所属高阶参数的注册契约（§6.2 的 LambdaSpec，取自 def.higherOrder，与 §6.5 规则 2 的声明同源）。
   * 本层运行期只读 maxInvocations 一项：`min(spec.maxInvocations, ctx.limits.maxCallbackInvocations)`
   * 构成单次调用的回调上界（规则 4 第 ① 道额度，越界报 LAMBDA_INVOCATION_LIMIT 且不静默截断聚合值）。
   * arity / argumentTypes / returns / evaluationOrder 属编译期与注册期判据，不在这条路径上复判——
   * 元数与实参类型由 §4.5.1 产物绑定阶段判完，运行期重复判定只会造成两套口径。
   * 1.2.0 起可为 null：null 表示这是**函数值**（ArrowFunction 在值位置求值出的闭包），没有高阶契约，
   * 只能经 Call 节点调用、不能交给 executeHigherOrder（lambdaInvoker.invoke 遇到即拒）。
   */
  spec: LambdaSpec | null;
  /**
   * lambda 所依附集合的出处（§5.4 规则 4 的 provenance，F-60），写入侧是首个实参（集合）那次读取的 Origin。
   * 消费点在逐次回调的参数绑定处：仅当参数位等于 itemParamIndex 且本字段非 null 时，
   * 才用 `{namespace: 本字段.namespace, path: [...本字段.path, meta.index]}` 给元素参数打上逐元素来源路径，
   * 于是体内的 `r.age` 折叠成 `['rows', 3, 'age']` 这条完整 read——字段授权与依赖记录才落在真实最深路径上。
   * null 表示集合不来自 Provider（函数返回值、字面量数组），此时体内成员访问退回本地取值，
   * 不会凭空生出一条授权路径。
   */
  collectionOrigin: Origin | null;
  /**
   * 箭头参数里"集合元素"所在的位序，由调用点按原语名算出（`reduce` 为 1——累加器在前，其余原语为 0）。
   * 唯一消费点是上面那处参数绑定：只有这一位被打上逐元素 origin，其余位（累加器、索引）记 null。
   * 不能写死 0：reduce 的元素在第 1 位，写死会把累加器当元素续接路径，让依赖记录指向不存在的位置。
   */
  itemParamIndex: number;
  /**
   * 声明该 lambda 的**宿主构造**节点 id，即发起这次高阶调用的那枚 Call 节点（集合遍历处）。
   * 写入点是 evalCall 的实参投递循环，取当时的 `node.id`；唯一消费点是 callback 事件的 `lambdaOf`。
   * 为什么必须与 `node`（箭头本体）分开存：§13.1 的 callback 臂用 nodeId 指"被唤起的 lambda"、
   * 用 lambdaOf 指"它归属哪个上层构造"，两者同值时该字段不携带任何信息，
   * 宿主无法把一次回调归属回具体的 map/filter/reduce 调用点（同一箭头被多个调用点复用时尤甚）。
   * 文档未冻结"宿主节点"的取法，Phase 1 取发起调用的 Call 节点：它是 AST 里真实存在、
   * 且与箭头有直接实参关系的最内层构造，比"整表达式根"更有定位力。
   */
  hostNodeId: NodeId;
  /**
   * 函数值的显示名（1.3.0，属性协议 `f.name`）：箭头求值时为空串，首次经 const/let 绑定到标识符时写入绑定名
   * （`const f = x => x; f.name === 'f'`）；匿名立即调用 `(x => x).name` 为空串。同一句柄别名绑定时保留首个名字。
   */
  displayName: string;
}

const factory = createSafeValueFactory();

/**
 * 输出层把 -0 归一为 0，是 §9.1 规则 2 与附录 A.3「`0 * -1` 结果为 0」这一行的落地位置。
 * 不这样做的话 -0 会带着符号进 numberToString，在同一表达式于"打印 0"与"打印 -0"的宿主之间
 * 产生字符串差异，直接撞破 §18.5 的四端逐字段比对。
 * 只在"值即将离开当前构造"处调用（字面量、一元正负、算术结果、控制点 6），
 * 不介入中间过程——IEEE-754 的带符号零语义在运算内部照原样走。
 *
 * @param n 待归一的数字。用 Object.is 判 -0（`n === 0` 分不清 0 与 -0）；
 *          NaN 与 ±Infinity 原样返回，本函数不负责拒绝它们（由 checkOutput / evalBinary 报 NUMERIC_OVERFLOW）
 * @returns n 本身，仅当 n 是 -0 时返回 +0
 */
function normalizeNumber(n: number): number {
  return Object.is(n, -0) ? 0 : n;
}

/**
 * 鸭子类型判定"这个抛出物已经是 ExpressionError"，是 toExpressionError 的第一道分支。
 * 为什么不用 instanceof：§13.2 的 ExpressionError 是无原型的 plain 对象（由 makeError 构造），
 * 且错误可能来自另一个 realm / 打包副本，原型判定会假阴性地把契约错误再包一层、丢掉原码与 span。
 * 三枚字段 code / phase / retryable 是 union 全部 53 码共有的必填面，够用作识别锚。
 * 刻意不校验 code 是否落在附录 E 的码集内：这条判定在每次 catch 的热路径上，
 * 越界码由 §14.2 门禁 1 的三向一致与 codes.ts 的类型层负责，运行期不重复建白名单。
 *
 * @param x 从生成器冒泡上来的未知抛出物（Core 的 makeError 产物、SafeKeyViolation 哨兵、宿主函数或 Provider 的异常）
 * @returns 结构上具备那三枚必填字段时为 true，可安全收窄后原样上抛
 */
function isExpressionError(x: unknown): x is ExpressionError {
  return typeof x === 'object' && x !== null && 'code' in x && 'phase' in x && 'retryable' in x;
}

/**
 * 把任意抛出物归一成 ExpressionError——§13.2 规则 1 要求穿越 Core 公共边界的只有契约载体，
 * 所以解释器里每一处 catch 都先过这个转换器，再过 bindError 补身份与归属。
 * 三条腿的分工：
 *   ① 已是 ExpressionError（含预算账本抛的 EXECUTION_LIMIT / TIMEOUT / CANCELLED 与 read 边界抛的授权错误）
 *      原样透传：makeError 已算好 retryable、已按码丢弃不该带的 span，重新构造会把归因细节抹平；
 *   ② SafeKeyViolation 是 §7.2.3 的内部哨兵（非公共契约），按该节的 callSite 映射表转成
 *      `UNSAFE_PROPERTY` 且 **phase='execute'**——解释器侧的实际产生阶段，与 compiler 侧的 'security' 不同源；
 *      span 优先取哨兵自带的（谁判危险键谁定位），缺失才回退到当前节点；
 *   ③ 其余一律 `RUNTIME_ERROR / phase='execute'`（附录 E："宿主异常默认不重试"），
 *      消息写死为固定英文短语，绝不掺入 x.message——那是把不可控文本透给业务侧的通道。
 *
 * @param x 被 catch 的抛出物
 * @param ctx 本次执行的上下文。当前三条腿都不读它的字段（不掺上下文原文，§13.2 规则 3 的脱敏要求），
 *            保留形参是为了归因需要 limits / identity 时不必再改调用点
 * @param node 归因锚点，可为 null（lambda 句柄失效这类"没有当前构造"的场景）；
 *             仅在 ②③ 两腿且没有更精确区间时使用，属 §13.2 规则 9 的第 5 级退化
 * @returns 收窄后的 ExpressionError；本函数不抛异常、不返回 undefined、不吞错误
 */
function toExpressionError(x: unknown, ctx: ExecutionContext, node: ExpressionNode | null): ExpressionError {
  if (isExpressionError(x)) return x;
  if (x instanceof SafeKeyViolation) {
    return makeError('UNSAFE_PROPERTY', 'execute', 'dangerous property name', {
      span: x.span ?? node?.span, details: { rule: 'dangerous-key' },
      // 判定现场钉下的执行标识优先于 catch 侧 ctx：哨兵带值时 bindError 的"缺则补"不会改写它，
      // 于是跨上下文复用访问器时，这条拒绝仍归属触发它的那一次执行（§7.2.3 / §13.1）。
      ...(x.executionId !== undefined ? { executionId: x.executionId } : {}),
    });
  }
  return makeError('RUNTIME_ERROR', 'execute', 'host function or provider threw', { span: node?.span });
}

let cachedNeverAborted: AbortSignal | null = null;
/**
 * 取一枚"永不置位"的 AbortSignal，用来填 §6.2 FunctionContext.signal 这个必填槽位：
 * 同步函数没有外部取消源，但契约侧不允许 signal 缺失（缺字段即 fail-open）。
 * 模块级缓存是刻意的——该 signal 只读、永不 abort，跨执行共享不会污染任何一次执行的判定，
 * 与 §5.1 / F-63 禁止"模块级单例账本"不冲突（复用的是不可变信号，不是预算账本），
 * 省下的是每次同步函数调用新建一个 controller 的分配。
 *
 * @returns 宿主 AbortController 的 signal，aborted 恒为 false；调用方不得对它调 abort、也不得长期持有
 */
function neverAbortedSignal(): AbortSignal {
  if (!cachedNeverAborted) cachedNeverAborted = newAbortController().signal;
  return cachedNeverAborted;
}

/**
 * §9.2 的**运行期**可赋值判定，三处复用：§7.3 项 4 的实参类型、项 6 的函数返回类型、
 * finish 里对 expectedType 的收尾约束。返回布尔，不做诊断——失败该报哪个码由调用点定
 * （实参侧 INVALID_ARGUMENT、返回侧 INVALID_EXPRESSION_VALUE、结果侧 TYPE_MISMATCH），分工不重叠。
 * 与编译期 analyzer 的 isAssignable 差异是刻意的：这里判的是"一个具体值能否落进声明类型"，
 * 所以 array 只判容器种类（不递元素）、object 只判"是不是无原型对象"（不查字段）——
 * 深递归会把每次函数调用变成一次全子树遍历，而结构合法性已由 §9.1 的 validateValue 在控制点 6 保证。
 * 两条恒假腿是安全设计而非缺陷：function / promise 被 §9.1 规则 6 排除在值域之外，
 * 谁声明它们出现在**值**位置（Schema、实参取值域、返回类型）谁就是契约违规，一律拒绝；
 * lambda 参数位不经本函数，它在 evalCall 里被物化成 LambdaHandle（§6.5 规则 0）。
 * null / undefined 用全等而非 valueTag 比对：typeof null 是 object，按 tag 判会把 null 误放进 object 腿。
 *
 * @param v 待判定的值（ExpressionValue 域内，或刚解包的函数返回值）
 * @param t 声明类型。any / unknown 恒真（A.7 里 toString(null) 一类定义内语义由函数自己处理）；
 *          primitive 逐名对；array / object 只判种类；union 任一成员命中即真（存在量词，非全员）
 * @returns 可赋值时 true；不做隐式转换、不做深比较、不读 Schema
 */
function argumentTypeOk(v: ExpressionValue, t: TypeRef): boolean {
  if (t.kind === 'any' || t.kind === 'unknown') return true;
  // 1.2.0：函数值（闭包句柄）只满足 function 腿；声明面仍被规则 6 挡在值位置之外，
  // 所以这里实际恒为拒绝（保持"谁声明 function 出现在值位置谁就是契约违规"的口径）。
  if (typeof v === 'object' && v !== null && brandHandle in v) {
    if (t.kind === 'function') return true;
    if (t.kind === 'union') return t.members.some(m => argumentTypeOk(v, m));
    return false;
  }
  const tag = valueTag(v);
  switch (t.kind) {
    case 'primitive':
      if (t.name === 'null') return v === null;
      if (t.name === 'undefined') return v === undefined;
      return tag === t.name;
    case 'array': return tag === 'array';
    case 'object': return tag === 'object';
    case 'union': return t.members.some(m => argumentTypeOk(v, m));
    case 'function': return false; // 函数不是值（lambda 位另行处理）
    case 'promise': return false;
  }
}

/**
 * 为一趟执行装配解释器——§5.1 的统一控制点、§5.4 的折叠读取、§6.5 的 lambda 协议、
 * §7.3 的九项函数校验、§10.2 的异步发起时序全部收在这一个闭包里。
 * 由 §5.3 的 evaluateSync / evaluateAsync 在**每次执行**内新建（engine.ts 的两处调用点），
 * 处在流水线最后一环：产物此前已过 §4.4.2 形状复校与 §4.5.1 绑定八项，本层不再判产物合法性。
 * 实例即状态，三枚字段的生命周期恰好等于一次 executionId：
 *   lambdaBindings——本次执行发放的 LambdaHandle 与其求值材料（宿主侧不可伪造，见 §6.5 规则 0）；
 *   validated——§9.1 值校验的子树 memo（落地 §5.4 规则 5"校验一次并 memo"，也是 T2-BUDGET 的账本单例前提）；
 *   evalDepth——当前嵌套层，按 §4.4.3 "根节点深度为 0" 的口径，与 maxDepth / maxDepthReached 同一把尺。
 * 三者都不得跨执行复用：共享 memo 会让上一趟的"已检"结论替这一趟放行，共享 depth 会串预算。
 * 不做的事：不登记 §10.2 规则 9 的 asyncRuntime.begin/end（那是 evaluateAsync 的职责，
 * 解释器只在解包后判 canCommit）；不写 ExecutionStats（账本自己记，本层只经 ctx.budget 这一个入口消耗，
 * §5.1 明令禁止从模块单例或参数外的通道私取账本）；不产出 Diagnostic（运行期唯一通道是 Result 的 error 腿）。
 *
 * @param expr 编译产物。本层只消费 `ast`（求值根，同时是 TIMEOUT / CANCELLED / TYPE_MISMATCH 的 whole 归属区间）
 *             与 `expectedType`（§4.5 CompileOptions 带入的结果约束）；
 *             **profile 不在这里读**，一律以 ctx.profile 为准，两者不一致由 §5.3 checkBindings 报 PROFILE_MISMATCH
 * @param ctx 引擎 createContext 产出的上下文：budget / limits / capability / scope / registry / memo /
 *            asyncRuntime / signal 全部从它取。禁止在此处补默认全权对象（§7.5.1 的 fail-closed 前置）
 * @param deps 编译期分析的复用载体。`analysis.resolvedCalls`（Call 节点 id → 已解析 FunctionDefinition）
 *             是 §7.3 项 1 的唯一依据，未命中即 UNKNOWN_FUNCTION；`trace` 是本执行绑定的记录器，
 *             §13.1 的 read / eval / call / callback / deny / exit 六类事件都在本文件的分支里产出。
 *             注：analyzer 的 lambdaSpecs 未被本层读取，高阶 spec 直接取自注册定义 `def.higherOrder`
 * @returns 只含两个驱动的收口对象：runSync（§10.1 同步 Profile）与 runAsync（§10.2 async-read）。
 *          一次执行只用其中一个；同实例重复调用会在同一账本上再跑一遍（调用点不这么做）
 */
export function createInterpreter(expr: CompiledExpression, ctx: ExecutionContext, deps: InterpreterDeps) {
  const { analysis, trace } = deps;
  const lambdaBindings = new Map<LambdaHandle, LambdaBinding>();
  const validated = new WeakSet<object>();
  let evalDepth = 0;

  /**
   * 错误归因收口（§13.2 规则 1 与规则 9）：把"缺身份字段、缺 span"的错误补成可外发的完整 ExpressionError，
   * **就地改写后返回同一对象**——错误由 makeError 新建、不跨执行复用，复制一次只会丢掉引用同一性，
   * 也会让调用点已经写进去的 details 需要逐字段搬运。
   * 三段补法各兑现一条契约：
   *   ① expressionId / executionId / traceId 只在未设置时由 ctx 补齐，绝不覆盖 Worker 边界或函数侧
   *      已带的值（§13.1 尾注：运行时错误必须能回溯到一次具体执行，§7.6.1 靠这三枚串联）；
   *   ② span 只补四枚"抛出时必然没有区间"的码——TIMEOUT / CANCELLED 取整表达式根区间
   *      （§13.2 规则 9 第 6 级：超时与取消没有最小构造），EXECUTION_LIMIT / LAMBDA_INVOCATION_LIMIT /
   *      ASYNC_BUDGET_EXCEEDED 取触发它的那个节点（附录 E 第 5 列 node）。
   *      这五枚是预算账本与运行时额度唯一能抛出的码，而 budget.ts 不持有 AST，抛出时 span 必空；
   *   ③ 其余码的归属由抛出点自己负责（DIVISION_BY_ZERO 报 right、INVALID_ARGUMENT 报 argument、
   *      授权类报 property、UNSAFE_PROPERTY 报哨兵自带的键区间），这里一律不兜底——
   *      "该带不带"是缺陷，"不该带却补上整根区间"同样违反第 1 级的省略要求。
   * lambdaInvoker 是本函数的反向用例：补完后调用点仍会按 §6.5 规则 6 把 span 覆写成箭头体。
   *
   * @param e 待补全的 ExpressionError（makeError 产物或账本抛出的裸错误）
   * @param node 归因节点；null 表示"没有当前构造"，此时 ② 的 node 类码也不补（保持 span 省略）
   * @returns 同一个 e 对象（字段已就地补全），便于调用点写成 `throw bindError(...)` 或 `return err(bindError(...))`
   */
  function bindError(e: ExpressionError, node: ExpressionNode | null): ExpressionError {
    if (e.expressionId === undefined) e.expressionId = ctx.expressionId;
    if (e.executionId === undefined) e.executionId = ctx.executionId;
    if (e.traceId === undefined) e.traceId = ctx.traceId;
    if (e.span === undefined && node) {
      if (e.code === 'TIMEOUT' || e.code === 'CANCELLED') e.span = expr.ast.span;
      else if (e.code === 'EXECUTION_LIMIT' || e.code === 'LAMBDA_INVOCATION_LIMIT' || e.code === 'ASYNC_BUDGET_EXCEEDED') e.span = node.span;
    }
    return e;
  }

  /**
   * §5.1 统一拦截层的"进入"半侧：每一个 AST 节点执行前经此一次，调用点唯一（evalNode 首行）。
   * 依次是控制点 1（consumeStep）→ 2（取消与超时）→ 3（执行深度），再补一条 §7.5.1 末段的
   * "grant 执行中到期按 CANCELLED 处理并拒绝提交结果"。控制点 4（Trace）与 6（值校验）
   * 按规范定义发生在语义之后，落在 evalNode 两侧，不在这里——
   * 把它做成集中函数而不是散进各构造，正是 §5.1 "不得散落在各节点求值函数内" 的落地形态，
   * 也是 T2-EXEC-01~04（步数边界 N-1/N/N+1、取消传播、深度超限、超规模拒绝）能一处断言的原因。
   * 三步顺序不可调换：先扣步数再判取消/深度，意味着同一节点上"越步数限"优先出现，
   * 这决定超限时先报哪个码——附录 A.8 末段把"记账先后决定首个可见错误码"列为对外可观察出口之一。
   * throwIfAborted 顺带刷写 stats.elapsedMs，所以超时判定与墙钟读数在同一次调用里成立。
   * isExpired 不在 §7.5 的 CapabilityView 契约面上（实现体多给了这一枚），故走能力探测式可选调用：
   * Provider 未提供时不判到期，仍由 canCallFunction / canRead* 内部的交集判定兜住（不会 fail-open）。
   *
   * @param node 即将求值的节点。当前四步都不读它的字段——步数与深度是全局量，
   *             取消与授权到期没有可定位构造（附录 E 里 CANCELLED / TIMEOUT 归属 whole，由 bindError 补根区间）；
   *             保留形参是为了新增需要节点区间的控制点时不必改调用点
   */
  function controlEnter(node: ExpressionNode): void {
    ctx.budget.consumeStep();
    ctx.budget.throwIfAborted();
    ctx.budget.checkDepth(evalDepth);
    if ((ctx.capability as {
      /**
       * 授权到期探测：§7.5 冻结的 CapabilityView 契约面上没有这一员，policy.ts 的 createCapabilityView
       * 在返回类型里以交叉类型附加了实现——文档未冻结"到期"探测本身，属实现扩展面。因此这里声明成
       * 可选方法走能力探测式调用（`?.()`）：Provider 未提供就不判到期，仍由 canCallFunction / canRead*
       * 内部的过期短路兜住，不会 fail-open。调用时机在控制点 1~3（步数、取消、深度）全部通过之后、
       * 语义分派之前：grant 执行中到期即不再进入节点求值，按 §7.5.1 末段抛 CANCELLED（phase execute）
       * 并拒绝提交结果——异常经 evalNode 的 catch 归一进 ExpressionError 通道，不占 Diagnostic 通道。
       * 该匿名形状只在本断言处出现，不提命名类型以免污染 §7.5 契约面。
       */
      isExpired?: () => boolean
    }).isExpired?.()) {
      throw makeError('CANCELLED', 'execute', 'capability grant expired');
    }
  }

  /**
   * §5.1 控制点 6（每个节点的产出侧）＝ §9.1 规则 2/4 的值域与规模判定，
   * 也是解释器里产出 `NUMERIC_OVERFLOW` 与 `INVALID_EXPRESSION_VALUE` 的运行期位置。
   * 三条分支按值的种类分治，各自只查该种类能被违反的那一条：
   *   number——非有限即 NUMERIC_OVERFLOW（附录 A.3 的 `1e308 * 10`：结果非有限就拒，
   *     绝不让 Infinity 沿表达式传播），并顺手把 -0 归一；数字没有子树，不需要 memo；
   *   string——查 maxStringLength（附录 D.1 按 Profile 分档），模板拼接与字符串相加的产物在这里判；
   *   object / array——走 values.ts 的 validateValue 全子树（原型、访问器、空洞、循环、危险键、
   *     属性与元素规模），**通过**的对象才记进 validated 这个 WeakSet。
   * validated 就是 §5.4 规则 5 要求的惰性 memo：`page.rows[0].age` 这类链的每一次成员访问
   * 都会把同一个数组再交回本函数一次，没有 memo 就是每层一次 O(子树) 遍历、整体退化 O(n²)；
   * 只 memo 成功不 memo 失败（违规当场抛出，不会二次到达）。该 memo 随解释器实例回收，
   * 不跨进程共享——§9.1 规则 8 明令 memo 不跨边界，否则一侧的"已检"替另一侧放行。
   * 不做的事：不判函数返回类型（§7.3 项 6 在 evalCall 里做）、不判 expectedType 与 condition 约束
   * （在 finish 里做）、不改写值（除 -0 归一）。
   *
   * @param v 节点刚产出的值；null / undefined / boolean 与已 memo 的对象走直通分支
   * @param node 产出该值的节点，仅用于两枚错误的 span 归属（不读 kind；附录 E 取 node）
   * @returns 可继续上抛的表达式值——数字可能是归一后的 0（原值 -0），其余同值；
   *          违规一律**抛出** ExpressionError 由 evalNode 归因，不在返回值里编码失败
   */
  function checkOutput(v: ExpressionValue, node: ExpressionNode): ExpressionValue {
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) {
        throw makeError('NUMERIC_OVERFLOW', 'execute', 'non-finite numeric result', { span: node.span });
      }
      return normalizeNumber(v);
    }
    if (typeof v === 'string') {
      ctx.budget.checkString(v.length);
      return v;
    }
    if (v !== null && v !== undefined && typeof v === 'object' && !validated.has(v)) {
      const violation = validateValue(v, ctx.limits);
      if (violation) {
        throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'result violates the value model', {
          span: node.span, details: { reason: violation.reason },
        });
      }
      validated.add(v);
    }
    return v;
  }

  /**
   * 沿作用域栈自内向外找绑定，是 §5.4.1 步骤 1「局部绑定优先」的运行期形态。
   * Env 的下标 0 是最外层（驱动层给的空 Map），越靠后越内层，故倒序遍历先命中内层——
   * 与 §4.2.2 的遮蔽规则同向（内层箭头参数遮蔽外层同名参数；声明面冲突已在编译期报 SEM_AMBIGUOUS_BINDING）。
   * 绑定面只有箭头参数这一种来源（§5.4 规则 8 废除了可变 Scope 链，语言里不存在"页面级裸名变量"），
   * 所以命名空间根不经本函数：由 evalMember / evalSemantics 走 ctx.scope.namespaces() 与 readContext 判定。
   * 找不到不算错误，本函数也不产诊断——后果由调用点按位置决定
   * （Identifier 位报 UNSPECIFIED_SEMANTICS，静态链根位改判命名空间是否注册）。
   *
   * @param name 裸标识符名，来自 IdentifierNode.name 或链根
   * @param env 该节点可见的作用域栈，自外而内；进入 lambda 体时由 makeLambdaHandle 冻结的 env 追加一层
   * @returns 命中的 Binding：value 是投递给参数的值，origin 是它的 Provider 来源路径
   *          （仅集合元素参数带，见 makeLambdaHandle）；origin 为 null 表示"已物化的普通值，
   *          后续成员访问走本地 accessorGet、不再折叠成 read"。未命中返回 null
   */
  function lookup(name: string, env: Env): Binding | null {
    for (let i = env.length - 1; i >= 0; i--) {
      const b = env[i].get(name);
      if (b) return b;
    }
    return null;
  }

  /**
   * 定位绑定所在的层与 Binding 本体（1.3.0）：Assign 需要原地改写可变绑定（替换该层 Map 里的项），
   * 闭包捕获的是同一张 Map，因此改写对已捕获的外层闭包可见。查找序与 lookup 一致（自内向外）。
   *
   * @param name 赋值目标标识符名
   * @param env 当前作用域栈
   * @returns 命中时给出所在层 Map 与 Binding；未命中返回 null（由 Assign 报 UNSPECIFIED_SEMANTICS）
   */
  function findBinding(name: string, env: Env): { scope: Map<string, Binding>; binding: Binding } | null {
    for (let i = env.length - 1; i >= 0; i--) {
      const b = env[i].get(name);
      if (b) return { scope: env[i], binding: b };
    }
    return null;
  }

  /**
   * 函数值绑定命名（1.3.0，属性协议 `f.name`）：const/let 声明或赋值把闭包句柄绑到标识符时，
   * 若句柄尚无显示名则写入该标识符名；同一句柄别名绑定时保留首个名字（`const f = x => x; f.name === 'f'`，
   * 匿名立即调用 `(x => x).name === ''`）。
   *
   * @param v 被绑定的值（多数为普通值，函数值时为闭包句柄）
   * @param name 绑定到的标识符名
   * @returns 原值 v（就地写 displayName，不复制、不改值域）
   */
  function nameFunctionValue(v: ExpressionValue, name: string): ExpressionValue {
    if (typeof v === 'object' && v !== null && brandHandle in v) {
      const b = lambdaBindings.get(v as unknown as LambdaHandle);
      if (b && b.displayName === '') b.displayName = name;
    }
    return v;
  }

  /**
   * 函数值属性协议（1.3.0）：只读 `length`（形参个数）与 `name`（绑定显示名），其余键返回 null 由 accessor 拒绝。
   * 句柄不在 lambdaBindings 里（伪造或跨执行复用）同样返回 null。
   *
   * @param target 带品牌 Symbol 的函数值句柄
   * @param key 已过危险键判定的字符串属性名
   * @returns 命中协议属性时给出值（number / string）；未命中返回 null（accessor 据此报 UNSPECIFIED_SEMANTICS）
   */
  function functionProperty(target: object, key: string): ExpressionValue | null {
    const b = lambdaBindings.get(target as LambdaHandle);
    if (!b) return null;
    if (key === 'length') return b.node.params.length;
    if (key === 'name') return b.displayName;
    return null;
  }

  /**
   * §5.4 规则 4（F-60）的折叠前置：把 `page.user.role` 这类**纯静态**成员链拆成
   * 「停住的那个根节点」+ 一串自根向叶排列的键名，供 evalMember 凑成**一次**最深路径 read。
   * 折叠是计费、授权、依赖记录三处口径的唯一单元（maxContextReads 按它计、§7.5 pattern 按它匹配、
   * §8.1 recordRead 记它），所以三处不得各自另立"访问次数"——本函数就是那个"次数"的定义点。
   * 遇 computed 立刻停（`page.list[0].age` 只折到 `page.list`，`[0]` 交回逐键判定）：
   * 计算键要先求值才知道路径段，无法在读取前拼出完整 path，硬折会把 dynamic 读取冒充静态依赖。
   * 键名合法性不在这里判——静态键在编译期已过 §7.2.3 的唯一入口，危险键不可能出现在这条链上；
   * 可选链的短路判定也不在这里（这里只做拆解，短路在 evalMember 的四条腿上按段生效），
   * 但**必须把每段的可选性带出去**：`optional[i]` 与 `keys[i]` 一一对应，
   * 因为 A.8 的 `Member` 行要求"optional 为真且 object 为 nullish 时不求 property、整链短路"，
   * 折叠一旦发生，节点上的 `node.optional` 就只剩这一串标志能表达它属于哪一段（A.6：可选性只作用于紧邻一层）。
   *
   * @param node 链条最外层的 Member 节点（调用点已确认 computed=false，故 keys 至少含一枚）
   * @returns root：链条在此停住的节点——Identifier、非 Member 表达式，或一个 computed Member（此时它自身仍走 evalNode）；
   *          keys：自根向叶顺序的静态键名数组，长度即被折叠掉的层数（也是省下来的 read 次数）；
   *          optional：与 keys 等长的可选链标志，`optional[i]` 为真表示第 i 段的链接写作 `?.`（或 `?.[`）
   */
  function foldStaticChain(node: MemberNode): {
    /**
     * 折叠在此停住的根节点：while 只在"非 Member 或 computed"处退出，故取值只有三类——
     * Identifier（evalMember 据此走绑定腿①/命名空间腿③分派）、computed Member（它自身仍要
     * 经 evalNode 逐键判定）、任意非 Member 表达式（函数调用结果等，先求根再逐键推进的腿④）。
     * 引用指向 AST 原节点，只读消费。返回形状只在本函数签名出现、唯一消费者是 evalMember 的
     * 解构，命名 interface 会虚增导出面，故内联。
     */
    root: ExpressionNode;
    /**
     * 自根向叶顺序的静态键名数组（循环里逐段 unshift 保序）。长度即被折叠掉的层数，也就是
     * 省下来的 contextRead 次数——它是 §7.4 maxContextReads 计费、§7.5 字段 pattern 匹配与
     * §8.1 recordRead 依赖记录三处共用的口径单元。调用点已确认最外层 computed=false，故至少
     * 1 枚；每次新建、可变的普通数组，消费方只按下标读。
     */
    keys: string[];
    /**
     * 与 keys 等长的可选链标志：optional[i] 为真表示第 i 段的链接在源文写作 `?.` 或 `?.[`
     * （A.6：可选性只作用于紧邻一层）。折叠发生后节点上的 node.optional 已无法表达"属于哪一段"，
     * 本数组是唯一载体；readFolded 以"每个 optional[i] 为真的段之前"为唯一切分点做区间折叠，
     * 对应 A.5 首条与 A.8 Member 行的短路语义。
     */
    optional: boolean[]
  } {
    const keys: string[] = [];
    const optional: boolean[] = [];
    let cur: ExpressionNode = node;
    while (cur.kind === 'Member' && !cur.computed) {
      keys.unshift((cur.property as {
        /**
         * MemberNode.property 联合（§4.4 的 StaticKey / ComputedKey 二型）的判别位：循环只沿
         * computed=false 的 Member 走，编译期已保证此时 property 必为静态键形态，故这里是纯类型
         * 收窄、不产生任何运行期校验。形状只在本折叠点读取，不命名以免把节点联合的碎片抬成公共类型。
         */
        kind: 'StaticKey';
        /**
         * 源文书写的属性名：已过编译期 §7.2.3 危险键唯一入口（这就是"键名合法性不在
         * foldStaticChain 复判"的落地依据），此处原样 unshift 进 keys、成为折叠路径的一段。
         */
        value: string
      }).value);
      optional.unshift(cur.optional);
      cur = cur.object;
    }
    return { root: cur, keys, optional };
  }

  /**
   * 节点求值的唯一入口，也是 §5.1 拦截层的完整体：controlEnter（控制点 1~3）→ 语义（5）→
   * checkOutput（6）→ eval 事件（4），四步集中一处，任何构造都不得绕过（T2-EXEC 系列的断言对象）。
   * 生成器形态是"单一实现双驱动"的支点（§10.2、ADR-0002 第 11 条）：本函数与它调用的全部子函数
   * 都用 `yield*` 委托，真正的 `yield` 只在 evalCall 的异步调度点发生一次，于是同步驱动与异步驱动
   * 共享同一份语义代码——不存在两张真值表，§18.5 的四端一致与 §18.6 的差分才有可比的对象。
   * evalDepth 的加减成对出现在 try 与 catch 两侧：异常路径也必须回落，否则同一实例被复用时
   * 残留虚高深度，会把后续节点误判成 EXECUTION_LIMIT（附录 E 的 retryable=true 假象）。
   * catch 侧做三件事后**原样上抛**（不在这里转 Result，收口归驱动层）：
   *   toExpressionError 归一成契约载体 → bindError 补 identity 与 whole/node 类 span →
   *   对 ACCESS_DENIED / UNSAFE_PROPERTY 追记 §13.1 的 deny 事件（这两枚是授权判定，
   *   要能按 rule 聚合出"哪条规则挡的"；其余错误只在收口处记 exit，不叠第二条事件）。
   * 不做的事：不吞异常、不把 undefined 当失败、不判 Profile 与 expectedType（在 finish）。
   *
   * @param node 待求值节点；调用点是 ast 根（两个驱动）或某个构造的子表达式
   * @param env 该节点可见的作用域栈，沿 `yield*` 原样下传；lambda 体的 env 在 makeLambdaHandle 时已冻结
   * @yields 仅 evalCall 会产出 Promise<ExpressionValue>（异步函数调度的让出点），由驱动层 await 后送回
   * @returns ReadResult：value 是过完控制点 6 的值；origin 是它的 Provider 来源路径（非 Provider 来源为 null）。
   *          origin 是折叠读取唯一的载体——丢掉它就会把 `page.rows[0].age` 记成"读整表 + 若干次无痕本地取值"，
   *          §7.5 的字段级 pattern 与 §8.1 的依赖路径同时失真
   */
  function* evalNode(node: ExpressionNode, env: Env): Eval {
    controlEnter(node);
    evalDepth++;
    // 节点自身耗时的起点：与 call 臂同源，取账本 elapsedMs（clock() - 账本构造时刻）。
    // 不用 Date.now 另起一只钟——那会让逐节点耗时与 stats.elapsedMs 在假时钟下互相矛盾（§18.5）。
    const nodeT0 = ctx.budget.snapshot().elapsedMs;
    let out: ReadResult;
    try {
      out = yield* evalSemantics(node, env);
    } catch (x) {
      evalDepth--;
      // DSL 级 throw 是表达式信号（1.3.0），不是引擎拒绝：原样上抛给最近的 Try 或驱动收口，
      // 不归因、不写 deny 事件（否则内层每个节点都会把同一次 throw 记成一次引擎错误）
      if (x instanceof DslThrow) throw x;
      const e = bindError(toExpressionError(x, ctx, node), node);
      if (e.code === 'ACCESS_DENIED' || e.code === 'UNSAFE_PROPERTY') {
        // rule 取拒绝构造点写下的判定层标识（DenyRule），不在这里按 details 反推：
        // 反推会随各站点 details 键的增减静默失真。缺省时回落成 code，保证字段恒非空。
        trace.push({ kind: 'deny', nodeId: node.id, code: e.code, rule: String(e.details?.rule ?? e.code) });
      }
      throw e;
    }
    evalDepth--;
    const value = checkOutput(out.value, node);
    trace.push({ kind: 'eval', nodeId: node.id, node: node.kind, type: tagToType(value), elapsedMs: ctx.budget.snapshot().elapsedMs - nodeT0 });
    return { value, origin: out.origin };
  }

  /**
   * §4.4 十四种 NodeKind 的语义分支表，附录 A 唯一的运行期落地点；
   * 控制点工作全在 evalNode，本函数只回答"这个构造在 A 的真值表下产出什么、按什么序产出"。
   * switch 覆盖全部 14 种且**没有 default**：新增 kind 时缺分支会因"生成器缺少结尾 return"当场编译失败，
   * 这是 §4.4.3 "kind 集合双向差集为空"（T2-ORDER-03）在解释器侧的同源约束，不靠评审记忆。
   * 逐分支要点（求值序一律见 A.8）：
   *   Literal——直接给值，数字顺手归一 -0；字面量的除零与溢出在编译期判（ADR-0001 第 3 项：不做 AST 重写）。
   *   Identifier——只查 Env；未命中报 UNSPECIFIED_SEMANTICS（route=construct、basis=dynamic），
   *     而不是 §5.4.1 的 SEM_UNKNOWN_*：那些是编译期 Diagnostic 通道的码，运行期重复产码违反 §13.2 规则 5 的通道互斥。
   *   Array——元素按索引升序，产出前判 maxArrayLength，Object.freeze 后交出（§9.1 规则 3 的只读面）。
   *   Object——按书写序，每项**计算键先于 value**；键只接受 string 与有限 number（number 走 numberToString），
   *     其余 TYPE_OPERATOR_ERROR(phase='type')；写入与收尾过 SafeValueFactory（无原型 + defineProperty + 属性数上限）。
   *   Member / Call / Binary——各自委托到专用分支函数，本处只作转发。
   *   Unary——`!` 走 A.1 的 ToTruth；正负号要求操作数是数字，否则 TYPE_OPERATOR_ERROR（A.3 不做隐式转换）。
   *   Conditional——先 test，然后**且仅然后**求命中支；未命中支不得留下任何记录（A.4 + A.8）。
   *   ArrowFunction——出现在这里即非法：高阶参数位在 evalCall 里被拦下并物化成句柄，永不到达本函数（§6.5 规则 1）。
   *   Template——逐 part 拼接，Text 直取、Expression 经 stringifyForTemplate（A.7），末尾统一判 maxStringLength；
   *     槽数上限属词法层（§4.2.6），运行期不重复判。
   *   Pipe——先 input，再把上一阶段产出注入下一阶段的第 0 实参位且**不重复求值**（§4.4.1 不变量 9）。
   *   Await——只做 Profile 准入（非 async-read 报 ASYNC_NOT_ALLOWED），随后原样委托子表达式：
   *     真正的让出点在 evalCall 的 schedule（§10.2 规则 8），await 不改变子表达式之间的相对次序（A.8）。
   *
   * @param node 已进入控制点的节点
   * @param env 该节点的作用域栈
   * @returns ReadResult（经 `yield*` 向上透传，途中可能让出一次给异步调度）；
   *          失败一律抛出 ExpressionError，不在返回值里编码错误
   */
  function* evalSemantics(node: ExpressionNode, env: Env): Eval {
    switch (node.kind) {
      case 'Literal':
        return { value: typeof node.value === 'number' ? normalizeNumber(node.value) : node.value, origin: null };
      case 'Identifier': {
        const b = lookup(node.name, env);
        if (b) return { value: b.value, origin: b.origin };
        throw makeError('UNSPECIFIED_SEMANTICS', 'execute', 'unresolved identifier at runtime', {
          span: node.span,
          details: { route: 'construct', leftType: 'none', rightType: 'none', construct: 'Identifier', basis: 'dynamic' },
        });
      }
      case 'Array': {
        const elements: ExpressionValue[] = [];
        for (const el of node.elements) elements.push((yield* evalNode(el, env)).value);
        ctx.budget.checkCollection(elements.length);
        return { value: Object.freeze(elements), origin: null };
      }
      case 'Object': {
        const target = factory.emptyObject();
        for (const p of node.properties) {
          let key: string;
          if (p.computed) {
            const k = (yield* evalNode(p.key as ExpressionNode, env)).value;
            if (typeof k === 'string') key = k;
            else if (typeof k === 'number' && Number.isFinite(k)) key = numberToString(k);
            else {
              throw makeError('TYPE_OPERATOR_ERROR', 'type', 'computed key must be String or finite Number', { span: (p.key as ExpressionNode).span });
            }
          } else {
            key = (p.key as {
              /**
               * Object 属性键的形态标签：本分支在 `!p.computed` 一侧，AST 契约保证非计算键在
               * 书写期即定名（ComputedKey 腿走上面的先求值再收窄）。同为匿名断言形状，
               * 只服务这一行读取，不进导出面。
               */
              kind: 'StaticKey';
              /**
               * 对象字面量键的原始名，直接作为 factory.defineOwn 的写入键。合法性依编译期
               * §7.2.3 唯一入口已判（与折叠链同口径），危险键与原型污染防线由 SafeValueFactory
               * 在写入侧按 §7.2.3 再拦一次，这里不做第三种校验。
               */
              value: string
            }).value;
          }
          const v = (yield* evalNode(p.value, env)).value;
          factory.defineOwn(target, key, v, ctx);
        }
        return { value: factory.finish(target, ctx), origin: null };
      }
      case 'Member':
        return yield* evalMember(node, env);
      case 'Call':
        return yield* evalCall(node, env, null);
      case 'Unary': {
        const a = (yield* evalNode(node.argument, env)).value;
        if (node.operator === '!') return { value: !toTruth(a), origin: null };
        if (typeof a !== 'number') {
          throw makeError('TYPE_OPERATOR_ERROR', 'type', 'unary +/- requires a number operand', { span: node.span });
        }
        return { value: normalizeNumber(node.operator === '-' ? -a : a), origin: null };
      }
      case 'Binary':
        return yield* evalBinary(node, env);
      case 'Conditional': {
        const test = (yield* evalNode(node.test, env)).value;
        return toTruth(test) ? yield* evalNode(node.consequent, env) : yield* evalNode(node.alternate, env);
      }
      case 'ArrowFunction':
        // 1.2.0：函数成为一等值——值位置的箭头求值为闭包句柄（spec=null），可被 const 绑定、
        // 作实参传递、作返回值；lambda 参数位仍由 evalCall 在实参投递时物化成带 spec 的句柄（不经本分支）。
        return { value: makeLambdaHandle(node, env, null, null, 0, node.id) as unknown as ExpressionValue, origin: null };
      case 'Let':
      case 'Var': {
        // 声明表达式（1.2.0 const / 1.3.0 let）：先求 value，再把结果绑定进新作用域层求 body。
        // origin 随值一起入绑定：`const u = page.user; u.name` 的成员访问会续接 page.user.name 这条
        // 授权/依赖路径（与 lambda 参数绑定同口径，避免绕开字段级 Capability 判定）。
        // 1.3.0 递归：value 为箭头字面量时先在 scope 里占位再求值，使闭包捕获的环境已含自身
        // （`const f = x => x <= 1 ? 1 : x * f(x - 1)`）；回填绑定后体内 lookup 命中真实句柄。
        // mutable 仅 let（Var）为 true，const 为 false（Assign 据此判定可否改写）。
        const mutable = node.kind === 'Var';
        const scope = new Map<string, Binding>();
        if (node.value.kind === 'ArrowFunction') {
          scope.set(node.name, { value: undefined, origin: null, mutable });
          const bound = yield* evalNode(node.value, [...env, scope]);
          const value = nameFunctionValue(bound.value, node.name);
          scope.set(node.name, { value, origin: bound.origin, mutable });
          return yield* evalNode(node.body, [...env, scope]);
        }
        const bound = yield* evalNode(node.value, env);
        const value = nameFunctionValue(bound.value, node.name);
        scope.set(node.name, { value, origin: bound.origin, mutable });
        return yield* evalNode(node.body, [...env, scope]);
      }
      case 'Assign': {
        // 赋值表达式（1.3.0）：先求右值，再定位目标绑定。
        // 只有 let 绑定（mutable=true）可被赋值；对不可变绑定或未解析目标报 UNSPECIFIED_SEMANTICS
        // （execute 通道，route='construct'，construct='Assign'，basis='dynamic'）。
        // 原地替换该层 Map 里的 Binding 对象（不改字段），闭包捕获同一张 Map 故改写对其可见。
        const rhs = yield* evalNode(node.value, env);
        const slot = findBinding(node.name, env);
        if (!slot || !slot.binding.mutable) {
          throw makeError('UNSPECIFIED_SEMANTICS', 'execute', 'assignment to immutable or unresolved binding', {
            span: node.span,
            details: {
              route: 'construct', leftType: 'none', rightType: valueTag(rhs.value),
              construct: 'Assign', basis: 'dynamic',
            },
          });
        }
        const value = nameFunctionValue(rhs.value, node.name);
        slot.scope.set(node.name, { value, origin: rhs.origin, mutable: true });
        return { value, origin: rhs.origin };
      }
      case 'Seq':
        // 语句序列（1.3.0）：先 first 后 second，丢弃 first 的值；first 中未捕获的 throw 照常中断
        yield* evalNode(node.first, env);
        return yield* evalNode(node.second, env);
      case 'While': {
        // while 循环（1.3.0）：test 经 A.1 真值判定；每轮 test 与 body 各过 evalNode 控制点，
        // 步数/超时/取消/深度/授权约束照常生效（预算超限抛 EXECUTION_LIMIT），不存在绕开账本的循环。
        for (;;) {
          if (!toTruth((yield* evalNode(node.test, env)).value)) break;
          yield* evalNode(node.body, env);
        }
        return { value: undefined, origin: null };
      }
      case 'Try': {
        // try/catch（1.3.0）：只捕获 DSL 级 throw（DslThrow）；引擎自身拒绝（ExpressionError）与预算/取消
        // 一律原样上抛，不被表达式 catch 吞掉。catch 绑定不可变、origin=null（被抛值是已物化值）。
        try {
          return yield* evalNode(node.body, env);
        } catch (x) {
          if (!(x instanceof DslThrow)) throw x;
          const scope = new Map<string, Binding>();
          scope.set(node.catchName, { value: x.value, origin: null, mutable: false });
          return yield* evalNode(node.handler, [...env, scope]);
        }
      }
      case 'Throw': {
        // throw（1.3.0）：先求值再抛 DSL 信号；未捕获时由驱动收口转成 RUNTIME_ERROR
        const v = (yield* evalNode(node.value, env)).value;
        throw new DslThrow(v);
      }
      case 'Template': {
        let s = '';
        for (const part of node.parts) {
          if (part.kind === 'Text') { s += part.value; continue; }
          const v = (yield* evalNode(part.value, env)).value;
          s += stringifyForTemplate(v, part.value);
        }
        ctx.budget.checkString(s.length);
        return { value: s, origin: null };
      }
      case 'Pipe': {
        let input = yield* evalNode(node.input, env);
        for (const stage of node.stages) {
          input = yield* evalCall(stage, env, input);
        }
        return input;
      }
      case 'Await': {
        if (ctx.profile !== 'async-read') {
          throw makeError('ASYNC_NOT_ALLOWED', 'execute', 'await requires the async-read profile', { span: node.span });
        }
        // 异步调度的发起点在 evalCall 的 schedule（§10.2 规则 8）；Await 只加一次调度点，
        // 不改变子表达式相对次序（A.8）
        return yield* evalNode(node.argument, env);
      }
    }
  }

  /**
   * 带可选链的折叠读取（A.5 首条 + A.8 `Member` 行的落地点），只服务 evalMember 的腿①与腿③。
   *
   * 为什么必须分段、又不能逐段读：`page.a?.b.c` 的短路条件取决于 `page.a` 的**运行时值**，
   * 而折叠读取（§5.4 规则 4）把整串键一次交给 Provider——一次读到底就等于替"根本不该发生的读取"
   * 也做了 Capability 检查、计费与依赖记录。A.5 明令"不再触发该路径的 Capability 检查"，
   * 后果还不止多余计费：字段级授权只授到 `page.a` 时，深路径会被判 `ACCESS_DENIED`，
   * 而按 A.5 该表达式应当安静地给出 `undefined`（缺失路径与拒绝路径不可折叠的同一条取向）。
   * 反过来逐段读又会把无 `?.` 的链也拆成 N 次 read，破掉折叠口径（§7.4 maxContextReads、
   * §8.1 recordRead、contract 用例"只产生一次最深路径 read"）。
   * 所以切分点只有一个：**每个 `optional[i]` 为真的段之前**。区间内相邻的普通段仍折成一次 read，
   * 于是无 `?.` 的链行为与本函数不存在时完全一致（本函数被调用但走单次 read），
   * 含 k 个可选段的链至多 k+1 次 read，短路命中时停在第 i 次且后续一次都不发。
   *
   * @param origin 起点出处：腿① 传绑定的 `namespace + path`，腿③ 传命名空间名与空路径
   * @param keys 折叠出的静态键名（自根向叶）
   * @param optional 与 keys 等长的可选链标志，`optional[i]` 表示第 i 段的链接写作 `?.`
   * @param node 归属节点：readContext 的 Trace 事件与错误 span 一律取整条链最外层（既有口径）
   * @param startValue 起点已有值时传它（腿① 的绑定值），无值时传 undefined
   * @param testStart 起点值是否可参与 nullish 判定：腿① 为真（`filter(r => r?.age)` 里 r 本身可能是 null），
   *                  腿③ 为假——命名空间根不是一个"读出来的值"，判它会把 `page?.x` 误短路成 undefined
   * @returns 短路命中给 `{ value: undefined, origin: null }`（origin 置空是刻意的：链已停，
   *          外层若再套成员也不得续读同一出处）；否则给最后一次 readContext 的结果
   */
  function readFolded(
    origin: Origin, keys: readonly string[], optional: readonly boolean[], node: MemberNode,
    startValue: ExpressionValue, testStart: boolean,
  ): ReadResult {
    let curOrigin = origin;
    let curValue = startValue;
    let testable = testStart;
    let i = 0;
    while (i < keys.length) {
      if (testable && optional[i] && (curValue === null || curValue === undefined)) return { value: undefined, origin: null };
      let end = i + 1;
      while (end < keys.length && !optional[end]) end++;
      const path = [...curOrigin.path, ...keys.slice(i, end)];
      const read = readContext(ctx, trace, node, curOrigin.namespace, path, false);
      curOrigin = { namespace: curOrigin.namespace, path };
      curValue = read.value;
      testable = true;
      i = end;
    }
    return { value: curValue, origin: curOrigin };
  }

  /**
   * MemberNode 求值——§7.2.2（SafeObjectAccessor 唯一访问入口）、§5.4 规则 4（折叠读取）
   * 与附录 A.5（缺失 / 越界 / 非法索引三分）的交汇点：决定一次成员访问走 **Provider 折叠 read**
   * 还是走 **本地 accessorGet**，判据只有一个——手里那层值有没有 origin（来源路径）。
   * 静态链（computed=false）先折叠，再分三条腿：
   *   ① 根命中 Env 绑定**且绑定带 origin**（lambda 的集合元素参数，见 makeLambdaHandle）：
   *      把 origin.path 与整串 keys 接成**一条**完整路径 read（dynamic=false）。
   *      于是 `filter(r => r.age)` 判的是 `['rows', 3, 'age']` 这条路径，§7.5 的字段级 pattern
   *      必须另有 `rows[*].age`——只授容器会在第一次回调就 ACCESS_DENIED（§6.5 规则 3 的"逐次"口径）。
   *   ② 根命中绑定但 origin=null（已物化的值，如函数返回的子对象）：逐键 accessorGet，
   *      不读 Provider、不记依赖、不计 maxContextReads——它本来就不是上下文数据。
   *   ③ 根不是绑定而是已注册命名空间（ctx.scope.namespaces()）：从根起一次性 read。
   *      三者都不是才报 SEM_UNKNOWN_NAMESPACE（§5.4.1 步骤 4 的码；运行期出现说明该路径在编译期
   *      落在 unknown 面上，故仍按语义码报出，span 取根名而非整条链）。
   *   根是别的表达式（链式调用结果、数组字面量等）时先 evalNode 求根，再逐键推进——
   *   每层都重新问一次"有没有 origin"，所以 `f(x).a.b` 里 a 一旦失去来源，b 就退回本地访问。
   * 计算键（computed=true）不可折叠：先 object 后 property（A.8），键只接受 string / number，
   * 其余 TYPE_OPERATOR_ERROR(phase='type')、span 归 property。带 origin 的容器上**先**按 A.5 判非法索引
   * （非整数、负数，以及除 length 之外的字符串键）再进读取边界：顺序反了非法索引会被 Provider 折叠成
   * missing→undefined，把 A.5 明确定义的组合吞进 §5.4.1 的渐进式口径（ADR-0002 第 10 条：
   * "非法索引不得折叠为 missing"）；合法则 readContext(dynamic=true)，让 §8.1 把它标成动态依赖、
   * 失效范围放宽到命名空间级（§5.4 规则 6）。
   * 可选链（`node.optional`，源文 `a?.b` / `a?.[k]`）按 A.5 首条与 A.8 `Member` 行落地：
   * 该段链接为 `?.` 且上一层值是 nullish 时**整链短路为 undefined**，且不求 property 表达式、
   * 不发 read、不触发 Capability 检查、不记依赖、不计 maxContextReads（A.6 说明可选性只作用于紧邻一层，
   * 但 A.8 冻结的是"整链短路"，故被跳过的不只是那一层，链尾的普通段一并作废）。
   * 静态链四条腿各自的位置：腿①③ 交给 readFolded 在可选段前切分折叠区间；腿②④ 本就逐键推进，
   * 在键循环入口判 nullish 即可（零额外成本）。`optional` 为假而值 nullish 的访问仍走
   * accessorGet 的 UNSPECIFIED_SEMANTICS(route=access) 留白腿——那是 A 表未定义的另一种组合，
   * 不得被短路规则顺带放行，否则 `a.b` 与 `a?.b` 在四端就只剩一个取值（用例见 vectors 的 A5-* 组）。
   *
   * @param node 链条最外层的 Member 节点。它的 span 同时用于 read 边界与索引判定的归属
   *             （property 腿取整条链而非单段，是本层与 §13.2 规则 9 第 3 级的既有偏差）
   * @param env 当前作用域栈，用于解析静态链根
   * @returns 折叠 read 的结果（带 origin，后续链条可继续折）或本地取值的结果（origin=null）；
   *          中途可能因根是函数调用而让出一次；失败抛出
   */
  function* evalMember(node: MemberNode, env: Env): Eval {
    if (!node.computed) {
      const { root, keys, optional } = foldStaticChain(node);
      if (root.kind === 'Identifier') {
        const b = lookup(root.name, env);
        if (b) {
          if (b.origin) {
            return readFolded(b.origin, keys, optional, node, b.value, true);
          }
          let cur: ExpressionValue = b.value;
          for (let i = 0; i < keys.length; i++) {
            if (optional[i] && (cur === null || cur === undefined)) return { value: undefined, origin: null };
            cur = accessorGet(cur, keys[i], ctx, node, functionProperty);
          }
          return { value: cur, origin: null };
        }
        if (ctx.scope.namespaces().includes(root.name)) {
          return readFolded({ namespace: root.name, path: [] }, keys, optional, node, undefined, false);
        }
        throw makeError('SEM_UNKNOWN_NAMESPACE', 'semantic', 'namespace is not registered', { span: root.span });
      }
      let cur = yield* evalNode(root, env);
      for (let i = 0; i < keys.length; i++) {
        if (optional[i] && (cur.value === null || cur.value === undefined)) return { value: undefined, origin: null };
        if (cur.origin) {
          cur = readContext(ctx, trace, node, cur.origin.namespace, [...cur.origin.path, keys[i]], false);
        } else {
          cur = { value: accessorGet(cur.value, keys[i], ctx, node, functionProperty), origin: null };
        }
      }
      return cur;
    }
    const obj = yield* evalNode(node.object, env);
    // A.8：optional 为真且 object 为 nullish 时**不求 property 表达式**，短路必须先于键求值，
    // 否则 `a?.[f()]` 的键侧副作用与依赖记录会在本该短路的分支上发生
    if (node.optional && (obj.value === null || obj.value === undefined)) return { value: undefined, origin: null };
    const keyVal = (yield* evalNode(node.property as ExpressionNode, env)).value;
    let key: string | number;
    if (typeof keyVal === 'string' || typeof keyVal === 'number') key = keyVal;
    else {
      throw makeError('TYPE_OPERATOR_ERROR', 'type', 'computed member key must be String or Number', { span: (node.property as ExpressionNode).span });
    }
    if (obj.origin) {
      // A.5：数组非法索引在读取边界前判定（缺失路径与非法索引不可折叠）
      if (Array.isArray(obj.value)) {
        if (typeof key !== 'number' || !Number.isInteger(key) || key < 0) {
          if (key !== 'length') {
            throw makeError('TYPE_OPERATOR_ERROR', 'type', 'invalid array index', { span: (node.property as ExpressionNode).span });
          }
        }
      }
      return readContext(ctx, trace, node, obj.origin.namespace, [...obj.origin.path, key], true);
    }
    return { value: accessorGet(obj.value, key, ctx, node, functionProperty), origin: null };
  }

  /**
   * 二元运算的 A.2 / A.3 / A.4 落地：先 left 后 right（A.8 源码序），短路三码在命中侧
   * **根本不对右操作数求值**，因此右侧不得出现任何 read / eval 记录（A.4 与 §6.5 规则 5 同源）。
   * 判定链按"不求右值能否出结果"排列，每一步同时决定"报哪个码、归到哪个区间"：
   *   `&&` `||` `??`——产出的是**操作数本身**而非布尔（A.4：`a && b` 为假时返回 a），
   *     这是与 JS 同形的关键差异，也是 condition Profile 下 `count && flag` 会被
   *     finish 判 TYPE_MISMATCH 的原因；origin 一律置 null（结果不再对应单一 Provider 路径）。
   *   `===` `!==` `==` `!=`——A.2：严格含引用同一性、不做跨类型归一；宽松只多 null≈undefined 一个点；
   *     深比较在这里不可得，只有 equals / deepEquals 函数一条路。
   *   `+` 两侧同为 string → 拼接并当场判 maxStringLength（拼完即判，不留到控制点 6 再算一遍）。
   *   其余算术要求两侧都是 number。**不做隐式字符串化**（A.3 的 `'a' + 1` 与 JS 不同）；
   *     违反时分诊两路：算术五则是 A.3 明确定义的非法 → TYPE_OPERATOR_ERROR；
   *     比较运算是 A.3 未列出的组合 → UNSPECIFIED_SEMANTICS（route=arithmetic、basis=dynamic），
   *     按 §1.3 留白规则拒绝而不是补语义。
   *   `/` `%` 右值为 0 → DIVISION_BY_ZERO，span 取 **right**（附录 E 第 5 列，不得上浮到整个构造）。
   *   `<` `<=` `>` `>=` 直接出布尔，不参与有限性检查——两操作数已是有限数（§9.1 规则 2 保证值域里没有 NaN/∞）。
   *   算术结果非有限 → NUMERIC_OVERFLOW（A.3 的 `1e308 * 10`），span 取 left（badOperand 取最左）；
   *     有限结果再过 normalizeNumber 把 -0 归一。
   * 余数符号跟随被除数（A.3 明确写死，避免实现分歧）；`**` 与位运算在语法层就不存在。
   *
   * @param node 二元节点；operator 取值域由 §4.3 冻结，落到 default 的只有"语法能拼出但语义未定义"的组合
   * @param env 当前作用域栈
   * @returns 结果值（origin 恒 null：二元产出是新构造的值，不是上下文路径）；失败抛出
   */
  function* evalBinary(node: BinaryNode, env: Env): Eval {
    const op = node.operator;
    const left = (yield* evalNode(node.left, env)).value;
    if (op === '&&') {
      if (!toTruth(left)) return { value: left, origin: null };
      return { value: (yield* evalNode(node.right, env)).value, origin: null };
    }
    if (op === '||') {
      if (toTruth(left)) return { value: left, origin: null };
      return { value: (yield* evalNode(node.right, env)).value, origin: null };
    }
    if (op === '??') {
      if (left !== null && left !== undefined) return { value: left, origin: null };
      return { value: (yield* evalNode(node.right, env)).value, origin: null };
    }
    const right = (yield* evalNode(node.right, env)).value;
    if (op === '===') return { value: strictEquals(left, right), origin: null };
    if (op === '!==') return { value: !strictEquals(left, right), origin: null };
    if (op === '==') return { value: looseEquals(left, right), origin: null };
    if (op === '!=') return { value: !looseEquals(left, right), origin: null };
    if (op === '+' && typeof left === 'string' && typeof right === 'string') {
      const s = left + right;
      ctx.budget.checkString(s.length);
      return { value: s, origin: null };
    }
    if (typeof left !== 'number' || typeof right !== 'number') {
      if (op === '+' || op === '-' || op === '*' || op === '/' || op === '%') {
        throw makeError('TYPE_OPERATOR_ERROR', 'type', 'arithmetic requires number operands (string + string for concatenation)', { span: node.span });
      }
      throw makeError('UNSPECIFIED_SEMANTICS', 'execute', 'undefined comparison combination', {
        span: node.span,
        details: { route: 'arithmetic', leftType: valueTag(left), rightType: valueTag(right), construct: 'Binary', basis: 'dynamic' },
      });
    }
    if ((op === '/' || op === '%') && right === 0) {
      throw makeError('DIVISION_BY_ZERO', 'execute', 'division by zero', { span: node.right.span });
    }
    let r: number;
    switch (op) {
      case '+': r = left + right; break;
      case '-': r = left - right; break;
      case '*': r = left * right; break;
      case '/': r = left / right; break;
      case '%': r = left % right; break;
      case '<': return { value: left < right, origin: null };
      case '<=': return { value: left <= right, origin: null };
      case '>': return { value: left > right, origin: null };
      case '>=': return { value: left >= right, origin: null };
      default:
        // 五枚键必须齐备（§13.2 规则 8 / UnspecifiedSemanticsDetails）：本分支是二元算术 switch 的
        // 兜底腿，两侧都已确认是 number，故 leftType/rightType 取真实值档而非 'none'，
        // construct 恒 'Binary'、basis 恒 'dynamic'（运行期通道）。漏填 details 会让 T2-SPEC-03
        // 的逐字段比对在本腿缺载，四端对同一未定义算子给不出可比的三元组身份。
        throw makeError('UNSPECIFIED_SEMANTICS', 'execute', 'undefined operator', {
          span: node.span,
          details: { route: 'arithmetic', leftType: valueTag(left), rightType: valueTag(right), construct: 'Binary', basis: 'dynamic' },
        });
    }
    if (!Number.isFinite(r)) {
      throw makeError('NUMERIC_OVERFLOW', 'execute', 'arithmetic result is not finite', { span: node.left.span });
    }
    return { value: normalizeNumber(r), origin: null };
  }

  /**
   * 模板插值的字符串化，附录 A.7 第一列「模板内字符串化」的运行期实现
   * （同表第二列的 `toString()` 函数由函数侧按同一张表处理，两处口径必须逐行相等）。
   * 三条归一规则各有出处：null / undefined 出**空串**而不是 "null" / "undefined"（A.7 首行，
   * 低代码里 `page.nick` 缺值时拼出 "null" 是最常见的显示事故）；boolean 出 'true' / 'false'；
   * number 必须经 numberToString 而非宿主 String(n)——后者在四端的指数阈值与最短精度不同，
   * 是 `env.locale` 之外影响跨端显示的第二大来源（§9.1、附录 G.3 的 golden vectors 即其验收面）。
   * 数组 / 对象一律拒绝而不是"顺手 stringify"：A.7 把它们标为非法，§9.1 规则 1 又明令禁止静默降级——
   * 拼成 "1,2" 或 "[object Object]" 会把类型错误伪装成合法文本，是最低代码最难排查的一类问题；
   * 修复路径直接写进消息（join / jsonStringify）。本层刻意不判长度：整段模板串在 Template 分支
   * 末尾按 maxStringLength 统一判一次，逐槽判会让"槽数 × 长度"的口径与 D.1 的声明对不上。
   *
   * @param v 插值表达式的产出值（已过控制点 6，故此处不再见非有限数）
   * @param node 该插值的子表达式节点，仅用于 INVALID_EXPRESSION_VALUE 的 span 归属（phase='execute'）
   * @returns 可直接拼进模板的文本；数组 / 对象抛 INVALID_EXPRESSION_VALUE，不返回占位串
   */
  function stringifyForTemplate(v: ExpressionValue, node: ExpressionNode): string {
    if (v === null || v === undefined) return '';
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (typeof v === 'number') return numberToString(v);
    if (typeof v === 'string') return v;
    throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'array/object cannot be stringified in templates; use join()/jsonStringify()', { span: node.span });
  }

  // ---------- 函数调用（§7.3 校验链） ----------

  /**
   * §6.5 规则 0 的实参投递动作：把高阶参数位上的箭头**物化成不透明句柄**交给内置原语，而不是交值。
   * 句柄只带两枚字段——unique symbol 品牌与 nodeId；真正的求值材料（箭头节点、冻结的词法环境 env、
   * 声明 spec、集合来源路径、item 参数位）存进本次执行私有的 lambdaBindings。
   * 这就是"循环在 Core 内、求值权在解释器"的实现形态（§6.5 决策段）：宿主原语拿到句柄只能回调，
   * 摸不到 AST，也无法把箭头编译成闭包或字符串再自行执行（那条路会绕开每步预算、字段授权与 span）。
   * 品牌 symbol 不可由宿主伪造（不在 JSON 里、跨包不可枚举），因此 §4.4.1 不变量 2/6 的"宿主不可造"
   * 在本层由 WeakMap 式查找再兜一次：查不到绑定即视为非法句柄。
   * env 按引用存当前栈数组，即规则 3 的"捕获自由变量"；捕获集合本身在编译期确定并并入 §8.1 依赖，
   * 运行期不重复登记。Map 随解释器实例回收，生命周期恰等于一次执行，无需显式清理。
   *
   * @param arrow 箭头节点；消费 id（句柄 nodeId，同时是 §6.5 规则 6 的诊断锚）与 params / body
   * @param env 调用发生处的作用域栈，原样冻结为体的外层；内层 scope 在每次 invoke 时新建
   * @param spec 注册声明的 LambdaSpec；本层只取 maxInvocations（与 limits 取交集判额）
   * @param collectionOrigin 首个实参（集合）的 Provider 来源路径；null 时 lambda 体的成员访问退回本地取值，
   *                         即"对函数返回的数组做 filter"不会凭空生出一条授权路径
   * @param itemParamIndex 箭头参数中"集合元素"所在下标：reduce 是 1（累加器在前），其余原语是 0。
   *                       只有这一位的绑定会被打上逐元素 origin，下标取本次回调的 meta.index
   * @param hostNodeId 发起本次高阶调用的 Call 节点 id，存进绑定供 callback 事件的 lambdaOf 使用；
   *                   与 arrow.id 分开存才能让"被唤起的 lambda"与"它归属的宿主构造"在轨迹里可区分
   * @returns 新发放的 LambdaHandle；同一箭头节点被多次投递（嵌套或重复求值）会得到不同句柄，
   *          彼此独立计额，不共享绑定
   */
  function makeLambdaHandle(arrow: ArrowFunctionNode, env: Env, spec: LambdaSpec | null, collectionOrigin: Origin | null, itemParamIndex: number, hostNodeId: NodeId): LambdaHandle {
    const handle: LambdaHandle = { [brandHandle]: 'lambda', nodeId: arrow.id };
    lambdaBindings.set(handle, { node: arrow, env, spec, collectionOrigin, itemParamIndex, hostNodeId, displayName: '' });
    return handle;
  }

  /** 宿主侧唯一能拿到的高阶调用入口：把内置原语的回调重新交回本解释器求值（契约见 §6.5 LambdaInvoker）。 */
  const lambdaInvoker = {
    /**
     * §6.5 规则 4 / 6 / 7 的执行点，也是 lambda 体唯一的求值通道（map / filter / reduce 等内置原语
     * 在自己的 executeHigherOrder 里逐元素调它）。规则 4 的三道额度在此叠加，缺一即成 F-44 的绕过面：
     *   ① 单次调用上界 `min(spec.maxInvocations, limits.maxCallbackInvocations)`，按 meta.index 判
     *      → LAMBDA_INVOCATION_LIMIT（details 带 cap 与 index；**绝不静默截断**返回部分聚合值，
     *      部分聚合在业务上看起来完全合法）；
     *   ② 跨调用点的总回调数由 ctx.budget.consumeCallback() 判（同一枚码、同一个账本实例，F-63）；
     *   ③ 体内每个节点照常经 evalNode 扣步数、查深度、走授权——回调不是特权路径。
     * 参数绑定按箭头声明序逐个建内层 scope：arity 一致性与参数类型已由编译期判（规则 2），
     * 这里缺席的实参自然取 undefined，不再重复报错。其中 item 位按 collectionOrigin + meta.index
     * 打上逐元素来源路径，于是体内的 `r.age` 折叠成 `['rows', 3, 'age']` 这条完整 read（规则 3 的"逐次"）。
     * 驱动方式是**同步跑生成器且只 next() 一次**：一旦让出即 ASYNC_NOT_ALLOWED（规则 7 禁体内异步，
     * 异步高阶原语登记为 AC-10、第一阶段不做），这也是"单一实现双驱动"在回调侧的落点。
     * 与解释器其它收口不同，本方法**返回 Result 而不抛异常**（契约签名如此）：宿主原语拿到 err 后
     * 自行决定中止还是继续，Core 不替它编排循环；错误已按规则 6 改写——保留原语义码、
     * span 覆写成箭头体而非函数调用点、details.callbackIndex 记下标（bindError 先补的 node 级区间在此让位）。
     *
     * @param handle makeLambdaHandle 发放的句柄；查不到绑定即 LAMBDA_NOT_ALLOWED（句柄不属于本次执行，
     *               宿主伪造或跨执行复用都落到这条腿）
     * @param args 传入体内的实参，个数与 spec.arity 对应，元素须在 §9.1 值域内（原语自己负责构造）
     * @param meta 仅含 index：本次回调的元素下标，只用于判额、来源路径拼接与诊断定位，不参与求值
     * @returns ok(体的产出值，已过控制点 6) 或 err(ExpressionError)；永不抛异常、永不返回 Promise
     */
    invoke(
      handle: LambdaHandle,
      args: readonly ExpressionValue[],
      meta: {
        /**
         * 本次回调的下标，0 起、单位"次"，由内置原语的循环写入。实现内三个消费点：判额
         * `meta.index >= cap`（cap 取 min(spec.maxInvocations, ctx.limits.maxCallbackInvocations)，
         * §6.5 规则 4 第 ① 道额度，越界返回 LAMBDA_INVOCATION_LIMIT 并在 details 带 cap 与 index，
         * 绝不静默截断聚合值）；callback 轨迹与失败时 details.callbackIndex 的归因定位；
         * item 参数 origin 的逐元素下标段。不参与求值本身；总回调数另走 consumeCallback，不看本位。
         */
        readonly index: number
      }
    ): Result<ExpressionValue> {
      const binding = lambdaBindings.get(handle);
      if (!binding || binding.spec === null) {
        // spec 为 null 的是函数值（闭包）句柄，不是高阶参数位发放的回调句柄，不能交给原语回调
        return err(bindError(makeError('LAMBDA_NOT_ALLOWED', 'function', 'invalid lambda handle'), null));
      }
      const spec = binding.spec;
      const cap = Math.min(spec.maxInvocations, ctx.limits.maxCallbackInvocations);
      if (meta.index >= cap) {
        return err(bindError(makeError('LAMBDA_INVOCATION_LIMIT', 'function', 'lambda invocation cap reached', {
          details: { cap, index: meta.index },
        }), binding.node));
      }
      try {
        ctx.budget.consumeCallback();
        trace.push({ kind: 'callback', nodeId: binding.node.id, lambdaOf: binding.hostNodeId, index: meta.index });
        const scope = new Map<string, Binding>();
        binding.node.params.forEach((p, j) => {
          const origin = j === binding.itemParamIndex && binding.collectionOrigin
            ? { namespace: binding.collectionOrigin.namespace, path: [...binding.collectionOrigin.path, meta.index] }
            : null;
          scope.set(p, { value: args[j], origin, mutable: false });
        });
        const gen = evalNode(binding.node.body, [...binding.env, scope]);
        const step = gen.next();
        if (!step.done) {
          throw makeError('ASYNC_NOT_ALLOWED', 'execute', 'async work is forbidden inside lambda bodies', { span: binding.node.body.span });
        }
        return ok(step.value.value);
      } catch (x) {
        if (x instanceof DslThrow) {
          const e = bindError(makeError('RUNTIME_ERROR', 'execute', 'uncaught throw', {
            details: { thrownType: valueTag(x.value) },
          }), binding.node.body);
          e.span = binding.node.body.span;
          e.details = { ...e.details, callbackIndex: meta.index };
          return err(e);
        }
        const e = bindError(toExpressionError(x, ctx, binding.node.body), binding.node.body);
        e.span = binding.node.body.span; // §6.5 规则 6：span 指向箭头体
        e.details = { ...e.details, callbackIndex: meta.index };
        return err(e);
      }
    },
  };

  /**
   * 函数值调用（1.2.0）：被调值是一个闭包句柄（箭头在值位置的求值产物、const 绑定的函数、调用返回的函数）。
   * 与注册函数调用（evalCall）走不同通道：没有 FunctionDefinition、没有注册表指纹与能力标签、没有
   * LambdaSpec，只有闭包自己的形参与体（体仍经 evalNode 求值，因此步数、深度、授权、值校验一条不少）。
   * 校验与执行序：
   *   ① 取被调值：callee 是 Identifier 时先查 Env（未命中 → 沿用原码 UNKNOWN_FUNCTION，与注册函数缺失同形）；
   *      其余表达式（箭头字面量、调用结果、条件表达式等）先 evalNode 求值。
   *   ② 被调值不是闭包句柄 → UNSPECIFIED_SEMANTICS（phase 'execute'，route='call'，basis='dynamic'）。
   *   ③ 实参按索引升序求值；管道注入的首参直接占第 0 位不重复求值（不变量 9）。
   *   ④ 元数：实参个数必须等于箭头形参个数，否则 INVALID_ARGUMENT（phase 'function'）；函数值没有默认参数
   *      与重载，与 LambdaSpec 的 arity 口径一致。
   *   ⑤ 记账：consumeFunction(1) —— 闭包调用按 1 次函数调用、cost 1 计入预算（与 cost=1 的自定义函数同口径，
   *      封堵"反复调用函数值绕过 maxFunctionCalls"）；体节点照常经 evalNode 扣步数、查深度、走授权。
   *   ⑥ 形参绑定：origin 恒 null（闭包实参不是集合元素，不续接 Provider 路径），在新层里求值 body；
   *      返回值已由 evalNode 的 checkOutput 过值校验，不再做返回类型校验（函数类型无声明面）。
   * 不发 call 轨迹事件：trace 的 call 臂按契约是"一次注册函数的调用"，函数值调用由 eval 事件覆盖。
   *
   * @param node Call 节点（其 id 不在 analysis.resolvedCalls 内）
   * @param env 调用处作用域栈：闭包句柄自身携带定义时捕获的 env，调用点 env 只用于求 callee 与实参
   * @param injected 管道上一阶段的产出，null 表示普通调用（管道阶段恒为注册函数，此处为防御性支持）
   * @returns 闭包体的产出 ReadResult（origin 恒 null）；失败抛出 ExpressionError
   */
  function* evalClosureCall(node: CallNode, env: Env, injected: ReadResult | null): Eval {
    let calleeValue: ExpressionValue;
    if (node.callee.kind === 'Identifier') {
      const b = lookup(node.callee.name, env);
      if (!b) {
        throw makeError('UNKNOWN_FUNCTION', 'semantic', 'function not registered', { span: node.callee.span, details: { name: node.callee.name } });
      }
      calleeValue = b.value;
    } else {
      calleeValue = (yield* evalNode(node.callee, env)).value;
    }
    if (!isHandle(calleeValue)) {
      throw makeError('UNSPECIFIED_SEMANTICS', 'execute', 'callee is not a function value', {
        span: node.callee.span,
        details: { route: 'call', leftType: valueTag(calleeValue), rightType: 'none', construct: 'Call', basis: 'dynamic' },
      });
    }
    const binding = lambdaBindings.get(calleeValue);
    if (!binding || binding.spec !== null) {
      // 句柄不是本次执行发放的闭包（伪造、跨执行复用，或误把回调句柄当值调用）
      throw makeError('LAMBDA_NOT_ALLOWED', 'semantic', 'invalid function value', { span: node.callee.span });
    }
    const argValues: ExpressionValue[] = [];
    if (injected) argValues.push(injected.value);
    for (const a of node.arguments) argValues.push((yield* evalNode(a, env)).value);
    if (argValues.length !== binding.node.params.length) {
      const span = node.arguments[binding.node.params.length]?.span ?? node.callee.span;
      throw makeError('INVALID_ARGUMENT', 'function', 'argument count mismatch', {
        span, details: { expected: binding.node.params.length, actual: argValues.length },
      });
    }
    ctx.budget.consumeFunction(1);
    const scope = new Map<string, Binding>();
    binding.node.params.forEach((p, j) => scope.set(p, { value: argValues[j], origin: null, mutable: false }));
    return yield* evalNode(binding.node.body, [...binding.env, scope]);
  }

  /**
   * 函数调用的完整校验与投递——§7.3 九项校验加 §10.2 规则 8 发起时序，全在这一处收口；
   * 也是本解释器**唯一**可能 yield 的地方（异步调度点），因此它同时是同步/异步两条驱动的岔路口。
   * 实际执行序与规范编号不完全同序，这是 A.8 "callee 先于实参" 与"项 4/9 判的是实参值"共同决定的：
   *   项 1 身份——analysis.resolvedCalls 未命中 → UNKNOWN_FUNCTION（callee span，details.name 给裸名）。
   *     运行期不判 FUNCTION_VERSION_MISMATCH：版本一致性属编译期绑定与 §4.5.1 的 registryFingerprint（ADR-0002 第 3 条）。
   *   项 2 Profile 准入 → PROFILE_NOT_ALLOWED；项 3 Capability 两小步：函数名交集 canCallFunction，
   *     再 requiredCapabilities **逐项** hasCapability，缺一即 ACCESS_DENIED
   *     （§7.5.1：标签只能由 grant.capabilities 满足，否则 §6.3.2 的标签体系退化成装饰）。
   *   项 7 异步隔离——async=true 只允许 async-read → ASYNC_NOT_ALLOWED。这条必须排在实参求值之前，
   *     否则同步 Profile 会把实参的副作用（读取、嵌套调用）先跑完再拒。
   *   实参按索引升序求值；管道注入的首参直接占第 0 位**不重复求值**（§4.4.1 不变量 9），
   *     故 lambda 位判定要用 paramOffset 修正下标，使 `v |> filter(x => …)` 落在正确的参数位；
   *     lambda 位先塞一个 undefined 占位（箭头不是值，不进 §9.1 校验，下方换成句柄）。
   *   项 4 三小步：个数（required 数为下限、params 数为上限）、空值（非 any/unknown 的必填位拒
   *     null 与 undefined——A.7 的 toString(null) 一类属函数定义内语义，交给函数自己处理）、
   *     类型（argumentTypeOk）；均为 INVALID_ARGUMENT、span 归 argument。lambda 位不是箭头同样
   *     INVALID_ARGUMENT（把 §6.5 规则 1 的"该位必须写箭头"落到调用点而非声明点上）。
   *   项 9 模式串——**只对 patternPolicy='glob' 调 checkPattern**：literal 不做任何模式解释、恒通过，
   *     这是 §7.3.1 明写的反向断言（把 `*` 当非法字符拒等于把安全判定做成输入校验）。
   *     PATTERN_TOO_COMPLEX / PATTERN_DENIED 从 budget 抛出时没有区间，这里把 span 改指实参（第 5 列 argument）。
   *   项 5 consumeFunction(def.cost)——排在 schedule 之前（规则 8 第 ② 步），否则排队数量能绕过
   *     maxFunctionCost；同一账本实例（F-63），异步侧不另立子账本。
   *   投递：executeHigherOrder 与 execute 互斥（§6.5 规则 0），两者皆无 → REGISTRY_INVALID。
   *     fnCtx 是 ExecutionContext 的**投影**而非新造：budget 同实例、刻意不带 asyncRuntime（F-64，
   *     函数能算却不能自行发起调度）、不带 scope/tracker；signal 缺失时填一枚永不置位的常量信号。
   *   异步腿严格走规则 8 五步：① 算 dedupeKey（(tenantId, 函数名, 参数序列化)，禁止跨租户合并）
   *     → ② 已扣成本 → ③ schedule(task, run) 入队 → ④ **run 回调内**才 execute，由运行时 race 超时与 abort
   *     → ⑤ yield 那枚 Promise（这就是唯一的让出点）；解包后先过提交闸门 canCommit，
   *     被取代的执行抛 CANCELLED 丢弃结果。注：此处与 §10.2 规则 4"丢弃且不报错、只记 Trace"的表述有偏差——
   *     实现是把它作为 Result 的 error 腿交回调用方（Trace 侧体现为 exit=abort），如实登记待复核。
   *   同步腿反向断言：execute 若返回 thenable，说明该函数声明与实现不符 → ASYNC_NOT_ALLOWED，
   *     绝不在同步驱动里偷偷 await（§10.1 末段）。
   *   项 6 结果校验排在解包之后（§7.3 项 11 的前提）：非有限数 → NUMERIC_OVERFLOW；
   *     与 def.returns 不可赋值或违 §9.1 → INVALID_EXPRESSION_VALUE（phase='function'，
   *     与项 4 的 INVALID_ARGUMENT 分通道）；returns 与值模型两次判定都要做，只做前者是 §9.1 规则 8 ② 点名的缺陷。
   *   第 10 项动作：记 call 事件（函数名、版本、成本、实参类型、返回类型）——位置在所有实参记录之后。
   * 已知偏差（如实登记）：管道阶段的 Call 由 evalSemantics
   * 直接调本函数、不经 evalNode，故该节点少计一步 Step 且不产 eval 事件（§4.4.3 仍按节点计数）。
   *
   * @param node Call 节点；injected 非空时它是 Pipe 的一个阶段（其 arguments 不含被注入的输入）
   * @param env 调用处作用域栈，随箭头一起冻结进 LambdaHandle 的绑定
   * @param injected 管道上一阶段的产出（ReadResult），null 表示普通调用、无注入首参
   * @returns 函数产出的 ReadResult，origin 恒 null——返回值已物化，不再是 Provider 路径，
   *          其上再做成员访问只走本地 accessorGet；失败一律抛出 ExpressionError（含从 schedule
   *          解包出来重新抛出的宿主错误），由 evalNode 归因、驱动层收口
   */
  function* evalCall(node: CallNode, env: Env, injected: ReadResult | null): Eval {
    // 调用耗时的起点：取账本的 elapsedMs（= clock() - 账本构造时刻），与 §13.3 执行耗时同一时间源。
    // 放在函数入口而非 execute 之前，是为了把校验链与实参求值也算进"本次调用耗时"；
    // 异步调用的等待跨越生成器让出点，终点在解包之后取，于是等待时长天然被计入。
    const callT0 = ctx.budget.snapshot().elapsedMs;
    const def = analysis.resolvedCalls.get(node.id);
    if (!def) {
      // 1.2.0：非注册函数调用一律走函数值（闭包）通道；被调值不是函数值时由该函数按原口径报错
      return yield* evalClosureCall(node, env, injected);
    }
    // 项 2：Profile 准入
    if (!def.allowedProfiles.includes(ctx.profile)) {
      throw makeError('PROFILE_NOT_ALLOWED', 'security', 'function not allowed in this profile', { span: node.callee.span });
    }
    // 项 3：Capability（函数名交集 + 能力标签逐项）
    if (!ctx.capability.canCallFunction(def.name)) {
      throw makeError('ACCESS_DENIED', 'security', 'function not granted', { span: node.callee.span, details: { name: def.name, rule: 'function' } });
    }
    for (const c of def.requiredCapabilities) {
      if (!ctx.capability.hasCapability(c)) {
        throw makeError('ACCESS_DENIED', 'security', 'required capability not granted', { span: node.callee.span, details: { capability: c, rule: 'capability' } });
      }
    }
    // 项 7：异步隔离
    if (def.async && ctx.profile !== 'async-read') {
      throw makeError('ASYNC_NOT_ALLOWED', 'execute', 'async function requires the async-read profile', { span: node.callee.span });
    }

    // 实参按索引升序求值（A.8）；管道注入首参不重复求值（不变量 9）。
    // lambda 位的箭头不求值（函数不是值），在下方物化为 LambdaHandle（§6.5 规则 0）。
    const spec = def.higherOrder;
    const paramOffset = injected ? 1 : 0;
    const argResults: ReadResult[] = [];
    if (injected) argResults.push(injected);
    for (let j = 0; j < node.arguments.length; j++) {
      const a = node.arguments[j];
      if (a.kind === 'ArrowFunction' && spec && spec.paramIndexes.includes(j + paramOffset)) {
        argResults.push({ value: undefined, origin: null });
        continue;
      }
      argResults.push(yield* evalNode(a, env));
    }

    // 项 4：个数 / 类型 / 空值约束
    const params = def.params;
    if (argResults.length < params.filter(p => p.required).length || argResults.length > params.length) {
      throw makeError('INVALID_ARGUMENT', 'function', 'argument count mismatch', {
        span: node.callee.span, details: { expected: params.length, actual: argResults.length },
      });
    }
    const args: (ExpressionValue | LambdaHandle)[] = [];
    const collectionOrigin = argResults[0]?.origin ?? null;
    for (let i = 0; i < argResults.length; i++) {
      const p = params[i];
      const isLambdaPos = spec !== undefined && spec.paramIndexes.includes(i);
      const raw = node.arguments[i - (injected ? 1 : 0)];
      if (isLambdaPos) {
        if (!spec) {
          throw makeError('INVALID_ARGUMENT', 'function', 'higher-order position requires a lambda', { span: raw?.span ?? node.span });
        }
        const itemParamIndex = def.name === 'reduce' ? 1 : 0;
        if (raw && raw.kind === 'ArrowFunction') {
          args.push(makeLambdaHandle(raw, env, spec, collectionOrigin, itemParamIndex, node.id));
          continue;
        }
        // 1.2.0：lambda 位实参是函数值（const 绑定的闭包、调用返回的函数）——按调用点 spec 重新包装成
        // 带契约的句柄，沿用同一回调上限与逐元素 origin；闭包自身的 env 原样保留（词法捕获不随调用点变）。
        const cv = argResults[i].value;
        const src = isHandle(cv) ? lambdaBindings.get(cv) : undefined;
        if (src && src.spec === null) {
          args.push(makeLambdaHandle(src.node, src.env, spec, collectionOrigin, itemParamIndex, node.id));
          continue;
        }
        throw makeError('INVALID_ARGUMENT', 'function', 'higher-order position requires a lambda', { span: raw?.span ?? node.span });
      }
      const v = argResults[i].value;
      // 空值约束：any/unknown 参数接受 null/undefined（A.7 的 toString(null) 等是定义内语义）
      if (p.required && !p.nullable && (v === undefined || v === null)
        && p.type.kind !== 'any' && p.type.kind !== 'unknown') {
        throw makeError('INVALID_ARGUMENT', 'function', 'required argument is null/undefined', { span: raw?.span ?? node.span, details: { param: p.name } });
      }
      if (!argumentTypeOk(v, p.type)) {
        throw makeError('INVALID_ARGUMENT', 'function', 'argument type mismatch', { span: raw?.span ?? node.span, details: { param: p.name } });
      }
      // 项 9：模式串（glob 才判；literal 恒通过，§7.3.1 反向断言）
      if (p.patternPolicy === 'glob' && typeof v === 'string') {
        try {
          ctx.budget.checkPattern(v);
        } catch (x) {
          const e = toExpressionError(x, ctx, raw ?? node);
          e.span = raw?.span ?? node.span; // 归属 argument
          throw e;
        }
      }
      args.push(v);
    }

    // 项 5：调用次数与成本预算（异步在入队前判定，§7.3 项 11）
    ctx.budget.consumeFunction(def.cost);

    const fnCtx = {
      signal: ctx.signal ?? neverAbortedSignal(),
      tenantId: ctx.tenantId,
      executionId: ctx.executionId,
      budget: ctx.budget, // 同一实例（F-63）
      capability: ctx.capability,
      lambda: lambdaInvoker,
    };

    let result: ExpressionValue;
    if (def.executeHigherOrder) {
      const hoCtx: HigherOrderContext = { ...fnCtx, lambda: lambdaInvoker };
      result = def.executeHigherOrder(args, hoCtx);
    } else if (def.execute) {
      if (def.async) {
        // §10.2 规则 8 五步时序：dedupeKey 已在入参算好 → consumeFunction 已计 →
        // schedule 入队 → run 回调内才 execute → 解包后值校验 + 提交闸门。
        const dedupeKey = JSON.stringify([ctx.tenantId, def.name, args.map(a => canonicalArg(a))]);
        const timeoutMs = ctx.limits.timeoutMs;
        const scheduled = ctx.asyncRuntime.schedule(
          { executionId: ctx.executionId, dedupeKey, signal: fnCtx.signal, timeoutMs },
          (runSignal) => {
            const innerCtx = { ...fnCtx, signal: runSignal };
            return Promise.resolve(def.execute!(args as readonly ExpressionValue[], innerCtx));
          },
        );
        const r = yield scheduled.then(res => {
          if (!res.ok) throw res.error;
          return res.value;
        }); // 唯一的异步让出点
        result = r;
        if (!ctx.asyncRuntime.canCommit(ctx.executionId)) {
          // 过期结果静默丢弃（§10.2 规则 4）：以 CANCELLED 表达「不提交」，只记 Trace
          throw makeError('CANCELLED', 'execute', 'superseded execution result discarded', { span: node.span });
        }
      } else {
        const r = def.execute(args as readonly ExpressionValue[], fnCtx);
        if (typeof r === 'object' && r !== null && typeof (r as Promise<unknown>).then === 'function') {
          throw makeError('ASYNC_NOT_ALLOWED', 'execute', 'sync function returned a Promise', { span: node.callee.span });
        }
        result = r as ExpressionValue;
      }
    } else {
      throw makeError('REGISTRY_INVALID', 'semantic', 'function has no entry point', { span: node.callee.span });
    }

    // 项 6：返回类型与值模型（非有限数 → NUMERIC_OVERFLOW，§9.1 规则 2）
    if (typeof result === 'number' && !Number.isFinite(result)) {
      throw makeError('NUMERIC_OVERFLOW', 'execute', 'function returned a non-finite number', { span: node.span });
    }
    if (!argumentTypeOk(result, def.returns)) {
      throw makeError('INVALID_EXPRESSION_VALUE', 'function', 'function result violates declared return type', { span: node.span, details: { name: def.name } });
    }
    const violation = validateValue(result, ctx.limits);
    if (violation) {
      throw makeError('INVALID_EXPRESSION_VALUE', 'function', 'function result violates the value model', { span: node.span, details: { reason: violation.reason } });
    }
    trace.push({
      kind: 'call', nodeId: node.id, name: def.name, version: def.version, cost: def.cost,
      argTypes: args.map(a => isHandle(a) ? { kind: 'function', params: [], returns: { kind: 'unknown' } } as TypeRef : tagToType(a as ExpressionValue)),
      returnType: def.returns, elapsedMs: ctx.budget.snapshot().elapsedMs - callT0,
    });
    return { value: result, origin: null };
  }

  /**
   * 判定已投递的实参是 §6.5 的 LambdaHandle 还是普通表达式值，依据只有一个：品牌 Symbol 在不在。
   * 品牌是 functions/types.ts 导出的 unique symbol，宿主既枚举不到也造不出（不在 JSON、不进 §9.1 值域），
   * 所以"看起来像句柄"的对象进不了这条腿——这也是 §4.4.1 不变量 2/6"宿主不可伪造产物字段"的兑现点。
   * 判定结果影响两处口径：call 事件的 argTypes 要把句柄记成 function 类型（值类型里没有这一档），
   * 以及 dedupeKey 要把句柄塌缩成 nodeId（见 canonicalArg）。
   *
   * @param a args 数组里的一项（值与句柄的并集，来自 executeHigherOrder 的投递口径）
   * @returns 是句柄时 true；对 string / number / boolean / null / undefined 走 typeof 短路，不触碰属性
   */
  function isHandle(a: ExpressionValue | LambdaHandle): a is LambdaHandle {
    return typeof a === 'object' && a !== null && brandHandle in a;
  }

  /**
   * 为 §10.2 规则 3 的 dedupeKey 归一化**单个**实参：lambda 位塌缩成它绑定的 nodeId，其余值原样交出。
   * 为什么必须塌缩：句柄是每次投递新建的对象，直接序列化得到的是"对象身份"而非"同一箭头"，
   * 于是结构相同的两次 filter 会被判成两个任务、在飞合并（规则 3）与跨调用去重同时失效；
   * nodeId 在一次产物内稳定（§4.4.1 不变量 8），"同一箭头"因此可判。
   * 口径偏差（如实登记）：外层用 JSON.stringify 拼键，而附录 D.5 / values.ts 的规范化序列化
   * 是"键按字典序 + undefined 显式编码 + -0 归一"。对象参数在这里会带上键的插入序，
   * 四端可能算出不同 dedupeKey。后果只影响合并命中率（键不同→不合并，结果仍正确），
   * 且 dedupeKey 不参与 §18.5 的逐字段差分，故不阻断一致性验收，登记待复核。
   *
   * @param a 已投递的实参：ExpressionValue 或 LambdaHandle
   * @returns 句柄返回 `{ lambda: nodeId }`，否则原值本身；产物只用于拼字符串，不再回到值域
   */
  function canonicalArg(a: ExpressionValue | LambdaHandle): unknown {
    if (isHandle(a)) return { lambda: a.nodeId };
    return a;
  }

  /**
   * 成功收口：根产出之后的两道结果约束 + 控制点 6 的补判 + §13.1 的 exit 事件。
   * 顺序是刻意的：condition Profile 的布尔约束在前（§3.4 与 §11.4——条件表达式必须出布尔，
   * 否则 truthy 的字符串会让平台侧的显隐判断静默走偏，比报错更难查），expectedType 约束在后
   * （§4.5 CompileOptions 带入，来自 §11.4 表单校验或 §16.2 编译入参的声明）。
   * 两枚都报 TYPE_MISMATCH、phase='type'，且 span 取**整表达式根**：这是有意的退化——
   * 判的是"整个表达式的结果类型"，没有单个构造可指（§13.2 规则 9 第 6 级），
   * 与附录 E 该行的 badOperand 构成"运行期结果约束"这一退化形，不属于上浮归因。
   * 随后在根上再跑一次 checkOutput：Provider 来源的子树命中 validated memo 是 O(1)，
   * 真正兜的是"根产出未经控制点 6"的极端路径（如未来新增直接交出值的驱动）。
   * 本函数**可以抛**（越限时由 checkOutput 抛），两个驱动外层都会把它转成 fail()，不在此处转 Result——
   * 保持"值校验失败与类型约束失败走同一条收口"，两条腿的错误形状一致。
   *
   * @param value 根节点的产出（驱动层 step.value.value）
   * @returns ok(校验后的值)，含合法的 undefined；err(TYPE_MISMATCH) 两型之一；抛出的越限错误由调用侧收口
   */
  function finish(value: ExpressionValue): Result<ExpressionValue> {
    if (ctx.profile === 'condition' && typeof value !== 'boolean') {
      return err(bindError(makeError('TYPE_MISMATCH', 'type', 'condition profile requires a Boolean result', { span: expr.ast.span }), expr.ast));
    }
    if (expr.expectedType && !argumentTypeOk(value, expr.expectedType)) {
      return err(bindError(makeError('TYPE_MISMATCH', 'type', 'result does not match expectedType', { span: expr.ast.span }), expr.ast));
    }
    const v = checkOutput(value, expr.ast);
    trace.push({ kind: 'exit', nodeId: expr.ast.id, result: 'ok' });
    return ok(v);
  }

  /**
   * 异常收口（两个驱动的 catch 体）：把抛出物变成 Result 的 error 腿，并写 §13.1 的 exit 事件。
   * §5.3 / §13.2 的"任何异常都不得穿越 Core 公共边界"在这一层最后一次兑现——
   * 能到这里仍未归一的，要么是宿主函数与 Provider 抛的原始异常（toExpressionError 转 RUNTIME_ERROR），
   * 要么是解释器自身缺陷；一律不带 cause、堆栈与宿主原文外发（§13.2 规则 1/3）。
   * 归因锚点是 **ast 根**：驱动层已脱离具体节点，能给的只有整表达式区间（阶梯第 6 级）。
   * exit 的 result 按码分档：CANCELLED / TIMEOUT 记 'abort'，其余记 'error'——
   * 用户主动取消与超时不是业务失败，§13.3 的 aborted 与 rejected 两个桶靠这一枚区分；
   * 两档都带 code 以便按码聚合。deny 事件不在此补（ACCESS_DENIED / UNSAFE_PROPERTY 已在
   * evalNode 的 catch 里记过，这里再记会出现同一失败两条事件）。
   *
   * @param x 驱动层 catch 到的抛出物
   * @returns err(已归因、已补 identity 与 span 的 ExpressionError)；永不抛、永不返回 ok
   */
  function fail(x: unknown): Result<ExpressionValue> {
    // 未捕获的 DSL throw（1.3.0）：收口为 RUNTIME_ERROR，details 只记被抛值的类型标签（不外泄原文）
    const e = x instanceof DslThrow
      ? bindError(makeError('RUNTIME_ERROR', 'execute', 'uncaught throw', {
          span: expr.ast.span, details: { thrownType: valueTag(x.value) },
        }), expr.ast)
      : bindError(toExpressionError(x, ctx, expr.ast), expr.ast);
    trace.push({ kind: 'exit', nodeId: expr.ast.id, result: e.code === 'CANCELLED' || e.code === 'TIMEOUT' ? 'abort' : 'error', code: e.code });
    return err(e);
  }

  return {
    /**
     * 同步驱动（§10.1 末段、ADR-0002 第 11 条）：对同一份生成器只 next() 一次。
     * 一次调用就跑完全部同步语义——生成器要么 done（整棵树求值结束），要么停在唯一的让出点
     * （evalCall 的异步调度），后者当场 ASYNC_NOT_ALLOWED 且**绝不 await**，
     * 杜绝"偷偷等完"这种四端不可能一致的写法；这也是 evaluateSync 对异步工作一律拒绝的实现位置。
     * 让出点之前 schedule 已入队的任务不在这里撤销：同步 Profile 本不该走到那一步（项 7 已先拦），
     * 只有"async-read 产物被同步驱动"才到得了这里，此时由运行时按 §10.2 规则 1 的定时器到点 abort 收敛。
     * 根 env 是只有一个空 Map 的栈：表达式层没有裸名变量（§5.4 规则 8），裸名要么来自箭头参数，
     * 要么按命名空间走 scope 判定，不存在"页面级隐式绑定"。
     * 错误路径全走 catch → fail()，因此本方法永不抛异常（§5.3 统一结果约定）。
     *
     * @returns finish/fail 的结果：ok 腿是过完 §9.1 校验的表达式值（可能是 undefined，与"失败"可区分）；
     *          err 腿是已补 identity 与 span 的 ExpressionError（超时/取消/预算/越权等，phase 按附录 E）。
     *          不返回 Promise、不抛异常
     */
    runSync(): Result<ExpressionValue> {
      try {
        const gen = evalNode(expr.ast, [new Map()]);
        const step = gen.next();
        if (!step.done) {
          throw makeError('ASYNC_NOT_ALLOWED', 'execute', 'async work is not allowed in evaluateSync', { span: expr.ast.span });
        }
        return finish(step.value.value);
      } catch (x) {
        return fail(x);
      }
    },
    /**
     * 异步驱动（§10.2）：循环 await 让出点，把解包后的值送回生成器继续跑**同一份**语义代码——
     * 与 runSync 的差别只在驱动，不在真值表（§18.6 差分测试因此只需比两份输出而非两套实现）。
     * 两条失败路径分开看：
     *   ① 让出点的 Promise 被拒绝（宿主函数失败，或运行时 race 出的 TIMEOUT / CANCELLED /
     *      ASYNC_BUDGET_EXCEEDED）→ gen.throw(x)：让异常在**产生它的那个节点**被 evalNode 的 catch
     *      捕获，从而拿到正确的 span、deny 事件与 depth 回落。若改成在循环外判错，错误只能归到整表达式根，
     *      §13.2 规则 9 的"最小构造"原则当场失效；
     *   ② 生成器恢复后当场抛出（next 自身冒异常）→ 此时生成器已关闭，gen.throw 原样复抛，
     *      冒到外层 catch 由 fail() 收口，不会静默变成一次成功。
     * await 与续跑圈在同一个 try 里，所以"值已到手但下游节点随后失败"也走 ① 的形状。
     * 本方法不做 §10.2 规则 9 的 begin/end 登记（那是 evaluateAsync 的职责）；未登记的 executionId
     * 在 canCommit 处恒 false，结果按过期执行丢弃。
     *
     * @returns Promise<Result<ExpressionValue>>——Promise 本身**永不 reject**：取消、超时、
     *          预算耗尽、越权都以 err 腿结算（§5.3、§13.2），调用方无需 try/catch 包裹 await
     */
    async runAsync(): Promise<Result<ExpressionValue>> {
      try {
        const gen = evalNode(expr.ast, [new Map()]);
        let step = gen.next();
        while (!step.done) {
          try {
            const value = await step.value;
            step = gen.next(value);
          } catch (x) {
            step = gen.throw(x);
          }
        }
        return finish(step.value.value);
      } catch (x) {
        return fail(x);
      }
    },
  };
}