/**
 * 安全策略与 Capability（§7.5 / §7.5.1，F-46/F-50/F-58/F-59/F-60/F-73）。
 * 有效授权 = 判定链各集合的交集；任何一层缺省都不得解释为「允许」（fail-closed）。
 * Profile 层只约束语法构造与函数，不约束命名空间与属性（F-73）。
 */
import type { ExpressionProfile } from '../types';
import { canonicalSerialize } from '../runtime/values';
import { sha256Hex } from './sha256';
import { makeError } from '../errors/diagnostic';
import type { ExpressionError } from '../errors/diagnostic';

/**
 * 字段级读取规则的声明单元（§7.5 属性行的载体）：一条规则描述"某命名空间下、哪种路径形状可读"。
 *
 * 三列都是附录 D.3 的指纹输入（经 canonicalRules 规范化后进 SHA-256），所以改任一列都必须同时
 * 递增 SecurityPolicy.policyVersion（F-58），否则 §7.5 规则"权限变化后使相关缓存失效"没有触发点。
 * 为什么不用字符串简写表达规则：字符串区分不了"精确路径"与含通配的模式串（§7.5 的字段注）。
 * access 只有 read 一值——写侧授权不在第一阶段判定链内（§5.4 规则 4 的判定单元是一次 read），
 * 运行期对非 read 取值一律拒绝（见 ruleMatches），不给"未知取值默认放行"留任何缝隙。
 */
export interface PropertyRule {
  /**
   * 该规则归属的命名空间字面名（§3.3 的注册名，如 page / form / env），由平台写进
   * SecurityPolicy.allowedProperties 或 CapabilityGrant.propertyRules，唯一消费点是 ruleMatches 的
   * 第一道与运算：与本次 read 的命名空间逐字符精确相等才有候选规则，不等则该层直接无候选。
   * 它刻意不作为 pathPattern 的首段表达（§7.5 语义条目：匹配对象是 path 部分，namespace 单独比对），
   * 于是 page 与 form 的规则天然互不污染，也不可能靠末尾的 ** 跨命名空间放行。
   * 空串没有"匹配任意命名空间"的特权语义，只是一个永不命中的字面名；本字段不做 NFKC 归一
   * （归一只发生在 parsePathPattern 的 atom 侧），也不做大小写折叠，全角异形的命名空间判为不同名。
   */
  namespace: string;
  /**
   * 路径模式串原文。语法由 F-50 冻结、F-60 补下标后缀产生式（产生式与非法形态见 parsePathPattern），
   * 合法形态如 rows、rows[*].age、rows.[*].age、page.**；判定对象是一次 Provider.read 的
   * **完整实际路径**（F-60，折叠口径见 §5.4 规则 4），不是路径前缀也不是末段键名。
   * 生命周期分两段：注册期由 validatePropertyRules 判语法，非法即 REGISTRY_INVALID（phase semantic、
   * 走 Result.error，装配侧转 EngineConfigError 的 provider-invalid）；运行期 ruleMatches 再解析一次，
   * 此时语法非法只折成"该规则不命中"，不再报错——装配缺陷不该泄漏成执行期故障。
   * 它是附录 D.3 的指纹输入之一（经 canonicalRules 按字面入哈希，既不判语法也不去重），所以改动其中
   * 任何一个字符都必须同时递增 policyVersion，否则 §7.5"权限变化使缓存失效"没有触发点。
   * 容器语义由本字段的形状承载且写死（§7.5）：只写 rows 仅授予"把整张表作为一个数组值取回"这一次
   * 读取，后代字段必须另有 rows.** 或精确形态；授权一条列表因此要写两个 pattern。
   */
  pathPattern: string;
  /**
   * 授权动作。契约上只有 'read' 一值：§7.5.1 判定链的属性行判的就是读取，写侧授权不在第一阶段范围内
   * （§5.4 规则 4 的判定单元是一次 read，ADR-0001 §3 未把写入授权列入 P0），因此它是常量位而不是开关位。
   * 消费点是 ruleMatches 的第二道与运算，并带一层绕过类型后的兜底：JS 侧构造或反序列化回来的规则若带
   * 'write' 等类型外取值，一律按 fail-closed 拒绝，绝不"不认识就当通过"。
   * 三个字段都进附录 D.3 的指纹输入，所以把它改成任何值（哪怕语义等价）都会改变指纹——这正是目的。
   */
  access: 'read';
}

/**
 * 平台侧静态策略的入参形状（§7.5）：由 `EngineOptions.policy` 在装配期提供，是 §7.5.1 判定链第一层的来源。
 *
 * 八个字段里只有五个参与 Core 判定：allowedNamespaces / allowedFunctions / allowedProperties /
 * maxExecutionTime / policyVersion。userId 与 permissions 属 RBAC 主体面——Core 不读、也不进
 * 附录 D.3 的指纹输入（进了就把缓存分片打回用户数级别，违反 §4.5.2），tenantId 只做 §7.7 的租户对账。
 * allowedFunctions 的缺省口径是**空集**而非"不限制"（§7.5.1 表），这是本节 fail-closed 的字面体现。
 * maxExecutionTime 落在超时行：与 ExecutionLimits（附录 D.1 基线）、limitsOverride 取最小值，
 * 平台配置只能整体收紧，放宽在装配期以 EngineConfigError 拒绝（§5.3 工厂注释，不做静默 clamp）。
 * 本类型八项全部可变；定稿形态是 §5.2 的 SecurityPolicySnapshot（F-69 的逐项差集见该接口注释），
 * 唯一构造入口是 freezePolicySnapshot，调用方不得手拼快照——手拼的 fingerprint 没有可信来源。
 */
export interface SecurityPolicy {
  /**
   * 策略所属租户，由平台在装配期随 EngineOptions.policy 提供（§7.7：租户 ID 必须来自可信平台上下文，
   * 不得由 DSL 自行指定）。装配期判非空字符串，缺失或空串直接 EngineConfigError 的
   * policy-missing-tenant——这是七类 reason 里唯一由本字段触发的两条之一。
   * 运行期唯一读取点是 createContext 的租户对账：input.tenantId 与 grant.tenantId 任一侧不等于
   * 本值即 CONTEXT_INVALID（details.field='tenantId'），不做静默改写也不降级放行。
   * 不进附录 D.3 的指纹输入：租户维度由缓存键的 tenant scope 单独承载（D.3 末段），
   * 编进指纹会让同一策略按租户数复制编译产物。
   */
  tenantId: string;
  /**
   * 审计归属用的终端用户标识：§7.5 的字段注明确它不参与授权判定，Core 全文没有读取点
   * （本实现同样只透传，不校验、不入快照），存在的理由是让平台在签发 CapabilityGrant 时有主体线索。
   * freezePolicySnapshot 按 §5.2 的逐项差集把它整枚丢弃，附录 D.3 也把它排除在指纹外——
   * 否则缓存规模变为用户数级别，正是 §4.5.2 要避免的基数爆炸。
   * §7.5 另有一条禁令：不得据此为每个终端用户构造引擎实例（引擎按租户/场景装配，§16.1）。
   */
  userId: string;
  /**
   * RBAC 主体权限清单，仅由平台在签发 Grant 时消费（§7.5 末条：Core 不负责登录与 RBAC 决策）。
   * Core 不读它——CapabilityView 的四个方法与附录 D.3 的指纹输入都不引用该字段，
   * freezePolicySnapshot 与 userId 一起把它剥掉。
   * §7.5 明令禁止用它反推能力标签：capability 的唯一授予面是 CapabilityGrant.capabilities，
   * 把本字段当第二个来源就是并集语义、属 fail-open（§6.3.2 末段同一条）。
   * 空数组与缺省同义，都表示平台没给该主体挂任何角色权限，对判定链没有任何影响。
   */
  permissions: string[];
  /**
   * 命名空间维度的平台侧上界，即 §7.5.1 判定链命名空间行的第一层（也是唯一策略层）输入，
   * 由平台在部署期/租户配置期写死。消费点有两处：freezePolicySnapshot 复制进快照，
   * 以及 createCapabilityView 入口与 grant.namespaces 求交——两侧都写了这个名字才算授权。
   * 缺省集合语义是**全拒**而不是"不限制"（§7.5.1 表"缺 allowedNamespaces：全部拒绝"）：本字段必填，
   * 但空数组会得到空交集，两种写法结论相同，这也是 F-46 fail-closed 的字面体现。
   * 元素是 §3.3 的注册名，判定按逐字符精确匹配（无通配、无大小写或 NFKC 归一）；
   * 集合本身另有一份按码元序排序的副本进附录 D.3 指纹（见 sortedSet），排序只服务指纹稳定性。
   */
  allowedNamespaces: string[];
  /**
   * 函数维度的平台侧上界，落在 §7.5.1 判定链函数行的第 2 环（第 1 环是语言层的
   * FunctionDefinition.allowedProfiles 加 §10.1 异步隔离，在 §6.4 注册快照处判，不在本类型）。
   * 消费点是 createCapabilityView 与 grant.functions 求交，交集结果被闭包捕获成 Set，
   * 之后的判定是 O(1) 查表；本字段不参与存在性判定（未注册函数报 UNKNOWN_FUNCTION）。
   * 缺省口径同样是**空集**而非"不限制"（§7.5.1 表"allowedFunctions 缺省视为空集"），
   * 于是空数组等于该引擎一个函数都调不了——包括 Core 内置的纯函数。
   * 元素是 §6.2 的注册名，逐字节匹配（函数是扁平名，带命名空间前缀的写法在解析层就报
   * UNKNOWN_FUNCTION，不会到这里）；重复声明不改变判定，但会改变指纹（sortedSet 刻意不去重）。
   */
  allowedFunctions: string[];
  /**
   * 字段级读取规则集合（属性行的策略层），本类型里**可选**，定稿形态在快照里变必填（§5.2 F-69）。
   * 判定消费点是 CapabilityView.canReadProperty 的策略层 some()：空集与 undefined 在判定层同义——
   * 都使属性维度全拒（§7.5.1 已删掉"仅允许根级读取"与"授容器即授字段"两条兜底）。
   * 两者的区别只在指纹与跨边界层：freezePolicySnapshot 用 `?? []` 把缺省落成显式空数组再逐条
   * Object.freeze，使快照与 Worker 复算时"未提供"没有第二种解释；数组本身保序（顺序只影响 some 的
   * 短路成本），指纹侧才按规范化文本排序（见 canonicalRules）。
   * 元素在进入判定点之前还要过 validatePropertyRules 的语法校验（非法即装配期 provider-invalid）；
   * 类型写 readonly 数组只挡顶层改写，所以冻结必须逐条浅拷贝再 freeze。
   */
  allowedProperties?: readonly PropertyRule[];
  /**
   * 策略侧超时上限，单位毫秒，落在 §7.5.1 超时/预算行的第 2 环（第 1 环是附录 D.1 的 Profile 基线
   * 与 EngineOptions.limits，第 3 环是流程级外层预算与 createContext 的 limitsOverride），
   * 各候选取最小值（runtime/limits.ts 的 effectiveLimits），且只作用于 timeoutMs 一个字段。
   * "某层写得比上游更宽"不是放宽而是没有收紧，取小即静默忽略该层、不抛错也不记诊断（§7.5.1 末段）；
   * 只有 EngineOptions.limits 超过 D.1 基线才算越权放宽，在装配期抛 EngineConfigError 的
   * limits-relaxed（ADR-0002 第 7 条）——本字段没有对应的校验点。
   * Core 不校验它的数值：给 0 或负数会让执行一进入控制点即 TIMEOUT，给 NaN 会让超时比较恒为 false、
   * 形同无超时（该后果写在 limits.ts 的参数注里），平台侧越界属装配缺陷。
   * 刻意**不在**附录 D.3 的指纹输入集合内：超时不改变产物的语义结论，改它不该使存量产物失效。
   */
  maxExecutionTime: number;
  /**
   * 策略版本号（F-58）：平台在部署期/租户配置期签发的**显式字段**，缺失或空串在装配期即
   * EngineConfigError 的 policy-version-missing（空串会让附录 D.3 的指纹退化成常量哈希，
   * §7.5"权限变化使缓存失效"从此没有触发点）。
   * 为什么必须是显式字段而不是从 allowed 集合派生哈希（§7.5 的字段注给了三条理由）：
   *   ① 它是"集合字面未变、策略口径已变"的唯一可见信号（收紧审批口径、改 pathPattern 的解释）；
   *   ② 它是 §14.1 七类版本里 policyVersion 的唯一来源，也是 §14.2"安全策略收紧必须做影响分析"的落点；
   *   ③ SecurityPolicySnapshot.policyVersion 是必填字段，没有它快照根本构造不出来。
   * 消费点：policySnapshotFingerprint 的第一项输入，并由 freezePolicySnapshot 原样透传进快照。
   * Core 不解释其格式（语义化版本或自增号都可），但平台每次改动策略必须同时递增它（§7.5 规则 4）。
   */
  policyVersion: string;
}

