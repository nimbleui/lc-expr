/**
 * AST 节点契约（§4.4，F-76/F-77/F-79 冻结形态）。
 * 本文件同时承载契约的类型层自校验载体（ArtifactShapeLint / ChildrenOfLint 及断言行）：
 * 它们不是装饰——NodeKind 增员而形状表/子节点表漏行时，断言行在 tsc 下当场报错（T2-AST-02/03）。
 */
import type { NodeId, SourceSpan } from '../types';

/**
 * 全部 14 种节点的公共底座（§4.4 契约块）。一个对象只有同时带上 kind + id + span 三件套才算 AST
 * 节点，这是 §4.4.3「计数单位」把 ObjectPropertyNode、Template 的 Text/Expression 包装、StaticKey
 * 三类结构记录排除在 maxAstNodes 与深度之外的判据来源。
 * 三字段由 Parser 的每个构造点同时写入（parser.ts 各 kind 的字面量构造），加载期由 parseNode 的
 * base 一次重建（§4.4.1 不变量 2：唯一的产物节点构造入口，绝不返回半构造对象）。
 * 派生接口只重声明 kind 以收窄字面量，id 与 span 直接继承；§4.4.2 第 ① 项把这三项列为公共前置，
 * 故 NodeOwnFields 用 keyof 节点 − keyof BaseNode 扣除它们，形状表只登记自有字段。
 */
export interface BaseNode {
  /**
   * 节点类别的判别式，取值域即 NodeKind 的 14 种白名单。§4.4.2 第 ② 项只判它是否在表内、
   * 完全不判字段（「kind 合法但形状非法」正是 F-77 补第 ① 项的动机）；表外 kind 与把 StaticKey
   * 当 kind 传入都按 §4.4.3「拒绝行为」拒为 ARTIFACT_INVALID，不做忽略未知节点的宽容处理。
   * 运行期有四个以它选分支的站点必须同步：childrenOf、analyzer 的 walk、interpreter 的 evalNode、
   * serializeAst（新增 kind 漏任一处理论上由 strict 与 ChildrenOfLint 断言翻红）。
   * 现状：本接口声明 readonly，派生接口为收窄字面量重写成可变声明，节点对象也未 Object.freeze，
   * 因此 §4.4.1 不变量 7 的只读承诺当前只落在产物字段的 `readonly ast` 一层。
   */
  readonly kind: NodeKind;
  /**
   * 节点标识，由 compiler/artifact.ts 的 createIdFactory 现场发号（n1、n2… 单调递增），每次 compile
   * 新建一个工厂。§4.4.1 不变量 8 只承诺「同一次编译产物内稳定唯一」，不承诺跨 compilerVersion 持久，
   * 所以落库与跨端比对用的定位一律走 NodePath（§4.5.3 的 lambda:<path> 正是为替代 lambda:<nodeId>）。
   * 消费点：analyzer.ts 用 nodePos 把 id 映到先序号、resolvedCalls 与 lambdaSpecs 两张表以 id 为键，
   * interpreter.ts 的 TraceEvent.nodeId（§13.1）与 LambdaHandle.nodeId（§6.5）直接携带它，
   * parser.ts 的 parenthesized 集合也用它区分「同层」与「括号内」。序列化照常落盘，指纹不依赖它。
   */
  readonly id: NodeId;
  /**
   * 本节点覆盖的源码区间（§4.2：UTF-16 code unit 偏移，end 排他）。Parser 的中缀/前缀构造取
   * left.span.start 作起点、spanFrom 取上一枚已消费 Token 的终点；Identifier 与 Template 直取 Token 自身区间。
   * 两条硬约束：① 必须落在源码边界内（§4.4.2 第 ⑤ 项，loadArtifact 逐节点复校，越界即 ARTIFACT_INVALID）；
   * ② 子节点区间必须被父节点整体包含，判据写死为 parent.span.start <= child.span.start &&
   * child.span.end <= parent.span.end（§4.4.1 不变量 3，F-78 把原先的「不得无故超出」换成可判谓词）。
   * 注意本字段只承载区间事实，不决定诊断报哪一段——归属由 §13.2 规则 9 的六级阶梯逐码冻结在附录 E 第 5 列。
   */
  readonly span: SourceSpan;
}

export type ExpressionNode =
  | LiteralNode
  | IdentifierNode
  | ArrayNode
  | ObjectNode
  | MemberNode
  | CallNode
  | UnaryNode
  | BinaryNode
  | ConditionalNode
  | ArrowFunctionNode
  | LetNode
  | VarNode
  | AssignNode
  | SeqNode
  | WhileNode
  | TryNode
  | ThrowNode
  | TemplateNode
  | PipeNode
  | AwaitNode;

/**
 * 字面量节点（§4.4）：Parser 的 number / string / true|false|null|undefined 关键字三类构造点产出的叶子。
 * childrenOf 对它恒返回空数组，是递归的叶子情形之一（另一个是 Identifier）。
 * 自有字段只有 value，且它是 §4.4.2 形状表里唯一「键必须存在、值可为 undefined」的字段——
 * 该特例与 §4.4.3 的显式编码协议（EncodedLiteral）是同一件事的两面。
 */
export interface LiteralNode extends BaseNode {
  /**
   * 判别式收窄为 'Literal'。交叉类型 PipeStage 依赖这类字面量判别在类型层成立（否则
   * `stage.callee.kind === 'Identifier'` 的收窄就退化成运行时断言），故每个节点接口都重写本字段。
   * parseNode 的 Literal 分支要求键集合恰为 kind/id/span/value，多键少键同判 ARTIFACT_INVALID。
   */
  kind: 'Literal';
  /**
   * 字面量原值，值域是 §9.1 标量五元（string、number、boolean、null、undefined），不接受对象或数组——
   * 复合字面量另有 Array/Object 两种 kind。写入点全在 parsePrefix：数字与字符串直取词法层 value，
   * 四个关键字各自折成对应标量，其中 `undefined` 一词让本字段合法地为 undefined（§4.4.2 第 ① 项特例）。
   * number 一侧受 §4.2.3 约束：NaN 与 ±Infinity 不会出现在 AST，-0 需在序列化时用 Object.is 保留符号
   * （serialize.ts 的 negZero 腿，裸 JSON 会塌成 0）。消费点是 analyzer 的字面量类型推导与
   * interpreter 的 Literal 分支（原值直取、不做字符串化——A.7 的转换只在模板插值与转换函数处发生）。
   */
  value: string | number | boolean | null | undefined;
}

/**
 * 标识符节点（§4.4）：裸名字，同时充当命名空间根、成员链根与管道阶段的 callee（后者由 PipeStage 强制）。
 * 由 parser.ts 的 identifierFrom 单点构造。本节点不携带任何解析结论：名字是否已注册、是否遮蔽保留名
 * 都在语义层判（§5.4.1 的未知名优先级、SEM_UNKNOWN_NAMESPACE / SEM_RESERVED_NAME），Parser 拿不到
 * registry 与 ScopeProvider。
 */
export interface IdentifierNode extends BaseNode {
  /**
   * 判别式收窄为 'Identifier'。它同样是 §4.4.3 计数里的最小单位：管道阶段每计 2 中的一半就是它，
   * 因此「阶段存成裸 Identifier 还是 Call」会直接改变节点总数（F-76 的动机）。
   */
  kind: 'Identifier';
  /**
   * 规范化后的名字文本，取词法层 ident Token 的 value（§4.2.2 把 NFKC 规范化冻结在词法层这一个入口），
   * raw 仅兜底。于是组合序列与预组合形式在 AST 上是同一个字符串，后续的名字比对才有可比性。
   * 消费点：analyzer.ts 的 registered.has / lookupParam / checkDangerous（§7.2.3 危险键名），
   * interpreter.ts 的 lookup 与链根命名空间判定（namespaces().includes），未注册时以
   * SEM_UNKNOWN_NAMESPACE 报 root.span；UNKNOWN_FUNCTION 诊断的 details.name 也取自它。
   * 空串不是合法取值（词法层标识符规则保证），保留字出现在名字位由 LEX_RESERVED_WORD 拦在构造之前。
   */
  name: string;
}

/**
 * 数组字面量节点（§4.4）：parsePrefix 的 `[` 分支产出，元素恒为完整表达式节点。
 * 本 DSL 没有稀疏数组——`[1,,2]` 的空位会走到前缀分支报 PARSE_UNEXPECTED_TOKEN，
 * 所以 elements 里不存在洞，childrenOf 的逐索引下标与源码元素位一一对应（附录 A.8 同序）。
 */
export interface ArrayNode extends BaseNode {
  /**
   * 判别式收窄为 'Array'。数组字面量整体是一个节点，规模成本全在子树里，故 maxAstNodes 的
   * 压力来自元素个数而非本节点。
   */
  kind: 'Array';
  /**
   * 元素节点数组，源码序，可为空数组（`[]` 合法）。载体推导为 'nodeList'：childrenOf 走 slice
   * 按索引升序原样展开，于是本数组下标同时充当 NodePath 段与 §6.5 回调的位次参照，任何一端重排
   * 都会让 §18.5 的逐节点比对失配（§4.4.3 要求「逐索引升序」）。
   * 消费点：interpreter 的 Array 分支逐项求值、产出前判 maxArrayLength 再 Object.freeze 交出（§9.1 规则 3），
   * analyzer 归约元素类型；加载侧由 parseNode 的 childArray 逐项先序重建——非数组一律拒，
   * 不做「单个节点当数组」的宽容补形（§4.4.2 禁止补默认值）。长度上限不在语法层判。
   */
  elements: ExpressionNode[];
}

/**
 * Object 的一条属性的**结构记录**（§4.4）：§4.4.3「计数单位」明确它不是节点，不计 maxAstNodes、
 * 不进 childrenOf 序列，只有其内部节点就地展开。四字段由 parseObject 一次写全，parseNode 用
 * hasExactKeys(['key','value','computed','span']) 判其恰好四键，serialize.ts 的 encodeProp 按同序落形。
 * 刻意不 extends BaseNode：补上 id 它就长得像节点，而 §4.4.3「拒绝行为」要求把它当节点传入必须拒。
 */
