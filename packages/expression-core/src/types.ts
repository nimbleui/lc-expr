/**
 * 跨模块基础契约类型。
 * 依据《低代码平台企业级表达式引擎设计方案.md》（F-80 版）：
 *   §4.2  —— SourcePosition / SourceSpan 全文唯一定义点（F-70，禁止第二份同名声明）；
 *   §3.4  —— ExpressionProfile；
 *   §9.1  —— ExpressionValue / PlainObject 封闭联合；
 *   §9.2  —— TypeRef / PropertyType；
 *   §5.3  —— Result；§11.4 —— ValidationResult。
 */

/**
 * §4.2 的源码位置三元组，全文**唯一**的位置类型定义点（F-70）：§4.4 AST 的 span、§13.1 Trace、
 * 附录 A.6/A.8 的区间列一律引用本处，不得再声明同名接口——同名 interface 会被 TypeScript 声明合并，
 * 两份漂移的定义在 `tsc --strict` 下零错误，所以唯一性只能靠 §14.2 门禁 3 的顶层类型名机器判
 * （G.4 T1-API-02）。坐标单位取 UTF-16 code unit 而不是码点或字形，是为了与 Monaco 等编辑器
 * 的定位口径逐字对齐（§4.2 首段）。三个读数由 Lexer 在同一次推进中成组写入（lexer 的 pos 辅助函数），
 * 必须同源：手写三元组会让 offset 与 line/column 指向不同字符。
 */
export interface SourcePosition {
  /**
   * 距源码起始处的 UTF-16 code unit 个数，0 起算（首字符是 0）。
   * 写入方是 Lexer 的逐码元推进；消费方是全部区间算术与切片——end.offset - start.offset 即区间长度，
   * §4.4.2 第 ⑤ 项的"Span 落在源码边界内、子区间被父区间包含"只比这一维。
   * 它既不是字符数也不是码点数：一个非 BMP 字符（如 emoji）占两枚 code unit，
   * 按本值切源码得到原样片段，按码点计数则会错位。
   */
  offset: number;
  /**
   * 行号，1 起算（首行为 1），供诊断与编辑器直接展示，不参与区间计算。
   * 换行的唯一判据是 LF 码元：CRLF 只按其中那个 LF 计一次换行，单独的 CR 既不换行也不重置列号
   * （按普通码元把 column 加一）。块注释与字符串内部的换行同样递增，因此注释不影响行号口径。
   */
  line: number;
  /**
   * 列号，1 起算，单位与 offset 同为 UTF-16 code unit（一个非 BMP 字符占两列）。
   * 不做 tab 宽度展开、也不做组合字形的字素簇合并：制表符按一列计，视觉列数与编辑器显示可能不同。
   * 展示用途——报哪一段区间由 §13.2 规则 9 的六级阶梯逐码冻结在附录 E 第 5 列，本字段只负责
   * 那一段之内的列定位，不构成第二套坐标。
   */
  column: number;
}

/**
 * §4.2：一段源码区间，起闭终开——`end` 指向区间之后的第一个 code unit，因此零宽区间可用来表达"在此处插入"。
 * 编译期 Diagnostic.span 与运行期 ExpressionError.span 共用这一个载体（全文不再声明同名的第二处，F-70）；
 * 具体报哪一段不由持有者自选，而是按 §13.2 规则 9 的六级阶梯逐码冻结在附录 E 第 5 列。
 */
export interface SourceSpan {
  /**
   * 区间起点，指向被覆盖的第一个 code unit，与 SourcePosition 共用同一坐标原点（0 起算）。
   * 零宽区间（start 与 end 同点）合法，语义是"在此处插入"，用于源码里没有对应构造的诊断；
   * 起点是否合法不由持有者保证，而是由 §4.4.2 第 ⑤ 项与 §4.4.1 不变量 3 在加载期复校。
   */
  start: SourcePosition;
  /**
   * 区间终点是**排他**位置（exclusive）：指向区间之后第一个 code unit，而不是最后一个成员字符。
   * §4.2 冻结的这一口径带来三件事：end.offset - start.offset 直接等于区间长度、相邻区间可首尾相接
   * 而不重复计数、零宽插入点无需第二种表示法。越界（超过源码长度）或 start 落在 end 之后
   * 都属产物非法，§4.4.2 第 ⑤ 项以 ARTIFACT_INVALID 拒绝。
   */
  end: SourcePosition;
}

