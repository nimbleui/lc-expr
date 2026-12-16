/**
 * 执行轨迹（§13.1）。事件覆盖集合 = childrenOf 先序遍历到的节点集合；
 * 结构记录不产出事件、不占配额；默认脱敏（只记路径/类型，不记完整值）。
 * 达到 maxTraceEvents 后置 truncated，禁止静默丢事件。
 */
import type { NodeId, TypeRef } from '../types';
import type { ExpressionErrorCode } from '../errors/codes';
import type { ExecutionStats } from './budget';

/**
 * deny 事件 `rule` 字段的封闭词表：标识"哪一层判定挡的"，与 `code`（哪枚错误码）是两个维度。
 *
 * 为什么需要它：§13.1 要求能按规则聚合授权命中，而此前实现把错误码原样塞进 rule，
 * 两字段恒等 ⇒ 该字段不携带信息，宿主无法区分"命名空间没放行"与"字段级 pattern 没放行"
 * （二者同为 ACCESS_DENIED），也无法把危险键拦截与授权拦截分开统计。
 * 取值与 §7.5.1 判定链的层一一对应，由**各拒绝构造点**写入 ExpressionError.details.rule，
 * 解释器的 catch 腿只透传，不在事后反推——反推会随 details 键的增减静默失真。
 * 刻意不含 'pattern'：PATTERN_DENIED / PATTERN_TOO_COMPLEX 不走 deny 臂（只记 exit），
 * 给它们留取值会诱使消费方以为能在这条臂上聚合到模式类拒绝。
 */
export type DenyRule =
  /** 命名空间交集未放行（§7.5.1 命名空间行），details 带 namespace。 */
  | 'namespace'
  /** 字段级 pathPattern 未放行（§7.5 容器语义 / §5.4 规则 4），details 带 namespace 与 path。 */
  | 'property-path'
  /** 函数名不在 grant.functions ∩ policy.allowedFunctions 内（§7.5.1 函数行），details 带 name。 */
  | 'function'
  /** 函数声明的 requiredCapabilities 有一项未被授权（§7.5.1 能力标签），details 带 capability。 */
  | 'capability'
  /** 路径或数据键命中危险键名（§7.2.3），与授权无关，码为 UNSAFE_PROPERTY。 */
  | 'dangerous-key';