/** §5.2：静态策略不可变快照（7 项 = 8 − userId/permissions + fingerprint）。
 *
 * 位置：§5.3 引擎工厂在装配期由 freezePolicySnapshot 产出，之后随引擎实例常量存在，
 * 所以 §4.5.2 缓存键里的 policyFingerprint 在引擎生命周期内不变（§14.2 的稳定性前提）。
 * Worker / 服务端则从 §7.6.1 的 `init.policy` 直接收到已是快照的形态（F-59）——没有策略本体，
 * §7.5.1 判定链第 2 层就无从执行，只能退化成"grant 说什么就允许什么"，那是并集语义、属 fail-open。
 * 三个数组在这里由可选变必填：allowedProperties 的缺省必须显式写成空集，留 undefined 会让
 * §7.5.1 属性行重新出现"未提供算全拒还是算不限制"的分叉。
 * fingerprint 是策略侧自证指纹（附录 D.3 末段）：它既不等于 policyFingerprint，也不是后者的输入，
 * 更不得替代 policyFingerprint 参与缓存键；唯一用途是跨边界自证——接收侧按同规则重算并比对，
 * 不一致即拒绝装配/握手（本仓库装配期复算不符抛 EngineConfigError 的 policy-fingerprint-mismatch）。
 */
export interface SecurityPolicySnapshot {
  /**
   * 从 SecurityPolicy.tenantId 原样搬来的租户标识，是 §5.2 差集里"两侧同名同义、只收窄可变性"的标量之一。
   * 它是快照中唯一参与租户判定的字段：createContext 用它对账 input.tenantId 与 grant.tenantId，
   * 不等即 CONTEXT_INVALID（§7.7 禁止"租户 A 的引擎跑租户 B 的 grant"）。
   * §7.6.1 的 Worker 侧同一条对账以 init.policy 携带的本值为准（租户不单独传输，取自 grant.tenantId，
   * 不等按 ACCESS_DENIED）——该协议属第二阶段，第一阶段无触发点（ADR-0001 §3）。
   * 不进附录 D.3 的指纹输入：租户维度由缓存键的 tenant scope 承载。
   */
  readonly tenantId: string;
  /**
   * 策略侧命名空间上界的定稿形态：freezePolicySnapshot 以 Object.freeze 复制出新数组，
   * 因此调用方随后改原 SecurityPolicy 既不会改变本值，也不会影响在途执行（§7.5 规则 2）。
   * 消费点是 createCapabilityView 入口的一次交集运算（按本数组过滤 grant.namespaces 再 Set 化），
   * 判定链之后不再有读取——视图持有的就是这份交集。
   * 空数组是合法的**显式全拒**缺省（§7.5.1 命名空间行）；本字段不允许 undefined，
   * 手拼快照漏掉它会让交集运算在 filter 处抛 TypeError，而不是得出"不限制"。
   */
  readonly allowedNamespaces: readonly string[];
  /**
   * 策略侧函数上界的定稿形态，冻结与复制方式同 allowedNamespaces，消费点同样只有视图入口的一次交集。
   * 空数组的含义与 SecurityPolicy 侧一致：判定链函数行第 2 环为空即全拒，内置纯函数也不例外
   * （解释器 §7.3 项 3 对每一次调用都判 canCallFunction，不按 trust 跳过）。
   * 元素按 §6.2 注册名逐字节比较，不做大小写折叠；排序与去重只在附录 D.3 指纹侧有意义。
   */
  readonly allowedFunctions: readonly string[];
  /**
   * 字段级规则的定稿形态：由**可选变必填**（§5.2 F-69——快照是跨边界下发的定稿，留 undefined 会让
   * §7.5.1 属性行重新出现"未提供算全拒还是算不限制"的分叉），缺省在构造时被折成显式空数组。
   * 三层各自冻结：数组本体、每条规则的浅拷贝（Object.freeze 逐条），使视图构造之后无人能改规则集，
   * 这正是 canReadProperty 不做解析缓存也能保证判定一致性的前提。
   * 空数组 = 属性维度全拒（some() 在空集上恒 false），也是 §7.5.1"缺省全拒"唯一有载体的写法；
   * 数组保留声明顺序（判定与顺序无关），指纹侧才按规范化文本排序。
   * 语法合法性由装配期的 validatePropertyRules 保证（非法即 EngineConfigError 的 provider-invalid），
   * 本类型不重复判定；跨边界收到的快照则由复算 fingerprint 间接保护。
   */
  readonly allowedProperties: readonly PropertyRule[];
  /**
   * 原样透传策略侧的毫秒超时值，也是快照里唯一带数值语义的字段。
   * 消费点在 §5.3 工厂：每次 effectiveLimits 都以它参与 timeoutMs 的取小合成（引擎级异步配额用
   * 'async-read' 行算一次，每次 createContext 再按本次 Profile 与 limitsOverride 算一次），
   * 因此它随引擎实例常量存在，改原策略不影响在途执行。
   * 不在附录 D.3 的指纹输入集合内，所以它变化既不改变本 fingerprint、也不改变 policyFingerprint，
   * 存量产物与缓存不会因此失效——超时属运行期账本参数，不属产物绑定的语义输入。
   */
  readonly maxExecutionTime: number;
  /**
   * 快照必填的版本号（F-58），来源就是 SecurityPolicy.policyVersion；缺它快照构造不出来，
   * 装配期先以 EngineConfigError 的 policy-version-missing 拦下。
   * 唯一消费点是 policySnapshotFingerprint 的第一项输入，也就是 fingerprint 的唯一标量输入：
   * 它一变，摘要必变，§7.5"权限变化使缓存失效"与 §14.2 的影响分析才有机器可核对的形式。
   * Core 不解释格式也不比较大小（无法判断"更新"，递增纪律由平台保证）；与 CapabilityGrant.policyVersion
   * 同名不同源，后者是签发时刻审计快照、不进任何指纹，混用会让同策略下的 Grant 分裂成不同分片。
   */
  readonly policyVersion: string;
  /**
   * 策略侧自证指纹：64 位小写十六进制 SHA-256（附录 D.4 冻结算法与编码），输入是 D.3 末段
   * "属于 SecurityPolicy 的那一半"——policyVersion + allowedNamespaces/allowedFunctions/allowedProperties
   * 的规范化序列化 + PropertyRule 集合，由 freezePolicySnapshot 计算，也是该函数唯一非原样搬运的产物。
   * D.3 钉死的三条关系不得含糊：它**不等于** policyFingerprint（后者还并入 Grant 侧五项，逐授权等价类不同）、
   * **不是** policyFingerprint 的输入（否则缓存键出现自指项）、也**不得替代** policyFingerprint 参与
   * §4.5.2 缓存键；它是策略级常量，与主体无关，所以不放大缓存基数。
   * 唯一用途是跨边界自证：§5.3 工厂对"已是快照"的入参按同一规则复算比对，不等即 EngineConfigError 的
   * policy-fingerprint-mismatch（信任来自复算而不是对端自述，F-59）；Worker 在 init 期重算，不等即拒绝握手。
   * 判别注入形态也靠它：isSnapshot 以"有 fingerprint 且没有 userId"为结构判据，因为跨边界没有原型链可用。
   */
  readonly fingerprint: string;
}

