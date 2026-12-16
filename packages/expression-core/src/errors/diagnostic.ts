/**
 * 诊断与错误结构（§5.3 / §13.2）。
 * 两条通道互斥（§13.2 规则 5/8）：编译期失败走 Diagnostic（phase 六值），
 * 运行期失败走 ExpressionError（Result 的 error 分支）。
 * 公共错误对象不得携带原始 cause、堆栈、上下文对象、AST 节点或密钥（规则 1）。
 */
import type { SourceSpan } from '../types';
import type { TypeRef } from '../types';
import { ERROR_META } from './codes';
import type { DiagnosticPhase, ExpressionErrorCode, PipelinePhase } from './codes';

/**
 * 编译期诊断载体（§5.3 CompileResult.diagnostics 的元素，流水线 lex → parse → semantic → type →
 * security → artifact 六段都经它出门；§13 章首的阶段表给出各段负责的判据范围）。
 * 与 ExpressionError 是两条互斥通道（§13.2 规则 5）：execute 与 function 的失败一律走 Result 的
 * error 分支、不产出 Diagnostic，否则同一次失败会有两种表达形态，附录 G.3 的逐字段比对无从收敛。
 * 唯一构造点是本文件的 makeDiagnostic："可选字段缺省即整枚省略"与"归属 none 的码丢弃 span"这两条
 * 纪律只在那一处强制，调用点不得手拼对象（手拼会绕过 span 归属的机器强制）。
 */
export interface Diagnostic {
  /**
   * 附录 E 全集（53 项）之一的诊断码，由判定分支写入，编辑器（§12.1）与日志按它分类、宿主按它分支。
   * 它同时决定本条能不能带 span：makeDiagnostic 查 ERROR_META[code].span，归属集合含 'none' 的码
   * 即使调用方传入区间也整枚丢弃（§13.2 规则 9 第 1 级）。
   * 跨通道码六枚（UNSPECIFIED_SEMANTICS、ASYNC_NOT_ALLOWED、UNSAFE_PROPERTY、ENGINE_DISPOSED、
   * NUMERIC_OVERFLOW、DIVISION_BY_ZERO，规则 8）在这里出现，就意味着同一次失败不会再有运行期那条记录：
   * 编译期已拒绝则 artifact 为 null，互斥性是构造后果而不是额外约定。
   * 新增码必须先入附录 E 并由 T2-ERRCODE-01 对账，禁止实现自造（规则 6/7）。
   */
  readonly code: ExpressionErrorCode;
  /**
   * 诊断等级，三值之一，由判定分支显式给出，缺省时 makeDiagnostic 折成 'error'。
   * error 是阻断位：§5.3 的 CompileResult.success 等价于"diagnostics 中无 error 级项"，且此时产物为 null；
   * warning 不阻断，因此 §13.2 规则 8 明令"编译期必须放行时不得用 warning 兜底放行"——把"是否拒绝"
   * 降级成告警等于交给端侧策略，正是 §1.3 禁止的实现各自补语义。缺省取 error 而不是 warning，
   * 就是为了让漏写变成响亮失败而不是静默放行。
   * 本仓库现状（如实记录）：warning 只有两个产出点（analyzer.ts 的整数字面量超 2^53-1 提示、
   * 静态不相等类型的相等比较），hint 在 Core 内没有任何产出点，规范除枚举外也未冻结其处理规则。
   */
  readonly severity: 'error' | 'warning' | 'hint';
  /**
   * 产出本条诊断的流水线段，取值域是 DiagnosticPhase 六值（lex / parse / semantic / type / security /
   * artifact，即 PipelinePhase 去掉 execute 与 function，§13.2 规则 5 的通道判据）。
   * 语义是"结论所属的判定域"，不是执行判定的那段代码跑在谁家（规则 4 的 F-74 口径）：字段级授权的拒绝
   * 归 security，即使判定体位于 Provider 读取边界；平台侧检出的 DEPENDENCY_CYCLE 仍归 semantic。
   * 单条诊断恒为单一取值，附录 E 的"阶段"列只是该码允许的集合。
   * makeDiagnostic 刻意**不校验**它是否落在 ERROR_META[code].phases 内：码↔阶段↔span 的三向一致由
   * T2-ERRCODE-01 在测试面机器判，逐条诊断再查一遍集合是给热路径加开销，且会把越界变成实现可自愈的
   * 静默行为。
   */
  readonly phase: DiagnosticPhase;
  /**
   * 默认语言的开发者可读文本，由判定分支写入，§12.1 编辑器复用同一批文案做定位提示。
   * 脱敏约束（§13.2 规则 1/3）：不得携带执行上下文值原文、宿主异常文本、堆栈、AST 节点或密钥；
   * 需要指认变量时只给路径与类型。makeDiagnostic 不清洗、不截断、不做 i18n 解析（AC-09），
   * 所以脱敏是调用点的责任——本字段是该接口唯一承载自由文本的地方，也是唯一可能的泄漏面。
   * 结构化信息一律走 params 而不是拼进文案：拼接会把附录 G.3 的逐字段比对退化成字符串匹配，
   * 也让四端在同义措辞上必然分叉。
   */
  readonly message: string;
  /**
   * 被判定构造的源码区间。可选，但"可选不等于归属可选"：报哪一段由 §13.2 规则 9 的六级阶梯逐码冻结
   * （取值写在附录 E 第 5 列，每格 1~2 个，第二个是非源码入口的退化形），不是持有者自选。
   * 阶梯命中第 1 级（none：产物加载、注册期、引擎生命周期、Worker 边界、依赖图、上下文规模）时整枚
   * 省略——makeDiagnostic 是本仓库唯一的机器强制点，它会丢弃 none 码传入的区间；填零宽区间或回退成
   * 整表达式都在四端比对里判失败。其余各级：词法层钉出错 token；判定对象是属性/键/路径段时钉那一段
   * （不得上浮到整条成员链）；某一侧或某一实参违反时钉 badOperand / right / callee / argument / stage，
   * 多候选一律取最左或索引最小；再其余钉触发判定的最小构造；源码规模、递归深度、超时、取消这类
   * 连最小构造都不成立的钉整表达式根区间。
   * 附录 A.6 的"归一后形式"是伪记号、不产生新位置，区间一律取源码里真实出现的构造。
   */
  readonly span?: SourceSpan;
  /**
   * 类型类诊断的"应有类型"结构化补充（§9.2 的 TypeRef），由类型判定分支与 actual 成对写入，
   * 供编辑器给出可操作的修正建议；非类型类诊断不带它。
   * makeDiagnostic 逐键判 undefined 才挂载，所以不存在"只带 expected 不带 actual"的构造路径
   * （两侧都缺才是常态）。
   * 取值是静态推导结果而不是 §9.1 运行时标签——后者只属运行期通道（UnspecifiedSemanticsDetails 的
   * basis='dynamic'）。它是对象值，因此不受 params 的"只收标量"约束，前提是 TypeRef 本身不含数据值。
   * 本仓库现状：唯一真正填这一对的产出点是 analyzer.ts 的静态不相等类型相等比较（TYPE_MISMATCH warning），
   * 其余类型类拒绝把期望/实际以 kind 字符串写进 params，故本字段多数时候整枚省略。
   */
  readonly expected?: TypeRef;
  /**
   * 类型类诊断的"实际类型"，含义、成对性与构造约束同 expected。
   * 书写顺序固定为 expected 在前、本字段在后（写反会让 golden vectors 的逐字段比对必红：
   * "谁是被期望的一方"本身就是判据的一部分）；缺省同样由 makeDiagnostic 判 undefined 后整枚省略。
   * 它是诊断的结构化半边——message 给人读、这一对给门禁与编辑器读，两者不得互相替代。
   */
  readonly actual?: TypeRef;
  /**
   * 占位值与结构化补充（AC-09 的 i18n 载体），键集合按码由判定分支冻结，消费点是编辑器消息模板与
   * §13.3 指标、受控日志字段。只收 string / number / boolean 标量，数组与对象在类型层就写不出来，
   * 因此需要表达结构（操作数路径、子表达式树）的信息只能由 span 与 §13.1 轨迹承载。
   * 与 ExpressionError.details 同一条脱敏线（规则 3）：只允许命名空间名、路径、限额、计数这类标识性
   * 标量，不得出现数据值原文。
   * UNSPECIFIED_SEMANTICS 的五个键由 §13.2 规则 8 与 UnspecifiedSemanticsDetails 冻结，且必须与
   * details 同源、basis 恒为 'static'（'dynamic' 属另一条通道）——两条通道各写一份键集合正是 P1-06 的
   * 实质缺口。makeDiagnostic 只在调用方显式给出时挂载，缺省不写入值为 undefined 的键。
   */
  readonly params?: Readonly<Record<string, string | number | boolean>>;
}