export type TraceEvent =
  | {
      /**
       * 事件的判别式 tag，取值 read 表示"一次上下文读取的现场"。
       * 写点唯一：runtime/readPath.ts 的 readContext，只在 status 为 ok 与 missing 两条成功腿各写一条；
       * denied、error、memo 命中、版本漂移都不写，所以本臂条数受 maxContextReads 与读取去重影响，
       * 不等于命名空间出现次数。六臂按 §13.1 原样内联成匿名联合而非六个 interface：各臂只在这一个
       * 类型别名里出现，消费方凭 tag 收窄即够，具名只会把 index.ts 的公共导出面撑宽六份。
       */
      kind: 'read';
      /**
       * 触发本次读取的 AST 节点 id，落在 §4.4.3 childrenOf 先序覆盖集合内（F-79 的覆盖口径）。
       * 折叠链上的多跳共用同一个 id，因此"一次成员访问一条 read"并不成立；结构记录（StaticKey 等）
       * 无 id、不产事件也不占配额。NodeId 的别名本体是 string，Core 不校验它是否真属于本次执行的产物。
       */
      nodeId: NodeId;
      /**
       * 被读命名空间名（§3.3 的取值域），取 §5.4.1 路由解析结果原样写入：不带租户前缀、不带表达式身份，
       * §7.7 要求的隔离与权限由持有轨迹的日志侧施加。未注册名在解释器层就报 SEM_UNKNOWN_NAMESPACE，
       * 走不到本臂，故这里出现的名字必然已在 Provider 注册。
       */
      namespace: string;
      /**
       * 折叠完成的读取路径段序列，顺序即访问序：string 是属性名，number 是数组下标或迭代序。
       * 空数组合法，语义为"读命名空间根"。事件按引用持有 readContext 收到的那条数组（另拷一份的是
       * origin），调用方复用同一数组再改写会波及已记事件；任何一段是危险键名即抛 UNSAFE_PROPERTY，
       * 也就不会留下本事件（§7.2.3）。
       */
      path: readonly (string | number)[];
      /**
       * 路径里是否含计算键段：静态成员链为 false，索引访问形态为 true，与 recordRead 的第四参同一枚值。
       * 它决定 §8.1 依赖边的失效范围——漏报成 false 会让增量重算漏掉整条链而留下脏值，
       * 本字段没有运行期判据可自证，只能靠调用方（解释器的折叠逻辑）保证。
       */
      dynamic: boolean;
      /**
       * 读取结果的类型标注（§9.2 的 TypeRef），由 tagToType 对**实际读回的值**现场推导：
       * ok 腿给该值的运行期值档（array 只到 element=unknown、object 的 properties 留空），
       * missing 腿恒为 primitive/undefined。与 eval/call 臂共用同一映射，口径一致。
       * 刻意不取 Schema 声明类型：声明类型与实际值可能不符（§10.1 项 4 不默认放宽为 any），
       * 轨迹要记的是"这次真读到了什么档"，不是"配置说应该是什么"。
       * 同样只到容器这一层、不展开内部（默认脱敏，§13.1 第二条），故不得用于结构级四端比对（§18.5）。
       */
      type: TypeRef;
      /**
       * 脱敏后的值摘要，仅在显式开启值级调试时出现，受 §13.4 六项治理约束；缺键即"默认脱敏、未记值"
       * （§13.1 第二条）。第一阶段 Core 的六个写点从不填该字段，消费方不得假设它存在。
       * 没有逐字段长度判据：越限只在整份快照层面按 maxSnapshotBytes（附录 D.1 该行）判定，
       * 宿主自行注入时须自律，Core 既不校验也不截断。
       */
      summary?: string }
  | {
      /**
       * 判别式 tag，取值 eval 表示"某个节点求出了值并成功离开控制点"。
       * 写点在解释器 evalNode 的收口处、位于 checkOutput（控制点 6）之后：越限的输出只抛不记，
       * 抛错路径改由 deny 与 exit 表达；短路未执行的节点不产事件（附录 A.4），
       * 所以本臂序列是"实际走过的那条路"，不是产物节点表的副本。
       */
      kind: 'eval';
      /**
       * 求值成功的节点 id。与 read 臂不同，本臂的 nodeId 与先序节点一一对应：解释器每进入一个节点
       * 就先计一步（stats.steps），成功返回才落一条 eval，故步数总不小于本臂条数、两者不可互推
       * （附录 D.2 的 steps 公式是编译期预估的第三个口径，勿与本字段计数混用）。
       */
      nodeId: NodeId;
      /**
       * 该节点的构造名，实现直接写 node.kind，故取值域就是 §4.4 的十三种 NodeKind；类型却只标 string，
       * 因为 §14.2 把新增 kind 定为 Major 且要求消费方按 kind 分支——类型层刻意不做穷举窄化，
       * 读到未知值时消费方须自行兜底，而不是假定 switch 已覆盖全集。
       */
      node: string;
      /**
       * 产出值的运行期值档，由 tagToType 现场推导，与 §9.2 的静态推断类型无关：数组只到 array/unknown、
       * 对象恒为空 properties，即"知道是个容器、不展开内部"。这既满足 §13.1 的"可记录节点类型"，
       * 又守住默认脱敏不暴露结构内容，代价是不能据它做结构级一致性判定。
       */
      type: TypeRef;
      /**
       * 本节点结果的脱敏摘要；与 read 臂同一条准入线（§13.4），第一阶段 Core 恒不填。
       * 之所以仍留在类型里，是因为宿主侧 Debug Snapshot 会复用同一事件形状写值级轨迹，
       * 去掉它会让那条路径不得不另造一套结构（文档未冻结该复用点，Phase 1 按现状保留字段）。
       */
      summary?: string;
      /**
       * 本节点自身耗时，单位毫秒。取 `ctx.budget.snapshot().elapsedMs` 在节点入口与收口处的差值，
       * 因此与 ExecutionTrace.stats.elapsedMs 同一时间源（EngineOptions.clock，缺省 Date.now），
       * 假时钟下两者一致、可互相核对（§18.5）。
       * 口径是"本节点语义求值 + 控制点 6"的墙钟时长，**含其子节点的耗时**（evalNode 递归），
       * 所以父节点的 elapsedMs 不小于子节点之和，不能把本臂逐条相加当作总耗时——
       * 总耗时只在 stats.elapsedMs 上（§13.3 执行耗时行）。
       * 精度受时钟分辨率限制：同步纯表达式常常整段落在同一毫秒内，此时逐条为 0 是真实读数而非缺值。
       */
      elapsedMs: number }
  | {
      /**
       * 判别式 tag，取值 call 表示"一次注册函数的调用已完整通过校验链"。
       * 写点在解释器 evalCall 末尾，即 §7.3 校验链与项 6（返回类型、值模型）全部通过之后：
       * 被拒的调用没有 call 事件，只能在 exit 里看到错误码，所以"调用次数 = call 条数"仅在无失败时成立。
       * 本臂字段最多，仍与其他臂同样匿名内联——它不是可独立复用的契约，只作 TraceEvent 的一个分支存在。
       */
      kind: 'call';
      /**
       * Call 节点自身的 id（不是被调函数的定义处），用于把事件钉回 §4.4.3 先序里的哪一个调用点。
       * 同一函数在表达式里被调多次会产生多条 call 事件、nodeId 各异，按 name 聚合与按 nodeId 定位
       * 因此是两个维度，消费方别混用。
       */
      nodeId: NodeId;
      /**
       * 解析后命中的函数名，取 §6.2 元数据的 name 字段：不含命名空间前缀与别名，别名调用在轨迹里
       * 表现为真实名。命名冲突与未知名分别在执行期报 REGISTRY_INVALID、UNSPECIFIED_SEMANTICS，
       * 不会带着空值进入本字段。
       */
      name: string;
      /**
       * 实际执行的函数版本串（§6.2 的版本语义），来自 §6.4 注册表快照在编译期绑定的那一份定义，
       * 因此同一表达式两次执行可能记录不同版本。name 与 version 合起来才是排障时的唯一定位键，
       * 单看 name 无法复现结果——快照换版属 §14.2 的变更治理范围。
       */
      version: string;
      /**
       * 本次调用入账的声明成本，取 def.cost（附录 D.2 用它累加 functionCost）。
       * 它是注册期写死的静态数值，不是实测耗时；Profile 基线 maxFunctionCost 为 256 至 1024（附录 D.1），
       * 耗尽即 EXECUTION_LIMIT。Core 不校验"各条 call 的 cost 之和等于 stats.functionCost"，
       * 配额截断后事件数必然小于真实调用数——§13.3 的函数调用行把这条写成硬约束（不得用事件条数替代计数）。
       */
      cost: number;
      /**
       * 实参类型序列，顺序与形参一一对应、长度即元数（数组只读、不去重、不排序）。
       * 普通值走 tagToType，与 eval 臂同样不展开容器内部；§6.5 的 LambdaHandle 实参被折成
       * 一个 params 为空、returns 为 unknown 的 function 类型——值域里没有"句柄"这一档，
       * 品牌也不允许外泄，所以句柄的真实签名在本字段里是有意的信息损失。
       */
      argTypes: readonly TypeRef[];
      /**
       * 声明返回类型，直接取 def.returns（§9.2 的 TypeRef），不是实际产出的值类型。
       * 实际值若与之不符，校验链项 6 已在写入之前抛 INVALID_EXPRESSION_VALUE，
       * 于是本字段恒可当作"该调用被许可的输出形状"读，可用于比对产物绑定，不必担心记录到违规值。
       */
      returnType: TypeRef;
      /**
       * 本次调用耗时，单位毫秒。起点取 evalCall 入口的账本 elapsedMs，终点取校验链项 6 全部通过之后，
       * 因此**含校验链、实参求值与异步等待**：异步调用的等待跨越生成器让出点，终点在解包之后取，
       * 等待时长天然被计入（这正是"定位慢路径"需要的口径）。
       * 与 eval 臂同源同钟，且本臂区间被该 Call 节点的 eval 臂区间包含，两者可互相核对。
       * 与 cost 字段是两回事：cost 是注册期声明的静态预算成本，本字段是实测墙钟时长。
       */
      elapsedMs: number }
  | {
      /**
       * 判别式 tag，取值 callback 表示"§6.5 协议下 Lambda 体被唤起了一次"。
       * 写点在 LambdaHandle 的 invoke 内、判额通过且 consumeCallback 入账之后：越限走
       * LAMBDA_INVOCATION_LIMIT（或 EXECUTION_LIMIT）直接抛出，不留本事件。
       * 四字段是本批最小的一臂，保持匿名而不抽命名 interface 的另一个理由是：它只为"事件流里多一条
       * 可数的回调"服务，独立命名等于给 Core 之外开一个可自拼的构造入口，违反 §13.1 的唯一生产者前提。
       */
      kind: 'callback';
      /**
       * 被唤起的那个 Lambda 节点 id，取绑定表里登记的节点而非调用点：同一体被集合逐元素重入时
       * 多条事件共享此值。它计入 maxCallbackInvocations 的观测面（附录 D.1 该行，1000 至 20000），
       * 与 eval 臂的节点事件是两套编号，别按 nodeId 去重。
       */
      nodeId: NodeId;
      /**
       * 声明该 lambda 的**宿主构造**节点 id：发起这次高阶调用的那枚 Call 节点（集合遍历处），
       * 由 makeLambdaHandle 在实参投递时从调用点取 node.id 存进绑定，与上一字段（箭头本体 id）不同源。
       * 用途是把一次回调归属回具体的 map/filter/reduce 调用点：同一箭头被多个调用点复用时，
       * nodeId 相同而本字段各异，据此可区分"哪一处遍历触发了这次回调"。
       * 文档未冻结"宿主节点"的取法，Phase 1 取发起调用的 Call 节点——它是 AST 里真实存在、
       * 与箭头有直接实参关系的最内层构造；不取整表达式根（那会让本字段对同一执行恒同值、失去定位力）。
       */
      lambdaOf: NodeId;
      /**
       * 第几次回调，零起的元素下标，来自 §6.5 的 invoke meta。它同时是判额依据
       * （与 min(spec.maxInvocations, maxCallbackInvocations) 比较）与依赖路径拼接的末段（§8.1），
       * 不参与求值本身；越界即 LAMBDA_INVOCATION_LIMIT，此时本臂不产出事件。
       */
      index: number }
  | {
      /**
       * 判别式 tag，取值 deny 表示"一次授权判定把访问挡住了"。
       * 写点在解释器 evalNode 的 catch 腿，且只认 ACCESS_DENIED 与 UNSAFE_PROPERTY 两枚码——
       * 二者是授权与安全判定、需要独立聚合，其余错误只在收口处记 exit，不叠第二条事件（§13.1 的
       * 一次失败一条 exit 前提由此成立）。本臂匿名内联的理由同 read 臂：仅作为 union 的一支被收窄。
       */
      kind: 'deny';
      /**
       * 被挡节点的 id，取抛出错误绑定的那个节点，与同一次执行的 exit 事件不同源（后者恒为 ast 根）。
       * 折叠链上多跳共用成员节点 id，且实现一律用该节点的 span，附录 E 对两枚码期望的归属粒度
       * 在此未细分，因此 nodeId 只能定位到"哪一段链"，定位不到具体哪一跳被拒。
       */
      nodeId: NodeId;
      /**
       * 触发的错误码，表达式实际只有 ACCESS_DENIED（命名空间或字段级 pattern 未放行）与
       * UNSAFE_PROPERTY（路径含危险键名，§7.2.3）两值，取值域窄于 ExpressionErrorCode 的声明类型。
       * 语义与分桶见附录 E：§13.3 的 accessDenied 桶与引擎 statsData 累加走的都是同一枚码。
       */
      code: ExpressionErrorCode;
      /**
       * 挡下本次访问的**判定层**标识，取值域是 DenyRule 五值（namespace / property-path /
       * function / capability / dangerous-key），由各拒绝构造点写进 ExpressionError.details.rule、
       * 解释器 catch 腿原样透传。与 code 是两个维度：同为 ACCESS_DENIED 的命名空间拒绝与字段级
       * pattern 拒绝在此可区分，危险键拦截（UNSAFE_PROPERTY）也自成一类，于是 §13.1 的
       * "按规则聚合授权命中"才真正可执行。
       * 类型仍标 string 而非 DenyRule：与 node 字段同一取向——§14.2 把消费方按值分支定为责任，
       * 类型层不做穷举窄化，读到表外值时消费方须自行兜底。
       * 不含 Capability pattern 原文与 grant 来源：那些是配置内容，按 §13.4 脱敏线不进默认轨迹。
       */
      rule: string }
  | {
      /**
       * 判别式 tag，取值 exit 表示"本次执行在驱动层收口"。
       * 每次执行至多一条：成功走 finish 腿、失败走 fail 腿，二者互斥；被 §4.5.1 绑定复校或 dispose
       * 短路挡在解释器之外的调用连本事件都没有，故不能用 exit 条数推断 evaluate 被调了几次
       * （那一枚在 §13.3 的 evaluateCount 上）。本臂同样匿名内联：轨迹的可信度依赖"只有控制点能造事件"，
       * 给六臂各自导出名字等于把构造入口交出去（§13.1 的类型注释口径）。
       */
      kind: 'exit';
      /**
       * 恒为产物 ast 根节点的 id：收口时已脱离具体节点，只能给整表达式区间（§13.2 的归因阶梯末级）。
       * 因此本臂的 nodeId 不参与"覆盖集合 = 先序节点集"的比对，那条判据只由 eval 臂承担。
       */
      nodeId: NodeId;
      /**
       * 结局三档：ok 是正常返回（含合法的 undefined，缺值不等于失败）；error 是业务或运行期失败；
       * abort 只认 CANCELLED 与 TIMEOUT 两枚码——主动取消与超时不算业务故障。§10.2 规则 4 的
       * 过期结果丢弃同样落 abort。需注意它与引擎侧分桶不是一条尺：EXECUTION_LIMIT 在 fail 里记 error，
       * 却和 CANCELLED、TIMEOUT 一起进 EngineStats.evaluateAborted（§13.3 状态行、§5.3），
       * 所以"轨迹说是失败、计数说是中止"是预期差异，消费方别拿本字段去核对该桶。
       */
      result: 'ok' | 'error' | 'abort';
      /**
       * 归一后的错误码，供按码聚合。缺键即"执行成功"（result 为 ok 时实现不写该字段），
       * 与"有值但为空串"是两种状态；取值范围是附录 E 全集，包括宿主异常被 toExpressionError
       * 折成的 RUNTIME_ERROR。本字段与 deny 臂的 code 可在同一次执行里同时出现，一次失败允许两条事件。
       */
      code?: ExpressionErrorCode };