/**
 * 主体级授权（§7.5）：平台按角色签发、createContext 传入，是 §7.5.1 判定链第二层的输入。
 *
 * 三者分工是 §7.5 末条的硬规定：SecurityPolicy 是平台侧静态上界（部署期/租户配置期），
 * CapabilityGrant 是主体级授权（登录态与角色推导），CapabilityView 是单次执行的不可变视图，
 * 职责不同、不得互相替代。Core 不负责登录与 RBAC 决策，只执行平台授予的能力约束。
 * 参与判定的只有 namespaces / functions / capabilities / propertyRules 四项：subjectId 与 expiresAt
 * 按附录 D.3 明确排除在指纹外（否则缓存规模变为用户数级别），profile 进指纹但不参与集合判定。
 * capabilities 是 §6.3.2 标签（形如 read:form 与 async）的唯一授予面（F-49）：缺省视为空集，
 * 于是所有声明 requiredCapabilities 的函数一律拒绝——宁可少放行，也不做"看起来合理"的推断。
 * 这里的 policyVersion 是签发时刻所依据的策略版本审计快照，仅用于对账与排障，Core 只透传不解释，
 * 与 SecurityPolicy.policyVersion 同名不同源；混用会让同一策略下的 Grant 分裂成不同缓存分片。
 */
export interface CapabilityGrant {
  /**
   * 授权主体标识（登录态推导出的用户/角色 id），由平台在 createContext 入参里随 grant 一起传入。
   * 附录 D.3 明确把它排除在 policyFingerprint 之外（否则缓存分片变回用户数级别，违反 §4.5.2），
   * 本仓库 Core 也不读它——它只是平台侧审计与排障的挂钩点，判定链四层都看不到这个维度。
   * 类型上必填而不是可选：可缺即允许"匿名授权"，跨边界回传时就无从把一次拒绝追溯到主体
   * （§13.3 的可观测字段与 §14 审计对账靠它，第一阶段审计落盘属平台侧）。
   */
  readonly subjectId: string;
  /**
   * 授权所属租户，必须与 SecurityPolicySnapshot.tenantId 相等：createContext 的前置判定对
   * input.tenantId 与 grant.tenantId 各比一次，不等即 CONTEXT_INVALID（details.field='tenantId'，
   * §7.7 禁止"租户 A 的引擎跑租户 B 的 grant"），不做默认值补齐也不降级放行。
   * §7.6.1 的跨边界协议里它是租户的唯一载体（信封不单独传 tenantId，Worker 拿它比对自身装配值）。
   * 与 subjectId 同属附录 D.3 的排除项：租户维度由缓存键的 tenant scope 承载，不进取值哈希。
   */
  readonly tenantId: string;
  /**
   * 本授权适用的 Profile（§3.4 六值封闭清单，见 ALL_PROFILES）。两道一致性判定读它：
   * grant.profile 不等于本次 input.profile → CONTEXT_INVALID；input.profile 与产物 profile 不等 →
   * PROFILE_MISMATCH（§4.5.1 产物绑定）。它因此是"授权范围"与"产物范围"对齐的锚点。
   * 但 F-73 之后它**不参与集合判定**：命名空间与属性两层都没有 Profile 输入（判定链首项的
   * "Profile 允许集"已删），只有函数行的语言层（FunctionDefinition.allowedProfiles）按它判。
   * 它是附录 D.3 里的 grant 侧输入之一（policyFingerprint 的 grantProfile 项），改档位必换分片；
   * 本仓库引擎内部按 ADR-0002 第 2 条用"策略侧指纹 + 编译期 profile"替代，故该输入只在外导出口径成立。
   */
  readonly profile: ExpressionProfile;
  /**
   * 主体级命名空间授权，§7.5.1 判定链命名空间行的第 2 层（上界是快照的 allowedNamespaces）。
   * 消费点是 createCapabilityView 入口的一次交集：只保留两侧都写了的名字，之后判定读的是那份 Set，
   * 本数组不再被引用。写在这里却没写进策略层的名字等于没授权（交集语义，不是并集）。
   * 缺省集合语义是**全拒**：空数组使交集为空，canReadNamespace 恒 false，runtime/readPath.ts 随即抛
   * ACCESS_DENIED（phase 'security'、details 带 namespace，附录 E 该行 span 归属 property）；
   * §5.4 的 { status:'denied', reason:'capability' } 是 Provider 自述拒绝的另一形态，不由本视图产出。
   * 元素是 §3.3 注册名，逐字符精确匹配、无通配；重复项不影响判定，也不进指纹（sortedSet 不去重但排序）。
   */
  readonly namespaces: readonly string[];
  /**
   * 主体级函数授权，落在判定链函数行的第 3 环（第 1 环 allowedProfiles 属语言层、第 2 环是策略侧
   * allowedFunctions、第 4 环是 requiredCapabilities ⊆ capabilities，后一环另经 hasCapability 逐项判）。
   * 消费点同样是视图入口与快照集合的一次交集；解释器 §7.3 项 3 每次调用都判 canCallFunction，
   * 内置纯函数没有旁路。
   * 空数组 = 一个函数都调不了（fail-closed），不是"不限制"；未注册与未授权分码（UNKNOWN_FUNCTION /
   * ACCESS_DENIED），所以本字段只回答"集合里有没有"，不回答"存不存在、版本对不对"。
   */
  readonly functions: readonly string[];
  /**
   * §6.3.2 能力标签集合，形如 read:form 与 async——**全文唯一的能力授予面**（F-49）：
   * 函数名、命名空间清单、SecurityPolicy.permissions 都不得反推标签，§7.5 规则把这条写死。
   * 消费点是 hasCapability：解释器对每个函数的 requiredCapabilities **逐项**判定，缺一即
   * ACCESS_DENIED（附录 E 该行 retryable=false）。标签是字符串精确匹配、大小写敏感、无前缀通配
   * （read:* 不是合法标签，也不能代替逐个授予）；一个函数读几个命名空间就要逐项授几个 read:<ns>。
   * 缺省视为空集，于是所有声明了 requiredCapabilities 的函数一律拒绝（§7.5.1 表末行）。
   * `pure` 不在此列——它是声明属性（FunctionDefinition.pure），不作为 requiredCapabilities 的项，
   * 也不参与能力判定（§6.3.2 末段）；进指纹的是排序后的本集合（D.3），不进视图之外的任何缓存判定。
   */
  readonly capabilities: readonly string[];
  /**
   * 主体级字段规则集，属性维度判定链的授权层（上界是快照的 allowedProperties）。
   * 两层都必须放行：canReadProperty 要求 policy 侧与 grant 侧各至少一条 ruleMatches 命中完整实际路径，
   * 任一侧是空集即全拒（§7.5.1 属性行"缺 propertyRules：全部拒绝"，无根级兜底、无随父授予兜底）。
   * 容器语义因此落到实处：只授 rows 时读 ['rows',0,'age'] 落空，列表元素字段必须另有 rows.**
   * 或精确形态 rows[*].age——§6.5 规则 3 的"lambda 逐次回调仍需字段级授权"就靠这条拦住。
   * 与策略侧不同，本字段在 createContext 时才出现，故语法校验有两个调用点之一落在这里
   * （validatePropertyRules，非法即 Result.error 的 REGISTRY_INVALID，phase semantic）。
   * 数组与元素都不像快照那样被冻结（grant 由平台构造、视图只读引用），所以 §7.5 规则 2 的
   * "执行中改授权源对象不影响本次执行"靠的是视图入口一次算好的闭包，而不是冻结本数组。
   */
  readonly propertyRules: readonly PropertyRule[];
  /**
   * 授权到期的毫秒时间戳，与引擎注入的 clock（options.clock ?? Date.now，§5.3）同一时基——
   * 两者不同时基会让判定在主线程与 Worker 分叉（§18.5）。
   * `undefined` 的语义是"不过期"而不是"立刻过期"：到期时间是可选的收紧手段，缺字段应退回静态策略边界。
   * 比较用 `>=`（到期时刻本身已不属于有效期），判定体是 createCapabilityView 闭包内的 isExpired，
   * 每次重读 clock 不做缓存，所以"执行中到期"能在下一个判定点被看见。
   * 到期后果有两条：四个判定方法全部返回 false，且解释器在求值入口把到期抛成 CANCELLED
   * （§7.5.1 末条：执行中到期按 CANCELLED 处理并拒绝提交结果，附录 E 该行 retryable=true、span 归属 whole）。
   * 按附录 D.3 排除在 policyFingerprint 之外——它逐次执行都不同，入指纹等于每轮一个新的缓存分片。
   */
  readonly expiresAt?: number;
  /**
   * 签发本 Grant 时所依据的 SecurityPolicy.policyVersion 审计快照（F-58）：事后回看"这次执行是在
   * 哪一版策略下授权的"。平台签发时必须写入当时的策略版本，Core 只透传不解释（本仓库无读取点）。
   * **不进 policyFingerprint**（附录 D.3 明确排除）：进指纹的是策略侧那份同名字段，两者同名不同源；
   * 混用会让同一策略下的所有 Grant 因签发时刻不同而分裂成不同缓存分片，正是 §4.5.2 禁止的基数爆炸。
   * 它与 subjectId、expiresAt 一起构成"主体维度只用于审计、不用于等价类划分"的那组字段。
   */
  readonly policyVersion: string;
}