/**
 * 运行期与函数期的失败载体（§13.2 的错误结构，统一 Result 约定的 error 分支；§5.3 规定引擎任何公共方法
 * 都不得抛异常穿越边界，所以它最终总是出现在 Result 里而不是 throw 到调用方）。
 * 与 Diagnostic 通道互斥（规则 5）：execute / function 的失败只出这一种形态；跨通道码六枚一次失败
 * 只走一条通道，判据是"编译期能否由 §9.2 拿到判定所需的类型信息"（规则 8）。
 * 唯一构造点是本文件的 makeError；解释器节点边界的 catch 经 toExpressionError 归一宿主异常、
 * bindError 补齐归因字段，再由同步/异步驱动层收进 Result。
 * 字段刻意非 readonly（§13.2 原形如此）：bindError 的"缺则补、有则不覆盖"与 §7.6.1 的入站复校都要在
 * 构造之后写字段，这与 Diagnostic 的全只读形态是有意的不对称。
 */
export interface ExpressionError {
  /**
   * 附录 E 全集之一的错误码，由判定分支写入；宿主按它做分支处理，因此改码或删码必须走 §14.2 Major
   * 变更（规则 6）——静默删除等于改变行为。
   * 它一次性决定本条的另外两件事：retryable 恒取 ERROR_META[code].retryable，以及 span 能不能出现
   * （归属集合含 'none' 即整枚省略）。
   * 与 Diagnostic.code 共用同一份枚举，这是跨通道码保持同一身份的前提（规则 8 的六枚）。
   */
  code: ExpressionErrorCode;
  /**
   * 面向开发者的安全消息，默认语言。脱敏约束同 Diagnostic.message（§13.2 规则 1/3）：不得含执行上下文
   * 值原文、原始 cause、宿主堆栈、AST 节点或密钥；需要展示变量时只给路径与类型。
   * 宿主异常经 toExpressionError 归一时只留固定文案（RUNTIME_ERROR 的 'host function or provider threw'、
   * UNSAFE_PROPERTY 的 'dangerous property name'），真实 cause 既不保存也不透传——内部细节只可在权限
   * 控制下写入服务端受控日志（规则 2）。
   * 结构化信息一律进 details，不拼进文案，否则跨端逐字段比对退化为字符串匹配。
   */
  message: string;
  /**
   * 实际产生该错误的管线阶段，取值是 PipelinePhase 八值（比 DiagnosticPhase 多 execute 与 function）。
   * 恒为该码 ERROR_META.phases 集合中的**单一**取值；附录 E 的"阶段"列是允许集合而非并列值。
   * "实际产生"按结论所属判定域记录，不按执行判定的代码归属（规则 4 的 F-74）：运行期的字段级授权拒绝
   * 记 security 而不是 execute（本仓库 readPath.ts 即如此），跨阶段码（如 ASYNC_NOT_ALLOWED）按触发点。
   * makeError 既不校验码↔phase 一致，也不做通道合法性判定（通道由调用点选），越界由 T2-ERRCODE-01
   * 与逐码用例在测试面判。
   */
  phase: PipelinePhase;
  /**
   * 出错表达式的定义标识，取自 ExecutionContext.expressionId（§5.2，源头是 CompiledExpression）。
   * §13 章首末句要求运行期错误必须携带 expressionId / executionId / traceId 三枚 identity 字段，
   * 但 makeError **不自动补**：dispose 等"无执行上下文"的入口也要能构造同一形状，所以只有持有 ctx 的
   * 一方才填。漏填的运行期错误在解释器归因收口 bindError 里按 ctx 补齐，且不覆盖已带的值（§13.1 联动）。
   * 消费点是 §13.3 可观测字段与 §14 审计对账——没有它，一次失败无法回溯到具体表达式定义。
   */
  expressionId?: string;
  /**
   * 本次执行的标识，取自 ExecutionContext.executionId（引擎生成、单次执行唯一，§5.2），补填路径与
   * expressionId 同源（makeError 不填、bindError 兜底）。
   * 它把错误与 §13.1 的执行轨迹、附录 D.5 的审计事件钉在同一次执行上。
   * "单次执行唯一"意味着重试必然是一枚新值，因此宿主的重试队列只能按 retryable 决定是否重投，
   * 不得复用旧 executionId 做幂等。
   */
  executionId?: string;
  /**
   * 链路标识，取自 ExecutionContext.traceId（由 Adapter 传入或引擎生成，§5.2），补填规则同上两枚。
   * 用途是跨端与跨边界串联：§13.3 可观测字段、§7.6.1 的 eval 信封携带同一枚、附录 D.5 成功执行的采样键。
   * 按 §7.7 只做日志关联键、不携带业务含义；它也同 subjectId 一样属附录 D.3 的排除项，不进任何指纹。
   */
  traceId?: string;
  /**
   * 可定位时必须携带的源码区间，归属阶梯与 Diagnostic.span 完全同源（§13.2 规则 9 六级 + 附录 E 第 5 列）。
   * makeError 的强制规则也同源：ERROR_META[code].span 含 'none' 的码整枚省略，典型是 CONTEXT_INVALID /
   * CONTEXT_TOO_LARGE / ARTIFACT_INVALID（被拒绝产物自带的 span 本身不可信，拿它当定位信息等于用被拒
   * 数据构造诊断，该码的定位信息走 details 的 kind 与 field）；WORKER_* 三枚同属 none，但 Worker 协议
   * 在第二阶段交付、第一阶段无触发点（ADR-0001 §3）。
   * 运行期漏填的补齐路径只覆盖五枚码：bindError 给 TIMEOUT / CANCELLED 补整表达式根区间（阶梯第 6 级，
   * 这类失败没有"最小构造"可言），给 EXECUTION_LIMIT / LAMBDA_INVOCATION_LIMIT / ASYNC_BUDGET_EXCEEDED
   * 补触发节点区间（第 5 级）；其余码由抛出点自己带上。
   */
  span?: SourceSpan;
  /**
   * 是否值得重试，恒取 ERROR_META[code].retryable（附录 E 第 4 列），**不接受调用点覆盖**：
   * makeError 是该列的唯一读取处，某处实现自行翻转会让同一码在四端得到不同重试行为，
   * §18.5 的逐字段比对与宿主的重试队列都会分叉。
   * 全集只有 9 枚为 true（LAMBDA_INVOCATION_LIMIT、PATTERN_TOO_COMPLEX、ASYNC_BUDGET_EXCEEDED、
   * CONTEXT_UNSTABLE、CONTEXT_TOO_LARGE、EXECUTION_LIMIT、TIMEOUT、CANCELLED、WORKER_UNAVAILABLE），
   * 共同点是失败原因属本轮额度或对端状态、收紧或换轮后可能成立；语法、类型、授权类一律 false——
   * 重试只会重复同一结论。消费方是宿主的重试策略，Core 自身不据此重试。
   */
  retryable: boolean;
  /**
   * 脱敏后的标量结构化补充，键由判定分支按码写入，消费点是编辑器提示、§13.3 指标与受控日志。
   * 本仓库实际出现的键集中在 namespace / name / reason / field / limit / effective / consumed / path /
   * index / missing / kind 这一批标识与数值上（如 CONTEXT_INVALID 携带缺失字段名、UNSAFE_PROPERTY
   * 携带键名与路径）。
   * 只收 string / number / boolean：数组与对象在类型层就写不出来，cyclePath 这类需要序列的信息由
   * 平台侧填成标量串。它与 Diagnostic.params 是同一份载荷口径——UNSPECIFIED_SEMANTICS 的五个键必须
   * 整体可赋给 UnspecifiedSemanticsDetails 且 basis 恒为 'dynamic'（规则 8：static ↔ params、
   * dynamic ↔ details）。
   * 同样是脱敏面（规则 3）：只允许命名空间名、路径、限额、计数，不得出现数据值原文或密钥。
   */
  details?: Readonly<Record<string, string | number | boolean>>;
}