/**
 * 一次执行的轨迹产物（§13.1 的 ExecutionTrace，§5.2 把它投影为 ExecutionContext.trace）：
 * 由 TraceRecorder.finish 定稿并挂到 §5.2 的 ExecutionContext.trace（引擎在求值收口处赋值）。
 * 五个字段全部只读，构造点唯一，
 * Core 之外不得自行拼装——否则"轨迹由 §5.1 控制点写入"这条前提就失去约束（§13.1 的类型注释）。
 */
export interface ExecutionTrace {
  /**
   * 日志关联键（§13.1 的 traceId 行），把同一执行的轨迹事件与审计日志串起来。
   * 值由引擎在评估入口取本次执行的关联标识（宿主传入或引擎生成）后交给构造器，
   * 记录器自身不生成、不改写。§7.7 的租户隔离由持有它的日志侧保证，故这里刻意不掺入租户与表达式身份，
   * 也不承诺格式（无长度与字符集判据，Core 不做校验）；不参与 §4.5.2 缓存键与附录 D.3 / D.6 指纹输入。
   */
  readonly traceId: string;
  /**
   * 本次执行已入账的事件序列，按记录器 push 的先后排列，即 §4.4.3 childrenOf 先序与运行时序的叠影：
   * 短路分支不产出事件（附录 A.4），所以它不是节点表而是"实际走过的那条路"。覆盖集合恰为先序遍历到的节点
   * （§13.1 第四条），结构记录（StaticKey 等无 nodeId 者）不产出事件、不占配额。
   * 条数上界 = 本次生效 maxTraceEvents（附录 D.1 的 Trace 行），越限部分改由 truncated 表达，不静默丢弃。
   * readonly 只是类型层承诺：finish 交出的仍是记录器内部数组本身（见 finish 实现侧注释），
   * 且元素按引用持有，默认脱敏靠调用方不写 summary 维持（§13.4）。
   */
  readonly events: readonly TraceEvent[];
  /**
   * 是否因达到 maxTraceEvents 而丢弃过事件（§13.1"禁止静默丢事件"的可判定形态）。
   * 语义是"至少有一条事件没进轨迹"，而非"丢了哪几条、丢了几条"——记录器只置一个不回退的布尔。
   * 为 true 时 events.length 恒等于配额上限，且不能据事件数反推预算消耗（账本另在 stats）；
   * 消费方是调试面板与审计：看到 true 就该按"轨迹不完整"下结论，不得按空档补全求值路径。
   */
  readonly truncated: boolean;
  /**
   * 本次执行是否被采样（§13.3 轨迹完整性行、附录 D.5 采样口径）。
   * 决策在引擎与平台侧、构造期注入：成功执行默认不落审计，失败与拒绝 100% 记录。
   * 第一阶段 Core 不做抽样、引擎恒传 true，故它当前只是下游解读"这条轨迹是否代表性样本"的标记位，
   * 不影响记录行为，也不参与任何判定。
   */
  readonly sampled: boolean;
  /**
   * 同一次执行的预算消耗汇总，由 finish 的入参原样带入（§5.2 的 ExecutionStats 槽位、§13.3 预算消耗行）。
   * 它与 events 是两套口径：事件会被配额裁剪与采样左右（§13.1、附录 D.5），账本读数不会，
   * 故不得用事件条数反推预算消耗；§13.3 的"预算消耗"一行取的也是本字段。
   * 取值时刻须在执行结束之后，否则 elapsedMs 偏小；轨迹不做二次结算，也不补执行结果的状态。
   */
  readonly stats: ExecutionStats;
}