/**
 * 单次执行的不可变授权判定面（§7.5）：四个方法对应 §7.5.1 判定链表的四个维度，
 * 唯一实现体是 createCapabilityView。契约上"缺 CapabilityView"本身就是拒绝理由（附录 E 的
 * ACCESS_DENIED 行），所以调用点在视图缺失时不得改走"默认允许"，也不得拿 grant 字段直接判。
 */
export interface CapabilityView {
  /**
   * 命名空间读取准入（§7.5.1 命名空间行的末端）。
   * 判据是 policy.allowedNamespaces 与 grant.namespaces 的交集——任一侧没写这个名字即拒绝，
   * 两层缺省都不是"不限制"而是全拒（F-46）；F-73 删掉了原先无载体的"Profile 允许集"首项，
   * 因此本方法看不到任何 Profile 推断，实现也不得按 Profile 硬编码"某场景只许读 page"。
   * @param name 命名空间字面名（§3.3 注册名，如 page / env / form）；逐字符精确比对，不做大小写或 NFKC 归一
   * @returns 已过期恒 false；否则名字落在交集集合内为 true，false 由调用方折叠为
   *          { status:'denied', reason:'capability' }（§5.4）并最终以 ACCESS_DENIED 呈现
   */
  canReadNamespace(name: string): boolean;
  /**
   * 函数调用准入（§7.5.1 函数行的第 2、3 环：allowedFunctions ∩ grant.functions）。
   * 本方法只回答"集合里有没有"：语言层准入 FunctionDefinition.allowedProfiles 与 §10.1 的异步隔离、
   * 以及 §7.3 项 1~2 的存在性与版本判定都在函数解析处（§6.4 快照），不在视图里；
   * 能力标签是第四环，另经 hasCapability 逐项判（§7.3 项 3）。
   * @param name 函数注册名，逐字节匹配（与 §6.2 的 name 口径同源，不做大小写归一）
   * @returns 已过期恒 false；未过期且两侧集合都含该名时 true
   */
  canCallFunction(name: string): boolean;
  /**
   * 字段级读取准入——全文唯一的属性判定入口（§7.5 属性行，编译期不调，避免策略变化使存量产物失效）。
   * 两层都必须放行：policy.allowedProperties 与 grant.propertyRules 各自至少命中一条才算授权，
   * 任一侧是空集即全拒（§7.5.1 缺省列，不再有"仅允许根级读取"的兜底）。
   * 判定单元是一次 Provider.read 的**完整实际路径**（F-60），由此得出 §7.5 写死的容器语义：
   * 只授 rows 不授 rows[0].age，列表元素字段必须另有 rows.** 或精确形态 rows[*].age。
   * @param namespace 本次读取的命名空间；与 PropertyRule.namespace 精确相等才有候选规则（命名空间不写进 pattern）
   * @param path 折叠后的完整路径段序列（§5.4 规则 4）：对象键是 string、数组下标是 number；
   *             类型本身就是判定条件——atom 只吃 string、下标后缀只吃 number
   * @returns 过期、任一层无命中、或位置数与实际路径长度不等时为 false；true 只表示"字段级放行"，
   *          危险键名仍另由 §7.2.3 在读取入口拦下
   */
  canReadProperty(namespace: string, path: readonly (string | number)[]): boolean;
  /**
   * 能力标签准入（§6.3.2 标签体系的执行点，F-49）。
   * 授予面只有 grant.capabilities：函数名、命名空间清单、SecurityPolicy.permissions 都不得反推能力
   * （§7.5 规则），因此本方法不与策略求交。requiredCapabilities 逐项调用本方法，缺一即 ACCESS_DENIED
   * （附录 E 该行 retryable=false）；async 标签是 §10.1 异步隔离之外的第二道闸，两者判据不同源。
   * @param capability 标签串，形如 read:form 或 async（§6.3.2 的分域口径）；逐字符精确匹配，无通配语义
   * @returns 已过期恒 false；否则标签在授予集合内为 true，集合缺省时恒 false
   */
  hasCapability(capability: string): boolean;
}

// ---------- pathPattern 语法（F-50 冻结 + F-60 附着下标支） ----------

/* 下面三个形状是 pathPattern 的解析产物，刻意不导出：Segment 只在本模块内流通，
 * 外部拿到 parsePathPattern 的结果只能原样交给 matchPathPattern（索引稳定、无自定义语义）。
 * 一条规则因此总是"原子 + 若干下标后缀"的序列，atom 为 null 就是 F-60 的 suffix+ 独立段一支。 */
type Atom = {
      /**
       * 字面名分支的判别标签：本原子是普通键名段，吃 1 个 string 型路径位置（segmentPositions）。
       * 三值互斥的判别联合，matchAtom 按 t 分支：'name' 走逐字符相等，'*' 只要求 string，
       * '**' 在本函数不可达（matchPathPattern 遇它直接短路返回真）。
       * 为什么内联匿名：Atom 只在本模块内流通（见上方刻意不导出的说明），每支都是"标签+微量载荷"，
       * 拆成命名类型只会给解析产物凭空扩张模块面。
       */
      t: 'name';
      /**
       * 键名字面量原文，parsePathPattern 产出时已做 NFKC 归一并排除 '*'、'.'、'[' 三个结构字符
       * （字符集口径文档未冻结，Phase 1 取"字面等值匹配"）。比较不做大小写折叠也不做二次归一，
       * 数据键名侧的归一属 §7.2.1，与本字段是否吻合由 matchAtom 的 key === atom.name 一处定死。
       * 空串不可达：parsePathPattern 对空段直接判非法，因此本字段恒为非空模式串文本。
       */
      name: string
    }
  | {
      /**
       * 单段通配分支的判别标签：'*' 恰好匹配 1 个 string 型路径位置（对象键），
       * 刻意不匹配数组下标——page.* 因此不放行 page[0]，与 Suffix 的 '[*]' 互斥（matchSuffix 只吃 number），
       * "对象与数组的授权面不可互借"的 §7.5 容器语义正是由这两个标签的分野落地。它也不跨段：
       * 覆盖多段是 '**' 独占的能力。
       */
      t: '*'
    }
  | {
      /**
       * 末尾长通配分支的判别标签：parsePathPattern 保证它只出现在最后一段且该段不带任何下标后缀，
       * matchPathPattern 见它即短路返回真，匹配其后零到多个任意类型的位置（含下标）——
       * 这是全语法唯一的变长支，也是 rows.** "授容器即授全部后代"这一显式写法的载体（须单独授予，
       * 不随父自动继承；隐式继承两条兜底已被 §7.5.1 删除）。
       */
      t: '**'
    };
type Suffix = {
      /**
       * 精确下标后缀的判别标签：对应 pattern 里的 [n] 写法（F-60 下标产生式），吃 1 个 number 型路径位置。
       * 与 Atom 各支一样刻意匿名内联：解析产物只在本模块原子到 matchSuffix 之间流通。
       */
      t: 'index';
      /**
       * 目标下标值：非负整数（解析期用十进制无符号正则排除前导零与负号），无上界声明。
       * 超双精度精度的大数被 Number 折成浮点后语法仍合法但永不匹配真实下标（等价空集，
       * 规范未冻结下标上界，故不报错）。消费点是 matchSuffix 与 number 段的严格相等比较；
       * 实际数组长度另受附录 D.1 maxArrayLength 约束。
       */
      n: number
    }
  | {
      /**
       * 通配下标后缀的判别标签：对应 [*]，对 number 型路径位置恒真（不校验取值，非 number 一律不匹配）。
       * 它与 Atom 的 '*' 是同名不同义的两支——一个只吃下标位、一个只吃键名位，匹配面互斥、不得互换。
       */
      t: '*'
    };
/**
 * pathPattern 解析产物里的"一个点分段"，模块内私有载体（刻意不导出）：外部拿到 parsePathPattern 的
 * 结果只能原样交给 matchPathPattern，中间没有第二种解释空间。
 * 一条规则因此总是若干"原子 + 下标后缀"序列的拼接，本类型的两个字段合起来描述该段吃掉的路径位置形状：
 * atom 占 1 个位置（为 null 时不占），suffixes 每个再占 1 个（segmentPositions 是这套口径的唯一定义）。
 * 与 §7.3.1 函数模式串的 glob 段是两套互不相干的记号（那边没有下标与 **），不得互相搬运规则；
 * 本类型也不携带命名空间信息——namespace 的比较在 ruleMatches 完成，段序列只对应 path 部分（§7.5）。
 */
interface Segment {
  /**
   * 段原子：pattern 里点分的一段吃掉的首个路径位置，取值是 name 字面量、'*' 单段通配、'**' 末尾长通配。
   * `null` 不是"缺省"而是有独立语义的一支——F-60 产生式的 `suffix+` 独立段（如 rows.[*] 里那种
   * 不带原子、只有下标后缀的段），此时本段的位置数全部由 suffixes 贡献（见 segmentPositions）。
   * 解析期已保证的不变量：'**' 只出现在最后一段且该段不带任何 suffix；name 已 NFKC 归一且不含
   * 三个结构字符；atom 与 suffixes 不同时为空（否则整条 pattern 判非法）。
   * 消费点是 matchPathPattern：遇 '**' 直接短路返回真（唯一变长支），name 与 '*' 交给 matchAtom，
   * 而 matchAtom 只接受 string 型路径段——'*' 不匹配数组下标，所以本字段永远只对应"键名位"。
   */
  atom: Atom | null;
  /**
   * 紧跟原子的下标后缀序列，按源码出现顺序排列（'[*]' 任意下标、'[n]' 精确下标），每个元素占
   * 1 个路径位置，因此本数组长度就是本段额外消耗的下标位数。
   * 空数组是常态（纯原子段 rows、age、page.**）；唯一的强制形状是 atom 与 suffixes 不得同时为空——
   * atom 为 null 的段必须至少带一个后缀，这一点由 parsePathPattern 在成段时判掉，下游不再复查。
   * 消费点是 matchPathPattern 的逐位循环，全部交给 matchSuffix：只接受 number 型路径段，
   * 于是 rows[*] 不放行 rows['x']、rows.x 也不放行 rows[0]——对象与数组的授权面不可互借。
   * '[n]' 的 n 在解析期已排除前导零与负号，但无上界；超出双精度精度的大数会折成浮点，
   * 语法仍合法而永不匹配（等价空集，规范未冻结下标上界，故不额外报错）。
   */
  suffixes: Suffix[];
}