/**
 * §13.2 规则 8（F-66）：跨通道码 UNSPECIFIED_SEMANTICS 的结构化补充。
 * 同一个类型同时喂 Diagnostic.params 与 ExpressionError.details；
 * basis 与通道严格对应（static ↔ params、dynamic ↔ details）。
 * 用 type 而不是 interface：只有类型别名能原样赋给 Readonly<Record<string, ...>>。
 */
export type UnspecifiedSemanticsDetails = {
  /**
   * 命中的未定义语义门类，十值封闭联合，与附录 A 各节一一对应：truth=A.1 真值、equality=A.2 相等、
   * arithmetic=A.3 算术与数值边界、logic=A.4 逻辑短路、access=A.5 可选链与成员访问、
   * stringify=A.7 字符串化、sugar=A.6 归一后仍无定义；construct 是本文未定义的 AST 构造形态（§4.4），
   * call 是函数与 lambda 调用协议未定义（§6.2/§6.5）；other 仅在该门类已写入附录 E 之后才允许出现。
   * **A.8 求值顺序刻意不设门类**（F-78）：顺序本身未定的组合按 construct 或 call 归，
   * 免得给同一次失败再造一条分类轴。
   * 写入方两条：编译期 analyzer.unspecified（实际用到 access、call、arithmetic 三门类），
   * 运行期 interpreter 与 accessor（未解析标识符用 construct、比较组合用 arithmetic、
   * 原始值取成员用 access）。消费点是附录 G.4 T2-SPEC-03 的逐字段比对——四端对同一组合必须给出
   * 同一 route，不同就说明某端悄悄补了语义（§1.3 留白规则禁止的行为）。
   * 自创分类在类型层写不出来，但本类型只是载荷形状、不含运行时校验：外部对象绕过断言塞表外值时
   * 没有任何复校点。如实记录：analyzer 的 route 形参联合没有 other 一枚，sugar 与 construct
   * 两值在编译期也没有触发点（附录 A.6 的糖在 Parser 已归一），这两种填法因此无 golden vector 覆盖。
   */
  readonly route: 'truth' | 'equality' | 'arithmetic' | 'logic' | 'access'
    | 'stringify' | 'sugar' | 'construct' | 'call' | 'other';
  /**
   * 左操作数的类型标签。类型写 string 而不是 TypeRef 的 kind 或 §9.1 的标签枚举是刻意的：
   * 两条通道的词表不同源（basis 为 static 时取 §9.2 的 TypeRef.kind，dynamic 时取 §9.1 的运行时标签），
   * 强行统一成一枚枚举会把运行时词表塞进类型层、反而造出第三套词汇（同 F-61 的教训）。
   * 编译期写入 analyzer.staticTag，返回值恒等于 kind，代价是 string 与 number 在本载荷里同为
   * 'primitive'，定位粒度只能靠 route、construct 与 span 三元组补齐；运行期写入 values.valueTag，
   * accessor 那处则直接对 nullish 特判成 'null' 与 'undefined'。
   * 与 rightType 合起来构成"(左, 门类, 右)"三元组身份——缺任一维就定位不出漏了附录 A 的哪一行真值表。
   */
  readonly leftType: string;
  /**
   * 右操作数的类型标签，词表与读法同 leftType，只是指向另一个操作数。
   * 一元运算与没有右操作数的构造（成员访问、模板槽、未解析标识符）必须取字面量 'none'，
   * **不得省略本键**：省略后"这条记录来自一元还是二元"在四端不可区分，而本类型要整枚赋给
   * Readonly 的标量记录，键集合少一枚就通不过 T2-SPEC-03 的逐字段比对。
   * 写入侧现状：编译期 analyzer.unspecified 在 right 形参为 null 时改写为 'none'
   * （staticTag 本身不产该值）；运行期的比较组合给出 valueTag(right) 的真实标签，
   * 未解析标识符与原始值取成员两处直接写 'none'。'none' 是标签词，不是 null 也不是 'undefined'。
   */
  readonly rightType: string;
  /**
   * 触发本次判定的 AST kind，词表是 §4.4 的 NodeKind（13 值）。同样写成 string 而不是复用 NodeKind：
   * 本类型要能原样赋给两通道的标量记录，且不该被节点层的改名连带；附录 A.6 的"归一后形式"是伪记号、
   * 不产生新位置，但 sugar 门类按规范仍须填**归一后**的 kind，否则同一语义换种写法就多出一个聚合值。
   * 写入侧现状：编译期 analyzer.unspecified 交 node.kind，运行期三处分别硬编码 'Identifier'、
   * 'Binary'、'Member'（与它们的 route 一一对应）。
   * 作用是让 §18.2 的差分报告能按构造聚合，并与 span（本码归属阶梯第 5 级 node，附录 E 第 5 列）
   * 配合定位到具体子表达式；两者缺一，四端就只能比对文案。
   */
  readonly construct: string;
  /**
   * 本条记录的判定依据，同时就是它的通道身份：'static' 表示编译期由 §9.2 类型推导定论、只能出现在
   * Diagnostic.params；'dynamic' 表示运行期按实际值的 §9.1 标签定论、只能出现在 ExpressionError.details
   * （§13.2 规则 8 的严格对应关系）。判据唯一且可机械化：编译期能否拿到判定所需的类型信息。
   * 把"来自哪条通道"写进载荷本身，附录 G.4 T2-SPEC-02 才能直接断言互斥，而不必先比较两种容器类型，
   * 同时也堵住"编译期已拒绝却仍带 dynamic 记录"这种自相矛盾的载荷。
   * 写入侧固定：analyzer.unspecified 恒写 static，interpreter 与 accessor 的三处恒写 dynamic。
   * 类型层无法把 basis 与通道绑死（同一个类型喂两个字段是本类型存在的理由，见头注），越界只能由用例判。
   * 如实记录：interpreter 的未定义运算符分支抛出时只带 span、没有 details，五键在那一处整枚缺席，
   * 属规则 8「载荷同源」的现状缺口，不改代码、留待复核。
   */
  readonly basis: 'static' | 'dynamic';
};

