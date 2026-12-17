/**
 * 语义分析器（编译管线 semantic/type/security 三段，第一阶段口径）：
 *  - §5.4.1 未知名判定优先级（按序判定、首命中即返回、每根名至多一条未知名诊断）；
 *  - §6.5 lambda 准入/arity/捕获/嵌套禁令；§4.2.2 遮蔽与危险键名（compiler 调用点）；
 *  - 附录 A 的静态通道：类型可定的未定义组合 → Diagnostic（§13.2 规则 8，basis=static）；
 *  - §4.5.3 纯度归约（childrenOf 先序，六值封闭集合）；§8.1 静态依赖提取；
 *  - 第三阶段静态类型检查（§9.2）：普通实参逐位静态核对（warning 级 TYPE_MISMATCH，
 *    镜像运行期浅判据，运行期 INVALID_ARGUMENT 通道不变——金样 ERR-arg-type 冻结了该通道）；
 *    unknown/any 一律放行不得 warning 兜底（§13.2 规则 8）；AC-06 守卫语法仍按 ADR-0001 降级口径延期。
 */
import type { Diagnostic, ExpressionError } from '../errors/diagnostic';
import { makeDiagnostic } from '../errors/diagnostic';
import type { ExpressionProfile, TypeRef } from '../types';
import { hasSignatureOnlyLeg } from '../types';
import type {
  ArrowFunctionNode, BinaryNode, CallNode, ExpressionNode, MemberNode, ObjectNode,
} from '../ast/nodes';
import { childrenOf, countNodes, nodePathOf, preorder } from '../ast/children';
import type { FunctionDefinition, FunctionParameter, FunctionRegistrySnapshot, LambdaSpec } from '../functions/types';
import { isDangerousKey } from '../security/safeKey';
import type { ScopeProvider } from '../scope/provider';
import type { DependencyDescriptor } from '../dependency/tracker';
import type { PurityReason } from './artifact';

/**
 * 语义分析段的输入载体（§4.1 流水线 Parser 之后那一段的入参，由 engine 的 compile 与 validate 构造，
 * 也从包出口随 analyze 暴露给需要自装配的调用方）。
 * 七项合起来就是"本次判定所需的全部外部事实"：一棵树、它的源码、Profile、函数快照、上下文提供者、
 * 可选的结果约束、以及成本估算要的回调额度。少任何一项都会让 §5.4.1 或 §6.5 的判定退化——
 * 例如缺 scope 就无法区分"未注册命名空间"与"拼错的变量名"，缺 registry 就无法裁决函数身份。
 * 与产物绑定的关系在此埋下：profile、registry、scope 三项分别对应 §4.5.1 绑定八项里的
 * profile、registryFingerprint、contextFingerprint；policyFingerprint 刻意不进来（ADR-0002 第 2 条）。
 * 未做 readonly 冻结：本层只读不改，但调用方复用同一对象是常见路径（reanalyze 会以同树重跑一次）。
 */
export interface AnalysisInput {
  /**
   * 待分析的 AST 根节点，必须是 parse 在无 error 诊断下产出的那棵树——本层不复核节点形状与区间，
   * 那九项重校验只在加载外部产物时走（§4.4.2 经 §4.5.1），拿到残缺树会静默推导出错误类型。
   * 消费方式是单趟 childrenOf 先序：walk 沿唯一子节点口径下探，同一次先序顺手建 id 到位次的映射，
   * 供 §4.5.3 的 purityReasons 排序与 lambda 的 NodePath 定位使用（§4.4.3 的计数与深度同尺）。
   * 节点规模与深度额度在调用点之前已判（engine 的 compile 比 maxAstNodes 与 maxDepth），本层不设第二道闸。
   * 遍历期间只读：不改写节点、不做常量折叠与优化器（ADR-0001 §3 延期项）。
   */
  ast: ExpressionNode;
  /**
   * 与 ast 严格同源的那份原始源码，不参与任何语法判定，只为键段区间回扫而存在。
   * 对象字面量的键、成员链的静态键段、计算键的字面量值都要从节点区间往原文里定位"键文本自身的起止"，
   * 因为附录 E 把 UNSAFE_PROPERTY 与 SEM_UNKNOWN_VARIABLE 的区间归属都冻结为 property，即违规的那一段键，
   * 而不是整条成员链或整个对象（§13.2 规则 9 的六级阶梯；报整条链按 G.4 T2-SPAN-01 的反向断言判失败）。
   * 因此它必须是全文而非区间切片：传错源码或传切片会让算出的下标整体偏移，诊断波浪线落到无关字符上，
   * 而这一后果编译不报错、只能靠逐码用例发现。
   */
  source: string;
  /**
   * §3.4 六值封闭集合之一：pure-sync、condition、template、transform、validator、async-read。
   * 本层有四处读取：condition 强制结果可赋给 Boolean 且无 truthy 兜底（附录 A.4、§11.1）；
   * FunctionDefinition.allowedProfiles 不含它即报 PROFILE_NOT_ALLOWED（§6.2，阶段 security）；
   * 非 async-read 出现 Await 节点或 async 函数调用即报 ASYNC_NOT_ALLOWED（§4.2.2、§10.1）；
   * 以及纯度推导的独立触发点——async-read 整档不纯，记 profile-async。
   * 它属于安全边界，故调用方不得凭默认值兜一个 profile（§5.3 的 CompileOptions 已把它列为必填）。
   * 不在本层裁决的是能力授权：与 grant 求交集、缺授权即 ACCESS_DENIED 的动作在执行期，
   * compile 阶段拿不到 grant（§7.5.1，ADR-0002 第 2 条）。
   */
  profile: ExpressionProfile;
  /**
   * 装配期冻结的函数注册表快照（§6.4），本层只读它的 definitions 建"扁平名到定义"的索引，
   * 命中即完成 §5.4.1 步骤 2 的函数身份判定，并据定义登记成本、能力标签、Profile 许可、
   * 高阶声明与纯性。函数名是扁平名、命名空间成员是数据（§3.3），所以这里没有命名空间维度的查找。
   * 传快照而非可变的 Registry 是刻意的：一趟分析期间定义不得漂移，否则 resolvedCalls 与产物的
   * registryFingerprint 会互证不上；同一份快照也是 registryFingerprint 的取值来源（§4.5.1）。
   * 不校验快照自身的合法性——那是注册期的事（§16.4 与 REGISTRY_INVALID 的判定域在本层之外）。
   */
  registry: FunctionRegistrySnapshot;
  /**
   * 上下文命名空间的提供者（§5.4），本层用到三个方法：namespaces 给出已注册根名集合，是 §5.4.1
   * 步骤 3 与步骤 4 的分岔依据；schema 给命名空间的声明类型，驱动成员链的封闭性判定（逐层都要在
   * properties 里声明，中途不出现 any、unknown、union 也不穿过数组元素层），不封闭即不报缺失键；
   * version 用于"未声明 Schema 版本的命名空间"这一不纯原因（§5.4 规则 6，记 unversioned-scope）。
   * 因此本层的结论依赖上下文，产物必须绑 contextFingerprint（附录 D.6 输入是 namespaces 清单全集
   * 加逐根 schemaTypeHash，而非本层实际引用到的那几个根），否则同一源码会跨页面复用错误结论。
   * 编译期只读声明、不读值：Provider 的读取记账与字段级授权都在执行期（§5.1、§7.5）。
   */
  scope: ScopeProvider;
  /**
   * 可选的期望结果类型，来自 §11.1 的属性绑定与 §11.4 的表单校验配置（validator 档必须显式写成
   * boolean 与对象两支的 union，禁止用 any 兜底）。
   * 缺省语义是"不做结果约束"；类型上只有"键不存在"一种缺省表示，没有 null 腿，TypeRef 词表里
   * 也不存在"无期望"这一取值（§9.2 八类 kind）。
   * 判定只在推导结果既非 unknown 也非 any 时进行，走 isAssignable 的保守口径，失败报 TYPE_MISMATCH
   * 并把区间取整棵 AST 根——结果约束下违反的那一支就是整个表达式，与 badOperand 归属自洽。
   * 同一次分析里另一处"期望类型"判定是 lambda 体对 LambdaSpec.returns 的兼容性检查（§6.5 规则 2），
   * 与本字段无关，不要因为本字段缺省就以为结果类型无人核对。
   */
  expectedType?: TypeRef;
  /**
   * 单次执行允许的高阶回调次数，单位是次数，出处 D.1 主表 maxCallbackInvocations 行：
   * pure-sync 5000、condition 1000、template 2000、transform 20000、validator 1000、async-read 2000。
   * 本层只读它一次：收尾的 D.2 成本估算里，每个 lambda 位置的回调上界取函数声明的
   * higherOrder.maxInvocations 与本值的较小者，再据此放大 steps、functionCost 与 callbacks（§6.5 规则 4
   * 在执行期取的是同一条最小值规则）。
   * 它是"估算尺"而不是"准入闸"：传 0 只会把 estimatedCost 估小、让产物看起来更便宜，不会新增诊断，
   * 也不影响 pure 与依赖集合；真正的回调超限在执行期报 LAMBDA_INVOCATION_LIMIT / EXECUTION_LIMIT。
   * 调用方必须显式给值——本字段没有默认值，缺省会得到 NaN 上界并让三个成本项一起失真。
   */
  maxCallbackInvocations: number;
}

/**
 * 语义分析段的输出载体（一次 analyze 的全部结论，engine 的 compile 据此封装 §4.5 产物、
 * analyze 公开方法据此投影 ExpressionAnalysis，解释器据后两张表免二次查表）。
 * 十个字段分为三类：判定结果（diagnostics、inferredType、pure、purityReasons、estimatedCost）、
 * 治理与失效输入（dependencies、namespaces、requiredCapabilities）、执行期复用表（resolvedCalls、lambdaSpecs）。
 * 没有任何一项是"可自选携带"的：产物封装按字段名逐字取用，四端比对也按同一形状序列化（§18.5）。
 * 数组字段一律未冻结，但约定为值语义快照（Set 与 Map 展开所得），改写它们不会影响本次编译结论。
 */