export interface ObjectPropertyNode {
  /**
   * 键的两态载体：computed 为真时是任意 ExpressionNode（`{ [k]: 1 }` 里的 k 子树），为假时是
   * StaticKey 结构记录（ident、string、number 三种字面键由 parseObject 就地折好，前两者取 NFKC 值）。
   * 这个联合是 ChildCarrier 里 'nodeOrKey' 与 'props' 两腿的存在理由：静态键展开 0 个子节点、
   * 计算键展开 1 个，于是 §4.4.3 样例里 `{ [k]: 1 }` = 3、`page.user.age` = 3（F-79 / R6-P1-04）。
   * 现状偏差（parser.ts 已登记，本批只记录不改）：number 键走宿主 String 取文本，未过附录 A.7 的
   * numberToString 唯一入口，极端量级的数字键文本可能与执行期分叉——那里用的是 numberToString。
   */
  key: ExpressionNode | {
    /**
     * 静态键记录的判别式，取值只有 'StaticKey' 一枚，且它**不是** NodeKind 的成员：
     * §4.4.3 的「拒绝行为」条目规定把 StaticKey 当节点传入一律拒为 ARTIFACT_INVALID，
     * 附录 G.4 T2-AST-01 的负向用例（contract.test.ts 的 bad3）判的就是这条反向拒绝。
     * 写入点只有 parseObject 的三条字面键分支（ident、string、number），计算键那一腿
     * 由联合的另一侧 ExpressionNode 承载，两腿由 ObjectPropertyNode.computed 互斥选定。
     * 消费点是三处「按 kind 选腿」：serialize.ts 的 encodeKey 决定落双键记录还是递归落节点、
     * analyzer.ts 的 objectKeySpan 与对象键归约、interpreter.ts 的 Object 分支取键名。
     * childrenOf 本身不看它，只看 computed——静态键展开 0 个子节点是 §4.4.3 的固定口径。
     * 本行仍按 §4.4 契约块的原样内联书写，与下方 F-79 的 StaticKeyRecord 结构等价、可互相赋值；
     * 替换与否不影响推导：ChildCarrierOf 的 'nodeOrKey' 腿靠结构等价而非同名判定（文档未冻结此处取值）。
     */
    kind: 'StaticKey';
    /**
     * 键文本，唯一取值来源是词法层字面量 Token。ident 与 string 两条腿取 NFKC 规范化后的文本
     * （§4.2.2 把规范化冻结在词法层这一个入口），number 那条腿现状走宿主 String 取文本，
     * 未过附录 A.7 的 numberToString 唯一入口——这条偏差已在上方 key 字段注释登记，本批不改。
     * 类型层对内容零约束：parseStaticKey 只判 typeof value 为 string 并要 hasExactKeys 恰好两键，
     * 多带或缺带任一键都整条属性拒（ARTIFACT_INVALID，details.field='properties'）。
     * 危险键名（__proto__ 一类）不在本字段拦，而在写入点由 assertSafeKey 判成 UNSAFE_PROPERTY（§7.2.3）；
     * 本记录也不携带区间，故 analyzer 要键段时必须从属性 span 起回扫原文（§4.4 未给 StaticKey 记区间）。
     */
    value: string
  };
  /**
   * 属性值子树，恒为完整节点。§4.3 只允许显式属性：方法简写、展开、shorthand 在本记录里没有槽位，
   * 遇到即由键分支报 PARSE_EXPECTED_TOKEN，不接受「解析后忽略」。
   * childrenOf 无条件计入它，就地展开的顺序是「key（仅计算键）+ value」，与附录 A.8 的源码序一致，
   * interpreter 的 Object 分支照此序求值并经 factory.defineOwn 落键（危险键名在写入点由 assertSafeKey
   * 拦成 UNSAFE_PROPERTY，§7.2.3）。现状登记：重复静态键不在语法层判，而 defineOwn 落的是
   * writable/configurable 皆为假的 defineProperty，同名第二次写入**不同值**时抛裸 TypeError，
   * 由 toExpressionError 归成 RUNTIME_ERROR——既不是覆盖，也没有专门诊断码（本批只记录不改）。
   * parseNode 侧任一项失败即整条属性拒（不部分收集），ARTIFACT_INVALID 的 details.field 恒为 properties。
   */
  value: ExpressionNode;
  /**
   * 本条键是否为计算键：parseObject 在 `[` 分支置真，ident / string / number 三条字面键分支置假。
   * 序列化与校验两侧的判别一律只看本位、不看 key 的 kind（encodeProp 与 parseNode 的 Object 分支同规），
   * 两侧口径分叉会让 Core 自产的产物在 loadArtifact 第 ① 项被自己拒掉。
   * 它是「结构记录里唯一改变节点集合的位」：决定 childrenOf 多出零个还是一个小节点，也决定
   * analyzer 的 objectKeySpan 走哪条腿、interpreter 是否对键求值（进而影响 §8.1 的动态依赖标记）。
   * 必须是布尔，parseNode 收到其它类型即拒；本字段是标量，不登记进 NodeChildFields（推导为 'other'）。
   */
  computed: boolean;
  /**
   * 本条属性自身的区间：start 取键的第一枚 Token，end 取上一枚已消费 Token 的排他终点（parseObject 写入）。
   * 结构记录虽不计节点，却仍受 §4.4.1 不变量 3 的括号条款约束——「结构记录不持有区间之外的节点」，
   * 本字段即该判据的载体，加载期由 parseNode 的 validSpan 判其自洽、engine 的 loadArtifact 判其落界。
   * 另一个消费点是 analyzer.ts 的 objectKeySpan：静态键腿从本区间的 start 起扫原始文本反推键名区间，
   * 供 §7.2.3 危险键与诊断归属使用；serialize.ts 的 encodeProp 按引用透传它（不深拷贝）。
   */
  span: SourceSpan;
}

/**
 * 对象字面量节点（§4.4）：parseObject 的产物。properties 是结构记录数组，故本节点的子节点数
 * 不等于 properties.length——载体形态 'props' 的含义正是「记录本身不进序列、内部节点就地展开」（§4.4.3）。
 */
export interface ObjectNode extends BaseNode {
  /**
   * 判别式收窄为 'Object'。序列化时本 kind 的产出形状与其余 12 种互不相同、没有共同接口，
   * 这也是 serializeAst 的返回型写成 unknown 的原因。
   */
  kind: 'Object';
  /**
   * 属性记录数组，源码序，可为空（`{}` 合法，产出空数组）。长度不等于子节点数：计算键属性贡献
   * 两个节点、静态键属性贡献一个，所以 §4.4.2 第 ④ 项的深度与节点数都必须先过第 ① 项再按 childrenOf 计。
   * 键的重复与 caseFold 冲突不在语法层判（Parser 不持有 registry 语义），运行期也没有去重或后写覆盖；
   * 属性个数在 finish 时按 maxObjectProperties 复校（§9.1 值校验，越界 EXECUTION_LIMIT）。
   * 消费点还有 analyzer.ts 的对象类型归约（读 computed 与 key.kind 决定是否收窄）与
   * serialize.ts 的逐条 encodeProp；parseNode 要求数组本身与每条记录都恰好合规，否则整节点拒。
   */
  properties: ObjectPropertyNode[];
}

/**
 * 成员访问节点（§4.4）：`.`、`?.`、`[]`、`?.[` 四种后缀的统一形态，三条构造分支全在 parsePostfix。
 * 成员链在 AST 上是左嵌套（object 本身又是一个 Member），解释器在 evalMember 里把连续的静态段
 * 折成一次路径读取（§5.4 规则 4 折叠、F-60），折叠只发生在求值期、不写回本树——AST 必须保持
 * §4.4.1 不变量 4/5 的可序列化纯数据形状。
 */
export interface MemberNode extends BaseNode {
  /**
   * 判别式收窄为 'Member'。analyzer.ts 的静态链提取与 interpreter 的 foldStaticChain 都以
   * `kind === 'Member' && !computed` 为循环条件，故本 kind 是「路径可静态化」的唯一载体。
   */
  kind: 'Member';
  /**
   * 被访问对象，恒为节点：可以是另一个 Member（链式）、Identifier（链根）、Call（`f().x`）或任意分组表达式。
   * 载体 'node'、childrenOf 序列第一项（附录 A.8 先对象后键）；它的 span.start 决定本节点区间起点。
   * 消费点：analyzer 沿链回溯做类型收窄与命名空间根判定，interpreter 在 `!computed` 时继续吃上一层、
   * computed 为真时把链切断交回 evalNode 递归求值。
   */
  object: ExpressionNode;
  /**
   * 键的两态字段：computed 为真时是任意表达式节点（`a[i]`、`a?.[k]`），为假时是 StaticKey 记录
   * （`.` / `?.` 后的标识符名，取词法层 NFKC 值）。这是 'nodeOrKey' 载体的唯一种位置
   * （ObjectPropertyNode.key 同型，但它在 'props' 的展开规则里处理），F-79 命名 StaticKeyRecord
   * 就是为了让它能在类型层被区分：静态键展开 0 个节点、计算键展开 1 个。
   * 把 StaticKey 当节点传入属 §4.4.3「拒绝行为」，由 parseNode 拒为 ARTIFACT_INVALID——childrenOf 与
   * interpreter 都不做该判别，只按 computed 选腿，因此绕过 parseNode 的直接构造是运行期不可兜的洞。
   */
  property: ExpressionNode | {
    /**
     * 静态段名的判别式腿，仅在 computed 为假时出现（`.` 与 `?.` 两条后缀分支写入，parser.ts 的
     * parsePostfix 单点）。它是 'nodeOrKey' 载体的唯一种位置——ChildCarrierOf 第 ⑤ 腿以
     * `ExpressionNode | StaticKeyRecord` 比对，靠本判别式的字面量类型才没被前面的 'node' 腿误判，
     * 判据顺序（node 在前、nodeOrKey 在后）因此不可调换（§4.4，F-79）。
     * childrenOf 的 Member 腿只在 computed 为真时把它当节点吃进去，静态键这一腿展开 0 个子节点，
     * 所以 §4.4.3 的样例 `page.user.age` 只有 3 枚节点而不是 5 枚。
     * 与 ObjectPropertyNode.key 里的同名记录形状相同但归属不同：那条在 'props' 的展开规则里处理，
     * 本条独立决定 Member 的子节点数；两处同形内联为何不合并书写属文档未冻结的细节，F-79 只补了别名。
     */
    kind: 'StaticKey';
    /**
     * 段名字符串，由 parsePostfix 直接取后缀 Token 的 value 并做 NFKC 规范化（`kt.value ?? kt.raw`），
     * 故组合序列与预组合形式在本字段上是同一个值，后续的链路径比对才有可比性。
     * 合法取值只能是 §4.2.2 规则下的标识符文本：保留字在词法层就被 LEX_RESERVED_WORD 拦掉，
     * 空串在语法上不可达（`.` 后必须有名字，否则 PARSE_EXPECTED_TOKEN）。
     * 消费面比 ObjectPropertyNode 的那条更宽：analyzer.ts 的静态链提取与 readPath 逐段 unshift 拼出
     * §8.1 的依赖路径、interpreter.ts 的 foldStaticChain 把连续静态段折成一次读取（§5.4 规则 4，F-60）、
     * Capability 判定也按段名走；越权时报 ACCESS_DENIED 而非本字段负责。
     * 加载侧由 parseStaticKey 判「恰好两键 + value 是字符串」，把该记录当节点传入则拒为 ARTIFACT_INVALID。
     */
    value: string
  };
  /**
   * 本段是否为计算键访问：parsePostfix 的 `[` 与 `?.[` 分支恒真，`.` 与 `?.` 分支恒假。
   * 三个消费面共用它：childrenOf 决定是否追加 property（差一个节点，直接影响 maxAstNodes 与深度）、
   * analyzer 与 readPath 据此把 §8.1 的 dynamic 标记置真（依赖失效范围放宽到命名空间级）、
   * interpreter 据此放弃静态链折叠改逐键推进。
   * 与 optional 正交：`a?.[k]` 两位同时为真，`a[k]` 只有本位为真。标量位不登记进 NodeChildFields。
   */
  computed: boolean;
  /**
   * 本段是否为可选链（源文 `?.` 或 `?.[`），由 parsePostfix 按后缀 Token 原文写入。
   * 语义按附录 A.5 首条与 A.8 的 Member 行：本位为真且上一层值为 nullish 时**整链短路为 undefined**，
   * 且不求 property 表达式、不发 read、不记依赖、不扣 maxContextReads（interpreter 在键求值前判，
   * 顺序反了会让 `a?.[f()]` 的副作用漏进本不该发生的分支）。可选性只作用于紧邻一层（A.6），
   * 但被短路的是整条链尾（A.8 冻结口径）。
   * 跨字段约束：本位只存在于 Member——§4.4 的 CallNode 没有可选槽，附录 A.5 也只冻结了 `a?.b` 与
   * `a?.[k]`，故 `a?.(b)` 在 parsePostfix 命中「expected property name」报 PARSE_EXPECTED_TOKEN，
   * 不会悄悄退化成必选调用。本位为假而值 nullish 的组合另有留白腿，不受短路规则放行。
   */
  optional: boolean;
}