/**
 * 解析 pathPattern。非法返回 null（注册期报 REGISTRY_INVALID）。
 * 产生式：pattern := segment ('.' segment)*；segment := atom suffix* | suffix+；
 * atom := name | '*' | '**'；suffix := '[' index ']' | '[*]'。
 * 非法形态：** 不在最后一段、** 后带 suffix、空段、[ 未闭合、[n] 前导零/负号。
 *
 * 调用位置：validatePropertyRules 在装配期（策略侧）与 createContext（授权侧）各调一次做语法判定，
 * ruleMatches 在每次 canReadProperty 再调一次——解析结果不缓存，同一条 pattern 每读一次重解析一遍，
 * 代价是 O(pattern 长度) 的单遍扫描，换来的是本模块不持有跨执行状态（视图不可变性由闭包保证）。
 *
 * 段数口径是本文件唯一的算法定义，也是"位置数相等"判据的地基：以 '.' 切 segment，段内 atom 占
 * 1 个路径位置、每个 suffix 再占 1 个（见 segmentPositions）。注意 ADR-0002 第 6 条冻结的
 * "段数按 '.' 切分"讲的是 §7.3.1 函数模式串 glob 的 maxGlobSegments 计数（那里没有路径语义），
 * 与本节的 pathPattern 是**两套互不相干的记号**（§7.3.1 末段明文警告）：那边的 glob 里不存在
 * '**' 与下标后缀，把两侧规则互相搬运正是"看起来像正则"的错误实现来源。
 *
 * 为什么手写扫描而不编译成正则（§7.5 冻结"逐段匹配、线性时间、禁止编译为正则"）：pattern 是
 * 平台/租户可控输入，编译为正则就把回溯开销交给声明者，(a+)+ 一类的灾难回溯能打死主线程或 Worker，
 * 而 Promise.race 式超时对同步回溯无效（§5.2 预算原则、§7.3.1 的 ReDoS 论证同样适用）；
 * 手写单遍判定还顺带躲开四端正则方言差异（§18.5 一致性要求同一判定不依赖宿主实现）。
 *
 * 与规范的一处宽松：§7.5 把 atom 的 name 写作"标识符"但未冻结字符集，本实现只排除 '*'、'.'、'['
 * 三个结构字符，']' 等其余字符按字面量收进 name（文档未冻结，Phase 1 取"字面等值匹配"口径）。
 *
 * @param pattern 模式串原文，非空；合法例 rows、rows[*].age、rows.[*].age、page.**；
 *                空串按"空段"处理返回 null，越界字符不做转义解码（没有转义语法）
 * @returns Segment[] | null。非 null 时每段都过完全部合法性判定，且 name 已 NFKC 归一
 *          （数据键名侧的归一在 §7.2.1/§7.2.3，不在本函数）；null 表示语法非法，
 *          由上游转成 REGISTRY_INVALID（phase semantic，走 Result.error、不产出 Diagnostic）
 */
export function parsePathPattern(pattern: string): Segment[] | null {
  if (pattern.length === 0) return null;
  const segments: Segment[] = [];
  let i = 0;
  while (i < pattern.length) {
    let atom: Atom | null = null;
    const suffixes: Suffix[] = [];
    if (pattern[i] !== '[') {
      const start = i;
      while (i < pattern.length && pattern[i] !== '.' && pattern[i] !== '[') i++;
      const name = pattern.slice(start, i);
      if (name.length === 0) return null;
      if (name === '*') atom = { t: '*' };
      else if (name === '**') atom = { t: '**' };
      else {
        if (/[*.\[]/.test(name)) return null;
        atom = { t: 'name', name: name.normalize('NFKC') };
      }
    }
    while (i < pattern.length && pattern[i] === '[') {
      i++;
      const close = pattern.indexOf(']', i);
      if (close === -1) return null;
      const inner = pattern.slice(i, close);
      if (inner === '*') suffixes.push({ t: '*' });
      else if (/^(0|[1-9][0-9]*)$/.test(inner)) suffixes.push({ t: 'index', n: Number(inner) });
      else return null;
      i = close + 1;
    }
    if (atom === null && suffixes.length === 0) return null;
    if (atom?.t === '**') {
      if (suffixes.length > 0) return null;      // ** 之后不得带 suffix
    }
    segments.push({ atom, suffixes });
    if (i < pattern.length) {
      if (pattern[i] !== '.') return null;
      i++;
      if (i >= pattern.length) return null;      // 尾点 → 空段
    }
  }
  // ** 只能出现在最后一个 segment
  for (let s = 0; s < segments.length - 1; s++) {
    if (segments[s].atom?.t === '**') return null;
  }
  return segments;
}

/** 位置数口径：atom 占 1 位，每个 suffix 再占 1 位；** 是唯一变长项。
 *
 * 这是 §7.5"位置数必须相等"的唯一算法，matchPathPattern 用它决定本段要从实际路径里吃掉几个位置。
 * 两支产生式在这里必须给出同一个总数，容器与字段的等价形态才成立：`rows[*].age` 是"rows+[*]"一段
 * 占 2 位加"age"一段占 1 位，`rows.[*].age` 则拆成 1+1+1 三段，两者合计同为 3 个位置，
 * 因此逐路径同结论——这条等价由附录 G.4 的 T2-POLICY-05 钉住（F-60 新增 suffix 附着支时，
 * 不许把 F-50 已合法的点写法反手判成 REGISTRY_INVALID：非法输入集合只能缩、已合法集合只能扩）。
 * 与 ADR-0002 第 6 条无关：那条冻结的是 §7.3.1 函数 glob 按 '.' 数段，没有下标语义。
 *
 * @param seg parsePathPattern 产出的单段；解析期已保证 atom 与 suffixes 不同时为空、
 *            '**' 段不带 suffix，故本函数无需再校验形状
 * @returns 本段占据的路径位置数。含 '**' 的段返回 1，但该值不会被使用——matchPathPattern 在
 *          该段直接短路放行零到多位置（唯一的非定长分支）
 */
function segmentPositions(seg: Segment): number {
  return (seg.atom !== null ? 1 : 0) + seg.suffixes.length;
}

/**
 * 段原子的字面匹配（§7.5 语义：'*' 匹配单个属性名、不匹配数组下标；name 精确相等）。
 * 与 matchSuffix 的分界就是"键名位"还是"下标位"：atom 只吃 string，suffix 只吃 number，
 * 所以 page.* 不会放行 page[0]、rows[*] 也不会放行 rows['x']——数组与对象的授权面不可互借，
 * 这正是"字段需显式授予"而非"随父一并授予"（§7.5 容器语义）在形状层的体现。
 * '**' 不在这里判：解析期已保证它只出现在末段且不带 suffix，matchPathPattern 遇到即短路返回真。
 * 本函数只做形状与字面比较，不承担值域安全——__proto__ 一类危险键由 §7.2.3 的 assertSafeKey
 * 在读取入口拦下（两个判定点分码：未授权是 ACCESS_DENIED，危险键是 UNSAFE_PROPERTY，附录 E）。
 *
 * @param atom 段原子，到达时只可能是 name 或 '*'；name 已在 parsePathPattern 里 NFKC 归一，
 *             因此模式串侧的同形异码已折叠，数据键名侧的归一由 §7.2.1 负责
 * @param key 实际路径的当前段，string 表示对象键、number 表示数组下标（§5.4 规则 4 折叠后的元素）
 * @returns 形状与字面都吻合才 true：'*' 要求 typeof key 为 string；name 还要求逐字符相等，
 *          不做大小写折叠（§4.2.2 的 caseFold 只作用于绑定声明面，ADR-0002 第 5 条）
 */
function matchAtom(atom: Atom, key: string | number): boolean {
  if (atom.t === '*') return typeof key === 'string';   // * 不匹配数组下标
  if (atom.t === 'name') return typeof key === 'string' && key === atom.name;
  return true; // 原注释误写作 matchPattern（全仓无该名），实际归属见上方块注释：matchPathPattern 遇 '**' 即短路返回真
}

/**
 * 下标后缀的匹配（§7.5 语义：'[*]' 匹配任意下标，'[n]' 只匹配下标 n）。
 * 与 atom 侧严格互斥：只接受 number 型 key，故 '[*]' 不放行对象键、name 原子不放行下标，
 * 段数口径里"每个 suffix 再占 1 位"正是按这里的一次 key 消耗计（见 segmentPositions）。
 * 解析期已排除前导零与负号（十进制无符号形态），所以 n 恒为非负整数；但 n 的取值范围不设上限——
 * 超出双精度精度的大数会被 Number 折成浮点，语法仍合法却永不匹配任何真实下标（等价于空集，
 * 规范未冻结下标上界，此处不额外报错；数组长度本身受附录 D.1 的 maxArrayLength 约束）。
 *
 * @param s 后缀：index 形态带解析出的 n，'*' 形态不携带参数；两种形态都只作用于下标位
 * @param key 实际路径的当前段；非 number 型（对象键）一律不匹配，不做字符串化的宽松比较
 * @returns key 是数组下标且（'*' 恒真，或 n 与该下标严格相等）时为 true
 */
function matchSuffix(s: Suffix, key: string | number): boolean {
  if (s.t === '*') return typeof key === 'number';      // [*] 匹配任意下标
  return typeof key === 'number' && key === s.n;
}

/** 逐段线性匹配（禁止编译为正则）；判定对象是 read 的完整实际路径（F-60）。
 *
 * 处在 §7.5.1 属性行的末端：由 ruleMatches 调它，而 ruleMatches 由 CapabilityView.canReadProperty
 * 调，因此它不在 §4.1 编译流水线内，每次 Provider.read 判定各跑一遍，代价 O(段数 + 路径长度) 线性。
 * 算法是单遍贪心：按 segment 顺序消耗 path，先查"本段需要的定位数是否还剩够"，再逐位比 atom 与 suffix；
 * 末尾 '**' 是唯一变长支，命中即返回真（匹配零到多位置、含下标），不再要求位置数相等。
 * 前置条件：segments 必须是 parsePathPattern 的非 null 产出。本函数不复查语法——把未校验的数组
 * 直接喂进来时，'**' 出现在中间段会被当成末段放行，得出比规范更宽的结论，这正是 fail-open。
 * 收尾的位置数相等判据意味着 pattern 不得比实际路径短：只授 rows 时读 ['rows',0,'age'] 落空，
 * 即 §7.5 写死的容器语义（要读元素字段须另有 rows.** 或 rows[*].age），不是实现疏漏。
 *
 * @param segments 已解析的模式段序列；空数组只能匹配空路径（不存在"空 pattern 放行一切"的读法）
 * @param path 本次 read 的完整路径段序列，string 键与 number 下标可交替出现（§5.4 规则 4 的折叠结果）
 * @returns 匹配为 true；路径过短/过长、atom 或 suffix 形状不合均为 false——不抛错、不产出 Diagnostic，
 *          拒绝语义由调用方折叠成 denied 并以 ACCESS_DENIED 呈现（附录 E 该行 span 归属 property）
 */
export function matchPathPattern(segments: Segment[], path: readonly (string | number)[]): boolean {
  let pi = 0;
  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    if (seg.atom?.t === '**') {
      return true; // 末尾 ** 匹配零到多位置（含下标）
    }
    const need = segmentPositions(seg);
    if (pi + need > path.length) return false;
    if (seg.atom !== null) {
      if (!matchAtom(seg.atom, path[pi])) return false;
      pi++;
    }
    for (const suf of seg.suffixes) {
      if (!matchSuffix(suf, path[pi])) return false;
      pi++;
    }
  }
  return pi === path.length; // 位置数必须相等
}