export interface AnalysisOutput {
  /**
   * 本段产出的全部诊断，顺序是实现内部的判定先后（近似源码序，规范未冻结排序，调用方不得按索引取用）。
   * 它与上游的词法、语法诊断是分开的两个数组：engine 串接后再判 success，故本数组为空不代表整段无错。
   * 阶段只出现 semantic、type、security 三种（§13.2 阶段表把 lex 与 parse 归上游、artifact 归加载段）；
   * 严重级别默认 error——两条 warning（SEM_IMPRECISE_LITERAL 与恒假相等提示）刻意绕开内部 diag 出口
   * 直调 makeDiagnostic，是数组里唯一不阻断编译的条目，engine 落产物时把它们单独过滤出去。
   * 未知名诊断每根名至多一条，由判定顺序加已报根集合共同保证（§5.4.1 互斥性），区间归属逐码取自附录 E。
   */
  diagnostics: Diagnostic[];
  /**
   * 静态依赖描述符集合（§8.1），只收录根名已注册为命名空间的成员链，按 [namespace, path] 的序列化串去重。
   * 每项含 namespace、path（源码序的静态键段序列，计算键段被剔除，故它是"能确定的最长前缀"）、
   * dynamic 与 access；access 恒为 read，因为表达式无写入语义。
   * dynamic 取或语义：同一键的任一次读取含计算键就永久标为动态，于是 §8.3 的失效范围必然扩大而非漏报——
   * "无法精确表达的依赖必须扩大失效范围"是 §8.1 的规则。
   * 不穷举数组回调与动态索引背后的具体路径（由 §5.1 控制点 5 的运行期追踪补报），也不判分支可达性：
   * 未命中的短路支照样登记，编译期依赖是失效上界，拿它做越权防护是错的（T2-EXEC-05 判的是运行期读取）。
   * 消费方是产物的 dependencies 与 §8.3 图契约；空数组表示该表达式不读上下文（纯字面量或纯常量函数）。
   */
  dependencies: DependencyDescriptor[];
  /**
   * 本表达式实际引用到的命名空间根名集合（去重；Set 展开序即插入序，规范未冻结排序，不得按下标取用）。
   * 只在根名命中已注册命名空间且参与成员链或读取时登记，因此"根名未注册"的情形不在这里——
   * 那条报 SEM_UNKNOWN_NAMESPACE 且不进集合（§5.4.1 步骤 4）。函数名也不在其中：函数是扁平名（§3.3）。
   * 消费方是 §5.3 的 ExpressionAnalysis 投影与 §13.3 的审计字段；产物的 contextFingerprint 不取本字段，
   * 而取 Provider 的 namespaces 清单全集加逐根 schemaTypeHash（附录 D.6）——用"实际引用到的根"做指纹
   * 会让新增一个未引用的命名空间不影响指纹，跨页面复用结论的防护随即失效。
   * 空数组是合法结果；它还会让 unversioned-scope 那条不纯原因的循环空转，两者同源。
   */
  namespaces: string[];
  /**
   * 表达式实际调用到的函数所需能力标签的并集（去重集合，§6.3.2 的分域命名口径）。
   * 由 Call 分支在命中注册定义后累加 def.requiredCapabilities，所以它反映"源码里真会发生的调用"，
   * 不是 Profile 或命名空间维度的声明；Pipe 的阶段复用同一条路径，故管道阶段的声明也在内。
   * 本层只收集、不判定授权：与 grant 求交集、缺授权即 ACCESS_DENIED 的动作在执行期（§7.5.1 判定链），
   * compile 拿不到 grant（ADR-0002 第 2 条）——因此"编译通过"不等于"运行期一定放行"。
   * 消费方是产物的 requiredCapabilities（§4.5）与 §13.3 可观测性、Worker 侧的入站对账；
   * 空数组表示整段表达式不要求任何能力，不等于要求"全部能力"。
   */
  requiredCapabilities: string[];
  /**
   * 根节点的推导结果，取值恒落在 §9.2 渐进式类型的 TypeRef 词表内（八类 kind：any、unknown、
   * primitive、array、object、union、function、promise）。
   * 第一阶段只做"Schema 已声明类型的最小推导"，完整静态类型检查在第三阶段，故 unknown 与 any 是常态
   * 而非缺陷；下游两处结果约束（condition 的 Boolean 要求与 expectedType 要求）都只在它既非 unknown
   * 又非 any 时才生效——unknown 来源必须放行，不得用 warning 兜底（§13.2 规则 8 的同一取向）。
   * 同一类型在产物里只有一种写法：unionOf 会把单成员 union 退化为该成员、含 any 直接折成 any，
   * 空集退化为 unknown；这是 §18.5 逐字段比对与 §4.4.3 规范化序列化可读的前提。
   * 消费方是产物的 inferredType（§4.5）与 ExpressionAnalysis 投影，编辑器与 §11.1 的绑定校验读它。
   */
  inferredType: TypeRef;
  /**
   * 表达式级纯度结论，是 §4.5.2 结果缓存准入的唯一谓词（只有为真才准入）。
   * 它由 purityReasons 折叠而来：为真当且仅当那个数组为空——这是 §4.5.3 冻结的可判谓词，
   * 本字段不是独立标记位，两者不自洽即 ARTIFACT_INVALID（加载复校见 §4.5.1 末条，F-79）。
   * 与函数级 FunctionDefinition.pure 不同义：表达式里只要有一次不纯调用就整段不纯，且遵循"未知即不纯"——
   * 证明不出纯的构造一律判不纯，宁可少缓存不可错缓存，错缓存会把 A 用户的结果给 B 用户（§7.7）。
   * 进入结果缓存键的是这个布尔而不是原因串；进入编译缓存键的是它所在的产物整体（§4.5.2）。
   */
  pure: boolean;
  /**
   * 不纯原因列表，形状由 §4.5.3 冻结：成员是 PurityReason 的六值封闭集合之一
   * （function 带非空注册名、async、dynamic-path、lambda 带 NodePath、unversioned-scope、profile-async），
   * 载荷形态对应 PurityPayload；实现不得自增第七个码名、不得改前缀、不得把节点 id 写进载荷。
   * 数组自身的序也冻结：按触发构造在 childrenOf 先序中的位次升序，同位次上的 function 变体按注册名
   * 字节序升序，同一（码名, 载荷）只记一次；空数组当且仅当 pure 为真。
   * lambda 那条刻意用 NodePath 而非 NodeId：后者只承诺一次编译内稳定（§4.4.1 不变量 8），
   * 编进落库字段会让同一源码重编译后文本变化，产物可重建与四端逐字段比对同时失效。
   * 消费方是失效归因、审计与 §18.5 的差分报告，不进结果缓存键；Profile 级与命名空间级两条原因不对应
   * 任何节点，位次分别记 -1 与根的先序位次，因此 profile-async 恒排最前。
   */
  purityReasons: PurityReason[];
  /**
   * 附录 D.2 公式算出的静态成本上界，三个成员都是计数而非毫秒（时间维度只有执行期的 timeoutMs，
   * 单位口径见 D.1 末条）。键名与 D.2 逐字同名：steps 是节点数加各回调上界乘以 lambda 体节点数，
   * functionCost 是各函数声明 cost 之和再叠回调上界乘以体内 cost，callbacks 是各回调上界之和。
   * "上界"要读准：回调数取 higherOrder.maxInvocations 与输入 maxCallbackInvocations 的较小值，
   * 静态推导不知道实际数组长度，所以运行期仍按真实回调数复核预算（§5.1 控制点），本字段不做准入判定。
   * 消费方是产物的 estimatedCost（§4.5）、§13.3 的预算消耗观测与 §8.4 的缓存记账；
   * 本对象在产出时即 Object.freeze，三处消费点按引用共享同一枚冻结对象，改写会抛 TypeError（严格模式）。
   */
  estimatedCost: {
    /**
     * 本趟分析的静态步数上界（附录 D.2 第一式）：`countNodes(ast)` 加上每个合法 lambda 位置的
     * 「回调上界 × 体节点数」。单位是求值步计数、不是毫秒；节点数按 §4.4.3 的 childrenOf 唯一口径计，
     * 与 maxAstNodes 那把尺同源。写入点是 analyze 尾部成本段，消费点是 engine 的 compileInternal：
     * 它把本对象**按引用**写进产物的 estimatedCost；该对象在 analyze 尾部已 Object.freeze，
     * 因此共享引用不再构成改写「只读」产物读数的通道（此前两侧都未冻结，改这里会连带改产物）。
     * 不参与 §4.5.2 的编译缓存键与结果缓存键，也不是 D.3/D.6 的指纹输入——结果缓存准入只看 pure。
     * 与运行期不同尺：真实步数由解释器每节点一次 consumeStep 累加、越 maxSteps 报 EXECUTION_LIMIT；
     * 本字段只是估算尺，第一阶段没有任何准入判定读它（§4.5 声明了字段却未指定 Core 内消费点）。
     */
    steps: number;
    /**
     * 静态函数成本上界：`Σ def.cost + Σ(回调上界 × 体内函数 cost)`，单位是 §6.2 的抽象 cost 单位
     * （与 limits.maxFunctionCost 同尺，D.1 各 Profile 列取值 256/512/1024）。def.cost 只在 Call
     * 命中注册定义时入账，未注册名不进本项（那条走 SEM_UNKNOWN_IDENTIFIER / UNKNOWN_FUNCTION）。
     * 形状与产物侧只差在可写性：本接口按 §5.3 原形不加 readonly，且与产物共享同一引用。
     * 现状两条如实登记：嵌套高阶只展开一层（内层回调次数不被外层次数放大），嵌套场景下本值是下界；
     * cost 允许取 0（装配期判有限非负，负数报 cost-invalid），因此全 0 既可能是「无函数调用」也可能是
     * 「调了一串 0 成本函数」，二者在本字段上不可区分。不参与指纹与缓存键。
     */
    functionCost: number;
    /**
     * 静态回调上界之和，单位「次」：逐高阶调用位置取 `min(FunctionDefinition.higherOrder.maxInvocations,
     * AnalysisInput.maxCallbackInvocations)`。后者由调用方从 limitsFor(profile) 取 D.1 生效基线传入，
     * 传 0 只会把三项一起估小、让产物看起来更便宜，不新增任何诊断——本字段是估算尺而非准入闸。
     * 刻意不含附录 D.2 第二式的第三项「输入集合长度」：编译期推不出数组实长，该维度连同累计额度都在
     * 执行期由 consumeCallback 判 limits.maxCallbackInvocations（越界 EXECUTION_LIMIT /
     * LAMBDA_INVOCATION_LIMIT，绝不静默截断）。不进缓存键与指纹；loadArtifact 复算时整对象被替换。
     */
    callbacks: number
  };
  /**
   * Call 节点 id 到已解析函数定义的映射：解释器消费它把 Call 节点直接对到 FunctionDefinition，
   * ArrowFunction 节点则走 lambdaSpecs（见下）；写入点是 Call 分支命中 Registry 快照那一句。
   * 存定义而不是存名字是刻意的——把"装配期快照"钉死到执行期，Registry 后续变更不会改变已编译
   * 表达式的行为，也免掉执行期的二次查表（§6.4 快照模型、§6.5 协议）。
   * 键是只承诺本次编译内稳定的节点 id（§4.4.1 不变量 8），因此本表不得跨产物复用、也不进序列化产物；
   * engine 在产物上记的是 analysis 本体，reanalyze 会以同一棵树重跑并重建本表。
   * 消费面另有本函数尾部的成本估算：按 id 反查节点以取实参与体内 cost。解释器未命中即 UNKNOWN_FUNCTION
   * （§5.1 项 1 的身份复校），故"表里没有"在执行期是拒绝信号而非降级许可。
   */
  resolvedCalls: Map<string, FunctionDefinition>;
  /**
   * ArrowFunction 节点 id 到其所属高阶声明 LambdaSpec 的映射，解释器据它做回调投递（§6.5 规则 0 的
   * LambdaHandle 通道：arity、paramIndexes 对齐、argumentTypes 与 maxInvocations 都从这里读）。
   * 只在箭头位于"声明了 higherOrder 且 paramIndexes 命中该实参位"的位置时写入；非法位置的箭头
   * 报 LAMBDA_NOT_ALLOWED 且不进本表（§6.5 规则 1），所以解释器拿到缺项即视为协议外调用，不得猜。
   * 键同样是节点 id，随产物一起失效、不进序列化；载体是 Map 且未冻结，约定上不应对本表做写操作。
   */
  lambdaSpecs: Map<string, LambdaSpec>;
}

const UNKNOWN: TypeRef = { kind: 'unknown' };
const ANY: TypeRef = { kind: 'any' };
const BOOLEAN: TypeRef = { kind: 'primitive', name: 'boolean' };
const NUMBER: TypeRef = { kind: 'primitive', name: 'number' };
const STRING: TypeRef = { kind: 'primitive', name: 'string' };

/**
 * 构造 §9.2 的 primitive 类型引用，是本文件内「静态可定的原始类型」的唯一入口。
 * 与文件顶部三个常量（BOOLEAN / NUMBER / STRING）并存是刻意的：高频结果复用同一对象以免在
 * inferredType 里出现等价但不同引用的值（§4.5.1 的加载复校与 §18.5 的逐字段比对按序列化判等，
 * 常量还能少一次分配），null / undefined 等偶发取值走本函数，不给六值枚举各留一份常量。
 * 不做的事：不校验入参是否落在五个原始名之内——形参已用字面量联合锁死，越界写不出来。
 *
 * @param name 原始类型名，取值域是 §9.1 值模型的标量腿（string / number / boolean / null / undefined）
 * @returns { kind: 'primitive', name } 形态的 TypeRef，可直接进 isAssignable 与产物的 inferredType
 */
function prim(name: 'string' | 'number' | 'boolean' | 'null' | 'undefined'): TypeRef {
  return { kind: 'primitive', name };
}

/**
 * 把若干推导结果折叠成一个 union（§9.2），是 A.4「逻辑运算的静态类型是两侧之并」与
 * Conditional 分支归并的公共实现，也用于数组元素类型。
 * 折叠规则按序，四条都对四端一致性有影响：
 *  ① 展平一层成员（输入要么是本函数的产物要么是字面类型，一层即够）；
 *  ② 以序列化串作身份去重——同一 TypeRef 的键序由构造点固定，故 JSON 串可当判等键；
 *  ③ 空集退化为 unknown 而非 never（§9.2 词表里没有 never，空数组宁可说「不知道」）；
 *  ④ 单成员直接返回该成员、含 any 即整体 any——避免 1 元 union 让同一类型在产物里出现两种写法，
 *     那会破坏 §18.5 的逐字段比对与 §4.4.3 的规范化序列化。
 *
 * @param members 各分支/操作数的推导结果，顺序即参与 union 的次序（去重后保留首次出现的序），允许为空数组
 * @returns unknown / any / 那唯一成员 / { kind: 'union', members } 四者之一；
 *          调用方据 kind 与 definitelyKnown 判断能否走静态通道
 */
function unionOf(members: TypeRef[]): TypeRef {
  const flat: TypeRef[] = [];
  for (const m of members) {
    if (m.kind === 'union') flat.push(...m.members);
    else flat.push(m);
  }
  const seen = new Set<string>();
  const uniq: TypeRef[] = [];
  for (const m of flat) {
    const k = JSON.stringify(m);
    if (!seen.has(k)) { seen.add(k); uniq.push(m); }
  }
  if (uniq.length === 0) return UNKNOWN;
  if (uniq.length === 1) return uniq[0];
  if (uniq.some(m => m.kind === 'any')) return ANY;
  return { kind: 'union', members: uniq };
}

/**
 * 保守可赋值性判定（§9.2，第一阶段最小口径）：any 收一切；unknown 只收 any/unknown，
 * 反向（actual 为 unknown）除 any 外一律拒绝——Schema 缺失不放宽为 any（ADR-0001 §2 关于 AC-06）。
 * 三个消费点：analyze 尾部的 condition 结果约束与 expectedType 约束（§11.1 / §11.4）、
 * walkCall 里 lambda 体对 LambdaSpec.returns 的兼容性检查（§6.5 规则 2）；失败一律落 TYPE_MISMATCH。
 * 结构规则：union 期望侧取「任一成员能收」（some）、实际侧取「每支都能赋」（every）；
 * function 要求 arity 相等 + 参数逆变 + 返回同变；array / promise 逐元素同变；
 * object 只核对期望侧声明的键——实际多出的键不算错（宽度子类型），期望侧 optional 缺失也不算错。
 * 刻意不做的事：不做字面量类型与窄化（待附录 B 提案）、不给递归深度上限
 * （输入来自装配期 Schema 与 Parser 产物，深度已由 §4.2.6 的 maxDepth 间接兜住）、
 * 不做协变数组的健全性检查（Core 的值全为只读冻结，§9.1）。
 *
 * @param actual 推导出的实际类型；传 unknown 时只有 expected 为 any/unknown 才通过
 * @param expected 期望类型：condition Profile 下是本文件常量 BOOLEAN，
 *        其余来自 §11.1/§11.4 绑定的 expectedType 或 LambdaSpec.returns（§6.5）
 * @returns true = 保守判为可赋值（不保证运行期成立，故调用方只在静态可定时据此报 error）；
 *          false = 触发 TYPE_MISMATCH（附录 E 该码归属 badOperand）
 */
export function isAssignable(actual: TypeRef, expected: TypeRef): boolean {
  if (expected.kind === 'any' || actual.kind === 'any') return true;
  if (expected.kind === 'unknown') return actual.kind === 'unknown';
  if (actual.kind === 'unknown') return false;
  if (expected.kind === 'union') return expected.members.some(m => isAssignable(actual, m));
  if (actual.kind === 'union') return actual.members.every(m => isAssignable(m, expected));
  if (actual.kind !== expected.kind) return false;
  switch (actual.kind) {
    case 'primitive': return actual.name === (expected as typeof actual).name;
    case 'array': return isAssignable(actual.element, (expected as typeof actual).element);
    case 'object': {
      const exp = expected as typeof actual;
      for (const [k, v] of Object.entries(exp.properties)) {
        const a = actual.properties[k];
        if (!a) { if (!v.optional) return false; continue; }
        if (!isAssignable(a.type, v.type)) return false;
      }
      return true;
    }
    case 'promise': return isAssignable(actual.value, (expected as typeof actual).value);
    case 'function': {
      const exp = expected as typeof actual;
      return actual.params.length === exp.params.length
        && actual.params.every((p, i) => isAssignable(exp.params[i], p))
        && isAssignable(actual.returns, exp.returns);
    }
    default: return false;
  }
}

/**
 * 静态浅判定：一个「静态可定的类型成员」能否落进形参声明类型——逐字镜像运行期
 * argumentTypeOk（interpreter.ts）的浅口径：primitive 逐名对、array/object 只判容器种类、
 * union 期望侧存在量词、function/promise 恒假（§9.1 规则 6 排除在值域外）。
 * 刻意不用 isAssignable 的深口径（object 宽度子类型 / array 递元素）：运行期对实参只做浅判，
 * 静态若按深口径告警会产生「编译期说不行、运行期却放行」的假阳性（如 object{foo:1} 对
 * object{valid:boolean} 形参，运行期浅判接受）——warning 的语义是「运行期必然拒绝」的提前预告，
 * 必须与运行期判据同形。深结构约束另有通道：expectedType / condition / lambda 体（isAssignable）。
 *
 * @param m 实际类型的单个成员（调用方已展开 union 并排除 unknown/any）
 * @param pt 形参声明类型（FunctionParameter.type，§6.2）
 * @returns true = 运行期 argumentTypeOk 对该成员必然放行；false = 必然拒绝
 */
function staticShallowOk(m: TypeRef, pt: TypeRef): boolean {
  if (pt.kind === 'any' || pt.kind === 'unknown') return true;
  if (pt.kind === 'union') return pt.members.some(x => staticShallowOk(m, x));
  if (m.kind === 'union') return m.members.every(x => staticShallowOk(x, pt));
  if (m.kind !== pt.kind) return false;
  switch (m.kind) {
    case 'primitive': return m.name === (pt as typeof m).name;
    case 'array': return true;
    case 'object': return true;
    default: return false;
  }
}