/**
 * 单次执行的轨迹记录器契约（§13.1 的运行期载体，投影到 §5.2 ExecutionContext.trace）。
 *
 * 生产者只有两处：解释器的控制点（eval / deny / callback / call / exit）与读取边界的 read 事件；
 * Core 之外不得自行构造轨迹（§13.1 注释：由 §5.1 控制点写入）。
 * 记录器与账本解耦：事件集合与 ExecutionStats 是两套口径，附录 D.5 与 §13.3 明确
 * 不得用事件条数反推预算消耗——truncated 之后事件数会失真，stats 不会。
 */
export interface TraceRecorder {
  /**
   * 落一条控制点事件，是 §13.1 事件流的唯一写入点。
   *
   * 唯一作用是施加 maxTraceEvents 配额（附录 D.1 的 Trace 行）：已满则置 truncated 并丢弃本条，
   * 且丢弃是显式可观测的——§13.1 禁止静默丢事件，所以下一条与第一万条走的是同一条路。
   * truncated 一旦置位不回退，finish 之前多次越限只记一个布尔。
   * 本方法不抛错、不占用预算、不校验 kind 的取值合法性（封闭枚举由类型层把守，新增 kind 属
   * §14.2 Major）；也不做脱敏——是否写 summary 由调用方决定，第一阶段 Core 从不写该字段（§13.4）。
   *
   * @param event 一条 TraceEvent，六种 kind 之一；nodeId 必填且必须是 §4.4.3 childrenOf 先序覆盖的
   *              节点（结构记录如 StaticKey、Template 的 Text 包装没有 nodeId，不应出现在此处，
   *              也不该占配额）
   */
  push(event: TraceEvent): void;
  /**
   * 结算轨迹，在执行结束时一次性产出对外的 ExecutionTrace（§5.3 的 evaluate 返回值与
   * §7.6.1 的结果信封都取这份）。
   *
   * 与 push 一样不做二次裁剪，也不排序——events 数组本身即先序/时序的产物。
   * 采样事实由构造期注入（§13.3 的 sampled 行，决策口径附录 D.5：成功执行默认不落审计、
   * 失败与拒绝 100% 记录），本方法不参与判定。
   *
   * @param stats 同一次执行的预算消耗汇总，来自 BudgetConsumer.snapshot()（§13.3 把执行耗时、
   *              函数调用、预算消耗三项都挂在它上面）；调用方须在执行结束后再取，否则 elapsedMs 偏小
   * @returns ExecutionTrace：traceId（§7.7 日志关联键）、events、truncated、sampled、stats 五项齐备；
   *          无值时不存在"未生成"这一态，空数组配 truncated=false 即"该执行没有可记事件"
   */
  finish(stats: ExecutionStats): ExecutionTrace;
}