/**
 * Diagnostic 的唯一构造点（§5.3 的编译期载体，流水线 lex → parse → semantic → type → security → artifact
 * 六段都经它出门）：lexer.ts、parser.ts、compiler/analyzer.ts 与 engine 的 dispose 兜底共用一份实现，
 * 让「可选字段缺省即整枚省略」这条纪律只有一处写法——这是附录 G.4 T2-SPAN-01 第 ④ 条与
 * 附录 G.3 逐字段比对能判定的前提。
 * 强制的不变量：code/severity/phase/message 四枚恒在，severity 缺省 'error'（漏写不会悄悄退化成
 * warning，规则 8 明令不得用 warning 兜底放行），message 由调用点负责脱敏（§13.2 规则 3，
 * 本函数不清洗、不截断、不做 i18n 解析，占位值走 params，AC-09），params 只收标量并与
 * ExpressionError.details 同源（F-66 的 UnspecifiedSemanticsDetails）。
 * span 是这里唯一的机器强制点：ERROR_META[code].span 含 'none' 的码即使调用方传了区间也被丢弃
 * （§13.2 规则 9 第 1 级——产物加载、注册期、生命周期类失败没有可信的源码构造，
 * 拿被拒绝产物自带的 span 当定位信息同样判失败）。
 * 刻意**不校验** phase 是否落在 ERROR_META[code].phases 内：码↔阶段的三向一致由 T2-ERRCODE-01
 * 在测试面机器判，逐条诊断再查一遍集合是给热路径加开销，且会把「越界」变成实现可自愈的静默行为。
 *
 * @param code 附录 E 全集（53 项）之一；决定 span 归属集合，也决定编辑器与日志的分类
 * @param phase DiagnosticPhase 六值之一；execute 与 function 的失败不得走本函数，必须走 makeError
 *              （§13.2 规则 5，两条通道互斥，否则同一次失败有两种表达形态）
 * @param message 默认语言的开发者可读文本，不含执行上下文值原文；越靠前的流水线阶段越要给出
 *                可直接定位的措辞（§12.1 编辑器诊断复用同一批文本）
 * @param extra 可选补充，逐键判 undefined 后才挂载（不写入值为 undefined 的键）：severity 缺省 'error'；
 *              span 取被判定构造的区间（归属集合含 none 时本项被忽略）；expected/actual 只给类型类
 *              诊断使用；params 为标量载荷，键集合由 §13.2 规则 8 对 UNSPECIFIED_SEMANTICS 冻结
 * @returns 新建的只读 Diagnostic：每次调用一条、不复用实例，调用方直接 push 进 CompileResult.diagnostics
 */