/**
 * 实参静态核对的告警准入谓词（第三阶段 §9.2，warning 级 TYPE_MISMATCH 的唯一判据）：
 * 当且仅当实际类型的「每一个可能取值」都会被运行期拒绝时才返回 true。两道闸逐字镜像
 * interpreter.ts evalCall 的实参校验：
 *  ① 空值闸——required 且非 nullable 的形参拒 null/undefined（any/unknown 形参豁免，
 *     A.7 的 toString(null) 是定义内语义）；
 *  ② 浅类型闸——staticShallowOk（与 argumentTypeOk 同形）。
 * union 实际类型用 every：只要还有一支可能被运行期接受，就不告警（保守，宁可漏报不可误报——
 * 误报会让编辑器把合法表达式画红，违反 §9.2 规则 3 可恢复诊断的定位）。
 * 调用前提：definitelyKnown(actual) 已判过——unknown/any 成员不会到达本函数
 * （warnArgType 的唯一入口先过 definitelyKnown 闸，unknown/any 必须静默放行，
 * §13.2 规则 8 不得 warning 兜底），故本函数不再设第二道成员闸（等价冗余会被变异矩阵判存活）。
 *
 * @param actual 实参的静态推导类型（已经 definitelyKnown 准入）
 * @param param 形参声明（type/required/nullable 三项都参与判定）
 * @returns true = 运行期必然 INVALID_ARGUMENT，可产 warning；false = 放行不告警
 */
function argAlwaysRejected(actual: TypeRef, param: FunctionParameter): boolean {
  const pt = param.type;
  if (pt.kind === 'any' || pt.kind === 'unknown') return false;
  const members = actual.kind === 'union' ? actual.members : [actual];
  if (members.length === 0) return false;
  return members.every(m => {
    const nullish = m.kind === 'primitive' && (m.name === 'null' || m.name === 'undefined');
    if (nullish && param.required && param.nullable !== true) return true;
    return !staticShallowOk(m, pt);
  });
}

/**
 * 取类型引用的标签串。如实记录现状：两个分支返回同一个值（都取 TypeRef.kind），
 * 因此它与下方 staticTag 完全等价，且本文件内没有任何调用点——
 * 规范里真正被使用的是 staticTag（§13.2 规则 8 的 leftType / rightType）。
 * 本批只补注释、不动代码，故该入口原样保留；若要清理应连同「primitive 是否细化到 name」
 * 一起定，那属于载荷词表变更（§13.2 规则 8 的键集合是冻结槽位）。
 *
 * @param t 任一 TypeRef；传 primitive 时也只返回 kind，不返回其 name
 * @returns 恒等于 t.kind 的字符串（如 primitive / array / union），两分支无差异
 */
function typeTag(t: TypeRef): string {
  return t.kind === 'primitive' ? t.kind : t.kind;
}

/**
 * 静态可定的类型标签（UnspecifiedSemanticsDetails 的 static 腿用 TypeRef.kind）：
 * 产出 UNSPECIFIED_SEMANTICS 时填 leftType / rightType（§13.2 规则 8）。
 * 刻意返回 kind 而非 primitive 的 name：规范把 basis='static' 的词表钉在 §9.2 的 kind 上，
 * 与 basis='dynamic' 的 §9.1 运行时标签分属两套词汇（规则 8 把该字段写成 string 而非枚举，
 * 正是为了不强行统一两者）。代价是 string 与 number 在本载荷里同为 primitive，
 * 定位粒度靠 route + construct + span 三元组补齐。
 *
 * @param t 参与判定的操作数类型；调用点（unspecified）保证它已被 definitelyKnown 判过，
 *        故不会出现 unknown / any 两个标签
 * @returns TypeRef.kind 的字面量串；无右操作数时由调用方改写为 'none'，本函数不产该值
 */
function staticTag(t: TypeRef): string {
  return t.kind;
}

/**
 * 语义 / 类型 / 安全三段合并的唯一入口（§4.1 流水线在 Parser 之后的那一段），
 * 由 engine 的 compile 内部路径、validate 与失效重分析（reanalyze）共同调用，也从包出口对外暴露。
 * 依据：§5.4.1（未知名判定优先级）、§6.5（lambda 协议）、§4.5.3（纯度推导）、§8.1（静态依赖）、
 * §9.2（最小类型推导）、附录 A（静态可定组合）、附录 E（诊断码与 span 归属）、附录 D.2（成本公式）。
 * 一趟先序（walk）同时产出六件事：诊断、依赖与命名空间、能力集合、推导类型、纯度原因、
 * 以及 resolvedCalls / lambdaSpecs 两张解释器直接消费的表（免执行期二次查表，也防装配后 Registry 漂移）。
 * 收尾三步是规范强制的，顺序不可调换：
 *  ① Profile / expectedType 的结果约束（condition 必须 Boolean、无 truthy 兜底，A.4；§11.1/§11.4）；
 *  ② Profile 级与命名空间级纯度（async-read 整档不纯，pos 记 -1 排到最前；未声明 Schema 版本的
 *     命名空间记 unversioned-scope，§5.4 规则 6）；
 *  ③ 按 §4.5.3 冻结的形状整理 purityReasons（先序位次升序、同位次按码名串升序、按整串去重），
 *     以及 D.2 的成本估算（回调数取 LambdaSpec.maxInvocations 与 limits.maxCallbackInvocations 的最小值）。
 * 后置条件：pure 当且仅当 purityReasons 为空（§4.5.3，产物侧 §4.5.1 还会复校）；
 * 未知名诊断每根名至多一条（reportedUnknownRoots + §5.4.1 的判定顺序共同保证）；
 * 全程不抛异常，失败以 Diagnostic 形式入数组，error 级由调用方折成 CompileResult 的拒绝分支（§13.2 规则 5）。
 * 刻意不做的事：不改写 AST（常量折叠与优化器未排期，ADR-0001 §3）、不做 AC-06 守卫语法与
 * 流敏感收窄（typeof/cast* 需附录 A 增行，维持 ADR-0001 降级口径）、
 * 不做需要 grant 的 Capability 判定（§7.5 的执行期交集，compile 拿不到 grant，ADR-0002 第 2 条）、
 * 不产出依赖环（DEPENDENCY_CYCLE 由平台侧 §8.3 构造，Core 永不返回）。
 *
 * @param input 见 AnalysisInput：ast 必须是 parse 无 error 的产物；source 供键段 span 回扫原文，
 *        传错源码会让 objectKeySpan / keySegmentSpan 定位到无关字符；profile 是安全边界的一部分（§3.4），
 *        同时决定异步与 lambda 的准入；registry 是装配期冻结的快照（§6.4）；
 *        scope 提供 namespaces / schema / version，缺省通道见 ADR-0002 第 1 条；
 *        expectedType 来自 §11.1 / §11.4 的绑定约束，可空；
 *        maxCallbackInvocations 取附录 D.1 的生效基线，越界（如给 0）只会把成本估小，不影响准入
 * @returns AnalysisOutput：diagnostics 的顺序是本实现的判定先后（近似源码序，规范未冻结排序，
 *          调用方不得按索引取用）；dependencies 已按 (namespace, path) 去重；
 *          namespaces / requiredCapabilities 是去重后的集合；inferredType 恒在 §9.2 词表内；
 *          purityReasons 形状如上；estimatedCost 是 D.2 的静态上界（运行期仍要按实际回调数复核预算）
 */