/**
 * 构造一次执行的轨迹记录器（§13.1 的唯一实现与唯一构造点，由 §5.3 引擎在评估入口创建）。
 *
 * 一次执行一个实例，生命周期与 executionId 等长，随执行结束由 finish 定稿；
 * 引擎侧用弱键把它与 ExecutionContext 关联，避免轨迹表随执行数无界增长（§8.4 的内存口径同理）。
 * 闭包只私有两个状态：events 数组与 truncated 位。没有任何脱敏、采样或过滤逻辑——
 * 事件内容（是否写 summary）由调用方决定，默认只带路径与类型（§13.1 的脱敏硬约束）；
 * 是否记录由 §10.2 规则 4 那样的场景自行取舍（过期执行丢弃时只记轨迹、不报错）。
 * 配额判定与预算账本无关：maxTraceEvents 不进入 BudgetConsumer，也不计入 ExecutionStats。
 *
 * @param traceId 日志关联键，写进产出的 ExecutionTrace.traceId；§7.7 要求它能定位到租户与执行，
 *                但不携带业务含义，缺失时由引擎按 ctx.traceId 兜底
 * @param maxEvents 事件配额上限，取本次生效 limits.maxTraceEvents（附录 D.1 的 Trace 行，
 *                  Profile 基线 128 至 512）；与 maxAstNodes 是同一棵树上的两个计数（F-79），可互相对账。
 *                  传 0 表示"一条都不留"：首个事件即置 truncated，且不区分失败类事件（附录 D.5 的
 *                  "失败/拒绝 100% 记录"由调用方保证，记录器自身不做类别豁免）
 * @param sampled 采样结论，写进产出对象的 sampled（§13.3 轨迹完整性行）。第一阶段 Core 不做抽样，
 *                引擎恒传 true；置 false 只影响下游对"这条轨迹是否代表性样本"的解读，不改变记录行为
 * @returns TraceRecorder 实例（push 累计、finish 定稿）；finish 可重复调用，每次都返回同一份内部数组
 */