/**
 * 函数调用节点（§4.4）：parsePostfix 的 `(` 分支与 parsePipe 的零实参阶段共用同一构造。
 * callee 与 arguments 分别是 'node' 与 'nodeList' 载体，序列先被调方后实参（附录 A.8 同序）。
 * 管道阶段是本节点的特化 PipeStage（callee 再收窄到 Identifier），刻意不新增 kind（F-76）。
 */
export interface CallNode extends BaseNode {
  /**
   * 判别式收窄为 'Call'。§4.4.2 第 ① 项对它的拒绝样本是「把管道阶段存成裸 Identifier」：
   * 两种 AST 的 kind 都在白名单内，只有本形状判据能分开（F-77 补第 ① 项的理由）。
   */
  kind: 'Call';
  /**
   * 被调方子树，恒为节点。裸名调用的 callee 是 Identifier；成员链 callee（`obj.method()`）在类型层
   * 合法、在解析期恒报 UNKNOWN_FUNCTION——§4.3 认定函数不是一等值。PipeStage 用交叉类型把这条散文
   * 禁令升级为编译期拒绝，手法同 §7.2.3 用判别式联合锁 assertSafeKey 的调用形状（F-62）。
   * 消费点：analyzer.ts walkCall 据它查 registry 并把定义按 node.id 记入 resolvedCalls，
   * interpreter.ts 取 node.callee.name 组装 UNKNOWN_FUNCTION 的 details、取 node.callee.span 作
   * 该码与 ACCESS_DENIED 的诊断区间（附录 E 的 callee 归属）。
   */
  callee: ExpressionNode;
  /**
   * 实参节点数组，源码序，可为空：`f()` 与 F-76 要求的「零实参管道阶段也物化为 Call」都靠空数组表达，
   * parseNode 的 childArray 明确接受 `[]` 而拒绝把单个节点写成非数组。尾随逗号被语法接受但不产出占位元素。
   * 下标有三重用途：childrenOf 的展开序、NodePath 段、附录 A.8 的实参求值序；arity 判定也读它的长度
   * （§6.5 规则 2 的 LAMBDA_ARITY_MISMATCH 是 lambda 位上的同名判据）。
   * 消费点是 interpreter 的 evalCall：逐项按 §6.2 元数据做必填与类型校验，失败报 INVALID_ARGUMENT 并把
   * span 归该实参节点。跨字段约束：作为管道阶段时本数组**只装源码写出的实参**，注入的首参不落在此处
   * （§4.4.1 不变量 9），否则同一输入节点被两条路径引用、计数与依赖记录同时翻倍。
   */
  arguments: ExpressionNode[];
}

/**
 * 一元运算节点（§4.4）：parsePrefix 的 `!` 与一元 `+` / `-` 三个分支。operator 是标量、不进 childrenOf，
 * 唯一子节点是 argument。DSL 里没有第二种一元构造：`typeof` 落在 §4.2.2 的保留字全集里，
 * 出现在表达式位由词法/语法层报 LEX_RESERVED_WORD，`++`、`--`、`~` 之类则根本没有 Token。
 */
export interface UnaryNode extends BaseNode {
  /**
   * 判别式收窄为 'Unary'。形状表里它与 Await 各占一行且自有字段名相同（argument），
   * 差别只在多一个 operator，所以第 ① 项必须逐 kind 查表、不能按字段名相似度合并判定。
   */
  kind: 'Unary';
  /**
   * 运算符，取值恰为 '!'、'+'、'-' 三个（§4.4 冻结集合；parseNode 用 UNARY_OPS 复核，
   * 表外或非字符串报 ARTIFACT_INVALID，details.field='operator'）。写入点在 parsePrefix：
   * `!` 一支硬编码，`+` / `-` 取 Token 原文并窄化。
   * 语义分两条腿（附录 A）：`!` 经 A.1 的 ToTruth 取反，`+` / `-` 要求操作数已是 number，
   * 否则 interpreter 报 TYPE_OPERATOR_ERROR（span 归本节点），取负后走 normalizeNumber 的数值边界（A.3）。
   * 元数恒为 1，故本节点不需要参数个数位。
   */
  operator: '!' | '+' | '-';
  /**
   * 操作数子树，载体 'node'、childrenOf 的唯一元素，区间上必须被本节点包含（不变量 3）。
   * 以 minPrec UNARY_PREC 解析，故 `-a * b` 的负号只吃 a、乘法归外层二元节点——优先级歧义在语法层关掉。
   * 消费点：analyzer 按运算符做操作数类型检查（非法组合报 TYPE_OPERATOR_ERROR 一类），interpreter 先求值再套用。
   */
  argument: ExpressionNode;
}

/**
 * 二元运算节点（§4.4）：parseExpression 的 Pratt 中缀折叠产出，运算符的优先级与结合律决定树形。
 * left 与 right 各是一个 'node' 载体、序列即源码序（A.8：左先于右）。短路侧只是不被求值，
 * 仍是子节点、照样计节点数与深度（§4.4.3 序列表 Binary 行）——结构全集才是计数与依赖校验的基准。
 */
export interface BinaryNode extends BaseNode {
  /**
   * 判别式收窄为 'Binary'，是全 DSL 唯一「同一 kind 承载 15 种语义」的节点，
   * 因此它的行为差异全部押在 operator 字段上，kind 本身不携带优先级信息。
   */
  kind: 'Binary';
  /**
   * 运算符，15 个合法取值分四族：算术 `+ - * / %`、相等 `=== !== == !=`、关系 `< <= > >=`、
   * 逻辑 `&& || ??`（§4.4 冻结集合，语义分别在附录 A.3、A.2、A.2、A.4）。
   * parseNode 用 BINARY_OPS 集合复核，表外报 ARTIFACT_INVALID（details.field='operator'）。
   * 表外形态早在语法层就进不来：位运算、`in`、instanceof、赋值、逗号无对应 Token 或属保留字（§4.2.2），
   * `??` 与 `||`/`&&` 的无括号混用由 parseExpression 依 parenthesized 判 PARSE_NULLISH_LOGICAL_MIX（§7.1）。
   * 消费点：analyzer 按族做操作数类型规则，interpreter 的 evalBinary 据它选 ToTruth / 相等 / 算术分支，
   * 并且只有它能让某一侧不被求值（A.4 短路，进而影响 steps 计费与依赖记录）。
   */
  operator: '+' | '-' | '*' | '/' | '%' |
  '===' | '!==' | '==' | '!=' |
  '<' | '<=' | '>' | '>=' |
  '&&' | '||' | '??';
  /**
   * 左操作数，childrenOf 的第一项、附录 A.8 里先被求值的一支；它的 span.start 是本节点区间的起点
   * （parseExpression 用 spanFrom(left.span.start) 拼终点，取错起点会让波浪线偏一整枚 Token）。
   * 链式左结合折叠时它就是「已折叠的前半段」，可能是另一个 Binary，因此树形由优先级表唯一决定——
   * 这是 §18.5 四端逐节点比对能成立的前提。逻辑族下它与 right 构成短路对（A.4）。
   */
  left: ExpressionNode;
  /**
   * 右操作数，childrenOf 的第二项。求值与否取决于 operator 与左值：A.4 规定 `&&` / `||` / `??` 的
   * 短路侧不产生求值副作用，故 `a && f()` 里的调用不扣步数、不发 read、不记依赖。
   * 但结构上照常计节点与深度，也照常过 §4.4.2 第 ① 项（漏判一侧就让同一段 AST 在两端得到 4 与 6 那类分叉）。
   * 类型规则按族分派（A.1 真值、A.2 相等、A.3 算术），不合法组合报 TYPE_OPERATOR_ERROR / TYPE_MISMATCH。
   */
  right: ExpressionNode;
}

/**
 * 三元条件节点（§4.4）：parseExpression 在 `?` 与 `:` 两处折叠产出。三支全部登记进 NodeChildFields
 * （结构全集），未命中支照样计节点、照样过加载校验，A.4 只规定它不被求值——两者不矛盾（§4.4.3 末段）。
 * 本 DSL 只有完整三支形态，不存在省略 alternate 的写法，缺 `:` 由 expectPunct 报 PARSE_EXPECTED_TOKEN。
 */
export interface ConditionalNode extends BaseNode {
  /**
   * 判别式收窄为 'Conditional'。它是 14 种里唯一登记三个 'node' 载体的 kind，
   * 序列表因此写三个 node 而非缩写（§4.4.3 要求逐字段对位，缩写会漏判字段）。
   */
  kind: 'Conditional';
  /**
   * 条件支：先于另两支求值，结果经附录 A.1 的 ToTruth 折成布尔（真值表是唯一定义点，不沿用宿主 if 语义）。
   * analyzer 对它做递归归约但不收窄后续两支的类型（两支类型不一致时取并集），interpreter 用它选分支。
   */
  test: ExpressionNode;
  /**
   * 命中支，childrenOf 第二项。仅当 ToTruth(test) 为真时被求值；未走到的分支仍计节点与深度，
   * 也仍进 §4.5.3 的纯度归约（结构上的分支不改变纯度结论，代价只落在被求值那一支）。
   */
  consequent: ExpressionNode;
  /**
   * 未命中支，childrenOf 第三项。与 consequent 完全对称：A.4 的短路只免除求值，不免除结构校验与计数。
   * 两支的类型在 analyzer 里做并集归约（unionOf），供上层 isAssignable 判定；求值与否由 test 决定。
   */
  alternate: ExpressionNode;
}