export function makeDiagnostic(
  code: ExpressionErrorCode,
  phase: DiagnosticPhase,
  message: string,
  extra?: {
    /**
     * 可选诊断等级，三值之一，缺省（整枚 extra 省略或本键为 undefined）由本函数折成 'error'。
     * 缺省取 error 而不是 warning 是刻意的：让漏写变成响亮失败，与 §13.2 规则 8「编译期必须放行时
     * 不得用 warning 兜底放行」互相咬合——把"是否拒绝"降级成告警等于交给端侧策略。
     * error 是阻断位（CompileResult.success 等价于 diagnostics 中无 error 级项，且此时 artifact 为 null），
     * warning 不阻断、hint 仅提示。本仓库现状如实登记：warning 只有 analyzer 的两个产出点
     * （整数字面量超 2^53-1 与静态不相等类型的相等比较），hint 在 Core 内没有任何产出点，
     * 规范除枚举之外也未冻结 hint 的处理规则。本键是 extra 五枚里唯一参与缺省计算的。
     */
    severity?: 'error' | 'warning' | 'hint';
    /**
     * 被判定构造的源码区间，透传给 Diagnostic.span。**全仓唯一的 span 归属机器强制点就在这里**：
     * 本函数查 ERROR_META[code].span 含 'none' 时把传入的区间整枚丢弃（§13.2 规则 9 第 1 级），
     * 其余各级原样收下，所以报哪一段仍由调用点按六级阶梯自己选——lexer 传出错 token 的起止（第 2 级），
     * parser 与 analyzer 传判定构造或键段（第 3~5 级），engine 的源码超限传整根 wholeSpan（第 6 级），
     * ENGINE_DISPOSED 这类归属 none 的码干脆不传。填零宽区间或一律回退成整表达式，
     * 由附录 G.4 T2-SPAN-01 判失败。缺省与本键被丢弃在结果上同形（都让 Diagnostic 不含 span 键），
     * 但语义不同：前者是"该码没有可信构造"，后者是调用点漏给。
     */
    span?: SourceSpan;
    /**
     * 类型类诊断的"应有类型"（§9.2 的 TypeRef），由调用点的静态推导结果写入，本函数判 undefined 才挂载。
     * 因此缺省形态是整枚键缺席，而不是写入值为 undefined 的键——后者会让对象经 JSON 化后多出键、
     * 破坏 §4.4.3 的规范化文本比对与附录 G.3 的逐字段断言。与 actual 成对、顺序固定本键在前。
     * Core 现状：唯一填这一对的调用点是 analyzer 的静态不相等类型相等比较（TYPE_MISMATCH warning），
     * 其余类型类拒绝把期望与实际写成 kind 串放进 params，所以本键多数时候省略。
     */
    expected?: TypeRef;
    /**
     * 类型类诊断的"实际类型"，挂载规则与 expected 完全同源（判 undefined 才写入，两者都不给即都缺席）。
     * 本函数**不校验成对性**，只靠调用点纪律与声明顺序保证不会只带其中一枚；成对而非单选的理由写在
     * Diagnostic.expected 与 Diagnostic.actual 上，这里只补构造侧的口径。
     * 它是对象值，因此不受同层 params 的"只收标量"约束——前提是 TypeRef 自身不含数据值原文
     * （§13.2 规则 3 的脱敏线），否则类型载荷会变成第二条泄漏面。
     */
    actual?: TypeRef;
    /**
     * 标量结构化补充与 i18n 占位（AC-09），原样挂到 Diagnostic.params；键集合由判定分支按码冻结，
     * 消费点是编辑器消息模板、§13.3 指标与受控日志。本仓库实际出现的键集中在 hint / name / namespace /
     * route / field / limit 这一批标识与数值上。只收 string、number、boolean：数组与对象在类型层就写不出来，
     * 需要结构的信息（操作数路径、子表达式树）只能由 span 与 §13.1 轨迹承载。
     * UNSPECIFIED_SEMANTICS 是本参数唯一被规范钉死键集合的码：五枚必须与本文件上面的
     * UnspecifiedSemanticsDetails 同源、basis 恒为 'static'（规则 8 的 static ↔ params），
     * 两通道各写一份键集合正是 P1-06 的实质缺口。
     * 结构化信息一律走本键、不拼进 message，否则四端比对退化成字符串匹配；脱敏仍是调用点责任，
     * 本函数不清洗、不截断。
     */
    params?: Readonly<Record<string, string | number | boolean>>;
  },
): Diagnostic {
  const d: {
    -readonly [K in keyof Diagnostic]: Diagnostic[K];
  } = {
    code,
    severity: extra?.severity ?? 'error',
    phase,
    message,
  };
  // 归属 none 的码不得携带 span（§13.2 规则 9 第 1 级）；其余码该带必带。
  if (extra?.span !== undefined && !ERROR_META[code].span.includes('none')) d.span = extra.span;
  if (extra?.expected !== undefined) d.expected = extra.expected;
  if (extra?.actual !== undefined) d.actual = extra.actual;
  if (extra?.params !== undefined) d.params = extra.params;
  return d;
}