/**
 * 一条 PropertyRule 是否放行 (namespace, path) 这次读取——canReadProperty 的判据单元（§7.5 属性行）。
 * 三段与运算按代价从低到高排：命名空间精确相等 → access 必须是 'read' → 逐段匹配完整路径。
 * 命名空间不进 pattern（§7.5 语义条目：匹配对象是 path 部分，namespace 单独比对），
 * 所以 page 与 form 的规则天然互不污染，也不可能靠一条 '**' 跨命名空间放行。
 * 类型层 access 只有 'read' 一个取值，这里的等值判定是为绕过类型的输入兜底（JS 侧调用、
 * 反序列化回来的规则）：未知 access 按 fail-closed 拒绝，而不是"不认识就当通过"。
 * 每次调用重新解析 pattern（无缓存），语法非法折成 false 而不是报错——注册期已由
 * validatePropertyRules 挡在前面，运行期再报错就把装配缺陷泄漏成执行期故障。
 *
 * @param rule 候选规则，三字段全部参与判定；pathPattern 非法时该规则等价于"不存在"
 * @param namespace 本次读取的命名空间名，与 rule.namespace 逐字符相等才有后续匹配
 * @param path 本次读取的完整路径段序列（判定单元，F-60）；解析出的 pattern 至少占 1 个位置，
 *             因此空路径不可能被任何合法 pattern 放行（"整块命名空间"要靠 rows.** 显式授予）
 * @returns 放行 true / 拒绝 false；调用方要求策略层与授权层各至少一条为 true 才算授权（两层交集）
 */
export function ruleMatches(rule: PropertyRule, namespace: string, path: readonly (string | number)[]): boolean {
  if (rule.namespace !== namespace || rule.access !== 'read') return false;
  const segs = parsePathPattern(rule.pathPattern);
  if (segs === null) return false;
  return matchPathPattern(segs, path);
}

// ---------- 指纹（附录 D.3 / D.4，冻结输入集合） ----------

/**
 * 指纹输入的集合规范化：把字符串集合摊平成顺序稳定的数组（附录 D.3"规范化序列化"的前置一步）。
 * 为什么必须排序：allowedNamespaces / allowedFunctions / grant.capabilities 在契约上都是集合，
 * 声明顺序不同的两份策略应当得到同一指纹，否则 §4.5.2 的缓存分片会随平台拼写顺序漂移，
 * §7.5"权限变化才失效"就变成"顺序变化也失效"。
 * 排序用 Array 默认比较（UTF-16 码元序）而不用 localeCompare：后者随宿主 locale 变化，
 * 会让四端在同一输入上算出不同摘要，直接违反附录 D.4"三处复用同一实现"与 §18.5 一致性判定。
 * 刻意不去重：重复项改变序列化文本进而改变指纹。D.3 只冻结输入集合，未授权实现做去重归一，
 * 且"平台写了重复项"本就该与"没写重复项"区分开（否则指纹掩盖了一次真实的策略文本变更）。
 *
 * @param items 原始集合，允许重复项与任意声明顺序；本函数不改入参（快照是 readonly，就地排序会破坏 §7.5 规则 2）
 * @returns 新数组，元素按码元序升序，供 canonicalSerialize 消费
 */
function sortedSet(items: readonly string[]): string[] {
  return [...items].sort();
}

/**
 * PropertyRule 集合的指纹输入形态（附录 D.3 里"PropertyRule 集合"那一项，策略侧与授权侧共用）。
 * 三步各有必要理由：① 逐条重建为只含 namespace/pathPattern/access 的平坦对象——外部对象（JS 侧构造、
 * 反序列化回来的规则）可能带这三个字段之外的属性，直接序列化会把实现细节写进指纹，违反 D.3 的"输入集合冻结"；
 * ② 用与产物序列化同一套 canonicalSerialize（键按码元序）得到稳定文本；
 * ③ 按该文本排序后再 JSON.parse 回对象，使"规则的声明顺序"不影响指纹——集合语义与 sortedSet 同理，
 * 但排序键必须是文本：对象本身没有自然全序。
 * 复用 values.ts 的 canonicalSerialize 而不是另写一份前处理，是附录 D.3 末段"禁止另写一份哈希"
 * 的字面要求；registryFingerprint 与 contextFingerprint 也走同一实现（附录 D.4）。
 *
 * @param rules 策略层 allowedProperties 或授权层 propertyRules；可为空集（序列化成 [] 后仍进指纹，
 *              空集与非空是不同指纹，这正是 §7.5.1"缺省全拒"在指纹层的可见性）
 * @returns 已按规范化文本升序排列的纯对象数组，交给外层 canonicalSerialize；本函数不判语法——
 *          非法 pattern 照常按字面入指纹（把语法判定留给 validatePropertyRules，两件事不同源）
 */
function canonicalRules(rules: readonly PropertyRule[]): unknown[] {
  return rules
    .map(r => ({ namespace: r.namespace, pathPattern: r.pathPattern, access: r.access }))
    .map(r => canonicalSerialize(r))
    .sort()
    .map(s => JSON.parse(s) as unknown);
}

/** 策略侧指纹（D.3 末段）：policyVersion + allowed* 规范化序列化 + PropertyRule 集合。
 *
 * 产物就是 SecurityPolicySnapshot.fingerprint，唯一用途是跨边界自证（§5.2 注③）：Worker/服务端拿到
 * init.policy 后按本函数重算并与字段比对，不一致即拒绝握手（§7.6.1 约束 1，报 VERSION_MISMATCH），
 * 主线程装配期复算不符则抛 EngineConfigError 的 policy-fingerprint-mismatch（§5.3 校验第 ③ 项）。
 * D.3 钉死的三条关系不得含糊：它不等于 policyFingerprint（后者并入 Grant 侧集合）、
 * 不是 policyFingerprint 的输入（否则缓存键出现自指项）、也不得替代 policyFingerprint 参与缓存键。
 * 输入刻意取结构化子集而不是 SecurityPolicySnapshot 本体：快照要带这个指纹才能构造，
 * 取整对象会形成循环依赖；子集也与 D.3"属于 SecurityPolicy 的那一半"逐字段对齐。
 * 它是策略级常量——与主体无关，所以同一策略下所有 Grant 共享，不放大缓存基数（§4.5.2）。
 *
 * @param input 四项策略侧输入，字段集合与 D.3 末段逐一对应；多带的字段不参与取值，
 *              缺字段（undefined）会被 canonicalSerialize 编成占位对象而静默改变指纹，故调用方必须给全
 * @returns 64 位小写十六进制 SHA-256 摘要（附录 D.4 冻结算法与编码：文本按 UTF-8 编码后哈希）
 */