/**
 * 箭头函数节点（§4.4）：本 DSL 唯一的高阶值构造（§6.5 回调协议）。params 是绑定名标量数组、
 * 不进 childrenOf，body 是唯一子节点。只有出现在声明了 higherOrder 的函数实参位才合法：
 * analyzer 在其他位置报 LAMBDA_NOT_ALLOWED，interpreter 的 evalNode 兜同一码（phase 'semantic'）。
 */
export interface ArrowFunctionNode extends BaseNode {
  /**
   * 判别式收窄为 'ArrowFunction'。它不出现在宿主语义里——节点不是可调对象，解释器只在回调点
   * 用 nodeId 反查绑定（§6.5 的 LambdaHandle 只带品牌字段与 arrow.id，不携带本节点引用）。
   */
  kind: 'ArrowFunction';
  /**
   * 形参名列表，按源码序，可为空（`() => x` 语法上合法，`x => x` 与多参形态各由一条分支交出 Token）。
   * 元素是词法层 NFKC 规范化后的标识符文本；只允许简单标识符——解构、默认值、类型标注、剩余参数在
   * §4.3 不存在，parseArrow 遇到即报 PARSE_EXPECTED_TOKEN 或 LEX_RESERVED_WORD，不接受「解析后忽略」。
   * 标量字段，刻意不登记进 NodeChildFields（绑定名不是节点、也不计深度，§4.4.3 ArrowFunction 行）；
   * 但它是 §4.4.2 第 ① 项的必填字段，元素非字符串即 ARTIFACT_INVALID（details.field='params'）。
   * 消费点：analyzer 按 spec.arity 判 LAMBDA_ARITY_MISMATCH、按 §4.2.2 判与命名空间/外层参数同名及
   * caseFold 冲突（SEM_AMBIGUOUS_BINDING），并据此建 paramTypes 作用域；interpreter 回调时按位置绑定实参。
   */
  params: string[];
  /**
   * 函数体子树，载体 'node'、本节点唯一子节点。以 minPrec 6 解析，故 `x => x |> f`、`x => a ? b : c`
   * 整体归箭头所有；序列化时复制 params 而 body 走递归（serializeAst 的 params 展开为新数组）。
   * 求值时机特殊：定义箭头时不求值，只有 §6.5 的回调真正执行它，因此 A.8 把它列为三处
   * 「结构全集 ≠ 可观察序列」之一。body 里的 await 与嵌套高阶在 analyzer 阶段即拒（ASYNC_NOT_ALLOWED、
   * LAMBDA_NOT_ALLOWED），运行期从 body 抛出的错误把 span 改写为 body 区间（§6.5 规则 6），
   * trace 的 callback 事件也挂本节点的 id。
   */
  body: ExpressionNode;
}

/**
 * 声明表达式节点（1.2.0 新增，第十四种 kind）：`const name = value ; body` 的 AST 形态。
 * 它不是语句、没有独立的作用域块——语言仍是单表达式，声明只是"先绑定、再求值续体"的一种前缀构造：
 * 源码 `const a = 1; const b = 2; a + b` 解析为 Let(a=1, Let(b=2, a+b))，右结合链。
 * 值侧（value）在绑定可见之前求值，因此不可自引用：`const f = x => f(x)` 的 f 在 value 里不可见，
 * analyzer 报 SEM_UNKNOWN_IDENTIFIER——这同时保证了语言没有递归，加上不提供循环，求值必然终止。
 * body 在扩展后的作用域里求值，绑定只对 body 可见、不泄漏到外层；绑定不可重赋值（语言里没有赋值语法）。
 * 语义与求值序（value 先于 body，且 value 失败时 body 不求值）见 interpreter 的 evalSemantics 'Let' 分支。
 */
export interface LetNode extends BaseNode {
  /**
   * 判别式收窄为 'Let'。parser 在关键字 const 处构造；加载期由 parseNode 的 Let 分支按
   * 形状表 ['kind','id','span','name','value','body'] 精确校验。
   */
  kind: 'Let';
  /**
   * 绑定名：词法层 NFKC 规范化后的标识符文本（与 ArrowFunctionNode.params 同源）。
   * 只允许简单标识符——解构、默认值、类型标注不存在；保留字作名在 parser 处即报 LEX_RESERVED_WORD。
   * 标量字段：登记进形状表（必填），不登记进 NodeChildFields（绑定名不是节点、不计节点也不计深度）。
   * 与命名空间/函数名同名、或遮蔽外层同名绑定的，analyzer 报 SEM_AMBIGUOUS_BINDING。
   */
  name: string;
  /**
   * 绑定值表达式，本节点的第一个子节点（求值序在前）。求值结果既进 Env 也进类型层的 paramTypes。
   * 值可以是任意表达式，包括箭头函数（函数值）与嵌套的 Let。
   */
  value: ExpressionNode;
  /**
   * 续体表达式，本节点的第二个子节点：在 value 求值、绑定入栈之后求值，其值即整个 Let 的值。
   * 绑定只在 body 内可见（词法作用域）；body 里的成员访问、调用、模板插值都照常走既有规则。
   */
  body: ExpressionNode;
}

/**
 * 可变声明表达式节点（1.3.0 新增，第十六种 kind）：`let name = value ; body` 的 AST 形态。
 * 与 Let 同构（value 先求值、body 在扩展作用域里求值），差别只在绑定可变：body 内可通过 Assign 节点重赋值。
 * 值侧默认不可见（与 Let 同口径禁止自引用）；唯一例外是 value 为箭头字面量时允许自引用（递归函数），
 * 由 analyzer 与 interpreter 在 value 求值前先占位绑定实现。`let` 是上下文关键字（不进入 RESERVED_WORDS），
 * 旧表达式中名为 let 的标识符不受影响。
 */
export interface VarNode extends BaseNode {
  /** 判别式收窄为 'Var'。 */
  kind: 'Var';
  /** 绑定名（NFKC 规范化后的标识符文本），标量字段不进子节点序列。 */
  name: string;
  /** 绑定值表达式，第一个子节点。 */
  value: ExpressionNode;
  /** 续体表达式，第二个子节点；绑定对 body 可见且可重赋值。 */
  body: ExpressionNode;
}

/**
 * 赋值表达式节点（1.3.0 新增）：`name = value`，最低优先级（5）右结合。
 * 目标只允许简单标识符（Parser 强制），语义层要求它解析到可变绑定（Var 声明）；
 * 对 const/箭头形参/外层不可变绑定赋值报 UNSPECIFIED_SEMANTICS（semantic，route='construct'），
 * 运行期兜底同码（execute）。赋值表达式求值为右值，并保留右值的 origin。
 */
export interface AssignNode extends BaseNode {
  /** 判别式收窄为 'Assign'。 */
  kind: 'Assign';
  /** 赋值目标名（标量字段，不进子节点序列）。 */
  name: string;
  /** 右值表达式，本节点唯一子节点。 */
  value: ExpressionNode;
}

/**
 * 语句序列节点（1.3.0 新增）：`first ; second` 的块内序列化形态，值取 second。
 * 块语句在 Parser 侧折叠为 Let/Var/Seq/While/Try/Throw 的组合：声明包住续体、表达式语句用 Seq 串起、
 * `return expr` 直接作为块的值表达式。Seq 自身不做作用域扩展，仅按序求值并丢弃 first 的结果。
 */
export interface SeqNode extends BaseNode {
  /** 判别式收窄为 'Seq'。 */
  kind: 'Seq';
  /** 先求值的语句表达式（结果丢弃），第一个子节点。 */
  first: ExpressionNode;
  /** 续体表达式，第二个子节点；其值即整个 Seq 的值。 */
  second: ExpressionNode;
}

/**
 * while 循环节点（1.3.0 新增）：`while (test) { statements }`。
 * test 按 A.1 真值规则判定（与 Conditional 同口径），每次迭代先求 test 再求 body（结果丢弃）；
 * 无返回值（undefined）。循环次数由执行期步数预算（consumeStep）与超时约束，无额外上限字段。
 */
export interface WhileNode extends BaseNode {
  /** 判别式收窄为 'While'。 */
  kind: 'While';
  /** 循环条件表达式，第一个子节点。 */
  test: ExpressionNode;
  /** 循环体表达式（块语句折叠后的序列），第二个子节点；结果丢弃。 */
  body: ExpressionNode;
}

/**
 * try/catch 表达式节点（1.3.0 新增）：`try { ... } catch (e) { ... }`。
 * 只捕获显式 Throw 节点抛出的 DSL 值信号（DslThrow），引擎自身的 ExpressionError（越权、除零等）
 * 不在捕获范围内，避免安全拒绝被表达式吞掉。catchName 绑定被抛出的值（不可变，作用域限于 handler）。
 * 结果类型取 body 与 handler 两支的并集。
 */
export interface TryNode extends BaseNode {
  /** 判别式收窄为 'Try'。 */
  kind: 'Try';
  /** try 块表达式（通常是折叠后的块语句），第一个子节点。 */
  body: ExpressionNode;
  /** catch 绑定名（标量字段，不进子节点序列）。 */
  catchName: string;
  /** catch 块表达式，第二个子节点。 */
  handler: ExpressionNode;
}

/**
 * throw 表达式节点（1.3.0 新增）：`throw expr`。
 * 求值 expr 后抛出携带该值的内部信号，由最近的 Try 捕获；未被捕获时在执行出口收口为 RUNTIME_ERROR
 * （execute 阶段，details.thrownType 只记类型标签，不外泄被抛值原文）。
 */
export interface ThrowNode extends BaseNode {
  /** 判别式收窄为 'Throw'。 */
  kind: 'Throw';
  /** 被抛出的值表达式，本节点唯一子节点。 */
  value: ExpressionNode;
}

/**
 * 模板字面量节点（§4.4）：parseTemplate 的产物，词法层已把整枚模板含槽收成单 Token（§4.2.4）。
 * parts 是 Text/Expression 两态包装的结构记录数组，载体形态 'parts'：包装层不进 childrenOf、
 * 既不计节点也不计深度，故 §4.4.3 样例 `${a}${b}` 共 3 个节点（Template + 两个 Identifier）。
 */