/** §3.4：Profile 是安全边界的组成部分，编译与执行时都必须校验。 */
export type ExpressionProfile =
  | 'pure-sync'
  | 'condition'
  | 'template'
  | 'transform'
  | 'validator'
  | 'async-read';

/**
 * §3.4 六个 Profile 的封闭清单，是"遍历全部档位"这一动作的唯一载体：
 * `runtime/limits.ts` 的 strictestBaseline 按它取"各档最小值"来判装配期是否放宽（D.1 表头、§5.3 项 limits），
 * 函数注册校验与 §4.5.1 产物绑定校验也按它核对 `allowedProfiles` / 产物 profile 的取值域。
 * 新增档位必须同时补 D.1 的一整列基线，否则本清单会让 limits 映射在类型层当场对不上（`{ [P in ExpressionProfile] }`）。
 */
export const ALL_PROFILES: readonly ExpressionProfile[] = [
  'pure-sync', 'condition', 'template', 'transform', 'validator', 'async-read',
];

/** §9.1：表达式世界里的全部值；封闭联合，不允许扩展成员。 */
export type ExpressionValue =
  | string
  | number                      // 必须是有限数（NaN / ±Infinity 非法，附录 A.3）
  | boolean
  | null
  | undefined
  | readonly ExpressionValue[]  // 长度 ≤ limits.maxArrayLength
  | PlainObject;                // Object.create(null)，属性数 ≤ limits.maxObjectProperties

/** §9.1：无原型、仅自有数据属性、无访问器。 */
export type PlainObject = { readonly [key: string]: ExpressionValue };

