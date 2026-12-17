/**
 * 编译产物契约（§4.5 / §4.5.1 / §4.5.3，F-44/F-67/F-79）。
 * 绑定八项：languageVersion / compilerVersion / runtimeVersion / profile /
 * registryFingerprint / policyFingerprint / contextFingerprint / sourceHash。
 * 纯度六值封闭枚举与载荷形态在此冻结；_purityPayloadLint 是行数对账的类型层证人。
 */
import type { ExpressionProfile, NodeId, TypeRef } from '../types';
import type { ExpressionNode, NodePath } from '../ast/nodes';
import type { Diagnostic } from '../errors/diagnostic';
import type { DependencyDescriptor } from '../dependency/tracker';

/**
 * §14.1 版本常量（Core 自证，宿主不可注入）。
 * COMPILER_VERSION 1.1.0（第三阶段批 1）：新增实参静态核对 warning，编译结论的 diagnostics 面
 * 变化（success 面与求值结果不变）——§14.1「改变产物结构或编译结论 = Minor/Major」取 Minor；
 * RUNTIME_VERSION 不动（运行期语义零改动，金样逐字段全等）；CORE_VERSION 随本次发布聚合升位
 * （§14.1：同一包版本内三项实现版本不得各自漂移）。
 * CORE_API_VERSION 1.1.0（第三阶段批 2）：BudgetConsumer 增 markCacheHit 方法 + cache/ 键构造器
 * 新导出——新增可选项 = Minor（§14.1）；ExecutionStats 九项字段集不变。
 * 1.2.0（DSL 函数值 + const 声明）：语法面新增 `const name = value; body` 与 `=` / `;` 标点，
 * AST 新增第 14 种节点 `Let`；编译结论变化——值位置的箭头函数由 `LAMBDA_NOT_ALLOWED` 改为
 * 函数值类型推导（注册函数实参位的箭头仍报该码）——按 §14.1 取 Minor 升 compilerVersion；
 * 运行期新增 Let 求值、闭包句柄与闭包调用通道，新写法可得出结果（旧写法结果不变）⇒
 * runtimeVersion 按 §14.1「任一表达式的结果可能变化」升位 1.1.0；公共类型面新增导出
 * `LetNode` 与 `NodeKind` 成员 ⇒ coreApiVersion 1.2.0；包发布版本聚合升位 coreVersion 0.3.0。
 * 1.3.0（let 可变绑定、块语句/return、while 循环、throw/try/catch、递归函数与函数值属性协议）：
 * 语法面新增 `let` 声明、赋值表达式、块 `{ ...; return ... }`、`while`、`try/catch`、`throw`；
 * AST 新增 6 种节点（Var/Assign/Seq/While/Try/Throw，NodeKind 共 20 种）；编译结论变化——
 * 对不可变绑定赋值报 UNSPECIFIED_SEMANTICS、赋值类型不符报 TYPE_MISMATCH、函数值属性协议仅放行
 * length/name ⇒ 按 §14.1 取 Minor 升 compilerVersion 1.3.0；运行期新增 6 节点求值、DslThrow 信号与
 * 函数值属性访问，新写法可得出结果（旧写法结果不变）⇒ runtimeVersion 升位 1.2.0；公共类型面新增
 * 7 个节点类型导出（含 1.2.0 的 LetNode）与 accessorGet 可选解析器参数 ⇒ coreApiVersion 1.3.0；
 * 包发布版本聚合升位 coreVersion 0.4.0。
 */
export const COMPILER_VERSION = '1.3.0';
export const RUNTIME_VERSION = '1.2.0';
export const CORE_API_VERSION = '1.3.0';
export const CORE_VERSION = '0.4.0';

export type PurityReasonCode = 'function' | 'async' | 'dynamic-path' | 'lambda' | 'unversioned-scope' | 'profile-async';

export type PurityReason =
  | `function:${string}`
  | `lambda:${NodePath}`
  | 'async' | 'dynamic-path' | 'unversioned-scope' | 'profile-async';

export type PurityPayload = Record<PurityReasonCode, 'name' | 'path' | 'none'>;

// 断言行（F-77 纪律）：六码逐给值，少键/多键都报错。
export const _purityPayloadLint: PurityPayload = {
  'function': 'name', 'lambda': 'path',
  'async': 'none', 'dynamic-path': 'none', 'unversioned-scope': 'none', 'profile-async': 'none',
};

/**
 * 编译产物信封（§4.5 是本载体的全文唯一定义点）：一次 compile 成功后的全部静态结论，含 §4.5.1
 * 冻结的绑定八项与产物标识，既是配置期与运行期之间唯一的可传递对象，也是 §4.4.2 加载复校、§7.6.1 Worker 投递、
 * §14.1 落库缓存的共同契约面。装配点只有两处——engine 的 compileInternal（源码通道）与 loadArtifact
 * （外部通道），二者字段口径逐一对齐，别处拼装的对象在 loadArtifact 处按 ARTIFACT_INVALID 拒绝。
 * 消费方分三层：执行期 checkBindings 读绑定项里的三个版本与三枚指纹加 profile（sourceHash 不复查，
 * 见该字段注）、解释器只读 ast 与 profile、平台侧读 dependencies 与 requiredCapabilities 这类静态
 * 结论（§8.3 规则 2）。所有字段声明为 readonly 且整体
 * 不做 Object.freeze：只读性目前是类型层承诺加调用方约定，跨边界复制由 §4.4.2 的重新装配承担。
 */