export interface TemplateNode extends BaseNode {
  /**
   * 判别式收窄为 'Template'。它的存在使「字符串拼接」没有第二套语法：§3.1 的模板串是唯一插值入口，
   * analyzer 因此可以把整节点类型恒定为 string。
   */
  kind: 'Template';
  /**
   * 分段序列，源码序，恒非空。Text 腿的 value 是插值之间的原文（转义已在词法层解掉，§4.2.4，
   * 序列化不再反转义以保证往返等价）；Expression 腿的 value 是槽内完整子树，由切换 Token 流的
   * 子解析产出，但共享同一 id 工厂与深度游标、区间仍按外层源码计。
   * 两条由 parseTemplate 保证的形状不变量：仅当累计文本非空才产出 Text 段（相邻插值之间不存在零长占位段），
   * 且纯文本或空模板至少留一个 Text，故 parts 永不为空数组。
   * 消费点：interpreter 逐段拼接、Expression 腿按 A.7 字符串化并在每段后判 maxStringLength 预算
   * （超限 EXECUTION_LIMIT）；analyzer 只对 Expression 腿递归；槽数上限由词法层 maxTemplateSlots 把守。
   */
  parts: Array<{
    /**
     * 文本段腿的判别式，取值只有 'Text'。它是 §4.4.3「计数单位」点名的三类结构记录之一：
     * 包装层既不进 childrenOf 序列也不计深度，所以样例 `${a}${b}` 共 3 枚节点而不是 5 枚，
     * childrenOf 的 Template 循环只对 `kind === 'Expression'` 取值、本腿展开 0 个。
     * 写入点有两条且互斥（parseTemplate）：遇 `${` 时仅当累计文本非空才产出一段（相邻插值之间
     * 因此不存在零长占位段），以及收尾的 `text.length > 0 || parts.length === 0` 兜底——
     * 后者让空模板也恰留一段，故 parts 永不为空数组、序列化形状唯一。
     * 两腿为何各抽一枚命名 interface 而非保持内联：文档未冻结这一点，此处只记可观察后果——
     * ChildCarrierOf 的第 ④ 腿拿 `TemplateNode['parts']` 整体比对，抽别名只会变成间接引用，收益仅可读性。
     */
    kind: 'Text';
    /**
     * 插值之间的原文，转义已在词法与解析两层就地烹煮完毕（`uXXXX` 与字符串同一合法集、反引号在此
     * 合法，§4.2.4），因此 serialize.ts 的 encodePart 原样透传、不再反转义——否则 JSON 往返不等价，
     * 直接违反 §4.4.1 不变量 5。非法转义早在词法层由 LEX_INVALID_ESCAPE 拦掉，兜底分支不可达。
     * 消费点是 interpreter 的 Template 分支：本腿直接拼进结果串，每拼一段后判 maxStringLength，
     * 超限按 EXECUTION_LIMIT 收尾（A.7 的字符串化规则只作用在 Expression 腿上，本腿无转换）。
     * 可为空串，且只出现在收尾兜底那一腿（空模板）；加载侧由 parseNode 判恰好 kind/value 两键。
     */
    value: string
  } | {
    /**
     * 插值段腿的判别式，取值只有 'Expression'。它是本字段里唯一产出子节点的腿：childrenOf 按
     * `part.kind === 'Expression'` 把 value 计入序列，包装层自身仍不计节点、不计深度（§4.4.3）。
     * 判别式在这里承担收窄职责——联合的另一腿 value 是 string，若无 kind 判别就无法在类型层分开，
     * interpreter 与 serialize 都得退回运行时断言。表外第三值（既非 Text 也非 Expression）在
     * parseNode 的 Template 分支直接 invalid(k,'parts')，不做「当作空段」的宽容处理。
     */
    kind: 'Expression';
    /**
     * 槽内完整子树。由 parseTemplate 切换 Token 流的子解析产出（槽体按 minPrec 6 解析），
     * 复用同一 id 工厂与深度游标、只临时替换 tokens/pos：深度不重置是为了让 maxDepth 不被
     * 嵌套插值绕过（§4.2.6），区间仍按外层源码计，于是 §4.4.1 不变量 3 的父子包含关系照常成立。
     * 消费点：interpreter 求值后按附录 A.7 字符串化再拼接，analyzer 只对这一腿递归归约类型，
     * serialize.ts 交回 serializeAst 递归落形，parseNode 对 value 走完整 walk（九项全查）。
     * 现状偏差（parser.ts 已登记，本批只记录不改）：闭合花括号前的槽内多余尾随 Token 不复查，
     * `${a b}` 这类输入静默取首个表达式。
     */
    value: ExpressionNode
  }>;
}

/**
 * 管道阶段的唯一元素形态（F-76）：恒为 Call 且 callee 恒为 Identifier。
 * 零实参阶段也物化为 Call{callee, arguments: []}；输入不写进阶段 arguments（不变量 9）。
 * 刻意不新增 kind：NodeKind 保持 14 种。
 */
export type PipeStage = CallNode & {
  /**
   * 被调方在本阶段里的唯一合法形态，F-76 用交叉类型重写 CallNode 的 callee 位（§4.4 给的两条理由
   * 都由本位承担）：其一，§4.3 规定阶段右值只能是裸标识符加可选实参表，于是本位收窄后
   * `stage.callee.kind === 'Identifier'`、`stage.callee.name` 在类型层直接可用，不必退回运行时断言；
   * 其二，成员链阶段 `a |> obj.method(x)` 在类型层不可构造——Member 不在 Identifier 一侧，
   * 这条把 §4.3「函数不是一等值」的散文禁令升级为编译期拒绝，手法同 §7.2.3 用 callSite
   * 判别式联合锁 assertSafeKey 的入参形状（F-62）。
   * 交叉右半写成匿名内联而非命名 interface：文档冻结的就是「CallNode 与一枚只含 callee 的内联对象求交」
   * 这个形态，且 PipeStage 本体已被明令不得进入附录 A.6 的归一后形式词表（§4.4，F-76）——
   * 再为单字段收窄起一个顶层名只会扩张导出面，逐行命名是否允许文档未冻结，此处按最小写法落地。
   * 现状口径（不改代码，如实登记）：本位的类型保证只在 compile 路径由构造点给出；加载路径上
   * parseNode 的 stages 循环是先 `walk(s)` 拿到 CallNode、双判 kind 与 callee.kind 之后 `as PipeStage`
   * 强转复位，绕过 parseNode 的直接构造仍能造出非 Identifier 的 callee。
   * 计节点时本位恒贡献 1（§4.4.3「每阶段恒计 2」的一半），这也是阶段存成裸 Identifier 会让
   * 同一份源码在两端差 1~2 枚节点、maxAstNodes 阈值失去可比性的原因。
   */
  callee: IdentifierNode
};

/**
 * 管道节点（§4.4，F-76）：同层连续 `|>` 折叠成的**单个**节点，树形唯一（§4.4.1 不变量 9）——
 * `a |> f |> g` 恒为 `Pipe{input:a, stages:[Call{Identifier('f')}, Call{Identifier('g')}]}`，
 * 既不把前一阶段套进 input，也不把阶段写成裸 Identifier。
 * 计数口径「Pipe 本体 1 + 每阶段恒 2」由 childrenOf + countNodes 自然给出，无需特例分支；
 * 只有显式括号 `(a |> f) |> g` 才产生两层 Pipe（parser.ts 依 parenthesized 判定），此时内层按普通表达式求值。
 */
export interface PipeNode extends BaseNode {
  /**
   * 判别式收窄为 'Pipe'。§4.4.3 的拒绝样本是「同一份源码在两端分别得到 4 与 6 个节点」：
   * 本 kind 加上 stages 的元素形态一起，才让 maxAstNodes 阈值与 T2-AST 逐节点比对重新可比。
   */
  kind: 'Pipe';
  /**
   * 管道输入，即首个阶段的左值子树，载体 'node'、childrenOf 序列第一项（先输入后阶段，不变量 9）。
   * 跨字段约束（本节点最硬的一条）：输入**只存放在这一处**，求值时按 `[前阶段结果, ...stage.arguments]`
   * 注入调用而不写回 AST——写回会让同一节点被两条路径引用，§4.4.3 的计数与 §8.1 的依赖记录同时翻倍；
   * 「等价于 f(v, a, b)」是求值语义，不是脱糖后的 AST。
   * 因此 childrenOf 刻意不去重、也不检测共享：整条序列里本节点只出现一次是构造纪律，不是运行时保证。
   */
  input: ExpressionNode;
  /**
   * 阶段序列，元素恒为 PipeStage（CallNode 且 callee 恒为 IdentifierNode）。
   * 顺序即求值顺序；同一层连续 |> 扁平存放、不嵌套 Pipe（§4.4.1 不变量 9）；第 i 个阶段的输入是前 i−1 个
   * 阶段的结果。零实参阶段也由 parsePipe 物化为 `Call{arguments: []}`，于是每项在 §4.4.3 里恒计 2 个节点
   * （Call 本体 + callee Identifier），阶段自带的实参表达式另计；深度上阶段 Call 为 +1、其 callee 为 +2。
   * 阶段的 arguments **只装源码写出的实参**，注入的首参不写回此处（见 input 的翻倍后果）。
   * 非法阶段形态（成员链、运算符被吃进右值、`await f`）在 parsePipe 里「先构造再按 kind 拒绝」，
   * 报 PIPE_STAGE_INVALID 且 span 归**首个非法阶段**、报整条管道判失败（§13.2 规则 9，F-78）；
   * 加载路径由 parseNode 的 stages 循环把守——裸 Identifier 阶段同样 ARTIFACT_INVALID，Worker 侧不豁免。
   * 阶段条数没有专列上限（文档未冻结，Phase 1 决定不设限），规模由 maxAstNodes 与 maxDepth 间接约束。
   */
  stages: PipeStage[];
}

/**
 * await 节点（§4.4）：parsePrefix 的 await 分支构造，只在 async-read Profile 下合法（§10.1 的同步/异步隔离）。
 * 它不改变子树归属、只加一次调度点（附录 A.8 的 Await 行），因此子节点口径与普通一元构造相同（载体 'node'）。
 */
export interface AwaitNode extends BaseNode {
  /**
   * 判别式收窄为 'Await'。异步性沿 childrenOf 逐节点判定，而不是记在节点上的布尔位——
   * §4.5.3 的纯度归约因此能指出具体是哪个 await 让表达式失去纯读资格。
   */
  kind: 'Await';
  /**
   * 被等待的表达式子树，载体 'node'、childrenOf 唯一元素，以 UNARY_PREC 解析（故 `await a + b` 的
   * await 只吃 a）。Profile 闸门有三处复检：parsePrefix 在构造前报 ASYNC_NOT_ALLOWED（phase 'semantic'）、
   * analyzer 在非 async-read 与 lambda 体内各报一次、interpreter 执行时按 ctx.profile 兜底（phase 'execute'），
   * 任一处的存在都不冗余——绕过 compile 直接 loadArtifact 的产物只有最后一道能拦。
   * 消费点：analyzer 沿本支归约类型并把本节点计入 purityHits（reason 'async'，§4.5.3）；
   * interpreter 直接递归求值本支，真正的调度发起点在 evalCall 的 schedule（§10.2 规则 8），
   * 取消与超时由 budget/控制面负责，本节点不携带任何控制位。
   */
  argument: ExpressionNode;
}