/** §9.2：结构化类型引用。function / promise 成员只用于函数签名（§9.1 规则 6）。 */
export type TypeRef =
  | {
      /**
       * 判别式，本腿取 'any'，语义是"此处不再施加类型判据"（§9.2 的兼容边界）。
       * 唯一构造点是 analyzer 的 ANY 常量——unionOf 折叠时发现任一成员为 any 就把整并塌成它，
       * 其余来源只能是宿主 Schema 主动声明。消费侧三处方向一致：isAssignable 任一侧命中即返回真、
       * interpreter 的 argumentTypeOk 恒真、definitelyKnown 判假（"什么都能收"不等于"结构已知"，
       * 静态可推通道因此关闭）。后果是静默放行而非诊断：写宽了不会报错，只是该位置的类型保护没了，
       * 这正是 §9.2 明令"平台 Schema 默认不得滥用 any"的原因——缺结构信息应当声明 unknown。
       * 八条腿刻意内联在别名右侧、与 §9.2 的规范代码块同形：拆成具名 interface 会往 §15 的导出面
       * 添加规范里没有的名字，并让 kind 词表失去单一出处（附录 E 的载荷直取 kind 串）。
       */
      kind: 'any'
    }
  | {
      /**
       * 判别式，本腿取 'unknown'——"结构未知"，第一阶段的缺省兜底，方向与 'any' 相反：
       * 它不放宽判定，而是让判定在两侧都变得严格。构造点有五处：analyzer 的 UNKNOWN 常量
       * （Schema 未声明、函数未命中 registry、lambda 形参一律填它）、unionOf 收到空成员集时的退化、
       * walkCall 对未注册调用的返回，以及 engine 在引擎已 dispose 或分析未真正跑起来时给出的
       * 保守 AnalysisOutput（inferredType 直接写 unknown）。不对称是刻意的：期望侧为 unknown 时
       * 只接受 any 与 unknown，实际侧为 unknown 时除期望 any 外一律判假并落 TYPE_MISMATCH
       * （phase 'type'，附录 E 该行 span 取 badOperand），ADR-0001 把"Schema 缺失不放宽为 any"
       * 记为第一阶段口径。但 analyze 尾部的 condition 与 expectedType 两条约束在 kind 为 unknown 时
       * 整个跳过——"推不出来"与"推出来但不符"必须可区分，否则缺 Schema 的页面会满屏报错。
       * §9.2 还要求 unknown 参与特定运算前先过类型守卫：DSL 没有守卫语法（§4.2.2 把 typeof
       * 列为 V1.0 禁用词，占位是给附录 B 的），所以第一阶段只能靠转换函数与运行期值校验收窄。
       */
      kind: 'unknown'
    }
  | {
      /**
       * 判别式，本腿取 'primitive'，覆盖 §9.1 值模型里的五个标量成员；它不表达扩展类型
       * （Date 与 Decimal 在 V1.0 不存在，接入前提是附录 C 的 AC-01 品牌化值协议），
       * 也不表达函数与 Promise——那两腿只在函数签名位置合法（§9.1 规则 6）。
       * 构造面比其它腿宽：analyzer 的 BOOLEAN / NUMBER / STRING 常量、primitive 工厂、
       * interpreter 的 tagToType（把运行期值标签折算成标量腿供 Trace 的 argTypes 与 returnType 用），
       * 加上宿主 Schema 经 §5.4 provider.schema() 交出的声明。判定侧三处读它：
       * isAssignable 要求 kind 相同后再逐 name 比、staticTag 把 'primitive' 原样填进
       * UNSPECIFIED_SEMANTICS 的 leftType 与 rightType（§13.2 规则 8 的 static 词表就是 kind 串，
       * 因此 string 与 number 在该载荷里不可区分）、argumentTypeOk 在运行期做同名对。
       */
      kind: 'primitive';
      /**
       * 标量名，封闭的五选一：'string'、'number'、'boolean'、'null'、'undefined'；
       * 没有 'integer'、'date'、'void' 之类扩展，写错的取值在本层就编不过，运行期也不设第二道词表校验。
       * 'null' 与 'undefined' 是两条独立取值而非"可空修饰"：argumentTypeOk 分别用与 null、
       * 与 undefined 的严格相等判定，isAssignable 要求两侧同名才通过，所以"数字或空"必须写成
       * union 腿的两支、不能靠本字段表达；同理 optional 属于 PropertyType 而不属于这里。
       * 'number' 不携带整数、精度或范围信息：附录 A.3 只保证 IEEE-754 双精度语义，且值必须有限
       * （NaN 与正负 Infinity 既非合法字面量 §4.2.3，也非合法运行期值，越界报 NUMERIC_OVERFLOW，
       * 函数返回值那一路见 §7.3 项 6），溢出与精度损失都不体现在类型上。
       */
      name: 'string' | 'number' | 'boolean' | 'null' | 'undefined'
    }
  | {
      /**
       * 判别式，本腿取 'array'，只声明"这里是个数组"，元素形状全部交给同腿的 element。
       * 编译期构造点是 analyzer 对 Array 节点产出的 array 腿（元素类型走 unionOf 折叠）；
       * 运行期构造点是 interpreter 的 tagToType，它把实际数组折成"元素 unknown"的形状写进 Trace，
       * 也就是说事后记录不携带任何元素信息。类型侧不记录长度、也没有定长与元组表达
       * （附录 A 未列，属留白）；规模约束在值模型一侧：长度上限取 §5.2 的 limits.maxArrayLength
       * （附录 D.1 按 Profile 给基线），越界由 §9.1 规则 4 的值校验拒绝并给出导致超限的 Span，
       * 与本腿无关——声明成 array 的形参收到多长都判通过，因为 argumentTypeOk 只比种类。
       */
      kind: 'array';
      /**
       * 元素类型，取值是整个 TypeRef 八腿联合，可任意自嵌套（数组套数组、数组套 union 都合法）。
       * 比较是同变的：isAssignable 直接递归 element 一次，不做协变数组的健全性检查——
       * §9.1 规则 3 的值全是无原型只读冻结对象，写穿的风险在值层已被消除。
       * 唯一的退化路径来自空数组字面量：unionOf 折叠空集时给 unknown（§9.2 词表里没有 never），
       * 于是 `[]` 推导为"元素 unknown"，后续除 any 与 unknown 外谁都收不下，宁可保守也不假装知道。
       * 递归深度没有专门闸门：输入只来自装配期 Schema 与 Parser 产物，规模由 §4.2.6 的 maxDepth
       * 间接兜住，isAssignable 本身不设计数器——畸形深链 Schema 属宿主缺陷，Core 不产出诊断。
       */
      element: TypeRef
    }
  | {
      /**
       * 判别式，本腿取 'object'，值模型侧对应 §9.1 的 PlainObject（无原型、仅自有数据属性）。
       * 两条构造路径宽窄悬殊：Schema 声明侧可给出完整键表，运行期侧 interpreter 的 tagToType
       * 恒填空表（见 properties），因此"由值反推"的 object 腿不含任何键信息。
       * 键名的安全边界不在本类型：危险键集与 Unicode 同形字变体由 §7.2.3 的 assertSafeKey 与
       * 词法层 NFKC 收敛（产出 UNSAFE_PROPERTY，phase 'security'），类型层不重复那道判定。
       */
      kind: 'object';
      /**
       * 声明面的键表：键是属性名、值固定为 PropertyType。这里刻意不用裸 TypeRef 作值——
       * §9.2 把"该键可缺省""该键只读"钉在字段粒度上，匿名腿表达不了，所以整条联合只有这一处
       * 引用具名 interface，其余嵌套一律回到内联腿。
       * 语义要点三条：键集可以为空（空表表示"知道是对象但没声明任何键"，isAssignable 因此恒真，
       * tagToType 的产物正是这种形状）；无排序承诺，但键序是 §4.4.3 规范化序列化与 §18.5
       * 逐字段比对的输入，构造点必须给稳定序（analyzer 按属性节点的源码序写入普通对象字面量，
       * 且只有非计算的静态键进表，计算键那一路只走值遍历并打 dynamic-path 不纯码）；
       * 比较只看期望侧声明的键——实际多出的键按宽度子类型放行，缺失的键仅当该字段 optional
       * 为真才放行，否则 TYPE_MISMATCH。它也不触发封闭性检查：§5.4.1 步骤 3 读的是
       * provider.schemaTypeAt 是否交出货，与本表是否列全无关。
       */
      properties: Record<string, PropertyType>
    }
  | {
      /**
       * 判别式，本腿取 'union'。注意它与 §9.1 的 ExpressionValue 联合不在同一层：值模型那一条
       * 定义"值能是什么"，本腿定义"某个位置可能是哪一种类型"，是推导结果与宿主 Schema 的容器。
       * 构造点集中在 analyzer 的 unionOf（Conditional 分支、数组元素、成员链的候选集都经它），
       * 另一半来源是宿主 Schema 里直接声明的联合，经 analyzer 的 schemaTypeAt 沿键链取回；
       * 消费点覆盖 isAssignable 的双向展开、argumentTypeOk 的存在量词判定、
       * definitelyKnown / definitelyNumber / definitelyString 的全称展开以及 typesMayOverlap
       * 的"任一成员可能重叠即算重叠"。类型层因此没有任何"越界成员"概念：
       * members 的每项都是合法 TypeRef 就是全部约束，写重复项不会报错，只会让 §18.5 的比对结果不同。
       */
      kind: 'union';
      /**
       * 成员列表，每项取 TypeRef 八腿。Core 产出的形状由 unionOf 的四条折叠规则冻结：
       * 展平一层嵌套（所以产物里最多一层 union）、以序列化串作身份去重并保留首次出现的序、
       * 空集退化为 unknown、单成员直接返回该成员而不包成本腿——含 any 时更是整体塌成 any。
       * 故 Core 自己产的 members 长度恒不小于 2；宿主 Schema 若塞进空表或单元素，本层无人复核，
       * 后果是同一处逻辑分裂：isAssignable 的 some 让空表恒假，definitelyKnown 的 every 让空表恒真。
       * 排序有意义：它是 §4.4.3 规范化串与 §13.1 Trace 载荷的一部分，四端不得各自重排（§18.5）。
       */
      members: TypeRef[]
    }
  | {
      /**
       * 判别式，本腿取 'function'。§9.1 规则 6 把它的位置限定在函数签名（§6.2 的 params 与 returns）
       * 以及 lambda 形状上——函数不是值，所以它不该出现在变量 Schema、推断结果或缓存值描述里。
       * 「注册校验与编译检查各拦一次」已落地：注册侧 registry.validateDefinition 的签名腿拦截
       * （function 只允许 higherOrder.paramIndexes 指到的参数位顶层，reason='signature-leg-invalid'，
       * ADR-0002 第 12 条）；编译侧 analyzer 收尾的 hasSignatureOnlyLeg 三面检查
       * （expectedType / inferredType / 实际用到的命名空间 Schema 根，TYPE_MISMATCH + params.locus）。
       * 运行期兜底仍在：§7.3 项 4 的实参判定对本腿判假（落 INVALID_ARGUMENT，phase 'function'）、
       * §7.3 项 6 的返回值判定同样对本腿判假（落 INVALID_EXPRESSION_VALUE）。
       * Core 自己的构造点两处都与"非法用法"有关：analyzer 对出现在非 lambda 位的箭头函数
       * （已报 LAMBDA_NOT_ALLOWED）回填本腿占位，trace 把 lambda 句柄记成 arity 0 的函数腿。
       * 真实读取它的判据只有一条：walkCall 的高阶参数位要求实参类型 ∈ {unknown, any, function}，
       * 否则 TYPE_MISMATCH（phase 'type'，附录 E 该行 span 取 badOperand）——这是 DSL 里
       * "函数只能待在 lambda 位"这一约束的类型面。
       */
      kind: 'function';
      /**
       * 形参类型表，数组下标即参数位（§3.1 全是位置调用，无具名实参），长度就是元数。
       * 比较规则是"元数相等加参数逆变"：isAssignable 先比 params.length（不等直接假，
       * 没有可选参数与重载概念），再逐位判 isAssignable(期望侧第 i 项, 实际侧第 i 项)，
       * 方向与 returns 相反，于是"收更宽的函数"可赋值、"收更窄的"不可。
       * DSL 不给箭头函数参数标注类型（§4.4 的 ArrowFunctionNode.params 只有名字），所以 analyzer
       * 构造本字段时逐位填 unknown，宿主 Schema 与 §6.2 函数元数据才是它的真实来源。
       */
      params: TypeRef[];
      /**
       * 返回类型，取 TypeRef 八腿，与 params 一起构成 §6.5 规则 2 的 lambda 契约：
       * walkCall 把实参箭头函数体的推导结果送进 isAssignable 与本字段比对（同变），
       * 不符报 TYPE_MISMATCH（消息为 lambda body type incompatible with declaration）。
       * 运行期同样读它：§7.3 项 6 用 argumentTypeOk 判函数返回值，不符报
       * INVALID_EXPRESSION_VALUE（phase 'function'，details 带 name）。
       * 注意异步函数的本字段写的是**解包后**的类型——Promise 不是值，解包在 Core 内部完成
       * （§9.1 规则 5），所以这里套 promise 腿会让 argumentTypeOk 恒假、每次调用都失败。
       */
      returns: TypeRef
    }
  | {
      /**
       * 判别式，本腿取 'promise'，与 function 腿同属 §9.1 规则 6 圈定的"只出现在函数签名"两支。
       * **Core 内部没有构造点，这是设计而非缺口**：§9.1 规则 5 规定 Promise 不是值、解包在 Core
       * 内部完成（§10.1），所以异步函数的 returns 写的是**解包后**的类型；await 也不给表达式带来
       * promise 腿（analyzer 对 Await 只做"是 promise 就取 value"的解包）。本腿的合法来源只有宿主
       * 主动声明的 TypeRef，而声明位置受规则 6 约束。
       * 规则 6 的"注册校验与编译检查各拦一次"已实装：注册侧拒绝任何位置的 promise 腿
       * （比规则 6 字面更严——套在 returns 上会让 §7.3 项 6 恒判不符，实施决策见 ADR-0002 第 12 条），
       * 编译侧拒绝 expectedType / 变量 Schema / 推断结果三面的 promise 与 function 腿。
       * 运行期 argumentTypeOk 对本腿恒假，是上述拦截的兜底而非唯一防线：
       * 需要"异步函数返回 T"时应当直接写 T，而不是包一层 promise。
       */
      kind: 'promise';
      /**
       * 被承诺的值类型，取 TypeRef 八腿，语义是"解包之后落地的类型"而非"宿主拿到的类型"——
       * §9.1 规则 5 明确 Promise 不是值，Core 只暴露解包结果。可空语义照值模型走：
       * value 写成 primitive 的 null 或 undefined 腿表示"承诺一个空值"，与"承诺失败"无关
       * （失败走 reject，由 §10.2 的竞速折成 TIMEOUT 或 CANCELLED，不进类型层）。
       * 它是本联合里最浅的一条腿：只带一枚成员、无排序与规模概念，所以不具名成接口，
       * 与其余七腿一起留在别名右侧，保持 §9.2 词表的单一出处。
       */
      value: TypeRef
    };