export function policySnapshotFingerprint(input: {
  /**
   * 策略版本号字面串（SecurityPolicy.policyVersion，F-58 递增协议的载体）。
   * 附录 D.3 末段"属于 SecurityPolicy 的那一半"四项输入之一，由 freezePolicySnapshot 在构造快照时
   * 原样传入；按字面进哈希、无排序无归一——版本串改一个字符指纹即变，这正是"改内容必须同时
   * 递增版本"在指纹层的强制可见性。
   */
  policyVersion: string;
  /**
   * 策略侧可读命名空间集合（§3.3 注册名字符串）。进哈希前过 sortedSet：码元排序使声明顺序不影响
   * 指纹，但刻意不去重——重复声明不改变判定却改变指纹（口径见 SecurityPolicy.allowedNamespaces）。
   * 空数组序列化成 [] 仍入哈希，空集与非空集是不同指纹，§7.5.1 的"缺省全拒"由此在指纹层可核对。
   */
  allowedNamespaces: readonly string[];
  /**
   * 策略侧函数允许集（§6.2 注册名，扁平名）。与上一项同走 sortedSet 口径（序无关、重敏感）。
   * 本函数只把它当指纹输入消费，不判任何函数是否放行——放行在 CapabilityView 的交集里判；
   * 未注册函数报 UNKNOWN_FUNCTION 的环节在 §6.4 解析处，也不在本类型。
   */
  allowedFunctions: readonly string[];
  /**
   * 策略侧 PropertyRule 全集合。进哈希前过 canonicalRules 三步规范化（只留 D.3 三列平坦化、
   * canonicalSerialize 文本化、按文本排序回对象），使规则声明顺序不影响指纹、外部对象多带的
   * 属性不泄漏进哈希；此处不判 pattern 语法——非法字面照常入指纹，语法判定另在 validatePropertyRules。
   * 为什么参数形状匿名内联而不命名：字段集与 D.3 末段的策略侧子集逐一对应，唯一调用点是
   * freezePolicySnapshot 从正在构造的快照拆字段传入，命名它反而诱导"可移植策略子集对象"的误用。
   */
  allowedProperties: readonly PropertyRule[];
}): string {
  return sha256Hex(canonicalSerialize({
    policyVersion: input.policyVersion,
    allowedNamespaces: sortedSet(input.allowedNamespaces),
    allowedFunctions: sortedSet(input.allowedFunctions),
    allowedProperties: canonicalRules(input.allowedProperties),
  }));
}

/**
 * policyFingerprint（D.3）：策略侧输入 + Grant 的 profile/namespaces/functions/capabilities
 * + grant.propertyRules。不含 subjectId/userId/permissions/expiresAt/grant.policyVersion。
 *
 * 排除项的理由都在 D.3 与 §4.5.2：subjectId/userId 进指纹会把编译缓存分片打回用户数级别，
 * permissions 是 RBAC 主体权限（Core 不读），expiresAt 逐次执行都不同，grant.policyVersion 是
 * 签发时刻快照、逐 Grant 不同——任何一个进来都会让"按授权等价类分片"变成"按人分片"。
 * 平台因此必须按角色签发 Grant、禁止逐用户签发（D.3 末段），本函数不含主体维度正是在配合这条。
 *
 * 实现现状必须写清：§5.3 编译期拿不到 grant（grant 在 createContext 才出现，冻结的 CompileOptions
 * 也没有该通道），产物绑定与 §4.5.1 的校验按 ADR-0002 第 2 条取"策略侧指纹 + profile"，
 * 因此引擎内部不调用本函数；它作为 D.3 全集合口径的实现对外导出（index.ts），供第三阶段
 * 按授权等价类分片的缓存键接入时复用同一算法，grant 侧授权在运行期由 CapabilityView 交集强制，
 * fail-closed 不因这个通道缺失而减弱。
 *
 * @param policy 装配期冻结的策略快照：贡献 policyVersion 与 allowedNamespaces/allowedFunctions/
 *               allowedProperties 三项规范化集合（判定链第 1 层的字面内容）
 * @param grant 只取 D.3 列出的五项 profile / namespaces / functions / capabilities / propertyRules；
 *              用 Pick 收窄在类型层就挡住"顺手把 subjectId 也塞进指纹"的实现
 * @returns 64 位小写十六进制 SHA-256（D.4）。同一策略下授权等价类相同的两个 Grant 必须同串，
 *          不同策略版本必须不同串——后者是 §7.5"权限变化使缓存失效"能被机器核对的形式
 */
export function policyFingerprint(
  policy: SecurityPolicySnapshot,
  grant: Pick<CapabilityGrant, 'profile' | 'namespaces' | 'functions' | 'capabilities' | 'propertyRules'>,
): string {
  return sha256Hex(canonicalSerialize({
    policyVersion: policy.policyVersion,
    allowedNamespaces: sortedSet(policy.allowedNamespaces),
    allowedFunctions: sortedSet(policy.allowedFunctions),
    allowedProperties: canonicalRules(policy.allowedProperties),
    grantProfile: grant.profile,
    grantNamespaces: sortedSet(grant.namespaces),
    grantFunctions: sortedSet(grant.functions),
    grantCapabilities: sortedSet(grant.capabilities),
    grantPropertyRules: canonicalRules(grant.propertyRules),
  }));
}

/** §5.3 快照冻结（F-59）：唯一构造入口在引擎工厂内调用。
 *
 * 调用的时序在 §5.3 装配校验里：先验 tenantId 与非空 policyVersion（EngineConfigError），
 * 已是快照则复算 fingerprint 比对，其余走本函数；紧接着 validatePropertyRules 判 pattern 语法。
 * 冻结分三层——快照对象、三个数组、每条 PropertyRule 都 Object.freeze，使 §7.5 规则 2
 * "执行中修改授权源对象不影响本次执行"在策略层就成立；调用方随后改原对象不会串味。
 * 字段差集按 §5.2（F-69）执行：丢掉 userId 与 permissions（附录 D.3 的输入集合里没有它们，
 * 留着只会让跨边界复算对不上），加上 fingerprint；allowedProperties 由可选落成显式空数组，
 * 使 §7.5.1 属性行的"缺省全拒"有可见载体，而不是留 undefined 让实现自行解释。
 * 本函数不做任何值校验，也不拒绝非法 pattern：非法 pattern 仍会进指纹（D.3 只看字面集合），
 * 拒绝动作在装配期由调用方完成——把校验塞进冻结会让"复算指纹"与"构造快照"两件事互相依赖。
 *
 * @param policy 装配期原始策略对象；只读 tenantId / allowedNamespaces / allowedFunctions /
 *              allowedProperties / maxExecutionTime / policyVersion 六项（userId 与 permissions 被丢弃），
 *              不持有引用、也不要求入参已冻结——可变入参正是本函数要隔离掉的风险
 * @returns 新的不可变 SecurityPolicySnapshot，fingerprint 由 policySnapshotFingerprint 对同一批输入算出；
 *          无错误通道——入参非法（空 policyVersion 等）由 §5.3 工厂在本函数之前拦截
 */
export function freezePolicySnapshot(policy: SecurityPolicy): SecurityPolicySnapshot {
  const allowedProperties = policy.allowedProperties ?? [];
  return Object.freeze({
    tenantId: policy.tenantId,
    allowedNamespaces: Object.freeze([...policy.allowedNamespaces]),
    allowedFunctions: Object.freeze([...policy.allowedFunctions]),
    allowedProperties: Object.freeze(allowedProperties.map(r => Object.freeze({ ...r }))),
    maxExecutionTime: policy.maxExecutionTime,
    policyVersion: policy.policyVersion,
    fingerprint: policySnapshotFingerprint({
      policyVersion: policy.policyVersion,
      allowedNamespaces: policy.allowedNamespaces,
      allowedFunctions: policy.allowedFunctions,
      allowedProperties,
    }),
  });
}

/** 校验注册期 pattern 语法（非法 → REGISTRY_INVALID，§7.5）。
 *
 * 两个调用点覆盖判定链的两层规则集：§5.3 工厂校验 policy.allowedProperties（不过则整体拒绝装配，
 * 转 EngineConfigError 的 provider-invalid——构造发生在 §13.2 八阶段之前，不进附录 E），
 * §5.3 createContext 校验 grant.propertyRules（不过则以 Result.error 返回同一条码）。
 * 为什么运行期还判一次：grant 是外部输入，语法非法的授权集合若原样带进 canReadProperty，
 * 会被 ruleMatches 静默折成"永不匹配"，把装配缺陷伪装成权限不足——宁可早失败并指名 namespace。
 * 只判语法、不判宽窄："授权层比策略层更宽"不是放宽而是那一层没有收紧（§7.5.1），
 * 交集在 CapabilityView 里做，这里没有跨层视野，也不该有。
 * 短路在第一条非法规则上返回而不汇总全部缺陷：调用方的处置是整批拒绝，逐条列出反而诱导实现
 * 把它降级成警告（附录 E 的 REGISTRY_INVALID 行 phase semantic、走 Result.error、不产 Diagnostic）。
 *
 * @param rules 待校验的规则集合；空集直接通过——其语义是"没有任何字段级授权"，即属性全拒（§7.5.1）
 * @returns 首个非法 pattern 对应的 ExpressionError（code REGISTRY_INVALID，phase semantic，
 *          details.reason 固定为 pattern-syntax 并附带出错规则的 namespace；不回显 pattern 原文，
 *          避免把平台配置内容写进错误面与审计日志）；全部合法返回 null
 */
export function validatePropertyRules(rules: readonly PropertyRule[]): ExpressionError | null {
  for (const r of rules) {
    if (parsePathPattern(r.pathPattern) === null) {
      return makeError('REGISTRY_INVALID', 'semantic', 'invalid pathPattern syntax', {
        details: { reason: 'pattern-syntax', namespace: r.namespace },
      });
    }
  }
  return null;
}