export type NodeKind =
  | 'Literal' | 'Identifier' | 'Array' | 'Object' | 'Member'
  | 'Call' | 'Unary' | 'Binary' | 'Conditional'
  | 'ArrowFunction' | 'Let' | 'Var' | 'Assign' | 'Seq' | 'While' | 'Try' | 'Throw'
  | 'Template' | 'Pipe' | 'Await';

export const ALL_NODE_KINDS: readonly NodeKind[] = [
  'Literal', 'Identifier', 'Array', 'Object', 'Member',
  'Call', 'Unary', 'Binary', 'Conditional',
  'ArrowFunction', 'Let', 'Var', 'Assign', 'Seq', 'While', 'Try', 'Throw',
  'Template', 'Pipe', 'Await',
];

/**
 * 加载产物「节点形状」判据的唯一真值来源（F-77）：§4.4.2 第 ① 项的形状表按本类型展开。
 * 自有字段 = keyof 节点 − keyof BaseNode；静态判据管名字集合，运行时判据管数据填没填。
 */
export type NodeRequiredFields = {
  /**
   * 形状表（§4.4.2 第 ① 项）的 Literal 行：值恰为字面量 'value'，与 LiteralNode 的自有字段集
   * （keyof 减 BaseNode 三件套）双向包含时 ShapeEq 才为 true，任一方多缺一个名字 ArtifactShapeLint
   * 就退化成 never、下面那行断言当场报错（附录 G.4 T2-AST-02 的用例形态）。
   * 本行是 14 行里唯一「键必须存在而值可以为 undefined」的一条：`undefined` 作为字面量合法，
   * 但 JSON.stringify 往返会把值为 undefined 的键整枚抹掉，两种非法与合法形态在产物里长得一样，
   * 所以 §4.4.3 另立 EncodedLiteral 显式编码协议——本静态判据管不到这件事，只有运行时判据能分开。
   * 右侧写成匿名映射而非逐行命名的 interface，是 F-77 的取舍：表要按 NodeKind 展开、逐行命名会把
   * 顶层导出面扩 13 倍并要求附录 G.4 T1-API-02 的唯一性扫描跟着改，文档未冻结这种命名。
   */
  readonly Literal: 'value';
  /**
   * Identifier 行。'name' 是标量字段，于是同一条事实在本文件两张表里取值相反：这里是必填形状字段，
   * NodeChildFields 的 Identifier 行却是空元组（标量不进子节点序列）——读表时别把两者混为一谈。
   * 漏写本行或写成 'Name' 都会让 ShapeEq.Identifier 变 false：静态判据只比对名字集合，
   * 名字打错同样是当场报错的形态，不需要另写一条扫描规则（§14.2 门禁 3 对契约单元跑 tsc）。
   */
  readonly Identifier: 'name';
  /**
   * Array 行。本行只保证「有 elements 这枚键」；它必须是数组、每个元素都得是过九项全查的节点，
   * 这些由 parseNode 的 childArray 在运行时判——非数组一律拒，不做「单个节点当数组」的宽容补形
   * （§4.4.2 禁止补默认值）。空数组是合法取值，对应源文的 `[]`，此时本行照判通过、子节点为 0。
   */
  readonly Array: 'elements';
  /**
   * Object 行。嵌套必填不在本行的判据范围内：ObjectPropertyNode 的 key/value/computed/span 四键、
   * 以及 key 的两态（节点或 StaticKey 记录）都要由 parseNode 的 Object 循环逐条 hasExactKeys 判。
   * 这正是 §4.4 那段「静态判据管名字集合对不对、运行时判据管这一份数据填没填，各管一半不可互替」
   * 的落点，也是刻意不再维护一份运行时字段值类型清单的理由——同一个事实写两遍只是等漂移。
   */
  readonly Object: 'properties';
  /**
   * Member 行，14 行里字段最多的一条，四位皆必填且缺一即 ShapeEq.Member 为 false。
   * 各自不可省的理由分属三条语义轴：computed 决定 property 落节点还是落 StaticKey 记录（§4.4.3
   * 展开 1 或 0 个），optional 承载 A.5 的可选链短路，二者正交（`a?.[k]` 同真）；object 与 property
   * 则是子节点序列的两项。产物里丢 optional 会让 `a?.b` 与 `a.b` 完全同形、nullish 短路静默失效，
   * 后果比丢一个数组字段更隐蔽，所以本行把四位一律列为必填而非「缺省即 false」。
   * property 的两态嵌套判据（StaticKey 恰好两键）在运行时侧，见 parseStaticKey。
   */
  readonly Member: 'object' | 'property' | 'computed' | 'optional';
  /**
   * Call 行。F-76 登记的那枚拒绝样本「把管道阶段存成裸 Identifier」正是要靠本行才判得出：
   * 裸 Identifier 的 kind 也在 NodeKind 白名单内，第 ③ 项的白名单校验放过它，只有本形状判据
   * 加上 Pipe 行的 stages 循环能把「阶段是 Call」与「阶段是 Identifier」分开（F-77 补第 ① 项的动机）。
   * arguments 允许空数组：`f()` 与 F-76 要求的零实参阶段都靠 `[]` 表达，非数组才拒。
   */
  readonly Call: 'callee' | 'arguments';
  /**
   * Unary 行。运算符的**取值集合**（'!'、'+'、'-'）不归本行管，那是运行时判据：parseNode 用
   * UNARY_OPS 复核，表外或非字符串报 ARTIFACT_INVALID 且 details.field='operator'；本行只保证
   * 「这两枚键都在」。与 Await 行的自有字段只差 operator 一项、argument 同名，所以第 ① 项必须
   * 逐 kind 查表，按字段名相似度合并判定会让两行互相顶替而无人报错。
   */
  readonly Unary: 'operator' | 'argument';
  /**
   * Binary 行：全 DSL 唯一「一枚 kind 承载 15 种语义」的形状，operator 的合法集由 BINARY_OPS 在
   * 运行时复核（附录 A.2/A.3/A.4 分别定相等、算术、逻辑三族语义），静态侧只登记名字。
   * left 与 right 恒为节点且恒必填——A.4 的短路只让某一侧不被求值，不免除它的形状校验与计数，
   * 漏判一侧就会让同一段 AST 在两个实现里得到不同节点数（§4.4.3 四条样例的失配形态）。
   */
  readonly Binary: 'operator' | 'left' | 'right';
  /**
   * Conditional 行：三支一律必填。本 DSL 不存在省略 alternate 的二元写法（缺 `:` 早在 parseExpression
   * 的 expectPunct 处报 PARSE_EXPECTED_TOKEN），所以加载侧任一支缺席都是产物被篡改或自造的信号，
   * 拒绝而不是补 undefined——§4.4.2 禁止补默认值那条通则在这一行最容易被误用为「宽容兼容」。
   * 未命中支与 consequent 在本表里地位完全相同：结构全集才是计数、深度与 §13.1 Trace 覆盖的基准。
   */
  readonly Conditional: 'test' | 'consequent' | 'alternate';
  /**
   * ArrowFunction 行。params 在本表是必填形状字段，在 NodeChildFields 却是刻意不登记的标量数组
   * （绑定名不是节点、也不计深度，§4.4.3 的 ArrowFunction 行只写 body）——两张表对同一字段取值相反
   * 是有意分工，不是笔误：前者管「字段填没填」，后者管「谁是子节点」。
   * 元素必须是字符串由 parseNode 判，越界报 details.field='params'；arity 的一致性（与 §6.5 回调
   * spec.arity 对账）不在形状表里，属语义层判据。
   */
  readonly ArrowFunction: 'params' | 'body';
  /**
   * Let 行（1.2.0 新增）：`const name = value ; body` 的声明表达式。name 与 ArrowFunction.params 同属
   * 「必填但非节点」的标量字段——出现在本形状表里（管字段填没填），却刻意不登记进 NodeChildFields
   * （绑定名不是子节点，不计节点也不计深度）。value 与 body 两条腿都是节点，登记序即求值序。
   */
  readonly Let: 'name' | 'value' | 'body';
  /** Var 行（1.3.0）：`let name = value ; body`，与 Let 同形，name 为标量。 */
  readonly Var: 'name' | 'value' | 'body';
  /** Assign 行（1.3.0）：name 为标量目标名，value 为唯一子节点。 */
  readonly Assign: 'name' | 'value';
  /** Seq 行（1.3.0）：first + second 两条子节点，登记序即求值序。 */
  readonly Seq: 'first' | 'second';
  /** While 行（1.3.0）：test + body 两条子节点。 */
  readonly While: 'test' | 'body';
  /** Try 行（1.3.0）：catchName 为标量绑定名，body + handler 为两条子节点。 */
  readonly Try: 'catchName' | 'body' | 'handler';
  /** Throw 行（1.3.0）：value 为唯一子节点。 */
  readonly Throw: 'value';
  /**
   * Template 行：自有字段只有 parts 一枚，但 parts 的元素是带判别式的结构记录数组，
   * Text 与 Expression 两腿各自的「恰好 kind/value 两键」由 parseNode 的 parts 循环逐条判，
   * 表外第三值直接 invalid(k,'parts')。包装层不计节点也不计深度（§4.4.3 计数单位），
   * 因此本行通过并不代表子树规模合法，第 ④ 项的深度与节点数还得等 childrenOf 展开后才能算。
   */
  readonly Template: 'parts';
  /**
   * Pipe 行。阶段元素的形态约束（恒为 Call、其 callee 恒为 Identifier）落在运行时而不是本行：
   * parseNode 的 stages 循环 walk 之后双判 kind，裸 Identifier 阶段报 ARTIFACT_INVALID
   * （details.field='stages'），Worker 与跨端执行侧同样全跑、不豁免（§4.4.2 末段）。
   * 本行只有两个名字，却撑起 §4.4.3 的「本体 1 + 每阶段恒 2」计数口径——把前一阶段套进 input
   * 或把输入写回阶段实参都会让本行的展开结果翻倍（不变量 9）。
   */
  readonly Pipe: 'input' | 'stages';
  /**
   * Await 行。形状与 Unary 的 argument 腿同构（单节点、载体 'node'），差别只在没有 operator。
   * 注意本行只管形状：一个形状合法的 Await 节点在**非** async-read Profile 下照样能通过加载，
   * ASYNC_NOT_ALLOWED 是 Profile 闸门在 parsePrefix、analyzer、interpreter 三处的复检结论（§10.1），
   * 不要指望形状表替你拦下异步构造——绕过 compile 直接 loadArtifact 的产物只有最后一道能兜。
   */
  readonly Await: 'argument';
};