/**
 * §9.2：`TypeRef` 的 object 腿逐字段的声明，是 §5.4.1 步骤 3「Schema 是否封闭」判定的最小单元。
 * `optional` 为真表示该键已声明但运行时可能没有值：可赋值判定（analyzer 的 isAssignable）遇缺值放行，
 * §5.4.1 也不把它算成缺失键，因此它不会产出 `SEM_UNKNOWN_VARIABLE`。
 * `readonly` 在第一阶段只是 Schema 声明面的信息（ADR-0001 第 3 项：完整静态类型检查属第三阶段），
 * 解释器不按它拒绝写入——表达式本就只读，值模型的冻结在 §9.1 规则 3 由 SafeValueFactory 完成。
 */
export interface PropertyType {
  /**
   * 该键声明的类型，取值域是整个 TypeRef 联合（§9.2 八条腿）。两个消费点：
   * analyzer 的 isAssignable 在 object 腿递归比它（期望侧声明的键逐个下钻）；
   * schemaTypeAt（§5.4.1 步骤 3）沿静态键链逐层取它，末端即 Member 的推导类型。
   * 来源是宿主 Schema 经 §5.4 provider.schema() 交出（§9.2 类型来源表八类），不由表达式产生。
   * §9.1 规则 6 的"function / promise 只用于函数签名"在本侧**已有机器复校点**：
   * analyzer 尾部对每个实际用到的命名空间的 Schema 根调 hasSignatureOnlyLeg，命中即 TYPE_MISMATCH
   * （params.locus='schema'）；非法腿若被表达式读到，还会经推导结果在 locus='inferredType' 再拦一次。
   * 注册侧的对应拦截在 registry.validateDefinition（reason='signature-leg-invalid'），两道各拦一次。
   */
  type: TypeRef;
  /**
   * 该键是否可缺省，缺省视为必填（`undefined` 与 `false` 同义，没有第三态）。
   * 唯一实际读取点是 isAssignable 的 object 腿：期望侧键存在而实际类型没有该键时，
   * 仅当本标志为真才放行（继续下一个键），否则判 TYPE_MISMATCH。
   * §5.4.1 步骤 3 的封闭检查只看键是否在场、不读本标志，所以"带 optional 的已声明键不算缺失"
   * 是键在场性带来的结果，而不是对该标志的判定。它也不表达可写性与运行期缺值（缺值走 A.5 折叠）。
   */
  optional?: boolean;
  /**
   * 该键在平台侧是否只读，属 Schema 声明面信息。诚实记录：Core 没有任何读取点（全仓无对它求值的判据），
   * 因此它既不阻止赋值也不产出诊断——完整静态类型检查随第三阶段交付（ADR-0001 §3 延期项）。
   * 表达式侧的写限制另有来源且不依赖本字段：§11.1/§11.4 规定字段表达式不得直接写入其他字段，
   * 结果对象的只读性由 §9.1 规则 3 的无原型冻结值（SafeValueFactory）保证。
   */
  readonly?: boolean;
}