export interface CompiledExpression {
  /**
   * 产物的**结构**版本轴，唯一取值 `'1'`；与 §7.6.1 的 protocolVersion 互不推导、各自升位
   * （F-72 的四象限判定），也与绑定项里的实现版本互不顶替（§4.5.1 末段）。
   * 由 compile 以常量写入、loadArtifact 第 ② 项判等，不等于即 ARTIFACT_INVALID（details.field
   * = 'artifactVersion'）。字面量类型让"写成 '2'"在类型层不可编译（附录 G.4 T2-WORKER-08 ①）：
   * v1 发布后字段增删必须按 §14.2 Major 升位，而不是让实现自行兼容旧形状。
   */
  readonly artifactVersion: '1';
  /**
   * 产物的标识：compile 取 `CompileOptions.expressionId`，缺省走引擎 idFactory
   * （无注入时为 `id-` 加实例内递增十进制数，与 executionId 共用同一计数器，故只在本实例内唯一）。
   * 消费方在运行期：createContext 把它投影到 ctx.expressionId，evaluateAsync 用它与 tenantId 组成
   * §10.2 规则 4/9 的"当前有效执行"取代键；§8.3 的失效归因与 §13.3 审计也以它为锚。
   * Core 不做唯一性校验、也不用它做身份判定（analyses 按对象引用索引），所以同一份源码不传本字段
   * 重编译会得到不同值——落库场景必须由平台传 §14.1 `ExpressionDefinition.id` 保持稳定。
   */
  readonly expressionId: string;
  /**
   * 源码摘要：`sha256Hex(source)`，算法与长度由附录 D.4 冻结——SHA-256、输出 64 位小写十六进制，
   * 输入是源码这段 UTF-16 code unit 序列的 UTF-8 编码（落单代理折成 U+FFFD，口径与 security/sha256.ts
   * 的 utf8Encode 同源，摘要的字节与限额计量的字节不会各说各话）。
   * 绑定八项之一，进 §4.5.2 的编译缓存键；loadArtifact 第 ⑧ 项用它做自证：由信封里的 source
   * 现算再比对，不等即 ARTIFACT_INVALID（details.field = 'sourceHash'），于是"改源码不改摘要"的
   * 拼装形态无从通过。checkBindings 不复查它——执行期不重算摘要，语义由前一项复校一次性保证。
   */
  readonly sourceHash: string;
  /**
   * 源码原文，§4.5 末段"源码是持久化的事实来源"在本字段落地：AST 与产物都只是可重建缓存
   * （§14.1 末段禁止把产物当执行输入绕过 §4.4.2）。
   * 消费点有三处：analyze 用回扫原文定位计算键段的 span、engine 的 reanalyze 以它为输入重跑静态
   * 结论、loadArtifact 用第 ⑧ 项复算 sourceHash。解释器求值只读 ast，不读本字段，因此篡改它只会
   * 让加载复校与产物重建对不上，不会改变已入解释器的行为。
   */
  readonly source: string;
  /**
   * DSL 语言版本（§14.1 七类版本之一，绑定八项之一）：compile 原样写装配期的
   * `EngineOptions.languageVersion`——这是唯一可由宿主声明的版本项（§5.3 该字段注），
   * 于是同一份 Core 可以为不同 languageVersion 装配出互不复用的产物。
   * 消费点：checkBindings 与本引擎的装配值比对、loadArtifact 第 ⑦ 项、§7.6.1 init 握手、
   * §4.5.2 缓存键；任一不符一律 VERSION_MISMATCH（附录 E 归 artifact 阶段，不静默降级）。
   */
  readonly languageVersion: string;
  /**
   * 编译器实现版本：本文件顶部常量 COMPILER_VERSION，由 Core 自证、宿主不可注入
   * （§5.3 EngineOptions 刻意没有该槽位，能注入就等于能伪装成旧实现绕过 §4.5.1 的绑定校验）。
   * 它承载"词法/语法/类型推导与序列化形状"的变更轴；只改求值结果而不改编译结论的修复必须动
   * runtimeVersion 而不是这里（§4.5 该字段的分工说明），否则一次语义修复会错手作废全部编译缓存，
   * 且 §18.5 的差分报告分不清两类回归。消费点与上一项相同（checkBindings、第 ⑦ 项、握手、缓存键）。
   */
  readonly compilerVersion: string;
  /**
   * 解释执行语义版本（RUNTIME_VERSION 常量写入，§14.1 七类版本之一）：绑定八项的第八项，F-67 的
   * 落点。它回答的是"这份产物假设的是哪一套求值语义"，覆盖 A.4 短路返回操作数、A.7 数字最短表示、
   * A.8 求值序这类不动 AST 也不动类型的纯结果变更——没有它，产物缓存会在语义变更后继续复用旧条目
   * 且无人报错。
   * 消费点比 compilerVersion 多两处：Worker 的 ready 回显（两侧都比、各以本地常量为权威，
   * §7.6.1 规则 1）与 EngineStats.runtimeVersion 的只读投影。
   * §4.5.1 提醒：`recompile: true` 也消不掉不匹配（重算得到的就是当前值），所以"仅语义变更"必须
   * 走 §8.3 的产物失效流程，不得挂在 compilerVersion 上。
   */
  readonly runtimeVersion: string;
  /**
   * 本产物绑定的 Profile（§3.4 六档封闭：pure-sync / condition / template / transform / validator /
   * async-read），值是 CompileOptions.profile 的回显而非推导结果——它同时是安全边界的组成部分，
   * 所以被列为绑定八项。
   * 消费点：limitsFor(profile) 取附录 D.1 该列基线、analyze 的 condition 结果约束与 profile-async
   * 纯度判定、createContext 的 `input.profile !== expression.profile` 判据（不等 PROFILE_MISMATCH，
   * 附录 E 归 artifact、span 为 none）、loadArtifact 先按 ALL_PROFILES 校验取值域再重算指纹。
   */
  readonly profile: ExpressionProfile;
  /**
   * Parser 产出的 AST 根（§4.4 的十三种 kind 白名单，§4.4.1 项 4/5：不含宿主函数、闭包、Proxy，
   * 且 JSON 往返等价）。compile 写 parsed.ast，loadArtifact 写 parseNode 重建的副本——外部信封里的
   * 节点对象绝不会被直接采信。
   * 解释器与 analyze 都按 §4.4.3 的 childrenOf 唯一口径遍历它；节点计数与深度即 §4.4.2 第 ④ 项与
   * 编译面自检闸门的判定对象。不变量 7 的"对外只读"目前是类型层 readonly 加约定：本对象未做
   * Object.freeze，且与 WeakMap 里的分析结果共享同一棵树，改写节点会同时影响两者的结论。
   * 节点 id 只承诺本次编译内稳定（不变量 8），故任何外存字段都不得引用它（purityReasons 用 NodePath）。
   */
  readonly ast: ExpressionNode;
  /**
   * analyze 的类型结论（§9.2 的 TypeRef，取值恒在其封闭词表内）。第一阶段只做"Schema 已声明类型的
   * 最小推导"（ADR-0001 §3），推不出来时给 `unknown`——它是"未推出"的哨兵而不是"任意值"的放行，
   * 下游遇 unknown 必须走 §13.2 规则 8 的运行期 dynamic 通道，不得当作 any 免检。
   * 消费点：condition 与 expectedType 的 TYPE_MISMATCH 判定在 analyze 内就地完成，产物侧的值供编辑器
   * 提示、平台预检与 unwrapResult 的调用方参考；解释器不按它裁剪求值路径。
   * loadArtifact 用复算值覆盖信封同名字段，外部传来的推断结果不作可信输入。
   */
  readonly inferredType: TypeRef;
  /**
   * 宿主声明的期望类型（§11.1 绑定与 §11.4 validator 的结果约束），产物必须携带它才能在复检时判
   * TYPE_MISMATCH——§4.5 该行特意注明"不带就无法复检"。
   * 装配用条件展开：仅当 CompileOptions.expectedType 不为 undefined 时键才存在，所以缺省形态是
   * **键不存在**而非 undefined 值，`in` 判定与 JSON 往返都会看见这个差异。
   * 消费点：reanalyze 与 loadArtifact 把它作为 analyze 入参参与 §11.4 结果约束、unwrapResult 的
   * 期望腿。缺省即产物不做期望类型约束（profile 自带的结果约束仍生效，两者叠加而非互斥）。
   */
  readonly expectedType?: TypeRef;
  /**
   * 静态推出的依赖集（§8.1 的 DependencyDescriptor，access 恒 'read'）：analyze 期间按
   * (namespace, path) 归并、dynamic 取"或"折叠，顺序是**首次记录序**而非源码序（descriptor 无位置字段）。
   * 声明为可变的 DependencyDescriptor[]（照 §4.5 原形）且未冻结，调用方不得改写元素。
   * 消费方是平台侧：§8.3 规则 2 把它当 register() 的唯一静态输入，dynamic 项在运行期用
   * tracker.getDependencies() 的具体路径补边；Core 第一阶段不建图、不消费（ADR-0001 §3）。
   * 空数组合法，语义是"本表达式不读上下文"（纯函数运算），与"分析未跑"要按 success 区分。
   */
  readonly dependencies: DependencyDescriptor[];
  /**
   * 静态能力需求并集：analyze 把每个已解析函数的 `FunctionDefinition.requiredCapabilities` 收集去重
   * （§6.3.2 表达能力域标签，`read:<namespace>` 形式；`pure` 是声明属性，刻意不在本集合内）。
   * 标签按字符串精确匹配、大小写敏感、无前缀通配，`read:*` 不是合法取值。
   * 消费面：真正的准入在解释器逐调用点按 def 的标签与 grant.capabilities 求交集（§7.5 / §7.5.1
   * fail-closed），本字段只是平台侧授权预检与 §13.3 归因的静态视图，执行路径不复读它。
   * loadArtifact 用复算值覆盖，外部产物自带的清单不作准入依据。
   */
  readonly requiredCapabilities: string[];
  /**
   * 产物随附的诊断残留，取值域被装配点收窄为 **warning / hint 两档**：compile 写入的是
   * `diagnostics.filter(severity !== 'error')`，而 error 存在时整个 artifact 就是 null——
   * 这正是 §13.2 规则 5/8 的通道互斥性在字段上的体现，同一份产物不可能既带 error 又可执行。
   * loadArtifact 成功路径固定清空为 `[]`：外部产物的诊断不作可信输入，复检结论走 Result 的失败腿。
   * 可变数组、未冻结（§4.5 原形如此），编辑器应把它当只读视图。
   */
  readonly diagnostics: Diagnostic[];
  /**
   * Registry 快照指纹（D.4 冻结：输入含 name/version/params 类型串/patternPolicy/returns/pure/async/
   * trust/allowedProfiles/requiredCapabilities/cost/higherOrder/rpcProxy 按名字典序拼接）。
   * 由 compile 写 `options.registry.fingerprint`——宿主只能经 §6.4 注入快照，不能自带指纹值。
   * 消费点：checkBindings 与 ctx.registry.fingerprint 比对、loadArtifact 第 ⑦ 项、§7.6.1 握手、
   * §4.5.2 缓存键；不匹配一律 VERSION_MISMATCH。patternPolicy 与 rpcProxy 两项为何不可摘：见 D.4
   * 末段（收紧模式策略或跨边界可用性集合改变后仍判一致，等于绕过 §14.2 的影响分析）。
   * 实现体不入指纹，所以同版本改实现属契约违规（附录 G.4 T2-REG-01 的 CI 判据）。
   */
  readonly registryFingerprint: string;
  /**
   * 策略侧指纹：`SHA-256(canonicalSerialize({ policy: 快照指纹, profile }))`。
   * **刻意偏离 D.3 的完整输入集合**——D.3 还含 `CapabilityGrant.profile/namespaces/functions/
   * capabilities`，但 compile 阶段没有 grant（grant 在 createContext 才出现）且冻结的 CompileOptions
   * 没有该通道，取舍记录在 ADR-0002 第 2 条：grant 侧授权改由运行期 CapabilityView 交集强制
   * （fail-closed 不减弱），按授权等价类分片的缓存键属第三阶段交付。
   * profile 参与拼接是必需的：同一策略在不同档位下必须得到不同指纹，否则 §4.5.1 拦不住跨 Profile
   * 复用产物。消费点：checkBindings 用 `compilePolicyFingerprint(ctx.security, ctx.profile)` **现算**
   * 比对（ctx 上不存指纹字段，免得产物自带凭证绕过判定）、loadArtifact 第 ⑦ 项、§4.5.2 缓存键。
   * 禁止把 subjectId/userId/permissions/expiresAt 编进来（D.3 的规模约束，§4.5.2、§7.7）。
   */
  readonly policyFingerprint: string;
  /**
   * 上下文指纹（输入集合由附录 D.6 冻结）：namespace 名单排序后逐个取 schema 的 SHA-256 类型摘要，
   * **未声明 Schema 的命名空间编码为字面量 `'__none__'` 且不得跳过**——否则"新增一个声明"与
   * "什么都没变"会得到同一指纹，§5.4.1 的未知名结论就能跨上下文复用。
   * 编译期算自 compileScope：宿主未注入 `EngineOptions.scope` 时退化为 `policy.allowedNamespaces`
   * 加"全部未声明 Schema"（ADR-0002 第 1 条，本仓库为 compile 补的可选通道）。
   * 消费点：checkBindings 按**实际 ctx.scope 当场重算**（不一致 VERSION_MISMATCH，不静默降级）、
   * loadArtifact 第 ⑦ 项、§7.6.1 握手与 §4.5.2 缓存键。
   * 计算只走 namespaces()/schema()，绝不触发 read()（§5.4 规则 1）；变化只作废缓存与产物，
   * 不参与 §8.2 的反向依赖索引（D.6 第三条）。
   */
  readonly contextFingerprint: string;
  /**
   * 表达式级纯度结论（§4.5.3 沿 childrenOf 先序自底向上归约，初值 true、命中即 false；
   * **未知即不纯**）。写入值恒等于 `purityReasons.length === 0`，这个可判谓词在 loadArtifact 第 ⑥⑨
   * 项复校，违反判 ARTIFACT_INVALID（details.field = 'pure'）。
   * 它是 §4.5.2 结果缓存准入的唯一依据；原因串不进缓存键，只有本布尔进。
   * 第一阶段 Core 没有任何缓存，因此本字段在执行路径上无消费点，只是随产物外供的判定值
   * （ADR-0001 §3）——不要误读成"引擎已按它跳过求值"。
   */
  readonly pure: boolean;
  /**
   * 不纯原因清单，元素类型是 §4.5 的 `PurityReason` 封闭联合（六码见 PurityReasonCode，
   * 载荷形态见 PurityPayload；`'await'` 一类写不出来也不合法，F-79）。
   * 数组形状同样冻结：按触发节点在 childrenOf 先序中的位次升序，同位次按整串字节序，
   * 同一 (码名, 载荷) 只记一次，空数组当且仅当 pure 为真。lambda 载荷用 NodePath 而非 NodeId，
   * 同一源码重编译得到逐字节相同的文本（§4.4.1 不变量 8 只给 NodeId 一次编译内的稳定性）。
   * 消费面是失效归因、§13.3 审计与 §18.5 差分报告，不进缓存键；loadArtifact 三条复校
   * （闭集成员、与 pure 自洽、载荷形态），越界报 ARTIFACT_INVALID（details.field = 'purityReasons'）。
   */
  readonly purityReasons: readonly PurityReason[];
  /**
   * 附录 D.2 公式的**静态上界**，由 analyze 的成本段算出：steps = 节点数 + Σ(回调次数 × 体节点数)，
   * callbacks 每项取 `min(FunctionDefinition.higherOrder.maxInvocations, limits.maxCallbackInvocations)`，
   * functionCost = Σ def.cost + 回调 × 体内函数成本。单位分别是求值步、函数声明成本、回调次数，
   * 无运行期实测含义（实测走 ExecutionStats）。
   * 诚实说明：本仓库第一阶段没有任何准入判定读它——D.1 的额度由 ctx.budget 在实际消耗处判，
   * 设计方案也只在 §4.5 与本节声明该字段而未指定 Core 内消费点，它当前只供平台调度与观测。
   * 内层三个成员（steps / functionCost / callbacks）已在匿名成员注释批补齐，逐枚的公式、单位与
   * 不参与指纹的理由写在各成员自己的块注释里，本块只留总述，不复述以免两处措辞分叉。
   */
  readonly estimatedCost: {
    /**
     * 静态求值步上界：`countNodes(ast) + Σ(回调上界 × lambda 体节点数)`（附录 D.2 第一式），
     * 单位是「求值步」这一计数，不是毫秒（时间维度只有 limits.timeoutMs，D.1 末条的单位约定）。
     * 写入点是 analyze 尾部 D.2 成本段；engine 的 compileInternal 把 AnalysisOutput 的那个内联对象
     * **按引用**搬进本信封（不复制），但该对象在 analyze 产出时已 Object.freeze，
     * 所以本字段的 readonly 不再只是类型层承诺——经共享引用改写会在严格模式下抛 TypeError。
     * 不参与指纹与缓存键：§4.5.2 的编译缓存键逐项等于绑定八项，D.3 与 D.6 的输入集合里也没有成本项，
     * 结果缓存键只取 pure 布尔。它是外供给平台调度与 §13.3 观测的读数，第一阶段 Core 无任何判定读它。
     * reload 时重算：loadArtifact 的最后一项复校拿源码重跑 analyze，信封写的是复算值——外部产物自带的
     * estimatedCost 既不被读取也不被校验（§4.5.1 只冻结 pure 与 purityReasons 三条复校），
     * 篡改它不影响加载判定，也不会改变执行期实际扣减的步数（那走 ctx.budget.consumeStep）。
     * 保持匿名内联而不抽成命名 EstimatedCost：§4.5 与 §5.3 给的两处形状只差在内层可变性上
     * （产物侧内层三项 readonly、分析侧可写），抽一个公共名会把两种承诺并成一个，反而丢掉这条区分。
     */
    readonly steps: number;
    /**
     * 静态函数成本上界：`Σ def.cost + Σ(回调上界 × 体内函数 cost)`（附录 D.2 第三式），
     * 单位是 §6.2 FunctionDefinition.cost 的抽象成本单位，与 limits.maxFunctionCost 同尺（D.1 该列），
     * 因此可直接用于「这一档跑不跑得动」的调度筛除。与运行期 ExecutionStats.functionCost 不同源：
     * 后者由 consumeFunction 按实调逐次累加，异步排队也计（§10.2 规则 8），本字段无实测含义。
     * 现状偏差如实登记：展开只做一层——lambda 体内再出现高阶调用时，内层的 callbacks 项不乘外层回调次数，
     * 故嵌套场景下本值是下界而不是上界，与 D.2「每次求值计入」的口径不一致；steps 同理少算内层体的重计。
     * 不进指纹与缓存键、reload 时由复算覆盖，口径与上一项相同。
     */
    readonly functionCost: number;
    /**
     * 静态回调次数上界：每个合法 lambda 位置取 `min(higherOrder.maxInvocations, 入参
     * maxCallbackInvocations)` 后求和，单位是「次」。附录 D.2 的第二式还有第三项「输入集合长度」，
     * 编译期拿不到数组实长，本实现因此只做那两项的最小值，也未叠加 D.1 末条要求的
     * min(maxArrayLength, floor(maxSteps / 体节点数)) 折算——真实可达回调数只会更小，不会更大。
     * 它与执行期的两道判定相互独立：单次序号对 LambdaSpec.maxInvocations、累计对
     * limits.maxCallbackInvocations，越界分别报 LAMBDA_INVOCATION_LIMIT 与 EXECUTION_LIMIT，
     * 绝不静默截断聚合值；本字段不参与其中任何一道，也不进指纹与缓存键。
     */
    readonly callbacks: number
  };
}