/**
 * ExpressionError 的唯一构造点（§13.2 的运行期/函数期载体）：解释器、Provider 边界（scope/provider.ts、
 * runtime/readPath.ts）、预算拦截层（runtime/budget.ts）与注册表/产物校验都经它出门。
 * 出门后有两条路，终点相同：调用点直接包进 Result 的 ok:false 分支，或以 throw 上抛后在解释器节点边界的
 * catch 里经 toExpressionError 归一、bindError 补归因，再由同步/异步驱动层收进 Result
 * （§5.3「引擎任何公共方法都不得抛异常穿越边界」）。
 * retryable 恒取 ERROR_META[code].retryable（附录 E 第 4 列），**不接受调用点覆盖**——「可否重试」
 * 是码的冻结属性，某处实现自行翻转会让同一码在四端得到不同的重试行为（§18.5 逐字段比对必红）。
 * span 的省略规则与 makeDiagnostic 同源：归属集合含 'none' 的码整枚省略（§13.2 规则 9 第 1 级），
 * 典型是 CONTEXT_INVALID / CONTEXT_TOO_LARGE / ARTIFACT_INVALID；WORKER_* 三枚同属 none，
 * 但 Worker 协议在第二阶段交付、第一阶段无触发点（ADR-0001 §3）。
 * 不做的事：不校验 code↔phase 集合、不自动补 expressionId/executionId/traceId（三者由调用点从
 * ExecutionContext 取；dispose 等「无执行上下文」入口也要能构造同一形状，故只能由持有 ctx 的一方填，
 * 漏填的运行期错误在解释器的归因收口 bindError 里按 ctx 补齐且不覆盖已带的值，§13.1 尾注），
 * 也不清洗 message 里的敏感值（规则 3 属调用点责任）。
 * 跨通道码（UNSAFE_PROPERTY、NUMERIC_OVERFLOW 等六枚，规则 8）一次失败只走一条通道：
 * 编译期已拒绝就没有产物，本函数不会被同一次失败调用。
 *
 * @param code 附录 E 全集之一；同时决定 retryable 与 span 归属集合
 * @param phase PipelinePhase 八值之一（比诊断多出 execute / function），单个错误恒为该码允许集合中的
 *              **一个**取值；「实际产生」按判定域而非执行判定的代码归属记录（§13.2 规则 4，F-74）
 * @param message 面向开发者的安全文本，不含上下文值原文与宿主异常文本（规则 1/3：原始 cause 与堆栈
 *                不得进入公共契约，内部细节只走受控日志，规则 2）
 * @param extra 可选补充，逐键判 undefined 后才挂载：span（归属 none 时被忽略）；expressionId /
 *              executionId / traceId 用于审计与 §13.3 可观测字段串联；details 为标量结构化补充
 *              （UNSPECIFIED_SEMANTICS 的键集合与 Diagnostic.params 同源，cyclePath 类由平台填）
 * @returns 新建的可变 ExpressionError（契约字段本身非 readonly，允许调用点按 §7.6.1 规则 8 的
 *          入站复校补字段；不抛错——构造是纯组装，失败语义由 code 表达）
 */