/**
 * §9.1 规则 6 的机器判据：一棵 TypeRef 子树里是否含 `function` 或 `promise` 腿。
 *
 * 这两腿只允许出现在**函数签名位**（FunctionDefinition.params 的 lambda 位、以及该签名自身的形状），
 * 不得出现在变量 Schema、表达式推断结果或缓存值描述中——因为它们描述的是值模型里不存在的东西
 * （函数不是值、Promise 不是值，§9.1 规则 1/5）。放过去的后果不是"类型不准"而是每次调用必败：
 * interpreter 的 argumentTypeOk 对这两腿恒返回 false，于是形参带它们 → INVALID_ARGUMENT，
 * 返回声明带它们 → INVALID_EXPRESSION_VALUE，且失败发生在运行期而非装配期。
 *
 * 为什么做成共享函数而不是各写一份遍历：规则 6 明写"注册校验与编译检查**各拦一次**"，
 * 两个拦截点若各自维护一份子树遍历，新增腿或改嵌套形态时必然漏改一处（与 §7.2.3
 * "访问器内不得维护第二份黑名单"同一取向）。本函数只判"有没有"，不判"位置合不合法"——
 * 位置合法性由注册侧按 higherOrder.paramIndexes 自行裁定（lambda 位的顶层 function 腿是合法的）。
 *
 * 遍历覆盖全部嵌套位：array.element、union.members、object.properties[].type、
 * function.params/returns、promise.value。不含 any/unknown/primitive 三条终止腿。
 * 对循环引用的 TypeRef 不设防护：TypeRef 是宿主声明的有限树，§9.1 规则 1 的循环引用拒绝
 * 针对的是**值**而不是类型声明，类型层的环属宿主构造错误，不在本判据的定义域内。
 *
 * @param t 待检子树，取自函数签名、宿主 Schema 或编译期推导结果
 * @returns 含 function 或 promise 腿即 true；纯值类型（含 any/unknown）为 false
 */