/**
 * 单次执行的不可变授权视图（§7.5.1 交集语义）。
 * 属性：策略层与授权层都必须放行（两层 pattern 集合的交集）；缺任一层规则集 = 全拒。
 *
 * 位置：§5.3 createContext 内的唯一调用点，产出的视图挂在 ExecutionContext.capability 上（§5.2），
 * 消费处有两处：runtime/readPath.ts 先 canReadNamespace 再 canReadProperty（§5.4 规则 4 的"授权"步），
 * runtime/interpreter.ts 的函数校验项 3 先 canCallFunction 再对 requiredCapabilities 逐项 hasCapability
 * （§7.3 项 3、§7.5.1 函数行的第 2~4 环）。解释器在求值入口另有一次 isExpired 预检（§7.5.1 末条）。
 * 交集在这里一次性算成三个 Set 并被闭包捕获：之后改 policy 或 grant 都不影响本次执行，
 * 这就是 §7.5 规则"每次执行使用不可变授权快照"的落地方式（判定是 O(1) 查表）。
 * 三层各有口径，不能一律按交集读（§7.5.1 表）：命名空间与函数是策略集合 ∩ 授权集合；
 * 能力标签只有 grant.capabilities 一个授予面（策略类型里根本没有该字段，F-49，
 * 用 permissions 或函数名反推是 §7.5 明令禁止的实现路径）；属性是两层规则各自 some 命中。
 * 刻意不做的事：不校验 grant.tenantId 与策略租户一致（createContext 前置判定给 CONTEXT_INVALID，
 * §7.7）、不校验 grant.profile 与产物 profile（PROFILE_MISMATCH，§4.5.1）、不缓存 pattern 解析结果、
 * 也不在任何分支抛错——视图构造即成功，"没有授权"靠空集合表达，才不会出现异常路径上的 fail-open。
 * 门禁留痕（本批闭合）：返回类型里的 `isExpired` 曾与 `)` 挤在同一行，当时的两种挂注释写法都会翻红差分门禁。
 * 本轮已把该交叉字面量拆为多行并给 `isExpired` 单独挂多行块注释——剥注释、抹平空白后词法序列与
 * lit-baseline 完全一致（comment-only check-tokens PASS），doc-coverage 此前残留的 no-doc 一项随之闭合；
 * 成员级契约写在该成员自己的块注释里，本块 @returns 保留调用入口与错误通道的总述。
 *
 * @param policy 装配期冻结的策略快照（判定链第 1 层）；引用被闭包持有，故必须是 freezePolicySnapshot
 *               的产物而非调用方手拼对象（§5.2 唯一构造入口）
 * @param grant 本次执行的主体授权（判定链第 2 层）；只读，不复制其数组，propertyRules 的语法已由
 *              validatePropertyRules 在本函数之前判过
 * @param clock 毫秒时间戳来源，取引擎工厂的 options.clock ?? Date.now（§5.3 单实例共享，四端一致
 *              判定依赖同一注入点）；每个判定点都重新调用它，所以"执行中到期"能在下一处被看见
 * @returns CapabilityView 再叠 isExpired 的闭包对象。解释器在求值入口用 isExpired 把到期转成
 *          CANCELLED（§7.5.1 末条：执行中到期按 CANCELLED 处理并拒绝提交结果，附录 E retryable=true）；
 *          四个判定方法在未授权时返回 false，错误码由调用方决定，本函数无 Result 通道
 */
export function createCapabilityView(
  policy: SecurityPolicySnapshot,
  grant: CapabilityGrant,
  clock: () => number,
): CapabilityView & {
  /**
   * Grant 到期谓词的**调用方契约**（实现口径见下方 isExpired 常量处注释，本条只写消费面）。
   * 唯一消费点是解释器的 §5.1 控制点集中函数 controlEnter（evalNode 首行、每节点一次）：
   * 因该谓词不在 §7.5 的 CapabilityView 契约面上，调用方按能力探测式可选调用读取——视图未提供时
   * 不判到期，由四个判定方法内部的同一谓词短路兜住，不存在 fail-open 缝隙。
   * 返回 true 的后果是固定的：调用方抛 CANCELLED 并拒绝提交本次结果（§7.5.1 末条；附录 E 的
   * CANCELLED 行 phase=execute、retryable=true、span 归属 whole），而不是把 false 继续传下去。
   * 调用方不得缓存本谓词结果跨节点复用：到期是墙钟语义，视图构造时无法预知，"执行中到期"
   * 必须能在下一个控制点被观察到——这正是签名不接受任何 memo 形参、也不导出快照值的原因。
   * 为什么交叉匿名内联而不是并入 CapabilityView 或命名扩展接口：§7.5 的导出契约只有四枚判定方法，
   * 跨边界序列化（§7.6.1）也只按该面传递；把实现层的额外成员收进本签名，既守住契约面又让
   * createContext 的直接消费方在类型层可见它。
   * @returns true＝本次调用时刻 Grant 已到期，调用方应立即走 CANCELLED 通道并拒绝提交结果；
   *          false 只承诺"此刻未到期"，对后续调用点没有任何效力，故不可缓存复用
   */
  isExpired(): boolean
} {
  // 交集在本函数入口算一次并 Set 化：策略侧集合以 grant 的成员为准入条件过滤（两侧都写了才算授权），
  // 因此缺 allowedNamespaces/allowedFunctions 的任何一个元素都会让交集缩水，空集合就是 §7.5.1 的全拒缺省。
  // capabilities 没有策略层可交（SecurityPolicy 无该字段，F-73 也禁止由 Profile 反推），只取 grant 一侧。
  const namespaces = new Set(policy.allowedNamespaces.filter(n => grant.namespaces.includes(n)));
  const functions = new Set(policy.allowedFunctions.filter(f => grant.functions.includes(f)));
  const capabilities = new Set(grant.capabilities);
  /**
   * Grant 到期谓词（§7.5.1 末条），也是返回对象上多出的那一个非 CapabilityView 成员。
   * `expiresAt === undefined` 解释为"不过期"而不是"立刻过期"：到期时间是可选的收紧手段，
   * 缺字段应当退回静态策略边界，而不是把整次执行判空。比较用 `>=`——到期时刻本身已不属于有效期，
   * 取 `>` 会让同一毫秒内的判定在主线程与 Worker 分叉（§18.5）。
   * 每次调用都读 clock()，不做惰性缓存：执行中到期必须能在下一个判定点被观察到，
   * 解释器据此抛 CANCELLED（附录 E retryable=true、span 归属 whole）而不是继续提交结果。
   * @returns 已到期 true（四个判定方法随即全部返回 false）；未提供 expiresAt 或尚未到期 false
   */
  const isExpired = () => grant.expiresAt !== undefined && clock() >= grant.expiresAt;
  return {
    isExpired,
    /**
     * 命名空间判定：交集 Set 的一次查表（口径见 CapabilityView.canReadNamespace，§7.5.1 命名空间行）。
     * 先判 isExpired 再查表只是短路顺序，不影响结论——过期时四个方法一致返回 false。
     * 本视图就是判定链的末端一环：调用点在视图缺失时不得改回读 grant 字段自行判定
     * （§7.5.1 的"缺 CapabilityView：ACCESS_DENIED"就是把那条 fail-open 路径堵掉的写法）。
     * @param name 待读命名空间字面名，无通配、无大小写归一
     * @returns 未过期且 name 在策略∩授权交集内为 true
     */
    canReadNamespace(name) { return !isExpired() && namespaces.has(name); },
    /**
     * 函数判定：与 canReadNamespace 同构，只是集合来自 allowedFunctions ∩ grant.functions。
     * 交集按 policy 的声明顺序过滤、Set 收起重复项，所以"重复声明"不会改变结论；
     * 而指纹侧刻意不去重（见 sortedSet），两件事分别服务判定效率与变更可见性，不互相统一。
     * 本方法不含 requiredCapabilities 检查——§7.3 项 3 要求逐项另判，缺一即拒绝，
     * 合并进来会让"集合命中"看起来像"能力满足"，正是 §7.5.1 说的并集式 fail-open。
     * @param name 函数注册名（逐字节）
     * @returns 未过期且两侧集合都含该名时 true
     */
    canCallFunction(name) { return !isExpired() && functions.has(name); },
    /**
     * 属性判定的两层与运算（§7.5 属性行 + F-60 判定单元）：策略层 some 与授权层 some 都必须为真。
     * some() 在空规则集上恒 false，因此"缺 allowedProperties"与"缺 propertyRules"都自然落到全拒，
     * 不需要额外的分支——这也是 §7.5.1 删掉"仅允许根级读取"兜底后唯一自洽的实现形态。
     * 先查策略层再查授权层只影响短路成本，不影响结论；每次判定都重跑 parsePathPattern，
     * 本视图不做解析缓存——规则集通常只有个位数条、且缓存会引入"视图构造后改规则"这类越界状态
     * （§7.5 规则 2 要的是判定期间视图不变）。
     * @param namespace 本次 read 的命名空间，与规则不等则整层无候选
     * @param path 折叠后的完整路径段序列（string 键 / number 下标），位置数须与 pattern 相等
     * @returns 未过期且两层各至少一条规则匹配完整路径才 true；容器路径已授权不代表后代字段已授权
     */
    canReadProperty(namespace, path) {
      if (isExpired()) return false;
      if (!policy.allowedProperties.some(r => ruleMatches(r, namespace, path))) return false;
      return grant.propertyRules.some(r => ruleMatches(r, namespace, path));
    },
    /**
     * 能力标签判定：只查 grant.capabilities 一层（§6.3.2 标签体系、F-49 的唯一授予面）。
     * 与其它三个方法不同，这里没有交集可取——策略侧不存在该字段，任何"从命名空间清单或
     * permissions 反推标签"的实现都等于给能力标签加了第二个授予面，§7.5 规则明令禁止。
     * 调用方是 §7.3 项 3：对 requiredCapabilities 逐项判定，返回 false 即 ACCESS_DENIED。
     * @param capability 标签串（read:<namespace> 形式或 async），逐字符精确匹配
     * @returns 未过期且标签已授予为 true；capabilities 缺省（含被绕过类型传成 undefined 的情况，
     *          new Set 视作空集）时恒 false，保持 fail-closed
     */
    hasCapability(capability) { return !isExpired() && capabilities.has(capability); },
  };
}