export function createTraceRecorder(traceId: string, maxEvents: number, sampled: boolean): TraceRecorder {
  const events: TraceEvent[] = [];
  let truncated = false;
  return {
    /**
     * 实现体：`events.length >= maxEvents` 时置 truncated 并丢弃，否则原样追加（不复制、不改写）。
     * 边界是"配额用满才丢"——第 maxEvents 条仍会入账，越界的第一条起才触发 truncated，
     * 所以 truncated=true 恰好等价于"至少有一条事件没进轨迹"（§13.1 的禁静默丢事件由此可判定）。
     * 无类别豁免：read、eval、deny、exit 走同一条配额，配额耗尽后连失败现场的 exit 也会被丢。
     *
     * @param event 事件对象本体，按引用存入内部数组；调用方若复用同一对象再改字段会影响已记事件
     */
    push(event) {
      if (events.length >= maxEvents) { truncated = true; return; }
      events.push(event);
    },
    /**
     * 实现体：把闭包内五个字段组装成 ExecutionTrace 返回，不做排序、不去重、不再判配额。
     *
     * 现状需要如实说明：events 是按引用交出的，ExecutionTrace 上的 readonly 只挡类型层，
     * 定稿之后再调用 push 仍会改动这份已交出的轨迹；引擎的调用序是"解释器结束 → finish"
     * （§5.3 的 evaluate 路径），因此实际不会越界写入，但本方法不提供冻结保证。
     * stats 也不在这里刷新——elapsedMs 的终值由 BudgetConsumer.snapshot() 负责（§13.3 执行耗时行）。
     *
     * @param stats 同一次执行的消耗汇总，须由调用方先取 budget.snapshot() 再传入（可重复传入同一个对象）
     * @returns ExecutionTrace，五项齐备：traceId、events（按 push 顺序即 §4.4.3 先序/时序）、
     *          truncated（配额是否触顶）、sampled（构造期注入的采样结论）、stats
     */
    finish(stats) {
      return { traceId, events, truncated, sampled, stats };
    },
  };
}