export function hasSignatureOnlyLeg(t: TypeRef): boolean {
  switch (t.kind) {
    case 'function':
    case 'promise':
      return true;
    case 'array':
      return hasSignatureOnlyLeg(t.element);
    case 'union':
      return t.members.some(hasSignatureOnlyLeg);
    case 'object':
      return Object.values(t.properties).some(p => hasSignatureOnlyLeg(p.type));
    default:
      return false;
  }
}

/**
 * §11.4 冻结的校验表达式结构化返回——把"校验失败"从布尔升级成可本地化的数据，此前该类型只被提名、
 * 从未定义，导致 `validator` 的 expectedType 无法表达。载体必须是 §9.1 的 PlainObject
 * （无原型、仅自有数据属性），且 §11.4 要求 expectedType 显式写成
 * `union([boolean, object{ valid, message?, params? }])` 两条腿、禁止用 any 兜底：
 * 返回值落在两腿之外（0、空串、任意对象）一律 TYPE_MISMATCH，不做 truthy 兜底。
 * 诚实记录：Core 只在类型层提供该形状——第一阶段既不构造它，也不复校"valid=false 时 message 必填"
 * 那条散文规则；解释器只按上面的 expectedType 腿判形状，语义解释归宿主表单引擎。
 */
export interface ValidationResult {
  /**
   * 校验结论：是否通过。必须按布尔判——§11.4 明令不得把任意 truthy 值当作通过，
   * 因而宿主也不得对它做非布尔的宽松取值；"表达式返回非布尔"这种情形在类型判等阶段就被
   * TYPE_MISMATCH 拦下（phase='type'，附录 E），不会带着假形状进入本字段。
   */
  readonly valid: boolean;
  /**
   * 失败说明文案，`valid` 为假时 §11.4 要求必填（本阶段无机器判据：缺了不报错、也不产出诊断）。
   * 必须已脱敏——不得内插用户数据原文（§13.2 规则 1 与 §13.4 的敏感值边界），需要引用变量的地方
   * 放 params。不承诺已本地化：i18n 未收敛（附录 C 的 AC-09），本字段可视作缺省语言的短句。
   */
  readonly message?: string;
  /**
   * 消息插值参数表，键是占位名、值限 string / number / boolean 三型标量（与 Diagnostic.params、
   * ExpressionError.details 同一个"结构化字段名加标量"的取值域，附录 E 口径）。
   * 不可放对象、数组或敏感值；无排序承诺、无键数与长度上限（附录 D.1 没有对应控制项）。
   * 空表与不填都合法，表示纯静态文案；消费方是宿主的 i18n 层，Core 不读它。
   */
  readonly params?: Readonly<Record<string, string | number | boolean>>;
}