/**
 * `engine.parse` 的返回载体（§5.3）：只覆盖流水线前两级（lex + parse），不碰 Registry、Scope 与策略，
 * 因此不跑 analyze——语义/类型/安全面的诊断（SEM_UNKNOWN_*、TYPE_MISMATCH 等）在本路径上不会出现，
 * 唯一例外是 lex 之前的源长闸门 SEM_SOURCE_TOO_LARGE（phase 'semantic'）。
 * 定位是编辑器输入中的语法高亮/红线（§12.1）与 §18.1 语法测试入口，
 * 与 compile 共用同一个 Parser，避免两套语法判据分叉。
 * 它不是可执行对象：要执行必须走 compile 或 loadArtifact。
 */
export interface ParseResult {
  /**
   * 语法树根；出现 error 级诊断时为 null（§5.3 该行原话），dispose 之后同样为 null。
   * 只有 warning/hint 时本字段仍可用——判"能否继续"必须按 severity 筛，按数组长度判会把
   * 合法但带提示的源码误拒。上限按 pure-sync 档取（解析面与能力无关，ADR-0002 第 7 条的保守方向）。
   */
  readonly ast: ExpressionNode | null;
  /**
   * 词法与语法阶段的诊断（phase 取 'lex' / 'parse'，附录 E 逐码冻结归属），顺序即产出序。
   * 全量回吐、不按 severity 裁剪，因此"非空"不等于失败；无问题时为空数组而非 undefined。
   * 源码超 maxSourceLength 时本载体只有一条 SEM_SOURCE_TOO_LARGE（phase 'semantic'、span 覆盖整段
   * 源码，附录 E 该行 span 归属为 whole）且不进入扫描；引擎已 dispose 则单条 ENGINE_DISPOSED
   * （phase 'artifact'，§5.3 生命周期：编译面用 artifact 桶）。
   */
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * `engine.compile` 的返回载体（§5.3）：§4.5 的产物信封 + 本次编译的全部诊断 + 缓存命中面。
 * 它是"编译失败也不抛异常"这一 §5.3 统一约定的具体载体之一：问题以 Diagnostic 数组外显，
 * 失败时 artifact 为 null，与 error 级诊断互斥成对出现（§13.2 规则 5/8）。
 * 消费方是配置期：CI 校验、表达式编辑器的保存动作、平台落库前的产物生成。
 */
export interface CompileResult {
  /**
   * 等价判据是"diagnostics 里没有 error 级项"（§5.3 该行原话），不是"数组为空"——warning 与 hint
   * 不影响本标志。engine 按它累加 compileRejected（dispose 的短路调用不计数）。
   * 为 false 时 artifact 必为 null，因此调用方拿不到"半个产物"，不存在两者需分别判的情形。
   */
  readonly success: boolean;
  /**
   * 成功时的产物信封（字段口径见本文件 CompiledExpression），失败为 null。
   * 非 null 即意味着：绑定八项已写入、五道短路闸（源长 / lex / parse / 产物尺度自检 / analyze）
   * 都无 error，
   * 且 §4.4.2 第 ④ 项那把尺（节点数与深度）已在编译面前置判过——所以本产物必能通过自己的
   * loadArtifact，不会出现"编译成功但落库后加载被拒"的恒假产物（前置闸的推导见 engine.ts
   * compileInternal 的产物尺度自检段）。
   * 同一引擎实例还会以它为键把分析结论记进 WeakMap，供后续 evaluate 复用，避免二次 analyze 漂移。
   */
  readonly artifact: CompiledExpression | null;
  /**
   * 本次编译的**全量**诊断（含 error 级），顺序即 §4.1 流水线的短路层级：源长 → lex → parse →
   * analyze，出现 error 的层级之后不再执行，因此不承诺报出全部后续问题（§13.2 规则 5：不拿半个
   * AST 猜语义）。与产物侧 `CompiledExpression.diagnostics` 的差别只在裁剪：这里保留 error。
   * 空数组表示完全干净，非空但全为 warning/hint 时 success 仍为 true。
   */
  readonly diagnostics: readonly Diagnostic[];
  /**
   * 缓存命中的层级：'none' 全算、'parse' 只复用 AST、'compile' 直接复用整份产物。
   * **第一阶段恒为 `'none'`**——编译缓存与 Parse 缓存按 §8.4 属第三阶段交付（ADR-0001 §3），
   * 每次调用都真编译；不要把"恒 none"误读成"缓存不生效"以外的判定信号。
   * 本字段不在 §4.5.2 冻结的缓存键清单（绑定八项）之内：它是观测面读数，不是产物绑定项。
   */
  readonly cacheHit: 'none' | 'parse' | 'compile';
}

/**
 * compile / validate / analyze 三个入口的共享输入（§5.3）：描述"按哪一套规则编译"，
 * 不描述上下文数据——第一阶段没有上下文通道，命名空间集与 Schema 一律来自引擎装配期的 scope
 * （缺省退化为策略白名单），该缺口与取舍见 ADR-0002 第 1 条。
 * 除 profile 必填外其余皆可缺省；本接口是纯输入载体，不参与产物绑定字段的推导以外的任何判定。
 */
export interface CompileOptions {
  /**
   * 必填（无默认值可退）：§3.4 六档之一，同时决定三件事——limitsFor 取哪一列附录 D.1 基线、
   * 函数 `allowedProfiles` 与构造白名单的准入、异步额度是否非零（同步五档恒 0，ADR-0002 第 7 条）。
   * 它是 §4.5.1 绑定八项之一：回显进产物 profile，执行期 createContext 与 checkBindings 据此拒绝
   * 跨档复用（PROFILE_MISMATCH / VERSION_MISMATCH）。
   * async-read 档还额外触发 §4.5.3 的 profile-async 不纯码——档位本身就让表达式不可缓存。
   */
  readonly profile: ExpressionProfile;
  /**
   * 期望的结果类型（§11.4 的 validator/绑定约束，§9.2 的 TypeRef），与 profile 自带的结果约束
   * **叠加**而非替代：condition 档先按 A.1 要求布尔，再逐项判 expectedType。
   * 不符即 analyze 出 TYPE_MISMATCH（phase 'type'，span 归属 badOperand，附录 E 该行）。
   * 为 undefined（缺省）时不做期望约束；`undefined` 与"传了 any"不等价——后者是显式放行，
   * 前者是未声明，产物侧 expectedType 键因此不存在。回显进产物并参与后续复检。
   */
  readonly expectedType?: TypeRef;
  /**
   * 产物标识：缺省由引擎 idFactory 生成（`id-` 加实例内递增计数，与 executionId 同源，只在本实例
   * 本进程内唯一）。§5.3 该行注的是"缺省由引擎生成（§14）"，即 §14.1 `ExpressionDefinition.id`
   * 才是稳定来源。
   * 落库或需要 §10.2 提交闸门正确取代旧执行的场景**必须显式传入**：同一表达式两次编译若各得新 id，
   * 取代键 `(tenantId, expressionId)` 就形同虚设。Core 不校验唯一性，也不拒绝重复值。
   */
  readonly expressionId?: string;
  /**
   * 变量 Schema 版本（§11.1 语义，对应 §14.1 数据表的 schemaVersion 列）。
   * **本实现不消费它**：§5.3 声明了字段却没给判据，编译面的 Schema 结论实际全部经 ScopeProvider 的
   * `schema()/version()` 通道进入推断、`unversioned-scope` 不纯码与 contextFingerprint（D.6、
   * ADR-0002 第 1 条），编译选项这一层传与不传产物完全相同。文档未冻结其独立作用，第一阶段如实登记
   * 为占位（差异见本轮报告）。
   */
  readonly schemaVersion?: string;
  /**
   * §4.5.1 的"绑定项不匹配时按配置重编译"开关：true 允许重编译，false（缺省语义）直接失败且
   * **不得静默降级**。
   * **本实现不消费它**：第一阶段既无编译缓存也无产物缓存（ADR-0001 §3），checkBindings 与
   * loadArtifact 遇版本或指纹漂移一律 VERSION_MISMATCH 拒绝，不存在"重算一条"的分支——即 false
   * 的行为被无条件采用。§4.5.1 同时提醒：即便将来接上缓存，`recompile: true` 也消不掉纯语义变更
   * 造成的不匹配（重算得到的就是当前值）。
   */
  readonly recompile?: boolean;
}

/**
 * validate 的入参（§5.3）：继承 CompileOptions 的全部字段与含义，只多一个"停在第几级"的档位。
 * 存在理由是编辑器输入中要能只做语法检查（§12.1），而实现刻意让 validate 复用 compile 的
 * compileInternal，使"validate 干净 ⇒ compile 也干净"成为结构事实而不是两套判据的巧合一致。
 * 返回值是 `readonly Diagnostic[]` 而非 CompileResult：校验面不产产物，也不报 cacheHit。
 */
export interface ValidateOptions extends CompileOptions {
  /**
   * 流水线的停止档位：'parse' 走 parse() 分支，只到词法与语法层（不跑 analyze，故无语义/类型/安全面
   * 诊断，唯一例外仍是源长闸门那条 SEM_SOURCE_TOO_LARGE）；
   * 'compile' 与 'full' 走同一条全链（lex → parse → analyze → 产物装配，随后丢弃信封只回诊断）。
   * 缺省等价于全链。**第一阶段 'compile' 与 'full' 无可观测差别**——§5.3 未给 'full' 定义额外判据
   * （无缓存预热、无优化器，ADR-0001 §3 的延期项），实现只显式识别 'parse' 这一个值；
   * 自造第四种取值不会报错，只会落到全链分支。
   */
  readonly stage?: 'parse' | 'compile' | 'full';
}

/**
 * `engine.analyze` 的返回载体（§5.3）：与 compile 共享同一条 compileInternal，因此诊断集与静态结论
 * 完全同源（§4.5.3 明令"同一算法单一实现"，否则诊断与缓存准入会分叉），差别只在**不产产物信封**。
 * 面向依赖预取与编辑器提示这类"只要结论不要产物"的调用点。
 * 永不抛异常：编译不成立时返回保守空结论（空集 + unknown + pure=false + 全零成本）并带完整诊断，
 * 调用方必须按 diagnostics 判成败，不能按字段是否为空判。
 */
export interface ExpressionAnalysis {
  /**
   * 静态依赖集（§8.1 的 DependencyDescriptor），与产物的同名字段同值同序（首次记录序）。
   * 消费方是平台侧的预取与 §8.3 建图输入；解析或分析失败时为空数组哨兵，
   * 含义是"没有结论"而不是"无依赖"，须结合 diagnostics 判读。
   */
  readonly dependencies: readonly DependencyDescriptor[];
  /**
   * 本表达式实际引用到的**已注册**命名空间根名集合（§3.3 注册面，去重），顺序是分析期间的
   * **首次使用序**而非字典序——需要稳定文本的场合（差分、落库）请自行排序，别误当已规范化。
   * 未注册名不入本集合，它们在 analyze 处报 SEM_UNKNOWN_NAMESPACE（§5.4.1 步骤 4），裸标识另有
   * SEM_UNKNOWN_IDENTIFIER 一条路。消费方是平台侧的预取范围与失效订阅；本字段不参与
   * contextFingerprint（那个算自 Provider 的 namespaces() 全清单，D.6），所以实际用到的只是其子集。
   */
  readonly namespaces: readonly string[];
  /**
   * 静态能力需求并集（§6.3.2 表达能力域标签，`read:<namespace>` 形式，字符串精确匹配、大小写敏感、
   * 无 `read:*` 通配）。与产物同名字段同值；真正的准入在运行期按 grant.capabilities 求交集
   * （§7.5、§7.5.1 fail-closed），本值是平台侧授权预检与观测输入，不改变执行判定。
   * 失败哨兵为空数组（同 dependencies 的"无结论 ≠ 无需求"）。
   */
  readonly requiredCapabilities: readonly string[];
  /**
   * §9.2 的类型推断结论，与产物 inferredType 同值。第一阶段只有 Schema 已声明类型的最小推导
   * （ADR-0001 §3）：`unknown` 表示"未推出"，须走 §13.2 规则 8 的运行期 dynamic 通道，
   * 不得当成 `any` 免检；Schema 缺失也不会被默认放宽为 any（§10.1 项 4）。
   * 分析未跑起来时的哨兵同样是 unknown，因此判成败只看 diagnostics。
   */
  readonly inferredType: TypeRef;
  /**
   * §4.5.3 的表达式级纯度归约结果，与产物 pure 同值同算法（未知即不纯，宁可少缓存不可错缓存）。
   * 消费方是结果缓存准入与失效归因；Core 第一阶段无缓存，故此处只是外供判定值。
   * 失败哨兵固定为 false——保守方向与"未知即不纯"一致，不会因分析失败而误判可缓存。
   */
  readonly pure: boolean;
  /**
   * 附录 D.2 的静态成本上界（steps / functionCost / callbacks 三读数的含义见 CompiledExpression
   * 的同名字段）。与产物侧的唯一差别是形状：这里内层成员不带 readonly（§5.3 原形），且刻意
   * 不冻结，调用方可就地调整后再送调度器。
   * 分析未跑起来时为三项全 0 的哨兵——0 表示"无估算"，不是"零成本"，别拿它做过额度判定。
   */
  readonly estimatedCost: {
    /**
     * 附录 D.2 第一式的静态步数上界（节点数加各回调上界乘以体节点数），计数单位、非毫秒，
     * 算法与 CompiledExpression.estimatedCost.steps 完全同源同值。本载体单列三点差别：
     * ① 内层成员不带 readonly 且未冻结，是 §5.3 声明的原形，意图是宿主可就地调整后再送调度器；
     * ② engine.analyze 与 compile 共用一次 compileInternal，返回的本对象与产物里那份是同一引用，
     * 在此改写会连带改掉产物中「只读」的读数——只读性目前纯靠类型层约束；
     * ③ 分析没跑起来时是三项全 0 的保守哨兵，0 读作「无估算」，不得当成「零成本」去过任何额度判定。
     * 不参与 §4.5.2 的两类缓存键与 D.3/D.6 指纹；本载体不落库、不跨 Worker 投递，因此不存在 reload 复校。
     */
    steps: number;
    /**
     * 静态函数成本上界，单位是 §6.2 的 cost 抽象单位、口径同产物侧同名字段（一层展开，嵌套高阶不放大）。
     * 与产物侧的实际差别只有可写性：analyses 那张 WeakMap 里存的 analysis 与本返回值同源，宿主调完
     * analyze 再改本数字，改的就是引擎随后复用的那份。reanalyze（evaluate 未命中缓存时现场补算）会整体
     * 换掉 WeakMap 里的 analysis 对象，但**不会回写产物的 expr.estimatedCost**，两者自此各说各话——
     * 现状如实登记，§4.5 未指定谁是权威。运行期实测值另有出处：ExecutionStats.functionCost。
     * 不参与指纹与缓存键；第一阶段 Core 无消费点。
     */
    functionCost: number;
    /**
     * 静态回调次数上界，单位「次」，逐 lambda 位置取 `min(higherOrder.maxInvocations,
     * AnalysisInput.maxCallbackInvocations)` 之和。缺附录 D.2 第二式的第三项「输入集合长度」：
     * 编译期推不出数组实长，该维度由运行期 consumeCallback 与实参长度兜住，因此本值是偏保守的上界。
     * 与执行期是「估算 vs 实调」关系：ExecutionStats.callbackInvocations 记实调，越限报
     * LAMBDA_INVOCATION_LIMIT（单次）或 EXECUTION_LIMIT（累计），本字段既不触发也不豁免任何拒绝。
     * 与另两项同为可写、同与产物共享引用；纯字面量表达式在这里取 0，那是合法读数而非失败哨兵。
     */
    callbacks: number
  };
  /**
   * 全量诊断（含 error 级），与同一次 compile 的 CompileResult.diagnostics 同源同序。
   * 与产物侧那条的分工：产物只留 warning/hint，本字段保留失败原因，供编辑器在拿不到产物时定位。
   * 引擎已 dispose 时为单条 ENGINE_DISPOSED（phase 'artifact'）配上述保守空结论。
   */
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * NodeId 生成器：一次编译产物内稳定（§4.4.1 不变量 8），确定性递增。
 * 调用形态是在每次 parse 前新建一个闭包计数器（engine 的 compile 与 parse 两条入口皆如此），
 * 于是同一份源码重编译得到同一串 id——purityReasons 的 lambda 载荷与 §4.4.3 的序列化、
 * 附录 G.3 的四端逐字段比对才有可比对象（§4.5.3 特意让载荷用 NodePath 而非 NodeId，是同一条纪律）。
 * 刻意不提供全局单例：跨产物共享计数会让第 n 次编译的节点 id 依赖历史次数，
 * 产物重建（§4.5 末段「AST 均可由源码重建」）与 golden vectors 随即失效。
 * id 只承诺本次编译内稳定，不承诺跨 compilerVersion 稳定，也不参与 §8.3 的失效定位。
 *
 * @returns 闭包工厂：无参调用，按调用次序返回 n1、n2 …（十进制、无前导零、无命名空间前缀），
 *          调用序即 Parser 的建节点序；不返回空串，也不保证与 expressionId 同形（后者由引擎另发）
 */
export function createIdFactory(): () => NodeId {
  let n = 0;
  return () => `n${++n}`;
}