export function makeError(
  code: ExpressionErrorCode,
  phase: PipelinePhase,
  message: string,
  extra?: {
    /**
     * 出错位置的源码区间，透传给 ExpressionError.span，省略规则与 makeDiagnostic 同源：
     * ERROR_META[code].span 含 'none' 的码即使传了也整枚丢弃（§13.2 规则 9 第 1 级）——典型是
     * CONTEXT_INVALID、CONTEXT_TOO_LARGE、ARTIFACT_INVALID 与 WORKER 三枚，被拒绝产物自带的区间本身
     * 不可信，拿它当定位信息等于用被拒数据构造诊断（该码的定位信息走 details 的 kind 与 field）。
     * 抛出点自己按阶梯选段：除零报右操作数、成员违规报那一段、函数身份问题报 callee、实参类报索引
     * 最小的那一枚。漏填的补齐只覆盖五枚码：bindError 给 TIMEOUT 与 CANCELLED 补整根区间（第 6 级）、
     * 给 EXECUTION_LIMIT / LAMBDA_INVOCATION_LIMIT / ASYNC_BUDGET_EXCEEDED 补触发节点区间（第 5 级），
     * 其余码不补——本函数与补齐点都不校验归属是否落在附录 E 第 5 列许可集合内。
     */
    span?: SourceSpan;
    /**
     * 出错表达式的定义标识，取自 ExecutionContext.expressionId（§5.2，源头是 CompiledExpression）。
     * 本函数刻意**不自动补**：dispose 等没有执行上下文的入口也要能构造同一形状，所以只能由持有 ctx 的
     * 一方填。现状登记：Core 内 106 个 makeError 调用点无一传本键（也不传下面两枚），三枚归因字段
     * 全部由解释器收口的 bindError 按 ctx 补写、且不覆盖已有值（§13.1 尾注）。
     * §13 章首末句"运行期错误必须携带三枚 identity 字段"的强制点在 bindError 而不在构造点；
     * 绕过解释器直接调 makeError 的调用方若既不带 ctx 也不补，就会得到一枚没有归因的错误。
     * 消费点是 §13.3 可观测字段与 §14 审计对账。
     */
    expressionId?: string;
    /**
     * 本次执行的标识，取自 ExecutionContext.executionId（引擎生成、单次执行唯一，§5.2），
     * 补填路径与 expressionId 同源：本函数不填、bindError 缺则补。
     * 它把这条错误与 §13.1 的执行轨迹、附录 D.5 的审计事件钉在同一次执行上，是"哪一轮跑挂了"的
     * 唯一可读出口。单次执行唯一意味着重试必然是一枚新值，因此宿主的重试队列只能按 retryable 决定
     * 是否重投，不得复用旧 executionId 做幂等键。
     * Worker 协议属第二阶段交付，第一阶段没有跨边界写入点（ADR-0001 §3）。
     */
    executionId?: string;
    /**
     * 链路标识，取自 ExecutionContext.traceId（由 Adapter 传入或引擎生成，§5.2），缺则补的规则同上两枚。
     * 用途是跨端与跨边界串联：§13.3 的可观测字段、§7.6.1 的 eval 信封携带同一枚、附录 D.5 成功执行的
     * 采样键。按 §7.7 只做日志关联键、不携带业务含义；它同 subjectId 一样属附录 D.3 的排除项，
     * 不进 policyFingerprint 与 contextFingerprint 的任何输入集合。
     * 本键允许完全由宿主供给：Core 不校验它的格式、长度与唯一性（规范未冻结词表，文档未冻结，
     * Phase 1 决定），它也不参与任何判定分支——写错只会让链路串不上，不会改变执行结论。
     */
    traceId?: string;
    /**
     * 脱敏后的标量结构化补充，原样挂到 ExpressionError.details；键由抛出点按码写入，集中在
     * namespace / name / reason / field / limit / effective / consumed / path / index / missing / kind
     * 这一批标识与数值上（CONTEXT_INVALID 带缺失字段名、UNSAFE_PROPERTY 带键名与路径）。
     * 只收 string、number、boolean，故数组与对象写不出来：cyclePath 这类需要序列的信息由平台侧
     * 填成标量串，结构信息本身只能靠 span 与 §13.1 轨迹（附录 G.4 T2-SPEC-03 出现数组或对象即判失败）。
     * 它与 makeDiagnostic 的 params 形参是同一份载荷口径——UNSPECIFIED_SEMANTICS 的五枚键必须整体可赋给
     * UnspecifiedSemanticsDetails 且本通道 basis 恒为 'dynamic'（规则 8 的 dynamic ↔ details）。
     * 本函数不清洗也不裁剪，规则 3 的脱敏线（不得含上下文值原文、密钥、宿主异常文本）属调用点责任。
     */
    details?: Readonly<Record<string, string | number | boolean>>;
  },
): ExpressionError {
  const e: ExpressionError = {
    code,
    message,
    phase,
    retryable: ERROR_META[code].retryable,
  };
  if (extra?.span !== undefined && !ERROR_META[code].span.includes('none')) e.span = extra.span;
  if (extra?.expressionId !== undefined) e.expressionId = extra.expressionId;
  if (extra?.executionId !== undefined) e.executionId = extra.executionId;
  if (extra?.traceId !== undefined) e.traceId = extra.traceId;
  if (extra?.details !== undefined) e.details = extra.details;
  return e;
}