/** §5.3：统一结果约定；引擎任何公共方法都不得抛异常穿越边界（§13.2）。 */
export type Result<T, E = import('./errors/diagnostic').ExpressionError> =
  | {
      /**
       * 成功腿的判别式，恒为字面量 true，与失败腿的 false 组成 TypeScript 可收窄的标签对——
       * 消费方写 `if (r.ok)` 之后即可直接取 value，无需断言。全仓的成功出口只有本文件的 ok() 工厂，
       * §5.3 的 compile、createContext、evaluateSync、evaluateAsync 与解释器收口都经它，
       * 配合 §13.2"异常不得穿越 Core 公共边界"把失败变成数据。两条腿互斥且必居其一：
       * 手写 `{ ok: true }` 而不带 value 在本层编不过（value 是必填键，没有 `?` 修饰），
       * 因此不存在"成功但没有载荷"的第三种形态，也不产出任何诊断码。
       */
      readonly ok: true;
      /**
       * 成功载荷，类型由调用方给定：表达式侧恒为 §9.1 的 ExpressionValue（engine.ts 的
       * evaluateSync 与 evaluateAsync），产物侧是 CompiledExpression，装配侧还有 ExecutionContext。
       * 可空语义要分清：value 可以是 undefined——"算出了 undefined"是一次成功的求值，
       * 与走 error 腿的"求值失败"是两条不同通道，这正是 §5.3 不用可选返回值的原因；
       * 但键本身必须存在，缺键的 ok 腿非契约值。本层不校验载荷合法性：
       * §9.1 判定在解释器侧（§5.1 控制点 6 的 checkOutput、§7.3 项 6）已经完成，
       * 越界值在到达本字段之前就以 INVALID_EXPRESSION_VALUE 走了另一条腿。
       */
      readonly value: T
    }
  | {
      /**
       * 失败腿的判别式，恒为 false，读它即可把类型收窄到 error。与 ok 腿一样由 err() 工厂独占构造，
       * 且带 ok:true 的载荷不可能同时出现在本腿——两腿各缺自己的载荷键都编不过，
       * 于是"失败却没带错误"无法构造，调用方拿到 false 就一定能取到 error。
       * 两腿保持内联而不拆成具名的 Ok 与 Err：§5.3 只冻结 Result 这一个契约名，
       * 判别式收窄在别名内同样成立，命名只会把两个中间形状推到 §15 的公共导出面上。
       */
      readonly ok: false;
      /**
       * 失败载荷。类型参数 E 的缺省值是 ExpressionError，即附录 E 全集里的运行期码加 §13.2 规则
       * 要求的 phase、retryable、span、details 结构；显式传 E 的场合是编译期与装配期的自定义通道
       * （如 registry 用 Result<void, ExpressionError> 收注册失败，EngineConfigError 走构造期抛出）。
       * §13.2 规则 5 规定通道互斥：编译期的 Diagnostic 不进本字段，它挂在
       * CompileResult 与 ParseResult 的 diagnostics 数组里；把宿主原始异常塞进本字段属实现缺陷，
       * 会透出不受控文本（§13.2 规则 1 要求脱敏）。identity 字段与 span 的补齐在解释器 bindError
       * 完成，本层不做归因。
       */
      readonly error: E
    };