export type NodeOfKind = {
  /**
   * kind 字面量到节点接口的映射行，消费方只有两处推导：NodeOwnFields 取 `keyof NodeOfKind[K]` 做
   * 形状表的对账基线，ChildCarrierOf 取 `NodeOfKind[K][F]` 推载体。漏掉本行时 `keyof NodeOfKind['Literal']`
   * 在 ShapeEq 里就是编译错误，比任何运行期判据都早（ArtifactShapeLint 与 _artifactShapeLint 断言行同批翻红）。
   * value 腿推成 'other'（标量），所以它出现在本表却不出现在 NodeChildFields 的 Literal 行——
   * 三张台账（本表、§4.4.2 第 ① 项形状表、§4.4.3 序列表）互相咬合但不等价，别按一张推断另一张。
   * 右侧是匿名映射类型而非 14 枚具名 interface：它只为让推导按 K 查表而存在，从不产出可实例化的形状。
   */
  readonly Literal: LiteralNode;
  /**
   * 本行连同其余 13 行是 'node' 载体能推导的前提：ExpressionNode 是这 14 个接口的联合，
   * 于是 `[T] extends [ExpressionNode]` 就是「该字段声明为任一节点接口」的机器判据。
   * name 推成 'other'；Identifier 本身在 §4.4.3 的两处样例里各扮演一个角色——成员链的链根计 1，
   * 管道阶段的 callee 也计 1（每阶段恒计 2 的第二枚），漏登记就会让阶段计数与 input 计数分叉。
   */
  readonly Identifier: IdentifierNode;
  /**
   * elements 由 ChildCarrierOf 第二腿推成 'nodeList'：判据是 `extends [readonly ExpressionNode[]]`，
   * 可变数组可赋给 readonly 数组故成立。逐索引升序展开时下标即 NodePath 段（§4.4.3 的 NodePath 定义）。
   */
  readonly Array: ArrayNode;
  /**
   * properties 推成 'props' 靠的是第三腿 `extends [readonly ObjectPropertyNode[]]`，排在 nodeList 之后
   * 且不被前一腿误判（元素是结构记录，不是 ExpressionNode）。这条顺序一旦被调换，Object 就会被推成
   * 'nodeList'，后果是把结构记录当节点计数、§4.4.3 的 `{ [k]: 1 }` = 3 直接对不上。
   */
  readonly Object: ObjectNode;
  /**
   * property 是全文件里 'nodeOrKey' 载体的唯一种位置（ObjectPropertyNode.key 同型但在 'props'
   * 的展开规则里处理）。判据顺序不可调换：'node' 腿在前、'nodeOrKey' 在后，否则
   * `ExpressionNode | StaticKeyRecord` 的联合会被前面的单腿误吞（§4.4 的 ChildCarrierOf 注释已冻结顺序）。
   * computed 与 optional 两条标量都推成 'other'，它们改变展开个数却不进子节点序列。
   */
  readonly Member: MemberNode;
  /**
   * callee 在本行仍是宽松的 ExpressionNode：PipeStage 的收窄是在别名层用交叉覆写完成的，
   * 不写回 CallNode，因此 ChildCarrierOf<'Call','callee'> 恒得 'node'，阶段的 callee 特例不参与推导。
   * 这样分工的代价是类型层管不住「绕过 parseNode 自造的 stages 元素」，见 parseNode 的 stages 循环。
   */
  readonly Call: CallNode;
  /**
   * Unary 行：operator 是三字面量的标量联合，推成 'other'（不进子节点序列也不计深度，§4.4.3）；
   * argument 推成 'node'。本行与 Await 行都有 argument，接口层的差别只有 operator 一枚，
   * 所以 §4.4.2 第 ① 项必须逐 kind 查本表取字段集，按字段名相似度合并会让两者互相顶替。
   */
  readonly Unary: UnaryNode;
  /**
   * Binary 行：left 与 right 各推成 'node'，是 §4.4.3 序列表里唯一与 Conditional 并列写两条 node 的行；
   * operator 的 15 个取值不进任何推导（标量位），短路语义完全由 interpreter 读它决定。
   * 本行的存在也让 ChildFieldsPerKind 有对账对象：把 'left' 写成 'lhs' 之类的错名会在断言行当场报错。
   */
  readonly Binary: BinaryNode;
  /**
   * Conditional 行：test / consequent / alternate 三条腿全部推成 'node'，登记序就是子节点序
   * （源码序，与附录 A.8 同源）。三支都在本表里，意味着 NodeOwnFields<'Conditional'> 恒为三名全集，
   * 少写任何一支都会同时被形状表判据（ArtifactShapeLint）与子节点判据（_childrenOfLint）拒掉。
   */
  readonly Conditional: ConditionalNode;
  /**
   * params 是 `string[]`：既不能赋给 ExpressionNode 也不能赋给 `readonly ExpressionNode[]`，
   * 于是机械推导落到最后一腿 'other'。这正是 F-79 坚持「载体由接口字段类型推导、不由人手抄」的收益——
   * 有人把 params 误改成节点数组，载体列当场跟着变红（附录 G.4 T2-AST-03），而手抄清单会安静地留着错值。
   * body 推成 'node'，是本 kind 唯一的子节点。
   */
  readonly ArrowFunction: ArrowFunctionNode;
  /**
   * Let 行（1.2.0 新增）：name 是 string 标量，推成 'other'（不进子节点序列也不计深度）；
   * value 与 body 各推成 'node'，是本 kind 的两个子节点。缺少本行时 ShapeEq.Let 退化成 never，
   * ArtifactShapeLint 断言行在 tsc 下当场报错。
   */
  readonly Let: LetNode;
  /** Var 行（1.3.0）：name 推成 'other'，value 与 body 各推成 'node'。 */
  readonly Var: VarNode;
  /** Assign 行（1.3.0）：name 推成 'other'，value 推成 'node'。 */
  readonly Assign: AssignNode;
  /** Seq 行（1.3.0）：first 与 second 各推成 'node'。 */
  readonly Seq: SeqNode;
  /** While 行（1.3.0）：test 与 body 各推成 'node'。 */
  readonly While: WhileNode;
  /** Try 行（1.3.0）：catchName 推成 'other'，body 与 handler 各推成 'node'。 */
  readonly Try: TryNode;
  /** Throw 行（1.3.0）：value 推成 'node'。 */
  readonly Throw: ThrowNode;
  /**
   * parts 的载体判定走第四腿：拿 `TemplateNode['parts']` 这个**类型引用**整体比对，而非按名字识别，
   * 所以给别名换名不影响推导、把内联记录改成结构不兼容的形态才会翻红。包装层不计节点也不计深度。
   */
  readonly Template: TemplateNode;
  /**
   * stages 推成 'nodeList'：PipeStage 是 CallNode 与内联对象的交叉，仍可赋给 ExpressionNode，
   * 因此本表没有、也不该有「pipeStage」这一载体取值（ChildCarrier 六值是封闭集合，§4.4）。
   * 「每阶段恒计 2」不是本行的特例分支，而是 nodeList 展开出 Call 后再按 Call 行展开两层的自然结果
   * ——这就是 F-79 把 §4.4.3 的计数口径与 childrenOf 钉成同一把尺的含义（样例 `a |> f(x) |> g` = 7）。
   */
  readonly Pipe: PipeNode;
  /**
   * argument 推成 'node'，与本 kind 唯一的自有字段同名同腿于 Unary（见 Unary 行的分表理由）。
   * await 只加一次调度点、不改变子树归属（附录 A.8 的 Await 行），所以本行的展开结果与普通一元构造全等。
   */
  readonly Await: AwaitNode;
};

export type NodeOwnFields<K extends NodeKind> = Exclude<keyof NodeOfKind[K], keyof BaseNode>;

export type ShapeEq<K extends NodeKind> = [NodeRequiredFields[K]] extends [NodeOwnFields<K>]
  ? ([NodeOwnFields<K>] extends [NodeRequiredFields[K]] ? true : false)
  : false;

export type ArtifactShapeLint = { [K in NodeKind]: ShapeEq<K> }[NodeKind] extends true ? true : never;

// 断言行（F-77 纪律：别名必须有使用点）：删掉它，别名可悄悄退化成 never 而无人报错。
export const _artifactShapeLint: ArtifactShapeLint = true;

/** 结构记录（F-79）：不是 NodeKind 成员；把 StaticKey 当节点传入一律 ARTIFACT_INVALID。 */
export type StaticKeyRecord = {
  /**
   * 本记录唯一的判别式取值，写死为字面量 'StaticKey'。F-79 之所以要把这个形状从两站内联处
   * （ObjectPropertyNode.key 与 MemberNode.property）提炼成具名别名，只为一处用途：ChildCarrierOf
   * 的 'nodeOrKey' 腿需要在类型层引用它才能区分「property 可能是节点、也可能不是节点」，
   * 此前该形态在 §4.4.2 形状表与 §4.4.3 拒绝行为里只有散文同名、无可 extends 的类型，
   * 「非计算键算不算一层子节点」因此无法机器判（R6-P1-04）。
   * 两条硬边界：它不是 NodeKind 成员，也不得进入附录 A.6 的「归一后形式」列（§14.2 门禁 6
   * 的词表只认 NodeKind 并上结构记录）；带 readonly 修饰且**没有** id/span——补上三件套它就长得像节点，
   * 而 §4.4.3 的拒绝行为条目要求把 StaticKey 当节点传入必须拒为 ARTIFACT_INVALID。
   */
  readonly kind: 'StaticKey';
  /**
   * 键文本。三条产生腿的规范化程度不同（parser.ts 的 parseObject 与 parsePostfix）：ident 与 string
   * 键取 NFKC 规范化值，number 键现状用宿主 String 且未过附录 A.7 的 numberToString 唯一入口。
   * 消费点是 ChildCarrierOf 的推导本身：`[T] extends [ExpressionNode | StaticKeyRecord]` 按结构等价成立，
   * 所以内联书写的两站无需改写也能推出 'nodeOrKey'；此外 analyzer 的静态链提取、readPath 的依赖段、
   * serialize.ts 的 encodeKey 都读它。
   * 与节点一侧的判据差异要记牢：本字段只判 typeof 为 string、不判空串也不判危险键名，
   * 后者由 assertSafeKey 在实际写入/读取点拦成 UNSAFE_PROPERTY（§7.2.3），语法层不预筛。
   */
  readonly value: string
};

/** 子节点载体形态（F-79）：字段名只说明看哪个字段，载体说明那个字段里有几个节点。 */
export type ChildCarrier = 'node' | 'nodeList' | 'props' | 'parts' | 'nodeOrKey' | 'other';