/**
 * §5.3：装配期失败专用类型（刻意不复用 ExpressionError，不进附录 E）。
 * 装配错误不受「求值返回 Result」契约约束，构造期直接抛出。
 */
export class EngineConfigError extends Error {
  readonly name = 'EngineConfigError' as const;
  /**
   * 装配期失败的构造器（唯一产出点是 engine.ts 的 createExpressionEngine 五类校验，§5.3 / 附录 D.1 /
   * 附录 G.4 T2-CONFIG-01~05）。七值 reason 是封闭集合：门禁与宿主都按它分支，新增取值须先改契约。
   * message 只由 reason 与可选 field 机械拼接，**不含** baseline/requested 的数值——两者作为独立字段
   * 供 T2-CONFIG-01 逐字段断言「未被静默 clamp」，塞进文案会让用例退化成字符串匹配。
   * 继承 Error 因此带宿主堆栈，这与 §13.2 规则 1 不冲突：该规则约束的是 Core 的**公共错误契约**
   * （Diagnostic / ExpressionError），装配失败按 §5.3 抛异常、不进 Result，也不进附录 E 码集合。
   *
   * @param reason 七值之一：'limits-relaxed'（EngineOptions.limits 任一字段或两个 Worker 字节上限超过
   *               附录 D.1 基线，基线按「全部 Profile 基线的最小值」取，ADR-0002 第 7 条）、
   *               'registry-not-snapshot'（§6.4 快照判据不过）、'policy-missing-tenant'（tenantId 缺失或空串）、
   *               'policy-version-missing'（policyVersion 缺失或空串，F-58；空串会让附录 D.3 指纹退化成常量哈希）、
   *               'policy-fingerprint-mismatch'（已是快照时按附录 D.3 复算比对不等，F-59 的「复验而非信任对端」）、
   *               'provider-invalid'（§7.5 allowedProperties 的 glob 产生式非法，或 §5.4 ScopeProvider 形状不符）、
   *               'worker-limits-inverted'（分片上限 > 整条信封上限，该组合下任何分片必然使信封超限）
   * @param field 越界/非法的配置字段名（如 'timeoutMs'、'maxWorkerChunkBytes'、'allowedProperties'、'scope'），
   *              limits 与 inverted 两类必填、provider-invalid 按分支填，其余 reason 缺省；
   *              它帮助宿主定位配置项，不改变判定本身
   * @param baseline 生效基线（附录 D.1 表内值，或 inverted 情形下本次生效的整条上限），仅 limits/inverted 填充
   * @param requested 装配实际请求值，与 baseline 同批发出，使「放宽了多少」可直接读出而不必反推配置
   */
  constructor(
    readonly reason:
      | 'limits-relaxed' | 'registry-not-snapshot' | 'policy-missing-tenant'
      | 'policy-version-missing' | 'policy-fingerprint-mismatch' | 'provider-invalid'
      | 'worker-limits-inverted',
    readonly field?: string,
    readonly baseline?: number,
    readonly requested?: number,
  ) {
    super(`EngineConfigError: ${reason}${field ? ` (${field})` : ''}`);
  }
}