/**
 * 构造 `Result` 的成功腿，是 §5.3「统一结果约定」在代码里的唯一成功出口：
 * 引擎公共方法（compile / createContext / evaluateSync / evaluateAsync）与解释器收口都经它出值，
 * 配合 err 让"求值失败"成为数据而不是异常——§13.2 要求任何异常都不得穿越 Core 的公共边界。
 * 类型参数把失败腿固定为 never，于是同一个 `ok(x)` 既能直接赋给 `Result<T>`，也能赋给 `Result<T, E>`，
 * 不需要调用点补类型断言；构造器刻意不做值校验：§9.1 的 ExpressionValue 判定在解释器侧
 * （§5.1 控制点 6 的 checkOutput、§7.3 项 6）就已完成，这里再遍历一次会让每个节点多一次全子树开销。
 * 不产出任何诊断码，永不抛异常。
 *
 * @param value 成功产物。表达式侧的取值域是 ExpressionValue（含 `undefined`——"算出了 undefined"与
 *              "求值失败"必须是两条不同的腿，这正是本函数与 err 互斥的意义）；
 *              `Result<void>` 场景传 undefined。越界的宿主对象应由上游校验拦下，本函数不兜底
 * @returns `{ ok: true, value }` 判别式对象；调用方按 `ok` 分支收窄后即可读 value，无需 try/catch
 */
export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

/**
 * 构造 `Result` 的失败腿：运行期失败（ExpressionError，附录 E 码集）与编译期注册失败
 * （EngineConfigError 等自定义 E）共用这一个载体，通道互斥由 §13.2 规则 5 保证
 * ——Diagnostic 不走这里，它属于 CompileResult/ParseResult 的 diagnostics 数组。
 * 与 ok 对称，本函数也不做归因：identity 字段（expressionId / executionId / traceId）与
 * `span` 的补齐是解释器 bindError 的职责（§13.2 规则 9 逐码归属），
 * 因为只有求值现场才知道失败落在哪个构造上；把归因塞进构造器会让编译期路径被迫伪造 span。
 *
 * @param error 已经构造完整的契约错误对象（通常来自 makeError）。必须是可安全外发的结构：
 *              不得携带宿主原始异常、堆栈、上下文对象或密钥（§13.2 规则 1）；
 *              传宿主 Error 而不转换会把不可控文本透给业务侧，属实现缺陷
 * @returns `{ ok: false, error }`，值腿为 never——调用方拿到 err 之后再访问 value 不可编译
 */
export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

/** §4.4：NodeId 仅在一次编译产物内稳定（§4.4.1 不变量 8）。 */
export type NodeId = string;