export type ChildCarrierOf<K extends NodeKind, F extends keyof NodeOfKind[K]> =
  [NodeOfKind[K][F]] extends [ExpressionNode] ? 'node'
  : [NodeOfKind[K][F]] extends [readonly ExpressionNode[]] ? 'nodeList'
  : [NodeOfKind[K][F]] extends [readonly ObjectPropertyNode[]] ? 'props'
  : [NodeOfKind[K][F]] extends [TemplateNode['parts']] ? 'parts'
  : [NodeOfKind[K][F]] extends [ExpressionNode | StaticKeyRecord] ? 'nodeOrKey'
  : 'other';

/**
 * 节点 → 子节点序列的唯一口径（F-79）：书写序就是子节点序（源码序，与附录 A.8 同源）。
 * 标量字段刻意不登记；Conditional 登记三支（结构全集，未命中支照样计节点）。
 */
export type NodeChildFields = {
  /**
   * Literal 行登记空元组，意思是「本 kind 不产出任何子节点」，与 §4.4.3 序列表的 Literal 行逐项相等；
   * 该表的 kind 列与本类型的双向差集为空由附录 G.4 T2-AST-03 机器判（F-79）。value 是标量故不登记。
   * 空表不是缺省而是断言：childrenOf 的 Literal 腿直接返回新建空数组，配合 Identifier 行构成递归的
   * 两个叶子，「节点数 = 1 + Σ childrenOf 递归」在叶子处收敛为恰 1。
   * 反向风险要记着：把 'value' 误补进来时 ChildFieldsPerKind 仍判通过（它只查名字 ∈ NodeOwnFields），
   * 载体则被推成 'other' —— 本仓库没有消费 ChildCarriersPerKind 的断言行，这类错只能靠 CR 拦。
   */
  readonly Literal: readonly [];
  /**
   * Identifier 行同样是空元组：name 是标量绑定名/键名，不进序列也不计深度。
   * 但它在 §4.4.3 的两处样例里各贡献 1 枚节点——`page.user.age` 的链根、管道阶段的 callee，
   * 所以「叶子不产子节点」与「叶子本身计数」是两件事，别把本行读成「Identifier 不参与计数」。
   */
  readonly Identifier: readonly [];
  /**
   * Array 行：登记 'elements' 一枚，载体 'nodeList'，按索引升序原样展开（childrenOf 走 slice）。
   * 下标因此同时充当 NodePath 段、附录 A.8 的求值序与 §6.5 回调的位次参照——三处共用同一个尺，
   * 任何一端重排都会让 §18.5 的逐节点比对失配。空数组（源文 `[]`）展开 0 个子节点，本行照判通过。
   */
  readonly Array: readonly ['elements'];
  /**
   * Object 行只登记 'properties'，但一个字段名对应 1~2n 个展开节点：载体 'props' 的规则是
   * 「记录本身不进序列、内部节点就地展开为 computed 为真的 key 加上恒计的 value」。
   * 于是 §4.4.3 的样例 `{ [k]: 1 }` = 3（Object + 键 Identifier + Literal），而 `{ k: 1 }` = 2——
   * 静态键不产出节点。这就是 F-79 必须引入载体概念的理由：只看字段名的话两端都能自称 ['properties']。
   */
  readonly Object: readonly ['properties'];
  /**
   * Member 行登记两个名字，实际展开却是 1 或 2 个节点：object 恒为 'node'，property 是 'nodeOrKey'，
   * 静态键变体展开 0 个、计算键变体展开 1 个（由 computed 选腿，不是由本行选腿）。
   * 这正是 §4.4.3 样例 `page.user.age` = 3 的来源：两枚 Member 各只带出 object，链根 Identifier 收尾。
   * 登记 'property' 而非条件登记，是因为本表描述「哪些字段会产出子节点」的**可能性全集**——
   * 只写 ['object'] 就丢了「计算键也是子节点」那一半，深度与 maxAstNodes 会同时少算。
   */
  readonly Member: readonly ['object', 'property'];
  /**
   * Call 行：'node' + 'nodeList' 两腿。序列先 callee 后实参、实参逐索引升序，与附录 A.8 的求值序同源。
   * 跨字段约束有两条：管道阶段注入的首参**不在** arguments 里（§4.4.1 不变量 9），写回会让 input 被
   * 两条路径引用；零实参阶段与 `f()` 都靠空数组表达，所以本行登记 'arguments' 不代表它非空。
   * 阶段自身是 Call 节点，再按本行展开 callee 与实参——「每阶段恒计 2」由此复合给出，无需特例分支。
   */
  readonly Call: readonly ['callee', 'arguments'];
  /**
   * Unary 行只登记 'argument'（载体 'node'），operator 是标量故走 'other'、不进序列也不计深度。
   * 本行与 Await 行的登记内容完全相同，差别只在接口侧多一枚 operator——序列表因此必须逐行书写，
   * 按字段名相似度合并两行就会让 §13.1 的 Trace 覆盖集合少一条判据（T2-AST-03 判逐项相等而非集合相等）。
   */
  readonly Unary: readonly ['argument'];
  /**
   * Binary 行：left + right，两条 'node' 腿，登记序即 A.8 的求值序（左先于右，F-78 冻结）。
   * A.4 的短路侧照样登记在这里：短路只让它不被求值，不免除计数、深度、加载校验与 Trace 覆盖。
   * 把短路侧从本元组里删掉能在类型层通过（'left'/'right' 仍是自有字段），却会让 §4.4.2 第 ④ 项
   * 与 §8.1 的依赖记录同时少算，属本批断言判不到的改动，只能靠用例守住。
   */
  readonly Binary: readonly ['left', 'right'];
  /**
   * Conditional 行是 14 行里唯一登记三支的一行（'test' + 'consequent' + 'alternate'，三条 'node'）。
   * §4.4.3 的序列表因此写三个 node 而不是缩写——逐字段对位，缩写会漏判字段（F-79 的表格纪律）。
   * 未命中支进本表是刻意的「结构全集」口径：它照样计 maxAstNodes、照样过第 ① 项、照样是 NodePath
   * 的一个分支；A.4 与非命中支分流只在求值层生效，两者不矛盾。
   */
  readonly Conditional: readonly ['test', 'consequent', 'alternate'];
  /**
   * ArrowFunction 行只登记 'body'。params 虽在形状表里必填，却是绑定名标量数组（推成 'other'）：
   * 登记它会凭空多出 n 个不存在的子节点，§4.4.3 的计数与深度同时错，且 §6.5 的回调位次参照也会失准。
   * body 是 A.8 点名的三处「结构全集不等于可观察序列」之一——定义箭头时不求值，只有回调真正执行它。
   */
  readonly ArrowFunction: readonly ['body'];
  /**
   * Let 行（1.2.0 新增）登记 'value' + 'body' 两条 'node' 腿，登记序就是求值序（先求绑定值，
   * 再在扩展作用域里求续体）。name 是标量绑定名，与 ArrowFunction.params 同理不登记——
   * 登记它会凭空多出一个不存在的子节点，节点计数与深度同时错。
   */
  readonly Let: readonly ['value', 'body'];
  /** Var 行（1.3.0）：value + body，登记序即求值序（name 是标量不进序列）。 */
  readonly Var: readonly ['value', 'body'];
  /** Assign 行（1.3.0）：唯一子节点 value。 */
  readonly Assign: readonly ['value'];
  /** Seq 行（1.3.0）：first + second。 */
  readonly Seq: readonly ['first', 'second'];
  /** While 行（1.3.0）：test + body。 */
  readonly While: readonly ['test', 'body'];
  /** Try 行（1.3.0）：body + handler（catchName 是标量不进序列）。 */
  readonly Try: readonly ['body', 'handler'];
  /** Throw 行（1.3.0）：唯一子节点 value。 */
  readonly Throw: readonly ['value'];
  /**
   * Template 行登记 'parts' 一枚，载体 'parts' 的含义是「带判别的记录数组、就地展开」：
   * Expression 腿取 value 展开 1 个、Text 腿展开 0 个，包装层自身既不计节点也不计深度。
   * 于是 §4.4.3 样例 `${a}${b}` = 3（Template 本体加两枚 Identifier）。槽数上限由词法层
   * maxTemplateSlots 把守，与本表的展开口径无关（附录 D.1 的 Profile 基线给具体值）。
   */
  readonly Template: readonly ['parts'];
  /**
   * Pipe 行：'node'（input）+ 'nodeList'（stages），登记序就是子节点序——先输入后阶段，源码序。
   * 每阶段自身是 Call 节点，再按 Call 行展开，所以 §4.4.3 的 `a |> f(x) |> g` = 7 与 `a |> f |> g` = 6
   * 两条算式都由本行复合给出；只有显式括号 `(a |> f) |> g` 才产生第二个 Pipe，此时内层按普通表达式计。
   * 本行最硬的一条前提是不变量 9：输入只存放在 input 一处，阶段 arguments 不写回首参——
   * 否则 childrenOf 不去重的展开会让同一节点出现两次，计数与 §8.1 的依赖记录一起翻倍。
   */
  readonly Pipe: readonly ['input', 'stages'];
  /**
   * Await 行只登记 'argument'（'node'），与 Unary 行同形；await 只加一次调度点、不改变子树归属
   * （附录 A.8 的 Await 行），所以计数与深度都按普通一元构造算。
   * 本行的另一重用途是 §4.5.3 的纯度归约：沿登记序先序走到这里才调用 hitPurity(node, 'async')，
   * 于是「哪个 await 让表达式失去纯读资格」在归约现场有先序位次可排序去重；而落进产物的
   * purityReasons 串是不带载荷的 'async'（PurityPayload 给 'none'，只有 lambda 带 NodePath）——
   * 定位信息留在编译期，产物面只留码名，本行就是两者对账的那把尺。
   */
  readonly Await: readonly ['argument'];
};

export type ChildFieldsPerKind = { [K in NodeKind]: [NodeChildFields[K][number]] extends [NodeOwnFields<K>] ? true : false };

/** 必须经 CarrierTupleOf 中转（裸类型参数才是同态映射，元组保形）——F-79 探针 P6 的教训。 */
export type CarrierTupleOf<K extends NodeKind, T extends readonly unknown[]> =
  { [I in keyof T]: ChildCarrierOf<K, Extract<T[I], keyof NodeOfKind[K]>> };
export type ChildCarriersPerKind = { [K in NodeKind]: CarrierTupleOf<K, NodeChildFields[K]> };

export type ChildrenOfLint = ChildFieldsPerKind[NodeKind] extends true
  ? ([Exclude<NodeKind, keyof NodeChildFields>] extends [never]
    ? ([keyof NodeChildFields] extends [NodeKind] ? true : never)
    : never)
  : never;

export const _childrenOfLint: ChildrenOfLint = true;

/**
 * 子节点路径（F-79）：沿 childrenOf 的下标序列，十进制、`.` 分隔、无前导零。
 * 类型层只锁得住首段是数字；整串格式由 §4.5.1 加载复校承担（不得谎称为类型保证）。
 */
export type NodePath = `${number}` | `${number}.${string}`;