export function analyze(input: AnalysisInput): AnalysisOutput {
  const { ast, source, profile, registry, scope, expectedType } = input;
  const diagnostics: Diagnostic[] = [];
  const resolvedCalls = new Map<string, FunctionDefinition>();
  const lambdaSpecs = new Map<string, LambdaSpec>();
  const deps = new Map<string, DependencyDescriptor>();
  const namespacesUsed = new Set<string>();
  const capabilities = new Set<string>();
  const reportedUnknownRoots = new Set<string>();
  /**
   * 本次分析由 DSL 箭头字面量构造出的函数类型（1.2.0）。§9.1 规则 6 的编译期拦截仍要拦住
   * "Schema 里声明的 function 腿流进推断结果"，但函数值本身已是合法值（`const f = x => x` 的推断结果
   * 就是 function 腿），两者靠这张表区分：表内的 function 腿是语言自己产出的，表外的一律来自宿主 Schema。
   * 只收对象引用，不进产物、不参与指纹。
   */
  const dslFunctionTypes = new Set<TypeRef>();
  const purityHits: {
    /**
     * 触发构造在整棵 AST 的 childrenOf 先序中的下标（由函数开头的 nodePos 表给出），单位是「位次」
     * 而不是 NodeId：§4.4.1 不变量 8 只承诺节点 id 在一次编译内稳定，用它排序会让同一源码重编译后
     * purityReasons 的文本变化，§18.5 的逐字段比对随即失效（与 §4.5.3 强制 lambda 载荷用 NodePath 同理）。
     * 取值域三个来源：普通命中取节点位次（≥ 0）；profile-async 记 -1 以恒排最前（它不对应任何节点）；
     * unversioned-scope 记根节点的位次。兜底 `?? 0` 的副作用要如实登记——位次表未命中时该命中会被
     * 挪到根的位置，与真实根命中同位次，此时先后完全由 reason 的字节序决定。
     * 唯一另一处读取是 walkCall 的纯度传递：它拿本下标在 lambda 子树里反查命中，故下标空间必须全树统一。
     */
    pos: number;
    /**
     * 已拼好载荷的不纯码名串，取值封闭于 §4.5 的 PurityReason 六条腿（`function:<注册名>`、
     * `lambda:<NodePath>`、`async`、`dynamic-path`、`unversioned-scope`、`profile-async`），
     * 越界的第七个码名在类型层写不出来，落库后的三条复校见 §4.5.1 末段（F-79）。
     * 本字段是**内部中间态**：允许重复、允许乱序，尾部按 (pos 升序, 码名串字节序) 排序再按整串去重，
     * 才得到产物侧冻结形状的 purityReasons，因此这个数组本身不得外泄、不进产物也不参与任何指纹。
     * 之所以写成匿名内联而不抽个命名类型：§4.5.3 冻结的是产物侧载体，没规定 analyze 内部的暂存形状，
     * 抽名等于给 Core 出口添一个规范里不存在的名字。
     */
    reason: PurityReason
  }[] = [];
  const nodePos = new Map<string, number>();
  preorder(ast).forEach((n, i) => nodePos.set(n.id, i));

  const registered = new Set(scope.namespaces());
  const fnByName = new Map(registry.definitions.map(d => [d.name, d]));

  /**
   * 本文件唯一的诊断出口：把码、阶段、消息与 span 交给 makeDiagnostic 并追加进 diagnostics。
   * 依据 §13.2 规则 5：编译期只产出 Diagnostic，运行期失败另走 ExpressionError，两条通道互斥；
   * 规则 9 与附录 E 第 5 列逐码冻结 span 归属，所以这里不补零宽区间、也不统一兜整表达式——
   * makeDiagnostic 会在归属含 none 的码上丢弃传入的 span（该带不带、不该带却补，都算缺陷）。
   * 刻意不收 severity：走本出口的判定全属「必须阻断」，默认 error；
   * 两条 warning（SEM_IMPRECISE_LITERAL、恒假相等提示）刻意绕开本函数直调 makeDiagnostic。
   *
   * @param code 附录 E 的 ExpressionErrorCode 之一（经 Parameters 取 makeDiagnostic 首参，不另列枚举）；
   *        新增码必须先入附录 E，禁止实现自造（§13.2 规则 7）
   * @param phase 判定域：semantic（名字与绑定）、type（算子与类型）、security（危险键与 Profile）；
   *        lex / parse 属上游两段、artifact 属产物加载段（§4.5.1），都不由本文件产出
   * @param message 面向开发者的脱敏短句，不得含上下文值原文（§13.2 规则 3）
   * @param span 触发构造或键段的区间，取值须落在该码在附录 E 第 5 列的许可归属内
   * @param params 结构化细节与 i18n 占位（如 hint、name、namespace、route），只允许标量（AC-09）
   */
  function diag(code: Parameters<typeof makeDiagnostic>[0], phase: 'lex' | 'parse' | 'semantic' | 'type' | 'security', message: string, span?: ExpressionNode['span'], params?: Record<string, string | number | boolean>): void {
    diagnostics.push(makeDiagnostic(code, phase, message, { span, params }));
  }

  /**
   * 实参静态核对的 warning 出口（第三阶段 §9.2；与恒假相等提示同形：绕开 diag 直调
   * makeDiagnostic 以携带 severity='warning' 与 expected/actual 两枚 TypeRef）。
   * 三个调用点：walkCall 普通实参位、Pipe 注入首参位（A.6 管道等价 f(v,a,b) 的第 0 位）。
   * 准入双闸：definitelyKnown（unknown/any 静默放行，§13.2 规则 8 不得 warning 兜底）
   * + argAlwaysRejected（镜像运行期两道闸，保证告警即「运行期必然 INVALID_ARGUMENT」）。
   * span 取违反侧实参自身区间——附录 E TYPE_MISMATCH 归属 badOperand，实参就是那个操作数；
   * 不阻断编译（§9.2 规则 3 可恢复诊断），运行期 INVALID_ARGUMENT(function) 通道原样保留
   * （金样 ERR-arg-type 冻结了 trim(1) 走运行期通道，附录 E 该码阶段列只有 function）。
   *
   * @param span 违反侧实参（或管道输入表达式）的区间
   * @param actual 实参静态类型；@param def 命中的函数定义；@param param 对应形参声明
   * @param index 形参位下标（管道注入位恒 0；源码实参 i 在管道阶段对应 i+1）
   */
  function warnArgType(span: ExpressionNode['span'], actual: TypeRef, def: FunctionDefinition, param: FunctionParameter, index: number): void {
    if (!definitelyKnown(actual) || !argAlwaysRejected(actual, param)) return;
    diagnostics.push(makeDiagnostic('TYPE_MISMATCH', 'type', 'argument type is statically incompatible with the parameter declaration; evaluation will fail with INVALID_ARGUMENT', {
      severity: 'warning', span, expected: param.type, actual,
      params: { name: def.name, param: param.name, index },
    }));
  }

  /**
   * 产出 UNSPECIFIED_SEMANTICS 的编译期通道：静态可定但附录 A 未定义的组合必须拒绝，
   * 不得由实现补语义（§1.3 留白规则、§13.2 规则 8 / F-66）。
   * 载荷严格落在 UnspecifiedSemanticsDetails 的五个键上，basis 恒为 'static'——
   * 同一次失败不会叠出运行期那条记录：artifact 为 null 即无可执行产物，互斥性是构造后果。
   * 本文件的三个调用点：Member 对原始类型取属性（route='access'，A.5）、
   * Call 的 callee 既非标识符也非成员链也非箭头（route='call'，§6.2/§6.5 协议未定义）、
   * 关系比较的非 number 操作数（route='arithmetic'，A.3）。
   * 如实记录：route 形参的联合含 sugar 与 construct，但当前没有触发点（附录 A.6 的糖在 Parser 已归一）。
   *
   * @param route 命中的未定义语义门类，与附录 A 各节逐一对应，不得自创分类（规则 8 冻结键集合）
   * @param node 触发判定的构造节点：kind 进 construct、span 进诊断（附录 E 该码归属 node）；
   *        'sugar' 门类按规范应填归一后的 kind，本文件的调用点都不是糖
   * @param left 左操作数（成员访问时是对象侧）的推导类型，取 kind 作标签；调用方须先过 definitelyKnown
   * @param right 右操作数类型；一元或无右操作数的构造传 null，载荷里落成字面量 'none'——该键不得省略，
   *        否则四端读不出「一元还是二元」
   * @param phase 门类到阶段的映射，按规则 8 写死：附录 A 门类走 'type'，构造形态/调用协议走 'semantic'
   */
  function unspecified(route: 'truth' | 'equality' | 'arithmetic' | 'logic' | 'access' | 'stringify' | 'sugar' | 'construct' | 'call', node: ExpressionNode, left: TypeRef, right: TypeRef | null, phase: 'semantic' | 'type'): void {
    diag('UNSPECIFIED_SEMANTICS', phase, 'undefined semantics combination (rejected, not host-defined)', node.span, {
      route,
      leftType: staticTag(left),
      rightType: right === null ? 'none' : staticTag(right),
      construct: node.kind,
      basis: 'static',
    });
  }

  /**
   * 收集一条静态依赖（§8.1 的 DependencyDescriptor）：只在成员链根名已注册为命名空间时调用。
   * 以 [namespace, path] 的序列化串作身份去重，同一重复路径只留一条；
   * dynamic 取「或」语义——任一次读取含计算键就把该路径永久标成动态，
   * 于是 §8.3 的失效判定必然扩大范围而非漏报（§8.1 规则：无法精确表达的依赖必须扩大失效范围）。
   * access 恒为 read：表达式无写入语义（§8.1 首条）。
   * 刻意不做的事：不穷举数组回调与动态索引背后的具体路径（由 §5.1 控制点 5 的运行时追踪补报）；
   * 不区分条件分支的可达性——未命中支照样登记，编译期依赖是「失效上界」，
   * A.4 的短路只求值语义生效，靠它做越权防护是错的（T2-EXEC-05 判的是运行期读取）。
   *
   * @param namespace 根名，必须来自 scope.namespaces()（§3.3）
   * @param path 静态键段序列（源码序）；计算键段被剔除，因此这是「能确定的最长前缀」
   * @param dynamic 该链是否含计算键，取自 Member 折叠时对每层 computed 的或运算；
   *        与同键旧记录合并，不因后到的静态读取而回落为 false
   */
  function addDep(namespace: string, path: (string | number)[], dynamic: boolean): void {
    const k = JSON.stringify([namespace, path]);
    const prev = deps.get(k);
    deps.set(k, { namespace, path, dynamic: dynamic || prev?.dynamic === true, access: 'read' });
  }

  /**
   * 记一次「不纯」命中（§4.5.3 的自底向上归约，F-44/F-79）：把码名与触发节点的先序位次成对压入 purityHits。
   * 存位次而不是 NodeId 是刻意的——NodeId 只承诺一次编译内稳定（§4.4.1 不变量 8），
   * 用它排序会让同一表达式重编译后 purityReasons 的文本变化，§18.5 的四端逐字段比对随即失效
   * （同节要求 lambda 载荷用 NodePath 而非 NodeId，是同一个理由）。
   * 载荷拼装也在这里完成：function 带注册名、lambda 带 NodePath，其余四码是整串码名；
   * 取值集合封闭于 §4.5 的 PurityReason，实现不得自增第七个码名。
   * 排序与去重在 analyze 尾部一次性做（§4.5.3 冻结的数组形状），本函数只追加。
   *
   * @param node 触发不纯的构造节点：Call（非纯函数/async 函数）、Member 或 Object（计算键）、
   *        Await（异步）、ArrowFunction（纯度传递回来的 lambda 码）
   * @param reason 落在 PurityReason 联合内的码名串；越界值在类型层就写不出来，
   *        落库后的复校见 §4.5.1 末条（不在此处判）
   */
  function hitPurity(node: ExpressionNode, reason: PurityReason): void {
    purityHits.push({ pos: nodePos.get(node.id) ?? 0, reason });
  }

  /**
   * 取成员链上第 depth 个静态键所在的 Member 节点（用于 SEM_UNKNOWN_VARIABLE 的 property 归属）。
   * 链的收集是自外向内 unshift，结果即源码序：chain[0] 紧邻根名，
   * 与调用方 keys.indexOf(missingKey) 的下标天然同轴，无需再做一次映射。
   * 刻意只接受非 computed 的段：计算键没有静态键名，「键不在 properties 里」这条判定对它不成立，
   * 返回 null 让调用方放弃诊断（附录 E 该码的 property 归属也就无处可取）。
   *
   * @param node 最外层 Member 节点（静态链的折叠点，不是中间层）
   * @param depth 源码序下标，取自 keys.indexOf(missingKey)；越界或该段是计算键时得到 null
   * @returns 该段的 MemberNode，取不到即 null；调用方判空后才决定是否产出诊断
   */
  function memberAtDepth(node: ExpressionNode, depth: number): MemberNode | null {
    const chain: MemberNode[] = [];
    let cur: ExpressionNode = node;
    while (cur.kind === 'Member') {
      chain.unshift(cur);
      cur = cur.object;
    }
    const m = chain[depth];
    return m && !m.computed ? m : null;
  }

  /**
   * 键段区间（span 归属 property，F-78）：静态键在 Member 链尾部，按源码回扫。
   * 做法是从 Member 的末端偏移倒推键长，并用 span.start.offset 夹住，避免键紧贴根名时越界到链外；
   * 得到的区间只覆盖键名自身，不含点号——与 SEM_UNKNOWN_VARIABLE / UNSAFE_PROPERTY 的判定单位一致。
   * 如实记录的近似：列按「末端列 − 键长」回退、行沿用末端行，键段跨行时（§4.2.5 换行等价于空格）
   * 会偏；文档未冻结键段的列算式，Phase 1 取此实现。
   *
   * @param m 持有 StaticKey 的成员节点；调用方已排除 computed（否则 property 是节点而非键记录）
   * @returns 键段自身的 SourceSpan：offset 精确，line / column 在键不跨行时精确
   */
  function keySegmentSpan(m: MemberNode): ExpressionNode['span'] {
    const key = (m.property as {
      /**
       * 判别式腿：MemberNode.property 是「节点 | StaticKey 记录」的两态字段（§4.4 里唯一的 nodeOrKey
       * 载体），computed 为假时才是本记录。调用方已排除 computed，所以这次断言只是把 union 收窄，
       * 不引入任何运行期判定——把 StaticKey 当节点传进来属绕过 parseNode 的直接构造，
       * 归 §4.4.2 的 ARTIFACT_INVALID 域，不由本函数兜。
       * 形状与 §4.4 命名的 StaticKeyRecord 逐字同构但刻意就地重复：改 import 超出本轮「只加注释」的授权，
       * 且一次性收窄抽名只会给文件添一个外供符号。
       */
      kind: 'StaticKey';
      /**
       * 键名原文，即 `.` 或 `?.` 后面那段标识符，词法层已解码转义并取 NFKC 值（§4.2.2、§4.2.4）。
       * 本函数只用它两件事：按长度回算键段起点（末端偏移减键长），以及交给 checkDangerous 做
       * §7.2.3 的危险键判定。它是「区间长度」与「判定输入」的共同基准，所以此处绝不能再归一：
       * 归一后的串可能与原文不等长，回扫出的区间会整体偏移，把波浪线落到无关字符上。
       * 参与的是诊断定位，不参与类型推导、依赖 path 与任何指纹。
       */
      value: string
    }).value;
    const end = m.span.end;
    const startOffset = Math.max(m.span.start.offset, end.offset - key.length);
    return {
      start: { offset: startOffset, line: end.line, column: Math.max(1, end.column - key.length) },
      end,
    };
  }

  /**
   * 对象字面量键的源码区间：附录 E 把 UNSAFE_PROPERTY 的归属钉在 property，
   * 而 ObjectPropertyNode 只带整条属性的 span，键段必须自己回扫原文得到（§4.4 未给 StaticKey 记区间）。
   * 三条腿：computed 且键是 StaticKey 记录 → 退回整条属性区间；computed 且键是节点 → 取该节点区间
   * （计算键表达式就是判定单位，A.5 与 §7.2.3 同口径）；静态键 → 从属性起点扫原始文本，
   * 引号串按同类引号闭合、遇反斜杠跳一格（§4.2.4 的转义集），否则按标识符字符贪婪匹配（§4.2.2 的 ASCII 子集）。
   * 如实记录的近似：标识符腿只认 [A-Za-z0-9_$]，非 ASCII 键名（AC-02 的 Unicode 位表未交付，ADR-0001 §3）
   * 会得到偏短的区间；并且假定键段不跨行，列按偏移差推算、行沿用起点。
   *
   * @param prop ObjectNode.properties 的一项；computed 决定走哪条腿，span.start 是扫描起点
   * @returns 覆盖键名原始文本（字符串键含两侧引号）的区间，end 为排他位置（§4.2 的 SourceSpan 约定）
   */
  function objectKeySpan(prop: ObjectNode['properties'][number]): ExpressionNode['span'] {
    // 从属性起点按源码扫描键的原始文本长度（标识符/字符串/数字/计算键）
    const start = prop.span.start;
    let i = start.offset;
    if (prop.computed) {
      return prop.key.kind === 'StaticKey' ? prop.span : (prop.key as ExpressionNode).span;
    }
    const ch = source[i];
    if (ch === '\'' || ch === '"') {
      i++;
      while (i < source.length && source[i] !== ch) { if (source[i] === '\\') i++; i++; }
      i++;
    } else {
      while (i < source.length && /[A-Za-z0-9_$]/.test(source[i])) i++;
    }
    return { start, end: { offset: i, line: start.line, column: start.column + (i - start.offset) } };
  }

  /**
   * Schema 封闭检查（§5.4.1 步骤 3）：沿路径每层都在 properties 中封闭声明。
   * 封闭性是「全链合取」：中途只要落出 object（碰到 any / unknown / union 或原始类型）就整体不封闭，
   * 此时既不报 SEM_UNKNOWN_VARIABLE 也不给类型，交由运行期 ProviderRead.missing 折叠为 undefined
   * ——这是 §9 渐进式类型的既有口径，不是漏检。
   * 已声明但带 optional 的键不算缺失（运行时确实可能没有值），因此 missingKey 只报「完全不在 properties 里」。
   * 返回值直接决定 Member 分支的三分叉：missingKey 非空 → 诊断；closed 且有 type → 作为推导结果；其余 → unknown。
   *
   * @param namespace 根名，调用方已保证它出现在 scope.namespaces() 内
   * @param keys 静态键段序列（源码序，计算键已被剔除）；空数组表示只想拿根类型本身
   * @returns 三元组而非布尔：closed = 全链是否封闭；type = 末端类型（未封闭时是中断处的类型，
   *          缺失时是 undefined）；missingKey = 首个未声明键名，无缺失则 null。
   *          拆开三者是为了能 property 归属定位到那一段，而不是把整条链报出去
   */
  function schemaTypeAt(namespace: string, keys: readonly string[]): {
    /**
     * §5.4.1 步骤 3 的「Schema 是否封闭」结论，全链合取：从根 Schema 起每一层都落在 object 腿且下一个键
     * 已声明才为真；中途落出 object（碰到 any / unknown / union / 原始类型）即整体 false。
     * 唯一消费点是 Member 分支的三分叉：closed 且有 type 才把推导结果交回，否则退回 UNKNOWN——
     * 不封闭时既不报缺失键也不给类型，交由运行期 ProviderRead.missing 按附录 A.5 折叠为 undefined，
     * 这是 §9 渐进式类型的既有口径而非漏检。与另两项的跨字段约束：本位为 false 时 missingKey 恒为 null
     * （断链先于缺失被观察到，见两个 return 分支）。
     */
    closed: boolean;
    /**
     * 链末端的声明类型，三态取值且可用性受 closed 支配：走完全链且 closed 为真 → 真正的推导结果；
     * 中途断链 → 中断处的类型（调用方不得当结论用，本实现只在 closed 为真时读它）；
     * 键缺失 → 恒为 undefined。`undefined` 与 missingKey 的 `null` 是两套缺省，别互相顶替：
     * 前者说「没有类型可给」，后者说「没有缺失键」。
     * 它是 §9.2 八类 kind 的 TypeRef，不落库、不进 §18.5 的逐字段比对，也不参与 contextFingerprint
     * （那个按 D.6 从 Provider 的 namespaces 全集与逐根 schemaTypeHash 算，不看本函数的推导路径）。
     */
    type: TypeRef | undefined;
    /**
     * 首个「完全不在 properties 里」的键名，取自入参 keys 的原文；无缺失则为 null（不是空串，也没有
     * 第二态）。带 optional 的已声明键不算缺失——运行时确实可能没值，缺失判定只看键是否在场
     * （§5.4.1 步骤 3 的口径），因此 optional 腿不会走到这里。
     * 消费点有两处：Member 分支用它判是否产 SEM_UNKNOWN_VARIABLE（并配合 reportedUnknownRoots 保证
     * 每根名至多一条），以及用 keys.indexOf 定位该段再做 memberAtDepth，把区间钉到 property 那一段
     * 而不是整条链（附录 E 第 5 列，F-78）。空 keys 入参时本位恒为 null。
     * 三者写成匿名内联而非命名 interface：这个三元组的语义要靠调用处的读法约束（type 是否可用取决于
     * closed），规范也未给它名字，抽出去只会给 types.ts 添一个外供形状。
     */
    missingKey: string | null
  } {
    const root = scope.schema(namespace);
    if (!root) return { closed: false, type: undefined, missingKey: null };
    let cur: TypeRef = root;
    for (const k of keys) {
      if (cur.kind !== 'object') return { closed: false, type: cur, missingKey: null };
      const p = cur.properties[k];
      if (!p) return { closed: true, type: undefined, missingKey: k };
      cur = p.type;
    }
    return { closed: true, type: cur, missingKey: null };
  }

  /**
   * 危险键名检测点（§7.2.3，F-45/F-61）：命中即产出 phase='security' 的 UNSAFE_PROPERTY。
   * 判定复用 isDangerousKey 这一唯一入口（NFKC → 去零宽 → 同形字折叠 → 小写），
   * 所以 __proto__ 的 Unicode 转义、同形字、大小写变体在这里收敛成一条路径，
   * 不在下游各层重复过滤（§4.2.2 末段：词法阶段不产出该码，附录 E 允许的阶段只有 security / execute）。
   * 与 interpreter / adapter 两个调用点共用同一黑名单，是 T2-PROTO-06 对「禁止第二份名单」的要求。
   * 注意本函数只落诊断、不阻断遍历：键仍参与类型推导与依赖收集，整体拒绝由 error 级诊断在 compile() 完成。
   *
   * @param name 待判定的名字：对象字面量的静态键、成员链的静态键段、计算键的字面量值，
   *        以及 Identifier 分支的裸名（命名空间根取整段区间）
   * @param span 该段自己的区间，须落在附录 E 给该码声明的 property 归属上，
   *        由 keySegmentSpan / objectKeySpan / 节点区间预先算好
   * @returns true = 命中（诊断已入列）；false = 安全。Object 分支用真值占一个空分支，其余调用点忽略返回值
   */
  function checkDangerous(name: string, span: ExpressionNode['span']): boolean {
    if (isDangerousKey(name)) {
      diag('UNSAFE_PROPERTY', 'security', 'dangerous property name', span);
      return true;
    }
    return false;
  }

  /**
   * 分析期间的箭头参数绑定层（§5.4.1 步骤 1 的载体；不是运行时 Scope，也不是 §5.4 的 ScopeProvider）。
   * 可变 Scope 链已被 §5.4 规则 8 废除，绑定面只有箭头函数参数一种，所以"一层"就等于"一次 lambda 的形参表"。
   * 栈由外向内排列：下探函数体时传 [...scopes, bodyScope] 而不是就地压栈，因此内层参数天然遮蔽外层
   * （V1.0 允许），而与命名空间同名或跨层同名不算遮蔽、算违规，由声明面报 SEM_AMBIGUOUS_BINDING（§4.2.2）。
   * 本类型是 analyze 函数体内的局部声明，不导出、不参与序列化契约，也不进 §4.4.3 的任何口径。
   */
  interface Scope {
    /**
     * 本层箭头函数的形参名序列，直接取自 ArrowFunctionNode.params，故顺序即源码序、长度即元数，
     * 与声明 arity 不符时由 walkCall 报 LAMBDA_ARITY_MISMATCH 而不在此裁剪。
     * 名字已由 Parser 完成 NFKC 规范化（§4.2.2），所以命中判定不需要再归一；大小写折叠冲突是另一条检查，
     * 在声明面用局部集合完成，不写回本字段。
     * 两个消费点：lookupParam 的倒序命中判定（就近优先），以及遮蔽检查里"任一层已绑定参数"的比对集合。
     * 空数组对应零参箭头——箭头参数只允许简单标识符，V1.0 无解构形态（§6.5、§4.3 箭头函数限制）。
     */
    params: string[];
    /**
     * 形参名到声明类型的映射，由 walkCall 按位置对齐 LambdaSpec.argumentTypes 产出：第 j 个参数取第 j 项，
     * 声明短于元数时该位置落 UNKNOWN——编译期不猜类型，保守交给运行期的 dynamic 通道（§9.2 渐进式类型）。
     * 与 params 不是同一把尺：长度可以不等、键序不参与任何判定，全函数只有一个读取点（lookupParam 取值）。
     * 名字重复在声明期与注册期已被拒（§6.2），因此不会发生后写覆盖前写的歧义。
     * 关键区分：命中层但查不到记录时返回 UNKNOWN，与"未命中任何层"必须可别——lookupParam 用 null 表达后者，
     * 调用方据此改走 §5.4.1 步骤 2 至步骤 5 的命名空间与函数判定；把两者混为一谈会让已绑定的参数名
     * 被报成 SEM_UNKNOWN_IDENTIFIER。
     */
    paramTypes: Map<string, TypeRef>;
    /**
     * 本层中允许被 Assign 重赋值的绑定名集合（1.3.0）。只有 `let` 声明（Var 节点）登记进本集合；
     * const 绑定（Let）、箭头形参、catch 绑定都是不可变的，对其赋值在 Assign 分支报
     * UNSPECIFIED_SEMANTICS（semantic，route='construct'）。空集合表示本层无任何可变绑定。
     */
    mutables: ReadonlySet<string>;
    /**
     * 本层是否在 lambda 体内。实际只有两个取值：analyze 建的根层为 false，walkCall 为箭头体新建的层恒为 true，
     * 没有第三态，也不随遍历位置变化。
     * 判定方式是顺序扫整条栈（命中任一层即停），所以它的语义是"绑定链上存在 lambda 层"而非"当前层是 lambda"，
     * 这正是两条禁令所需的形状：lambda 体内禁止 await 与调用 async 函数（§6.5 规则 7，报 ASYNC_NOT_ALLOWED），
     * 以及声明 nested 为 false 时禁止嵌套高阶调用（V1.0 明确不做嵌套高阶，报 LAMBDA_NOT_ALLOWED）。
     * 根层之所以显式写 false 而不是省略该键：falsy 判定同样成立，但省略会把"根不在 lambda 内"变成隐式约定，
     * 新增中间层时容易漏填而静默放开禁令。
     */
    inLambda: boolean;
  }

  /**
   * 沿当前 lambda 绑定链做就近查找，对应 §5.4.1 步骤 1（局部绑定优先，且绑定面只有箭头参数一种，
   * §5.4 规则 8 已废除可变 Scope 链，上下文里不存在「页面级裸名变量」）。
   * 自内向外扫，命中即返回，因此内层参数天然遮蔽外层——V1.0 允许；与命名空间同名才是违规
   * （§4.2.2 的遮蔽规则，声明面在 walkCall 里报 SEM_AMBIGUOUS_BINDING）。
   * 命中但查不到声明类型时退化为 unknown：LambdaSpec.argumentTypes 短于 arity 属注册期问题，
   * 编译期不猜类型（保守方向，交给运行期 dynamic 通道）。
   *
   * @param name 标识符名，Parser 已做 NFKC 规范化（§4.2.2），因此大小写变体在此不会误命中
   * @param scopes 由外向内排列的绑定层栈，每层带参数名表与其类型表
   * @returns 命中层的参数类型（缺记录时 unknown）；未命中返回 null——null 必须与「类型为 unknown」
   *          可区分，调用方据此决定走命名空间判定还是局部判定
   */
  function lookupParam(name: string, scopes: Scope[]): TypeRef | null {
    const b = lookupBinding(name, scopes);
    return b ? b.type : null;
  }

  /**
   * 沿作用域栈查找绑定及其可变性（1.3.0）：自内向外扫，命中即返回最近一层的记录。
   * Assign 节点用它判定目标是否可变（mutables 集合），其余读取路径仍走 lookupParam。
   * 未命中返回 null（与「类型为 unknown」可区分）。
   */
  function lookupBinding(name: string, scopes: Scope[]): { type: TypeRef; mutable: boolean } | null {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i].params.includes(name)) {
        return { type: scopes[i].paramTypes.get(name) ?? UNKNOWN, mutable: scopes[i].mutables.has(name) };
      }
    }
    return null;
  }

  /**
   * 绑定名遮蔽检查（1.3.0 从 Let 分支提取，供 Let/Var/Try 共用）：§4.2.2 三条——禁与命名空间同名、
   * 禁与任一层已绑定名同名（含 NFKC/大小写折叠冲突），命中报 SEM_AMBIGUOUS_BINDING。
   */
  function checkBindingName(name: string, span: ExpressionNode['span'], scopes: Scope[], kindLabel: string): void {
    const folded = name.normalize('NFKC').toLowerCase();
    const shadows = scopes.some(s => s.params.some(p => p.normalize('NFKC').toLowerCase() === folded));
    if (registered.has(name) || shadows) {
      diag('SEM_AMBIGUOUS_BINDING', 'semantic', `${kindLabel} binding shadows a namespace or outer binding`, span, { name });
    }
  }

  /**
   * 箭头形参的声明面检查（1.2.0 从 walkCall 的 lambda 位提取，供"箭头作为值"与 lambda 位共用）：
   * §4.2.2 遮蔽规则三条——禁与命名空间同名、禁与任一层已绑定参数同名、禁 caseFold 冲突。
   * 任一命中报 SEM_AMBIGUOUS_BINDING（span 归箭头节点），不阻断后续遍历。
   *
   * @param node 箭头节点，params 为待检形参名序列（已 NFKC 规范化）
   * @param scopes 箭头外层的作用域栈（不含它自己的形参层）
   */
  function checkArrowParams(node: ArrowFunctionNode, scopes: Scope[]): void {
    const folded = new Set<string>();
    for (const p of node.params) {
      if (registered.has(p) || scopes.some(s => s.params.includes(p))) {
        diag('SEM_AMBIGUOUS_BINDING', 'semantic', 'lambda parameter shadows a namespace or outer binding', node.span, { name: p });
      }
      const f = p.normalize('NFKC').toLowerCase();
      if (folded.has(f)) {
        diag('SEM_AMBIGUOUS_BINDING', 'semantic', 'lambda parameters collide after case folding', node.span, { name: p });
      }
      folded.add(f);
    }
  }

  /**
   * lambda 体的纯度传递（§6.5 规则 8，1.2.0 提取为公共段）：体内命中任何不纯原因 → lambda:<NodePath>。
   * 先在纯度命中表里找先序位次落在箭头子树内的项，命中才给箭头节点本身补一条 lambda 原因。
   *
   * @param node 箭头节点（体内节点须已在 purityHits 里留下位次）
   */
  function propagateLambdaPurity(node: ArrowFunctionNode): void {
    const innerHits = purityHits.filter(h => {
      const n = preorder(node).find(x => nodePos.get(x.id) === h.pos);
      return n !== undefined;
    });
    if (innerHits.length > 0) {
      const path = nodePathOf(ast, node);
      if (path !== null) hitPurity(node, `lambda:${path}` as PurityReason);
    }
  }

  /**
   * 箭头函数出现在值位置时的类型推导（1.2.0 新增，函数成为一等值）：`x => x * 2` 推导为
   * `{ kind:'function', params:[unknown…], returns: 体类型 }`，并登记进 dslFunctionTypes。
   * 与 lambda 位（walkCall）的差别只在没有 LambdaSpec 可对账：无声明元数、无声明返回类型、
   * 形参类型一律 unknown（DSL 不给参数标注类型）；遮蔽检查与纯度传递与 lambda 位共用同一实现。
   * 体在 inLambda=true 的作用域层里遍历，因此体内 await / async 调用照旧被禁（§6.5 规则 7）。
   * 返回类型为 union 时保守记 unknown：形参是 unknown，`x + 1` 这类体的 `number|string` 并集是
   * 「参数不定」的产物而非静态结论；若原样带出，调用点 `f(1) * 2` 会被 walkBinary 当成
   * 「已知非全 number」而误报 TYPE_OPERATOR_ERROR，违反 §1.3「不确定必须放行给运行期判定」。
   *
   * @param node 箭头节点（位于值位置，例如 const 的值、实参、续体、返回位置）
   * @param scopes 箭头外层作用域栈
   * @returns 新建的函数类型（已入 dslFunctionTypes，规则 6 的来源判据据此放行）
   */
  function walkArrowValue(node: ArrowFunctionNode, scopes: Scope[]): TypeRef {
    checkArrowParams(node, scopes);
    const paramTypes = new Map<string, TypeRef>();
    node.params.forEach(p => paramTypes.set(p, UNKNOWN));
    const bodyScope: Scope = { params: node.params, paramTypes, mutables: new Set<string>(), inLambda: true };
    const bodyType = walk(node.body, [...scopes, bodyScope]);
    propagateLambdaPurity(node);
    const returns = bodyType.kind === 'union' ? UNKNOWN : bodyType;
    const t: TypeRef = { kind: 'function', params: node.params.map(() => UNKNOWN), returns };
    dslFunctionTypes.add(t);
    return t;
  }

  /**
   * 可调用类型归约（1.2.0）：把函数类型、或"全体成员都是函数"的 union 归一成签名；
   * 其余一律返回 null（不可调用）。调用点用它决定"函数值调用"的返回类型与实参检查。
   * union 的返回类型取各成员 returns 之并——条件表达式两个分支各返回一种函数时仍可调用。
   *
   * @param t 被调值的静态类型
   * @returns `{ params, returns }`（union 时 params 取首成员，返回类型取并集）；不可调用返回 null
   */
  function callableOf(t: TypeRef): { params: TypeRef[]; returns: TypeRef } | null {
    if (t.kind === 'function') return { params: t.params, returns: t.returns };
    if (t.kind === 'union' && t.members.length > 0 && t.members.every(m => m.kind === 'function')) {
      const fns = t.members as Extract<TypeRef, { kind: 'function' }>[];
      return { params: fns[0].params, returns: unionOf(fns.map(f => f.returns)) };
    }
    return null;
  }

  /**
   * §9.1 规则 6 在推断结果面的判据（1.2.0 起区分来源）：Schema 声明的 function 腿流进推断结果仍要拦，
   * 但 DSL 箭头自己产出的函数值（登记在 dslFunctionTypes 里）是合法的值位置类型。
   * 判据：function 腿若不在 dslFunctionTypes 内即为"外来"；在表内则继续下钻 params/returns，
   * 把"箭头返回了 Schema 声明的函数"这种嵌套形态也拦住。promise 腿一律仍属非法。
   *
   * @param t 推断出的类型子树
   * @returns true = 含外来 function/promise 腿，调用方按 locus='inferredType' 报 TYPE_MISMATCH
   */
  function hasForeignSignatureLeg(t: TypeRef): boolean {
    if (t.kind === 'function') {
      if (!dslFunctionTypes.has(t)) return true;
      return t.params.some(hasForeignSignatureLeg) || hasForeignSignatureLeg(t.returns);
    }
    if (t.kind === 'promise') return true;
    if (t.kind === 'array') return hasForeignSignatureLeg(t.element);
    if (t.kind === 'union') return t.members.some(hasForeignSignatureLeg);
    if (t.kind === 'object') return Object.values(t.properties).some(p => hasForeignSignatureLeg(p.type));
    return false;
  }

  // ---------- 主遍历 ----------

  /**
   * 主遍历：单趟先序同时完成名字解析、类型推导、依赖收集、纯度打点与安全诊断，是 analyze 的核心。
   * 依据 §5.4.1（未知名五步顺序）、§6.5（lambda 协议）、附录 A（静态可定组合）、§4.5.3（不纯触发点）、
   * 附录 E（每码的 span 归属）。逐构造要点：
   *  - Literal：整数字面量绝对值超 2^53-1 → SEM_IMPRECISE_LITERAL（warning，§4.2.3 与 AC-01 的过渡口径）；
   *  - Identifier：先查局部绑定（§5.4.1 步骤 1），命中即返回；asObject 为真表示只是静态链的中间层，
   *    让根名判定折叠到最外层 Member；已注册根出现在值位 → SEM_UNKNOWN_IDENTIFIER 且
   *    hint='namespace-as-value'（步骤 3），其余裸名 → 同码、hint 二取一（步骤 5）；
   *  - Array / Object / Template：逐子节点 walk，对象计算键记 dynamic-path 并做危险键检查，
   *    模板恒为 string（字符串化规则在 A.7，属运行期）；
   *  - Member：已注册根走 schemaTypeAt（缺失键 → SEM_UNKNOWN_VARIABLE，归属到那一段），
   *    未注册根走 SEM_UNKNOWN_NAMESPACE；对静态可定的原始类型取属性 → UNSPECIFIED_SEMANTICS
   *    route='access'（A.5）；同时把 (namespace, 静态键段, 是否含计算键) 交给 addDep（§8.1）；
   *  - Call / Binary 转交 walkCall / walkBinary；Conditional 取两支之并（未命中支照样分析）；
   *  - ArrowFunction 走到这里说明不在合法高阶位（合法位由 walkCall 先吃掉）→ LAMBDA_NOT_ALLOWED；
   *  - Await：记 async 不纯，非 async-read Profile 与 lambda 体内各报一次 ASYNC_NOT_ALLOWED，
   *    类型上剥一层 promise（§10.1）。
   * 不变量：本函数不抛异常、只累积诊断（§13.2 规则 5）；switch 覆盖 §4.4 的全部 14 种 kind；
   * 拿不到信息时返回 unknown 而非 any——Schema 缺失不放宽为 any（ADR-0001 §2 关于 AC-06）。
   *
   * @param node 当前构造节点；其 id 必须出自 createIdFactory 且在 preorder(ast) 表内，
   *        否则纯度打点的先序位次会退化到 0
   * @param scopes 当前 lambda 绑定栈（外层在前），决定可见性与 inLambda 类禁令
   * @param asObject 真值表示本节点是静态成员链的对象侧（中间层），用于把根名判定折叠到链最外层，
   *        保证「每根名至多一条未知名诊断」；计算键的链不传该标记，因为对象侧本身就是值使用
   * @returns 该子树的推导类型；Member 无静态结论时为 unknown，Pipe 取末阶段的结果
   */
  function walk(node: ExpressionNode, scopes: Scope[], asObject = false): TypeRef {
    switch (node.kind) {
      case 'Literal': {
        if (typeof node.value === 'number' && Number.isInteger(node.value) && Math.abs(node.value) > 2 ** 53 - 1) {
          diagnostics.push(makeDiagnostic('SEM_IMPRECISE_LITERAL', 'semantic', 'integer literal exceeds 2^53-1; use string + Decimal functions', { severity: 'warning', span: node.span }));
        }
        if (node.value === null) return prim('null');
        if (node.value === undefined) return prim('undefined');
        return prim(typeof node.value as 'string' | 'number' | 'boolean');
      }
      case 'Identifier': {
        const local = lookupParam(node.name, scopes);
        if (local !== null) return local;
        // 成员链根名由最外层 Member 统一判定（折叠规则），中间层不重复报未知名
        if (asObject) return UNKNOWN;
        checkDangerous(node.name, node.span);
        if (registered.has(node.name)) {
          if (!reportedUnknownRoots.has(node.name)) {
            reportedUnknownRoots.add(node.name);
            diag('SEM_UNKNOWN_IDENTIFIER', 'semantic', 'namespace root cannot be used as a value', node.span, { hint: 'namespace-as-value', name: node.name });
          }
          return UNKNOWN;
        }
        if (!reportedUnknownRoots.has(node.name)) {
          reportedUnknownRoots.add(node.name);
          const hint = fnByName.has(node.name) ? 'function-not-a-value' : 'not-a-namespace';
          diag('SEM_UNKNOWN_IDENTIFIER', 'semantic', 'unresolved identifier', node.span, { hint, name: node.name });
        }
        return UNKNOWN;
      }
      case 'Array': {
        const elems = node.elements.map(e => walk(e, scopes));
        return { kind: 'array', element: unionOf(elems) };
      }
      case 'Object': {
        const props: Record<string, {
          /**
           * 该静态键的推导类型，取值域是整个 TypeRef 联合（§9.2 八条腿），由递归 walk 键值表达式得出，
           * 推不出时是 unknown 而非缺省——本表不留空位。写成 `{ type }` 包装而不是直接放 TypeRef，
           * 是为了逐字对上 §9.2 的 object 腿载体 PropertyType：那里每个属性位是一条记录，
           * 但本处刻意只填 type 一腿，不填 optional 与 readonly——那两个标志属宿主 Schema 的声明面
           * （types.ts 的 PropertyType 注释），表达式推导不出「可缺省」与「只读」，凭空补值会让
           * isAssignable 把推导对象当声明对象放宽。
           * 键集合只覆盖静态键：计算键与模板键走 dynamic-path 分支、不进本表，于是对象腿是「能确定的最长
           * 前缀」，重复静态键由后者覆盖且不出重复键诊断（文档未冻结重复键处理，Phase 1 如实实现）。
           * 表本身不冻结、可空表合法（空对象字面量得到零属性 object 腿），随 inferredType 进产物参与序列化。
           */
          type: TypeRef
        }> = {};
        for (const p of node.properties) {
          if (!p.computed && p.key.kind === 'StaticKey') {
            if (checkDangerous(p.key.value, objectKeySpan(p))) { /* 已报 */ }
            props[p.key.value] = { type: walk(p.value, scopes) };
          } else {
            const kt = walk(p.key as ExpressionNode, scopes);
            if (p.computed && (p.key as ExpressionNode).kind === 'Literal') {
              const kv = ((p.key as ExpressionNode) as import('../ast/nodes').LiteralNode).value;
              if (typeof kv === 'string') checkDangerous(kv, (p.key as ExpressionNode).span);
            }
            void kt;
            walk(p.value, scopes);
            hitPurity(node, 'dynamic-path');
          }
        }
        return { kind: 'object', properties: props };
      }
      case 'Member': {
        // 对象侧：静态链的中间层抑制根名判定（asObject=true）；计算键的对象侧是值使用，独立判定
        const objType = walk(node.object, scopes, !node.computed);
        if (node.computed) {
          walk(node.property as ExpressionNode, scopes);
          hitPurity(node, 'dynamic-path');
        } else {
          const key = (node.property as {
            /**
             * 静态键记录的判别位。Member 分支到这里时 computed 已在上一个 if 里排除，
             * 因此本断言覆盖的是 `a.b` / `a?.b` 这一形；计算键那一形在 if 分支里走 walk 加
             * dynamic-path，不经过这里。
             * 本处的唯一作用是让下一行的 value 可取——静态链的中间层与最外层共用这条腿，
             * 所以别把它读成「链尾判定」，链的折叠在下方 while 循环里另做。
             */
            kind: 'StaticKey';
            /**
             * 键名原文（已解码、词法层 NFKC 值），直接喂 checkDangerous 做 §7.2.3 判定，
             * 配 keySegmentSpan(node) 算出的键段区间。
             * 刻意不在此处先归一或先小写：归一腿（NFKC、去零宽、同形字折叠、小写）在 isDangerousKey 内部
             * 唯一执行，重复一遍就会与 interpreter / adapter 两个调用点分叉（T2-PROTO-06 禁第二份名单）。
             * 命中即产 error 级诊断但不阻断遍历——本行的返回值仍参与后续类型推导与依赖收集。
             */
            value: string
          }).value;
          checkDangerous(key, keySegmentSpan(node));
        }
        // 根名判定与依赖提取只在本节点不是「静态链中间层」时做（最外层折叠为最深路径）
        if (asObject && !node.computed) return UNKNOWN;
        const keys: string[] = [];
        let hasComputed = node.computed;
        let cur: ExpressionNode = node;
        while (cur.kind === 'Member') {
          if (cur.computed) { hasComputed = true; }
          else {
            keys.unshift((cur.property as {
              /**
               * 链折叠循环里的静态键记录判别位：循环条件只收窄到 `kind === 'Member'`，
               * property 的两态要靠本位区分——computed 那一支在上一行把 hasComputed 置真并跳过收集，
               * 于是 keys 得到的是「能确定的最长前缀」（§8.1 口径），不是完整链形。
               */
              kind: 'StaticKey';
              /**
               * 该层的键名原文，按 unshift 反序累积，循环结束时正好是源码序的键段序列。
               * 三个消费点：addDep 写进 DependencyDescriptor.path（§8.1 的失效定位单位）、
               * schemaTypeAt 逐层做封闭检查（§5.4.1 步骤 3）、以及 keys.indexOf 定位缺失键所属的那一段
               * （SEM_UNKNOWN_VARIABLE 的 property 区间）。
               * 计算键段被剔除在外，这正是 dynamic 标志要扩大的那部分失效范围，两者配套而非重复。
               */
              value: string
            }).value);
          }
          cur = cur.object;
        }
        const root = cur;
        if (root.kind === 'Identifier') {
          const rootName = root.name;
          const local = lookupParam(rootName, scopes);
          if (local === null) {
            if (registered.has(rootName)) {
              namespacesUsed.add(rootName);
              addDep(rootName, keys, hasComputed);
              if (!hasComputed) {
                const r = schemaTypeAt(rootName, keys);
                if (r.missingKey !== null && !reportedUnknownRoots.has(rootName)) {
                  reportedUnknownRoots.add(rootName);
                  const segNode = memberAtDepth(node, keys.indexOf(r.missingKey));
                  if (segNode) diag('SEM_UNKNOWN_VARIABLE', 'semantic', 'key not declared in closed schema', keySegmentSpan(segNode), { name: r.missingKey, namespace: rootName });
                }
                if (r.closed && r.type) return r.type;
              }
              return UNKNOWN;
            }
            if (!reportedUnknownRoots.has(rootName)) {
              reportedUnknownRoots.add(rootName);
              diag('SEM_UNKNOWN_NAMESPACE', 'semantic', 'namespace is not registered', root.span, { name: rootName });
            }
            return UNKNOWN;
          }
          // 局部绑定的成员访问：类型取绑定类型的属性声明（封闭时）
          if (!node.computed && local.kind === 'object') {
            const key = (node.property as {
              /**
               * 与前三处同构的 StaticKey 判别位，但这里的分支前提不同：根名命中的是 lambda 形参绑定
               * （lookupParam 非 null）而非注册命名空间，且入参条件已把 TypeRef 收窄到 object 腿。
               * 因此本支不走 §5.4.1 的 Schema 封闭检查，也就不产出 missingKey 与 SEM_UNKNOWN_VARIABLE。
               */
              kind: 'StaticKey';
              /**
               * 键名原文，直接做 local.properties 的下标：精确匹配、大小写敏感，不叠加归一腿
               * （归一只服务危险键判定，用它查声明会把 `Foo` 与 `foo` 混成同一属性）。
               * 查不到即回落 UNKNOWN 而不是报错——形参类型来自 LambdaSpec.argumentTypes，
               * 允许宿主声明不封闭；这条宽松属 §9.2 渐进式类型口径，与 Schema 缺失的放行同向。
               * 与危险键判定的关系是刻意的缺失：本支不再调 checkDangerous，同一键已在 Member 分支入口判过。
               */
              value: string
            }).value;
            const p = local.properties[key];
            if (p) return p.type;
          }
          // 函数值属性协议（1.3.0）：仅 length（形参个数 number）与 name（绑定名 string）两枚只读属性；
          // 其余静态键是 A.5 未定义的访问组合 → UNSPECIFIED_SEMANTICS（type 阶段，route='access'）
          if (!node.computed && local.kind === 'function') {
            const key = (node.property as {
              kind: 'StaticKey';
              value: string
            }).value;
            if (key === 'length') return NUMBER;
            if (key === 'name') return STRING;
            unspecified('access', node, local, null, 'type');
            return UNKNOWN;
          }
          return UNKNOWN;
        }
        // 静态可定的非法成员访问（A.5 未定义组合）：对原始类型取属性
        if (!node.computed && objType.kind === 'primitive' && objType.name !== 'null' && objType.name !== 'undefined') {
          unspecified('access', node, objType, null, 'type');
        }
        return UNKNOWN;
      }
      case 'Call': {
        return walkCall(node, scopes);
      }
      case 'Unary': {
        const t = walk(node.argument, scopes);
        if (node.operator === '!') return BOOLEAN;
        if (definitelyKnown(t) && !definitelyNumber(t)) {
          diag('TYPE_OPERATOR_ERROR', 'type', 'unary +/- requires a number operand', node.span);
        }
        return NUMBER;
      }
      case 'Binary': {
        return walkBinary(node, scopes);
      }
      case 'Conditional': {
        walk(node.test, scopes);
        const a = walk(node.consequent, scopes);
        const b = walk(node.alternate, scopes);
        return unionOf([a, b]);
      }
      case 'ArrowFunction':
        // 1.2.0：函数成为一等值——值位置的箭头推导 function 类型（不再报 LAMBDA_NOT_ALLOWED）。
        // lambda 参数位仍由 walkCall 先行吃掉（对账 LambdaSpec 的 arity 与返回类型）。
        return walkArrowValue(node, scopes);
      case 'Let': {
        // 声明表达式（1.2.0）：先分析 value，再在扩展作用域里分析 body。
        // 1.3.0：value 为箭头字面量时允许自引用（递归函数）——在 value 侧预置一层 UNKNOWN 占位绑定，
        // 使 `const f = x => f(x - 1)` 的 f 在体内解析到占位类型；其余形态仍不可自引用。
        const top = scopes[scopes.length - 1];
        const selfScope: Scope[] = node.value.kind === 'ArrowFunction'
          ? [{ params: [node.name], paramTypes: new Map([[node.name, UNKNOWN]]), mutables: new Set<string>(), inLambda: top.inLambda }]
          : [];
        const valueType = walk(node.value, [...scopes, ...selfScope]);
        checkBindingName(node.name, node.span, scopes, 'const');
        const paramTypes = new Map<string, TypeRef>();
        paramTypes.set(node.name, valueType);
        const bindingScope: Scope = { params: [node.name], paramTypes, mutables: new Set<string>(), inLambda: top.inLambda };
        return walk(node.body, [...scopes, bindingScope]);
      }
      case 'Var': {
        // 可变声明表达式（1.3.0）：与 Let 同构，差别是绑定登记进 mutables（允许 Assign 重赋值）。
        // 初值类型为 null/undefined 时绑定类型记 unknown：避免 `let x = null; x = 1` 这类常见写法被误报类型不符。
        const top = scopes[scopes.length - 1];
        const selfScope: Scope[] = node.value.kind === 'ArrowFunction'
          ? [{ params: [node.name], paramTypes: new Map([[node.name, UNKNOWN]]), mutables: new Set<string>(), inLambda: top.inLambda }]
          : [];
        const valueType = walk(node.value, [...scopes, ...selfScope]);
        checkBindingName(node.name, node.span, scopes, 'let');
        const bindingType = valueType.kind === 'primitive' && (valueType.name === 'null' || valueType.name === 'undefined')
          ? UNKNOWN : valueType;
        const paramTypes = new Map<string, TypeRef>();
        paramTypes.set(node.name, bindingType);
        const bindingScope: Scope = { params: [node.name], paramTypes, mutables: new Set<string>([node.name]), inLambda: top.inLambda };
        return walk(node.body, [...scopes, bindingScope]);
      }
      case 'Assign': {
        // 赋值表达式（1.3.0）：先分析右值，再解析目标绑定。
        // 未解析目标沿用 Identifier 分支的未知名判定；不可变绑定（const/形参/catch 绑定）报
        // UNSPECIFIED_SEMANTICS（semantic，route='construct'，construct='Assign'，basis='static'）；
        // 可变绑定做保守可赋值检查：两侧均静态可定且不兼容 → TYPE_MISMATCH（span 归右值 badOperand）。
        const valueType = walk(node.value, scopes);
        const binding = lookupBinding(node.name, scopes);
        if (!binding) {
          if (!reportedUnknownRoots.has(node.name)) {
            reportedUnknownRoots.add(node.name);
            if (registered.has(node.name)) {
              diag('SEM_UNKNOWN_IDENTIFIER', 'semantic', 'namespace root cannot be assigned', node.span, { hint: 'namespace-as-value', name: node.name });
            } else {
              const hint = fnByName.has(node.name) ? 'function-not-a-value' : 'not-a-namespace';
              diag('SEM_UNKNOWN_IDENTIFIER', 'semantic', 'unresolved assignment target', node.span, { hint, name: node.name });
            }
          }
          return valueType;
        }
        if (!binding.mutable) {
          diag('UNSPECIFIED_SEMANTICS', 'semantic', 'assignment to immutable binding', node.span, {
            route: 'construct',
            leftType: staticTag(binding.type),
            rightType: staticTag(valueType),
            construct: 'Assign',
            basis: 'static',
          });
          return valueType;
        }
        if (definitelyKnown(binding.type) && definitelyKnown(valueType) && !isAssignable(valueType, binding.type)) {
          diag('TYPE_MISMATCH', 'type', 'assignment type incompatible with binding type', node.value.span, {
            expected: binding.type.kind, actual: valueType.kind,
          });
        }
        return valueType;
      }
      case 'Seq': {
        // 语句序列（1.3.0）：先 first 后 second，类型取 second
        walk(node.first, scopes);
        return walk(node.second, scopes);
      }
      case 'While': {
        // while 循环（1.3.0）：test 按 A.1 真值规则运行期判定；结果恒为 undefined
        walk(node.test, scopes);
        walk(node.body, scopes);
        return prim('undefined');
      }
      case 'Try': {
        // try/catch（1.3.0）：两支都分析；catch 绑定为不可变局部绑定（类型 unknown，被抛值动态）
        const bodyType = walk(node.body, scopes);
        checkBindingName(node.catchName, node.span, scopes, 'catch');
        const top = scopes[scopes.length - 1];
        const catchScope: Scope = {
          params: [node.catchName],
          paramTypes: new Map([[node.catchName, UNKNOWN]]),
          mutables: new Set<string>(),
          inLambda: top.inLambda,
        };
        const handlerType = walk(node.handler, [...scopes, catchScope]);
        return unionOf([bodyType, handlerType]);
      }
      case 'Throw': {
        // throw（1.3.0）：值照常分析，类型记 unknown（不产出正常结果）
        walk(node.value, scopes);
        return UNKNOWN;
      }
      case 'Template': {
        for (const p of node.parts) {
          if (p.kind === 'Expression') walk(p.value, scopes);
        }
        return STRING;
      }
      case 'Pipe': {
        // 注入首参位（A.6：a |> f(x) 等价 f(a,x)）：第 0 位形参接收上一段的输出类型，
        // 首段接收 node.input 的推导类型；静态可定且必然被拒 → 与源码实参同形 warning。
        // span 取「提供该值的表达式」：首段是 input 节点，后续段是上一段 stage（badOperand 归属）。
        let inputType = walk(node.input, scopes);
        let inputSpan = node.input.span;
        let last: TypeRef = UNKNOWN;
        for (const stage of node.stages) {
          const stageDef = stage.callee.kind === 'Identifier' ? fnByName.get(stage.callee.name) : undefined;
          const p0 = stageDef?.params[0];
          if (stageDef && p0) warnArgType(inputSpan, inputType, stageDef, p0, 0);
          last = walkCall(stage, scopes, true);
          inputType = last;
          inputSpan = stage.span;
        }
        return last;
      }
      case 'Await': {
        const t = walk(node.argument, scopes);
        hitPurity(node, 'async');
        if (profile !== 'async-read') {
          diag('ASYNC_NOT_ALLOWED', 'semantic', 'await is only allowed in the async-read profile', node.span);
        }
        for (const s of scopes) {
          if (s.inLambda) {
            diag('ASYNC_NOT_ALLOWED', 'semantic', 'await is forbidden inside lambda bodies', node.span);
            break;
          }
        }
        return t.kind === 'promise' ? t.value : t;
      }
    }
  }

  /**
   * Call 节点的专用遍历：把「函数身份」与「实参形态」两条判定合在一处完成，
   * 是 §5.4.1 步骤 2 与 §6.5 高阶协议的共同落点，也被 Pipe 的阶段复用（见 isPipeStage）。
   * 函数身份按 callee 四形分叉：
   *  - Identifier → 查 Registry 快照（扁平名，§3.3）；未命中报 UNKNOWN_FUNCTION，span 归属 callee；
   *  - Member（如 utils.formatDate(x)、api.getUser()）→ **只**报 UNKNOWN_FUNCTION，
   *    hint 取 namespace-not-callable（根已注册但命名空间承载数据）或 function-not-namespaced，
   *    且本步先于 §5.4.1 步骤 4，故不会叠加 SEM_UNKNOWN_NAMESPACE——根名是否注册只改修复建议不改码名；
   *  - ArrowFunction 直接调用 → LAMBDA_NOT_ALLOWED（箭头不是一等值，§6.5 规则 1）；
   *  - 其余形态 → UNSPECIFIED_SEMANTICS route='call'、phase='semantic'（调用协议本文未定义）。
   * 命中定义后按 §6.2/§6.3 做四项登记：写 resolvedCalls（解释器据此免二次查表，也防执行期 Registry 漂移）、
   * 并 requiredCapabilities、allowedProfiles 不含当前 Profile → PROFILE_NOT_ALLOWED、
   * async 函数在非 async-read 或落在 lambda 体内 → ASYNC_NOT_ALLOWED（§10.1、§6.5 规则 7）、
   * def.pure 为 false → 不纯码 function:<注册名>（§4.5.3 首行）。
   * 实参逐位分流见下方 forEach：声明的高阶位允许箭头并做 arity / 遮蔽 / 体类型 / 纯度传递检查，
   * 未声明位出现箭头 → LAMBDA_NOT_ALLOWED，高阶位出现非箭头值 → TYPE_MISMATCH。
   * 普通实参位做第三阶段静态核对（§9.2）：静态可定且运行期必然拒绝 → warning 级 TYPE_MISMATCH
   * （warnArgType，镜像运行期浅判据）；个数核对仍刻意不做——金样 ERR-arg-count 把 trim() 冻结在
   * 运行期 INVALID_ARGUMENT(function) 通道，编译期抢先拒绝会破坏附录 E 的阶段列与 G.3 金样；
   * 也不在这里判定函数体的能力授权。
   *
   * @param node Call 节点（Pipe 阶段传入的是 PipeStage，其 callee 恒为 Identifier，F-76）
   * @param scopes 当前绑定栈，决定箭头体能捕获哪些外层参数、以及 inLambda 禁异步/禁嵌套的判定
   * @param isPipeStage 是否为管道阶段：真值时源码实参 i 对应形参位 i+1，因为管道输入注入第 0 个实参位（A.6）
   * @returns 命中定义时是 def.returns，其余一律 unknown；管道由调用方取末阶段的结果作整条链的类型
   */
  function walkCall(node: CallNode, scopes: Scope[], isPipeStage = false): TypeRef {
    let def: FunctionDefinition | undefined;
    /**
     * 函数值调用（1.2.0）的静态签名；null 表示本次调用不是「调用函数值」路径。
     * 与 def 互斥：def 走注册函数九项校验链，closure 走闭包调用（无注册元数据，只有推导出的签名）。
     */
    let closure: { params: TypeRef[]; returns: TypeRef } | null = null;
    if (node.callee.kind === 'Identifier') {
      const name = node.callee.name;
      const local = lookupParam(name, scopes);
      if (local !== null) {
        // 局部绑定优先（与运行期 lookup 同序）：const 绑定遮蔽同名内置函数时，调用的是绑定值
        closure = callableOf(local);
        if (!closure && local.kind !== 'unknown' && local.kind !== 'any') {
          diag('TYPE_MISMATCH', 'type', 'value is not callable', node.callee.span);
        }
      } else {
        def = fnByName.get(name);
        if (!def) {
          diag('UNKNOWN_FUNCTION', 'semantic', 'function not registered', node.callee.span, { name });
        }
      }
    } else if (node.callee.kind === 'Member') {
      let root: ExpressionNode = node.callee;
      while (root.kind === 'Member') root = root.object;
      const rootName = root.kind === 'Identifier' ? root.name : '';
      const hint = registered.has(rootName) ? 'namespace-not-callable' : 'function-not-namespaced';
      diag('UNKNOWN_FUNCTION', 'semantic', 'functions are flat names; namespaces carry data only', node.callee.span, { hint });
    } else {
      // 任意表达式作 callee（1.2.0）：箭头字面量 `(x => x)(1)`、调用结果 `make(1)(2)`、条件表达式等。
      // 先推导被调值类型：function 腿（含全体成员为函数的 union）即可调用；unknown/any 按渐进式类型
      // 放行给运行期判定；其余静态可定的类型报 TYPE_MISMATCH（不可调用）。
      const ct = walk(node.callee, scopes);
      closure = callableOf(ct);
      if (!closure && ct.kind !== 'unknown' && ct.kind !== 'any') {
        diag('TYPE_MISMATCH', 'type', 'value is not callable', node.callee.span);
      }
    }

    if (def) {
      resolvedCalls.set(node.id, def);
      for (const c of def.requiredCapabilities) capabilities.add(c);
      if (!def.allowedProfiles.includes(profile)) {
        diag('PROFILE_NOT_ALLOWED', 'security', 'function not allowed in this profile', node.callee.span, { name: def.name, profile });
      }
      if (def.async) {
        hitPurity(node, 'async');
        if (profile !== 'async-read') {
          diag('ASYNC_NOT_ALLOWED', 'semantic', 'async functions require the async-read profile', node.callee.span, { name: def.name });
        }
        for (const s of scopes) {
          if (s.inLambda) {
            diag('ASYNC_NOT_ALLOWED', 'semantic', 'async functions are forbidden inside lambda bodies', node.callee.span);
            break;
          }
        }
      }
      if (!def.pure) hitPurity(node, `function:${def.name}`);
    }

    // 实参（§6.5 规则 0/1/2）；管道阶段注入首参占参数位 0，源码实参 i 对应参数位 i+1
    const spec = def?.higherOrder;
    const paramOffset = isPipeStage ? 1 : 0;
    node.arguments.forEach((arg, i) => {
      if (!def) {
        // 函数值调用 / 动态调用（1.2.0）：没有 LambdaSpec 可对账，实参一律按普通表达式分析——
        // 箭头字面量在此经 walkArrowValue 成为函数值（可把函数传给函数），不再报 LAMBDA_NOT_ALLOWED。
        walk(arg, scopes);
        return;
      }
      const isLambdaPos = spec !== undefined && spec.paramIndexes.includes(i + paramOffset);
      if (arg.kind === 'ArrowFunction') {
        if (!isLambdaPos || !spec) {
          // 注册函数的非高阶参数位上写箭头：冻结向量 ERR-lambda-position（isEmpty(x => x)）要求保持
          // LAMBDA_NOT_ALLOWED——函数虽是值，但注册函数的实参位仍按声明签名校验，不隐式接受箭头。
          diag('LAMBDA_NOT_ALLOWED', 'semantic', 'arrow function only allowed in declared higher-order parameter positions', arg.span);
          walk(arg.body, scopes);
          return;
        }
        if (spec.nested === false) {
          for (const s of scopes) {
            if (s.inLambda) {
              diag('LAMBDA_NOT_ALLOWED', 'semantic', 'nested higher-order calls are not allowed in V1.0', arg.span);
              break;
            }
          }
        }
        if (arg.params.length !== spec.arity) {
          diag('LAMBDA_ARITY_MISMATCH', 'semantic', 'lambda arity does not match the declaration', arg.span, { expected: spec.arity, actual: arg.params.length });
        }
        // 遮蔽规则（§4.2.2）与 lambda 位共用同一实现
        checkArrowParams(arg, scopes);
        const paramTypes = new Map<string, TypeRef>();
        arg.params.forEach((p, j) => paramTypes.set(p, spec.argumentTypes[j] ?? UNKNOWN));
        const bodyScope: Scope = { params: arg.params, paramTypes, mutables: new Set<string>(), inLambda: true };
        const bodyType = walk(arg.body, [...scopes, bodyScope]);
        if (bodyType.kind !== 'unknown' && !isAssignable(bodyType, spec.returns)) {
          diag('TYPE_MISMATCH', 'type', 'lambda body type incompatible with declaration', arg.body.span, { expected: spec.returns.kind, actual: bodyType.kind });
        }
        lambdaSpecs.set(arg.id, spec);
        // 纯度传递（§6.5 规则 8）：体内命中任何不纯原因 → lambda:<NodePath>
        propagateLambdaPurity(arg);
        return;
      }
      if (isLambdaPos) {
        const t = walk(arg, scopes);
        if (t.kind !== 'unknown' && t.kind !== 'any' && t.kind !== 'function') {
          diag('TYPE_MISMATCH', 'type', 'higher-order parameter position requires a lambda', arg.span);
        }
        return;
      }
      // 普通实参位（第三阶段 §9.2）：静态可定且运行期必然拒绝 → warning 级 TYPE_MISMATCH，
      // 不阻断编译；个数核对仍留运行期（金样 ERR-arg-count 冻结 trim() 走 INVALID_ARGUMENT 通道）
      const t = walk(arg, scopes);
      if (def) {
        const param = def.params[i + paramOffset];
        if (param) warnArgType(arg.span, t, def, param, i + paramOffset);
      }
    });

    void isPipeStage;
    if (def) return def.returns;
    if (closure) return closure.returns;
    return UNKNOWN;
  }

  /**
   * 二元运算的静态推导与留白判定，逐门类依据附录 A.2（相等）、A.3（算术与数值边界）、A.4（逻辑短路）。
   * 两侧一律 walk：结构全集口径下短路侧照样是子节点、照样收依赖与纯度打点，
   * A.4 只规定它「运行期不被求值」，不影响编译期分析。
   * 分叉与产出：
   *  - 逻辑三码（与/或/空值合并）→ unionOf(两侧)，保守保留 falsy 分支（A.4 明文，
   *    因此 condition Profile 下含 number 的结果会被尾部的 Boolean 约束拒绝，必须改写成显式比较）；
   *  - 四类相等 → boolean；两侧静态可定且 typesMayOverlap 判不相交时产出 TYPE_MISMATCH **warning**
   *    （恒假提示，不阻断编译）；span 取整个 Binary 节点区间——附录 E 该码归属 badOperand，
   *    「两侧同时不相交」本无唯一违反侧，本实现未做取左细分，如实记录现状；
   *  - 算术五码：两侧可定时，双 string 走 STRING（A.3 唯一允许的拼接）、双 number 走 NUMBER 并在
   *    literalNumber 折得动时提前判 DIVISION_BY_ZERO（除数区间）与 NUMERIC_OVERFLOW（取左操作数）；
   *    静态可定但不满足上述（如 string 与 number 相加）→ TYPE_OPERATOR_ERROR；
   *    任一侧不可定 → 返回 number|string 之并（或 NUMBER），把判定让给执行期的 dynamic 通道；
   *  - 关系比较（四个）→ boolean；两侧可定但非全 number → UNSPECIFIED_SEMANTICS route='arithmetic'
   *    （A.3 只定义了 number 比较，字符串比较本文未定义，不由实现补语义）。
   *
   * @param node Binary 节点；operator 必在 §4.4 声明的取值内，非法运算符属 Parser 职责而非本函数
   * @param scopes 当前 lambda 绑定栈，透传给两侧 walk（体内自由变量只能取外层参数与授权路径，§6.5 规则 3）
   * @returns 该运算的静态类型，恒落在 §9.2 词表内；未知时给 union 或 number 而不猜 any
   */
  function walkBinary(node: BinaryNode, scopes: Scope[]): TypeRef {
    const lt = walk(node.left, scopes);
    const op = node.operator;
    // 短路三码：右值仍要分析（结构全集），但运行期不求值（A.4）
    const rt = walk(node.right, scopes);

    if (op === '&&' || op === '||') return unionOf([lt, rt]);
    if (op === '??') return unionOf([lt, rt]);
    if (op === '==' || op === '!=' || op === '===' || op === '!==') {
      if (definitelyKnown(lt) && definitelyKnown(rt) && !typesMayOverlap(lt, rt)) {
        diagnostics.push(makeDiagnostic('TYPE_MISMATCH', 'type', 'equality between statically disjoint types is always false; use explicit conversion', { severity: 'warning', span: node.span, expected: lt, actual: rt }));
      }
      return BOOLEAN;
    }
    if (op === '+' || op === '-' || op === '*' || op === '/' || op === '%') {
      const lNum = definitelyNumber(lt);
      const rNum = definitelyNumber(rt);
      const lStr = definitelyString(lt);
      const rStr = definitelyString(rt);
      if (definitelyKnown(lt) && definitelyKnown(rt)) {
        if (op === '+' && lStr && rStr) return STRING;
        if (lNum && rNum) {
          // 字面量边界：除零与溢出在编译期判定（附录 E：常量折叠在编译期）
          const lv = literalNumber(node.left);
          const rv = literalNumber(node.right);
          if ((op === '/' || op === '%') && rv === 0) {
            diag('DIVISION_BY_ZERO', 'type', 'division by zero', node.right.span);
          } else if (lv !== null && rv !== null) {
            const r = applyArithmetic(op, lv, rv);
            if (r !== null && !Number.isFinite(r)) {
              diag('NUMERIC_OVERFLOW', 'type', 'arithmetic result is not finite', node.left.span);
            }
          }
          return NUMBER;
        }
        diag('TYPE_OPERATOR_ERROR', 'type', 'operator requires number operands (string + string for concatenation)', node.span);
      }
      return op === '+' ? unionOf([NUMBER, STRING]) : NUMBER;
    }
    // 关系比较：< <= > >=（A.3 只定义 number；其余静态可定组合按留白拒绝）
    if (definitelyKnown(lt) && definitelyKnown(rt) && (!definitelyNumber(lt) || !definitelyNumber(rt))) {
      unspecified('arithmetic', node, lt, rt, 'type');
    }
    return BOOLEAN;
  }

  /**
   * 静态可定 = 不含 unknown/any（union 逐成员判），即附录 A 静态通道的准入门。
   * union 用 every 而不是 some：只要还有一支说不清，整体结论就不能当既成事实写进诊断
   * （否则同一份源码在 Schema 齐备与缺失的环境里会给出不同码名，违反 §18.5 一致性）。
   * 消费点：walk 的 Unary 分支、walkBinary 的每个门类，以及 unspecified 的调用前提。
   *
   * @param t 待判定的推导结果；array / object 的「内部还有 unknown」不在本谓词管辖内，
   *        它只看类型本身的 kind（元素类型留待更深的逐位判定）
   * @returns true = 可以据 §9.2 的词表直接判「未定义组合」；false = 交给运行期 dynamic 通道
   */
  function definitelyKnown(t: TypeRef): boolean {
    if (t.kind === 'unknown' || t.kind === 'any') return false;
    if (t.kind === 'union') return t.members.every(definitelyKnown);
    return true;
  }
  /**
   * 「恒为 number」谓词：原始类型逐值判 name，union 要求全部成员都是 number（空集判 false）。
   * 与 definitelyKnown 配对使用，构成 §13.2 规则 8 的分流判据——
   * 「已知且非 number」才允许在编译期报 TYPE_OPERATOR_ERROR / UNSPECIFIED_SEMANTICS，
   * 未知（含 any / unknown）必须放行给解释器按实际值判定，不得用告警兜底（§1.3 留白规则）。
   *
   * @param t 操作数的静态类型
   * @returns true = 该类型的每个成员都只能是 number，可安全套用 A.3 的算术行
   */
  function definitelyNumber(t: TypeRef): boolean {
    if (t.kind === 'primitive') return t.name === 'number';
    if (t.kind === 'union') return t.members.length > 0 && t.members.every(definitelyNumber);
    return false;
  }
  /**
   * 「恒为 string」谓词，与 definitelyNumber 对称：原始类型逐值判，union 要求每个成员都是 string。
   * 唯一消费点是 walkBinary 的加法门类——两侧皆 string 才允许 A.3 的显式拼接；
   * 一 string 一 number 属未定义组合（不做隐式字符串化），报 TYPE_OPERATOR_ERROR 并建议模板或 concat()。
   * 空 union 判 false：与 definitelyNumber 保持同一条保守规则，避免把「无成员」当成「已知」。
   *
   * @param t 操作数的静态类型
   * @returns true = 任何取值都是 string；array / object / promise / null / undefined 恒 false
   */
  function definitelyString(t: TypeRef): boolean {
    if (t.kind === 'primitive') return t.name === 'string';
    if (t.kind === 'union') return t.members.length > 0 && t.members.every(definitelyString);
    return false;
  }

  /**
   * 把「纯字面量链」折成一个数，供编译期的除零与溢出判定取操作数
   * （附录 E：`1 / 0` 走编译期通道、`x / 0` 走执行期通道，同码不同腿）。
   * 只认两种形态：Literal(number) 直取，Unary(+/-) 递归一层再取负——§4.2.3 规定 Lexer 不产负字面量，
   * `-1` 是 Unary(-) 套 Literal(1)，不在这里折回去就会漏掉 `-1 / -1` 这类静态可判的组合。
   * 刻意不做的事：不折算术表达式、不做常量传播与变量求值（优化器未排期，ADR-0001 §3）。
   *
   * @param node 待折的操作数节点
   * @returns 折出的 double（字面量必为有限数，§4.2.3 已排除 NaN / Infinity）；
   *          含任何非字面量成分时返回 null，调用方据此跳过编译期算式判定
   */
  function literalNumber(node: ExpressionNode): number | null {
    if (node.kind === 'Literal' && typeof node.value === 'number') return node.value;
    if (node.kind === 'Unary' && (node.operator === '-' || node.operator === '+')) {
      const v = literalNumber(node.argument);
      if (v !== null) return node.operator === '-' ? -v : v;
    }
    return null;
  }

  /**
   * 编译期的纯算术求值，唯一用途是判「静态结果是否有限」，不产出值、不写回 AST（第一阶段不做常量折叠）。
   * 语义贴住附录 A.3：余数符号跟被除数（`-7 % 3` 得 -1，与 JS 一致）、除零返回 null 而不是
   * Infinity / NaN（§9.1 规则 2 禁非有限值）。default 分支是为了挡住调用点误传比较符。
   *
   * @param op 五种算术运算符之一（加 减 乘 除 取余）；其余取值按「算不出」处理
   * @param a 左操作数，必须来自 literalNumber（否则没有静态可算的值）
   * @param b 右操作数，同上；为 0 时本函数拒绝计算，除零诊断由调用方按附录 E 的 right 归属另报
   * @returns 计算结果（可能是非有限数，调用方用 Number.isFinite 折成 NUMERIC_OVERFLOW）；
   *          除零或未知运算符返回 null，语义是「给不出静态结论」而不是「结果是零」
   */
  function applyArithmetic(op: string, a: number, b: number): number | null {
    switch (op) {
      case '+': return a + b;
      case '-': return a - b;
      case '*': return a * b;
      case '/': return b === 0 ? null : a / b;
      case '%': return b === 0 ? null : a % b;
      default: return null;
    }
  }

  /**
   * 静态类型是否可能取到同一个值——A.2 相等比较的「恒假」判据，只为 walkBinary 那条 warning 服务。
   * 规则：union 任一支重叠即算重叠；两侧原始类型同名重叠；null 与 undefined 互为重叠
   * （对应 `==` / `!=` 的宽松腿，A.2 把两者判等，故不能报恒假）；
   * 其余落到「kind 相同即重叠」——object 与 object、array 与 array 一律放过，不递归比元素与属性，
   * 因为误判「恒假」的代价是把合法表达式说成错，漏判只是少一条告警（保守方向）。
   * 已知副作用：`null === undefined` 也走同一条 nullish 腿，严格相等下不会被提示。
   *
   * @param a 左操作数的静态类型（已假定两侧都过 definitelyKnown，否则调用方不判）
   * @param b 右操作数的静态类型
   * @returns true = 无法证明恒假（放过，不产诊断）；false = 值域不相交，调用方产出 TYPE_MISMATCH warning
   */
  function typesMayOverlap(a: TypeRef, b: TypeRef): boolean {
    if (a.kind === 'union') return a.members.some(m => typesMayOverlap(m, b));
    if (b.kind === 'union') return b.members.some(m => typesMayOverlap(a, m));
    if (a.kind === 'primitive' && b.kind === 'primitive') {
      if (a.name === b.name) return true;
      /**
       * 「空值一族」判据，是 typesMayOverlap 里 A.2 宽松相等那条腿的谓词。
       * 只认这两个原始类型名：0 与空串在 A.1 里是 falsy，但它们是合法值、不与 null 折叠。
       * @param n primitive 的 name（string / number / boolean / null / undefined 之一）
       * @returns true 表示 null 或 undefined——相等比较时两侧可跨这一族重叠
       */
      const nullish = (n: string) => n === 'null' || n === 'undefined';
      return nullish(a.name) && nullish(b.name); // == 的 null≈undefined 宽松点
    }
    return a.kind === b.kind;
  }

  // ---------- 执行 ----------

  const rootScope: Scope = { params: [], paramTypes: new Map(), mutables: new Set<string>(), inLambda: false };
  const inferredType = walk(ast, [rootScope]);

  // profile 结果约束（A.1 condition / §11.4 validator）
  if (profile === 'condition' && inferredType.kind !== 'unknown' && inferredType.kind !== 'any') {
    if (!isAssignable(inferredType, BOOLEAN)) {
      diag('TYPE_MISMATCH', 'type', 'condition profile requires a Boolean result (no truthy fallback)', ast.span);
    }
  }
  if (expectedType && inferredType.kind !== 'unknown' && inferredType.kind !== 'any') {
    if (!isAssignable(inferredType, expectedType)) {
      diag('TYPE_MISMATCH', 'type', 'expression type does not match expectedType', ast.span, { expected: expectedType.kind, actual: inferredType.kind });
    }
  }

  /**
   * §9.1 规则 6 的编译期拦截（"注册校验与编译检查各拦一次"的后一半）。
   *
   * 三个被检面正是规则 6 点名的非法位置，注册侧管不到它们：
   *   ① expectedType——来自 §11.1/§11.4 的绑定约束，属结果约束位而非函数签名；
   *   ② inferredType——表达式推断结果。Schema 里的非法腿会经 schemaTypeAt 流进推导结果，
   *      所以这一档同时兜住"宿主把 function/promise 声明进了变量 Schema 且被表达式读到"的形态；
   *   ③ 本次实际用到的命名空间的 Schema 根——即使表达式没读到那条非法声明，Schema 本身也不得含它。
   *      只查 namespacesUsed 而非全部命名空间：Core 经 provider.schema(ns) 惰性取 Schema，
   *      未被引用的命名空间不在本趟编译的判定面内（查它等于对无关数据做准入判定）。
   * 码取 TYPE_MISMATCH（附录 E 归 type 阶段、span 归属 badOperand），不新增错误码：
   * 这是"声明的类型不该出现在这个位置"，与既有类型不符诊断同族；details.locus 指出是哪一面，
   * 供配置界面分诊（三面共用一码，靠 locus 区分，不靠 message 字符串匹配）。
   * 刻意放在 expectedType 约束**之后**：先给出"类型不符"的具体结论，再补"声明位置非法"，
   * 两条诊断并存时消费方能同时看到不匹配与非法声明，而不是被后者掩盖前者。
   */
  if (expectedType && hasSignatureOnlyLeg(expectedType)) {
    diag('TYPE_MISMATCH', 'type', 'expectedType must not declare function/promise legs (value position)', ast.span, { locus: 'expectedType' });
  }
  // 1.2.0：函数成为一等值——DSL 箭头产出的 function 腿是合法推断结果（登记在 dslFunctionTypes），
  // 这里只拦"外来的"（Schema 声明的）function 腿与任何 promise 腿，冻结用例仍由本支覆盖。
  if (hasForeignSignatureLeg(inferredType)) {
    diag('TYPE_MISMATCH', 'type', 'inferred type must not contain function/promise legs (value position)', ast.span, { locus: 'inferredType' });
  }
  for (const ns of namespacesUsed) {
    const root = scope.schema(ns);
    if (root && hasSignatureOnlyLeg(root)) {
      diag('TYPE_MISMATCH', 'type', 'context schema must not declare function/promise legs (value position)', ast.span, { locus: 'schema', namespace: ns });
    }
  }

  // Profile 级纯度（§4.5.3）与未声明 Schema 版本的命名空间
  if (profile === 'async-read') {
    purityHits.push({ pos: -1, reason: 'profile-async' });
  }
  for (const ns of namespacesUsed) {
    if (scope.version(ns, []) === undefined) {
      purityHits.push({ pos: nodePos.get(ast.id) ?? 0, reason: 'unversioned-scope' });
    }
  }

  // 纯度数组形状（F-79）：按先序位次升序；同位次 function 变体按注册名字节序；去重
  purityHits.sort((a, b) => a.pos - b.pos || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0));
  const seenReasons = new Set<string>();
  const purityReasons: PurityReason[] = [];
  for (const h of purityHits) {
    if (!seenReasons.has(h.reason)) { seenReasons.add(h.reason); purityReasons.push(h.reason); }
  }

  // 成本估算（D.2）：steps = 节点数 + Σ 回调次数 × 体节点数；cost = Σ def.cost + 回调 × 体成本
  let steps = countNodes(ast);
  let functionCost = 0;
  let callbacks = 0;
  for (const [callId, def] of resolvedCalls) {
    functionCost += def.cost;
    if (def.higherOrder) {
      const callNode = findNode(ast, callId);
      if (callNode && callNode.kind === 'Call') {
        for (const idx of def.higherOrder.paramIndexes) {
          const arg = callNode.arguments[idx];
          if (arg && arg.kind === 'ArrowFunction') {
            const n = Math.min(def.higherOrder.maxInvocations, input.maxCallbackInvocations);
            const bodyNodes = countNodes(arg.body);
            steps += n * bodyNodes;
            callbacks += n;
            let bodyCost = 0;
            for (const bn of preorder(arg.body)) {
              const bd = resolvedCalls.get(bn.id);
              if (bd) bodyCost += bd.cost;
            }
            functionCost += n * bodyCost;
          }
        }
      }
    }
  }

  return {
    diagnostics,
    dependencies: [...deps.values()],
    namespaces: [...namespacesUsed],
    requiredCapabilities: [...capabilities],
    inferredType,
    pure: purityReasons.length === 0,
    purityReasons,
    // 冻结成本三元组：engine 的三处消费点（compileInternal 装配产物、loadArtifact 复校回填、
    // analyze 公共方法）都把本对象**按引用**交出去，而产物侧声明是 readonly estimatedCost。
    // 不冻结的话，宿主拿到 analysis 后改一个 steps 就能连带改掉「只读」产物的读数，
    // §4.5 的绑定字段与 §13.3 的观测口径同时失真（readonly 只挡类型层，挡不住共享引用）。
    // 冻结在生产端而不是三个消费端各冻一次：同一对象只冻一次即对全部引用生效，
    // 也避免"某条路径漏冻"这种随调用点增减而复发的缺口。
    estimatedCost: Object.freeze({ steps, functionCost, callbacks }),
    resolvedCalls,
    lambdaSpecs,
  };
}

/**
 * 按 NodeId 反查节点，走 childrenOf 这条全文唯一的子节点口径（§4.4.3，不得另写一套遍历）。
 * 调用点在 analyze 的成本估算段：从 resolvedCalls 的键（Call 节点 id）找回节点本体，
 * 好取它的实参与 lambda 体节点数（D.2）。代价是每次 O(节点数)；未建 id→节点索引，
 * 索引属 §8.4 缓存与优化器的第三阶段交付（ADR-0001 §3），第一阶段规模由 maxAstNodes 兜住。
 *
 * @param root 搜索起点，调用方传整棵 AST 根
 * @param id 目标 NodeId（createIdFactory 产出，只承诺本次编译内稳定，§4.4.1 不变量 8）；
 *        跨产物传入只会得到 null，不会串到别人的节点
 * @returns 命中的节点；未命中返回 null，调用方必须判空后再取字段
 */
function findNode(root: ExpressionNode, id: string): ExpressionNode | null {
  if (root.id === id) return root;
  for (const c of childrenOf(root)) {
    const r = findNode(c, id);
    if (r) return r;
  }
  return null;
}