/**
 * parseNode（§4.4，F-77）：产物节点的唯一加载期构造入口。
 * 入参是反序列化后的任意值（字面量按 §4.4.3 编码形态），逐节点按 NodeRequiredFields
 * 形状表校验：缺必填字段、字段类型不符、出现表外键名一律 ARTIFACT_INVALID，
 * 绝不返回半构造节点、不做「缺字段补默认值」的宽容处理。
 * 本函数承担 §4.4.2 第 ①②③ 项的节点侧判据；深度/节点数/版本/源码一致性归 loadArtifact。
 */
import type { Result } from '../types';
import { err, ok } from '../types';
import { makeError } from '../errors/diagnostic';
import type { ExpressionError } from '../errors/diagnostic';
import type {
  BinaryNode, ExpressionNode, NodeKind, ObjectPropertyNode, PipeStage, StaticKeyRecord, TemplateNode,
} from './nodes';
import { ALL_NODE_KINDS } from './nodes';
import { decodeLiteral } from './serialize';
import type { EncodedLiteral } from './serialize';

const NODE_KINDS = new Set<string>(ALL_NODE_KINDS);
const UNARY_OPS = new Set(['!', '+', '-']);
const BINARY_OPS = new Set([
  '+', '-', '*', '/', '%', '===', '!==', '==', '!=',
  '<', '<=', '>', '>=', '&&', '||', '??',
]);

/**
 * 构造本文件唯一的拒绝载体：ARTIFACT_INVALID + phase='artifact' + details={ kind, field }。
 *
 * 依据附录 E 的 ARTIFACT_INVALID 行（触发条件回指 §4.4.2 / §4.4.3）与 §13.2 规则 9：该码的 span 归属是
 * none——产物里未过第 ① 项形状校验的 span 本身不可信，拿它构造诊断等于用被拒绝的数据做定位，
 * 所以本函数刻意不接 span 入参，定位信息全走 details 这一对标量（规则 9 第 1 级的省略 span 形态）。
 * 不做诊断聚合：一次加载只报首个违规、随即返回，与 loadArtifact 其余各项「失败即返」的通道一致。
 *
 * @param kind 违规现场的节点 kind 文本；取自原始 x.kind 的 String() 结果，故未知 kind 原样回显，
 *             根值不是普通记录时传字面量 'unknown'。仅用于诊断，不参与任何判定
 * @param field 判据名：多数是 §4.4.2 形状表里的字段名（value / name / elements / properties / object /
 *              property / callee / arguments / operator / left / right / test / consequent / alternate /
 *              params / body / parts / input / stages / argument），另有四个本文件自造的哨兵——
 *              kind（缺失或不在白名单）、id（非非空字符串）、span（区间非法）、cycle（输入含引用环）。
 *              它恒指**父节点的字段名**而非失败点自身，因为子层错误会被逐层改写
 * @returns 组装好的 ExpressionError（由 makeError 定型），调用处一律包进 err() 返回、不抛出
 */
function invalid(kind: string, field: string): ExpressionError {
  return makeError('ARTIFACT_INVALID', 'artifact', 'artifact node shape is invalid', {
    details: { kind, field },
  });
}

/**
 * 形状判定的地基：把未知值收窄成「普通记录」，即对象、非 null、且不是数组。
 *
 * 数组必须在此就排掉：§4.4.2 第 ① 项的形状表没有一行以数组为载体，若放行，
 * `elements` 之类的数组会被 hasExactKeys 按数字字符串键去比对、报出一个语义混乱的 field。
 * 刻意不做的三件事：不剥 Proxy（结构上与目标无差别，§9.1 规则 1 对它的拒绝由值校验与 Adapter 负责，
 * 不是这里）、不判 null（已判）、不做 NaN/Infinity 之类的数值甄别（由 parseLiteralValue 的 num 腿负责）。
 * 也不查原型链：Object.keys 只看自有可枚举键，因此「带原型但自有键恰好凑齐形状表」的宿主实例
 * 能通过本函数——§4.4.1 不变量 4 的原型面在加载期没有独立判定点（见交付报告）。
 *
 * @param x 任意未知输入：根上是产物信封的 ast 字段，递归中是某个节点的字段值
 * @returns 类型谓词 true 表示可按字符串键表安全读取；false 时调用方一律转成 invalid 拒绝，不走补默认值分支
 */
function isPlainRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/**
 * 「键集合恰好等于形状表那一行」判定，一次同时落实 §4.4.2 第 ① 项的「缺必填字段」与「出现表外键名」两条判据。
 *
 * 用长度相等加逐名包含双向夹逼，而不是只 every 一遍：只查包含会放行 `{ kind,id,span,operator,left,right,
 * predicate }` 这种带表外键的产物（contract.test.ts 的 bad1 正是该形态），而表外键会让 §4.4.3 的
 * JSON 往返等价失去可比对象——序列化侧不产出它，逐节点比对当场分叉。
 * 刻意不查键的**顺序**：JSON 对象的键序在宿主间不保证，顺序口径属于 serialize.ts 的产出侧，不属加载侧。
 * Object.keys 的语义决定了继承来的字段一律视为不存在，故子类的 getter 会在这里被当成缺字段拒掉。
 *
 * @param x 已按普通记录收窄的对象
 * @param keys 该 kind 在 §4.4.2 形状表里的必填字段全集，各 case 处含公共的 kind/id/span 三项
 *             （结构记录如 StaticKey 只有两项）。须与 nodes.ts 的 NodeRequiredFields 以及
 *             serialize.ts 的产出键集合三方同步：前两者靠 ArtifactShapeLint 在类型层对账，
 *             本文件的字面量数组没有机器对账，漂移只能靠 serializeAst→parseNode 往返用例暴露
 * @returns 键数相同且逐名互在时为 true；任一多余或缺失即 false，空 keys 对任何对象都返回 false
 */
function hasExactKeys(x: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(x);
  return own.length === keys.length && keys.every(k => own.includes(k));
}

/**
 * 校验单个 SourcePosition（§4.2 全文唯一定义点，F-70），是 §4.4.2 第 ① 项「字段类型不符」在位置上的落点。
 *
 * 三条取值域按契约写死：offset 为非负整数（UTF-16 code unit 下标），line 与 column 均 1-based 整数——
 * 计位用 UTF-16 code unit 是为了与 Monaco 等编辑器对齐（§4.2 首段）。
 * 分数、负数、非数字一律拒，不做「向下取整后接受」的宽容归一：那样同一产物在两端会量出不同 Span，
 * §18.5 要求的四端逐字段比对将判不出谁错。
 * 本函数只判单点自洽；是否落在源码边界内需要 source 文本，属第 ⑤ 项，归 engine.ts 的 loadArtifact。
 *
 * @param x 待判对象，通常是 span.start 或 span.end，未经任何前置收窄
 * @returns 恰含 offset/line/column 三键（多余键即 false）且三者类型与下界全部合法时为 true
 */
function validPosition(x: unknown): boolean {
  if (!isPlainRecord(x) || !hasExactKeys(x, ['offset', 'line', 'column'])) return false;
  const { offset, line, column } = x as {
    /**
     * UTF-16 code unit 下标的**原始待判值**，不是 §4.2 SourcePosition 里那个已成立的 offset。
     * 写入方是宿主存储层反序列化出的产物 JSON，消费者是本函数第 102 行那条三重判定
     * （number → Number.isInteger → 下界 0）；判不过即 validPosition 返回 false，
     * 由 walk 转成 invalid(kind, 'span')，即 §4.4.2 第 ① 项"字段类型不符"的落点。
     * 取值域之外的形态在这里全部合法存在过：分数、负数、字符串、NaN、null、缺失键（undefined），
     * 所以本枚刻意标 unknown 而不是 number——标了 number 就等于把尚未证明的结论写进类型，
     * 后面三行判定会被 TS 判成恒真死代码。
     * 用内联形状而不是复用 SourcePosition：那份具名类型描述的是"合法的点"，本处描述的是"任意输入"，
     * 借它会在类型层假定已通过校验（§4.2 的唯一定义点约束也禁止本文件另立同名声明，F-70）。
     */
    offset: unknown;
    /**
     * 行号的原始待判值，合法域是 **1-based** 整数（≥1 且 Number.isInteger），与本文件其它轴同判据。
     * 消费点只有紧随的 1-based 判定式；下界取 1 而不是 0 的理由是编辑器侧对齐（§4.2 计位约定），
     * 0 或负数一律按 ARTIFACT_INVALID 拒而不是 clamp 归一，否则同一份产物在四端会量出不同位置
     * （§18.5 的逐字段比对会失去判据）。
     * 与 offset 的关系刻意不校验：契约没有冻结"能否由 offset 反算 line"（需 source 文本，属第 ⑤ 项），
     * Phase 1 两轴各自独立成立，故本枚同样只标 unknown。
     */
    line: unknown;
    /**
     * 列号的原始待判值，合法域与 line 同构（1-based 整数），判定在第 104 行；越界不报错而是让
     * 整个 validPosition 返回 false，因为调用方 walk 只需"这一枚 span 是否可信"一个布尔，
     * 逐字段归因会撞 §13.2 规则 9 对 ARTIFACT_INVALID 的载体冻结（details 只有 kind 与 field 两标量）。
     * 它与 offset 的交叉一致性同样不校验——契约未冻结，Phase 1 只锁 offset 轴。
     * 本枚是三条判定的最后一项，也是 hasExactKeys 允许出现的最小键集成员：多一个键即整体判 false。
     */
    column: unknown
  };
  return typeof offset === 'number' && Number.isInteger(offset) && offset >= 0
    && typeof line === 'number' && Number.isInteger(line) && line >= 1
    && typeof column === 'number' && Number.isInteger(column) && column >= 1;
}

/**
 * 校验一个 SourceSpan 的**内部**自洽性：两侧都是合法 Position，且 start.offset ≤ end.offset。
 *
 * 这是 §4.4.1 不变量 3 那条可判谓词在「无参照物」时能做的全部——不变量 3 完整形态是
 * `parent.span.start <= child.span.start && child.span.end <= parent.span.end`（半开区间，end 排他），
 * 而父子包含与「span 落在源码边界内」都需要 source 文本或父节点，属 §4.4.2 第 ⑤ 项，
 * 由 engine.ts 沿 preorder 与 childrenOf 在 parseNode 之后复校；本函数签名里没有 source，故明确不做。
 * end 是排他位置，所以 start 等于 end 的零宽区间合法（隐式 eof Token 之类，§4.2）。
 * line/column 与 offset 的交叉一致性（同一行的列号能否反算出 offset）契约未冻结，
 * Phase 1 只锁 offset 轴，不做反算校验。
 *
 * @param x 待判对象；节点级 span 由 walk 在进 case 之前统一调用，ObjectPropertyNode 的 span 在
 *          Object 分支就地调用——结构记录不进 childrenOf，但同样必须持有自洽区间
 * @returns 恰含 start/end 两键、两侧均过 validPosition、且 offset 序不倒挂时为 true
 */
function validSpan(x: unknown): boolean {
  if (!isPlainRecord(x) || !hasExactKeys(x, ['start', 'end'])) return false;
  const s = x as {
    /**
     * 区间起点的原始值，合法性尚未经过任何判定——紧随的 validPosition 才是它的裁判。
     * 因此本枚的取值域覆盖"任意 JSON 值"：字符串、数组、null、带多余键的对象、offset 倒挂的点都收得进来，
     * 标 unknown 就是为了让 validPosition 的调用在类型层保持必要（写成 SourcePosition 会让那行成为死代码）。
     * 语义上它对应 §4.4.1 不变量 3 的 parent/span 轴起点，但本函数拿不到 source 与父节点，
     * 只能做区间内部的 offset 序比较，边界包含归 engine.ts 的 loadArtifact 复校。
     * 半开区间的左端：start 允许等于 end（零宽区间，§4.2 的隐式 eof Token 之类），故本侧无独立约束。
     */
    start: unknown;
    /**
     * 区间终点的原始值，与 start 同由 hasExactKeys(['start','end']) 保证键存在、由 validPosition 保证形状，
     * 两枚都通过后本函数才在第 126 行读它们的 offset 比序。取值域与 start 完全同构，
     * 差别只在语义位置：end 是**排他**端点（§4.2 的 half-open 口径），所以它可以等于 start、
     * 也可以等于源码长度，而"end 落在 source 之外"这条判据本函数无权处理（无 source 入参，属第 ⑤ 项）。
     * 内联而非复用 §4.2 的 SourceSpan：后者是"已成立区间"的全文唯一定义点，本处是"未证明的输入"，
     * 借用具名类型会让拒绝路径在类型层消失（F-70 同时禁止本文件另写同名声明）。
     */
    end: unknown
  };
  if (!validPosition(s.start) || !validPosition(s.end)) return false;
  return (s.start as {
    /**
     * 起点位置的 offset 轴读数，取值为**已证明合法**的非负整数：上一行的 validPosition 已确认
     * 它是 number、整数、≥0 三事，本处才敢用断言把 unknown 换成 number 来读属性。
     * 这条断言的可靠性完全依赖上一行的短路顺序——若有人把守卫挪到后面或删掉，它会静默失真
     * （TS 不会告警，读到的可能是字符串，比较退化成字典序而照样返回布尔）。
     * 只投影 offset 一轴是有意的：line/column 不参与区间序（§4.4.1 不变量 3 的谓词只看 offset），
     * 多写两枚字段只会给这条比较添噪音。
     */
    offset: number
  }).offset <= (s.end as {
    /**
     * 终点位置的 offset 轴读数，与起点同一把尺（UTF-16 code unit 下标，非负整数），
     * 成立依据同样是前置的 validPosition 判定，且因为 end 是排他端点，等号必须放行——
     * 写成严格小于会把合法的零宽区间误拒成 ARTIFACT_INVALID（§4.2 的隐式 eof Token 即此形态）。
     * 本枚是本次比较里唯一新增的读取点：越过它，本函数就不再看这个对象，
     * 父子包含与源码边界两条更强的判据留给 loadArtifact 侧的第 ⑤ 项。
     */
    offset: number
  }).offset;
}

/**
 * 解析结构记录 StaticKey（§4.4 的 `{ kind:'StaticKey'; value:string }`，F-79），非法返回 null。
 *
 * StaticKey 不是 NodeKind 成员：不进 childrenOf 序列、不计节点也不计深度（§4.4.3 计数单位与深度定义），
 * 但它是 ObjectPropertyNode.key 与 MemberNode.property 在 computed 为假时的**唯一**合法载体，
 * 所以必须独立构造而不能复用 walk——走 walk 会因 kind 不在 ALL_NODE_KINDS 而拒，
 * 那恰好是 §4.4.3「拒绝行为」条目要求的反向：把 StaticKey 当节点传入必须拒（contract.test.ts 的 bad3），
 * 当键记录传入必须收。两侧口径由这一个函数分开把守。
 * 返回值是新构造的双字段字面量而非 x 本身，顺带丢弃调用方多塞的键、切断与输入的引用共享（不变量 7 的对外只读）。
 * 键名内容不做危险键判定：§7.2.3 的 assertSafeKey 是 Lexer/Compiler 与 Interpreter 的调用点，
 * 加载期对应的是第 ⑥⑨ 项，由 analyze 在 loadArtifact 里复校，不属本函数的形状职责。
 *
 * @param x 待判对象，来自 ObjectPropertyNode.key 或 MemberNode.property 在 computed 为假时的原始值
 * @returns 合法时返回只含 kind/value 的 StaticKeyRecord（value 保留原样字符串，不做规范化）；
 *          kind 不为 'StaticKey'、value 非字符串、或有多余/缺失键时返回 null，
 *          由调用方转成 invalid(父 kind, 'properties' 或 'property')
 */
function parseStaticKey(x: unknown): StaticKeyRecord | null {
  if (!isPlainRecord(x) || !hasExactKeys(x, ['kind', 'value'])) return null;
  if (x.kind !== 'StaticKey' || typeof x.value !== 'string') return null;
  return { kind: 'StaticKey', value: x.value };
}

/**
 * 解码 §4.4.3 的字面量编码协议：把 `{ t:'undef'|'null'|'str'|'bool'|'num', v? }` 还原成标量。
 *
 * 这一层是「JSON 往返等价」（§4.4.1 不变量 5）的加载侧落点：裸 JSON 会把值为 undefined 的键整枚丢掉，
 * 于是 `t:'undef'` 是 undefined 的唯一合法编码——缺了它就分不清「键不存在」与「值就是 undefined」。
 * §4.4.2 第 ① 项为 Literal 写明了全表唯一例外：`value` 的**键必须存在、值可为 undefined**，
 * 本函数正是用 undef 腿把这条例外与「键丢失」区分开（后者落 isPlainRecord 之外的 hasExactKeys，判 false）。
 * 与 serialize.ts 的 encodeLiteral 对偶，但不复用 decodeLiteral：解码侧不能假定输入合法，
 * 每个 t 都要额外过 hasExactKeys 与 v 的类型判定，那是校验器不是转换器。
 * num 腿的三条收紧：v 必须有限（NaN/Infinity 与 §4.2.3、§9.1 规则 2 对称拒绝）；negZero 缺省时只收 t/v 两键；
 * negZero 出现时必须恰为 true 且 Object.is(v,0)，否则连 `v:5 + negZero:true` 这类矛盾输入也照样拒。
 * 返回内联的 ok/fail 判别式而非 Result：调用方只需要「能不能解出值」，错误定位统一由上层给 { kind, field }。
 *
 * @param x Literal 节点 value 字段的原始值；非普通记录（标量、数组、null）在第一步即判失败
 * @returns `{ ok:true, value }`，value 为 string、number（含 -0）、boolean、null、undefined 之一；
 *          t 在表外、键集合与该 t 应有的形态不符、或 v 类型/取值不合法时返回 `{ ok:false }`，不携带原因
 */
function parseLiteralValue(x: unknown): {
  /**
   * 判别位，恒为字面量类型 true：解出标量了，调用方（walk 的 Literal 分支）据此读 value。
   * 写成 true 而不是 boolean 是为了让另一臂的 ok:false 在类型层互斥，读 value 前不需要再判存在。
   * 它只回答"解没解出来"，不回答"为什么没解出来"——失败原因刻意缺席，见另一臂。
   * 与 §13.2 的 Result 载体的区别就在这里：Result 的失败臂必须带 ExpressionError，
   * 而本层的失败在节点形状语境里只等价于"第 ① 项不过"，归因信息（kind/field）由上层唯一决定。
   */
  ok: true;
  /**
   * 解码出的标量值，取值域是 §9.1 ExpressionValue 的标量子集：string、number（含 -0）、boolean、
   * null、undefined 五者之一，由 t 腿决定（undef/null/str/bool/num）。写入方是本函数按 §4.4.3
   * 编码协议还原，消费者是 walk 里塞进 LiteralNode.value 的那次赋值。
   * 关键区分：**undefined 是一个合法结果而不是"没有值"**——JSON 往返会丢掉值为 undefined 的键，
   * §4.4.2 第 ① 项因此给 Literal 开了"键必须存在、值可为 undefined"的唯一例外，本枚用 t:'undef'
   * 把它与键缺失分开；这也决定了它不能写成可选字段（可选就等于两义）。
   * num 腿还内含 -0：Object.is 判零加 negZero 恰为 true 才产出，NaN 与 Infinity 在解码期即拒
   * （与 §4.2.3、§9.1 规则 2 的有限数要求对称）。
   */
  value: string | number | boolean | null | undefined
} | {
  /**
   * 失败臂的判别位：解不出来。它不携带原因、消息或错误码对象，因为本函数是解码器而不是裁判——
   * 拒绝载体统一由 invalid(父 kind, 字段名) 构造（ARTIFACT_INVALID，phase='artifact'，span 归 none），
   * 在这里再挂一份原因只会造出两套互相矛盾的定位口径。
   * 触发形态共五类：输入非普通记录、键集合与该 t 应有的形态不符（多余或缺失）、t 在五值表外、
   * v 的类型不符、num 腿的 v 非有限或 negZero 自相矛盾（如 v:5 配 negZero:true）。
   * 之所以允许这样"无信息失败"：调用方只需要一个布尔分支，且失败后立刻整棵产物拒绝、不做诊断聚合。
   */
  ok: false
} {
  if (!isPlainRecord(x)) return { ok: false };
  const t = x.t;
  if (t === 'undef') return hasExactKeys(x, ['t']) ? { ok: true, value: undefined } : { ok: false };
  if (t === 'null') return hasExactKeys(x, ['t']) ? { ok: true, value: null } : { ok: false };
  if (t === 'str') return hasExactKeys(x, ['t', 'v']) && typeof x.v === 'string' ? { ok: true, value: x.v } : { ok: false };
  if (t === 'bool') return hasExactKeys(x, ['t', 'v']) && typeof x.v === 'boolean' ? { ok: true, value: x.v } : { ok: false };
  if (t === 'num') {
    if (typeof x.v !== 'number' || !Number.isFinite(x.v)) return { ok: false };
    if (x.negZero === undefined) return hasExactKeys(x, ['t', 'v']) ? { ok: true, value: x.v } : { ok: false };
    if (x.negZero === true && Object.is(x.v, 0)) return hasExactKeys(x, ['t', 'v', 'negZero']) ? { ok: true, value: -0 } : { ok: false };
    return { ok: false };
  }
  return { ok: false };
}

/**
 * 产物节点的唯一加载期构造入口（§4.4，F-77）：把反序列化后的任意值重建为 ExpressionNode 树，
 * 处在 §4.4.2 九项重校验的最前端——engine.ts 的 loadArtifact 在信封与 sourceHash 之后第一个动作就是它，
 * 其后才是第 ④⑤⑥⑦⑨ 项。
 *
 * 覆盖哪些复校项：本函数承担第 ① 项「节点形状校验」的全部节点侧判据、第 ③ 项 kind 白名单，
 * 以及第 ② 项里 Schema 在节点层的落点（engine.ts 把这三项合称 ①②③）。逐节点沿形状表查键集合，
 * 缺必填字段、字段类型不符、出现表外键名一律拒绝，绝不返回半构造节点（§4.4.1 不变量 2），
 * 也不做「缺字段补默认值」的宽容处理。
 * 明确不做什么：第 ④ 项深度与节点数（§4.4.2 写明它依赖第 ① 项先通过）、第 ⑤ 项源码边界与父子区间包含
 * （需要 source 文本，本签名没有）、第 ⑦ 项三条版本轴与三个指纹、第 ⑧ 项 sourceHash 重算（§4.4.2 末段：
 * 本文件不读 source）、第 ⑥⑨ 项标识符与策略复校（走 analyze）——都在 loadArtifact 侧。
 *
 * 产出码：唯一的 ARTIFACT_INVALID（phase='artifact'，附录 E 该行），经 err() 包进 Result 返回、全程不抛异常；
 * 每条 reject 的 details={ kind, field } 指向**父节点的 kind 加其失败子字段名**，深层原因被逐层改写覆盖，
 * 且该码不带 span（§13.2 规则 9 取 none）。入参刻意写成 unknown 而非 ExpressionNode（§4.4.2 末段）：
 * 后者让调用方一次 as 强转即可绕过全部判据，而返回类型只是声明、校验只发生在函数体内的运行时。
 *
 * @param raw 产物信封的 ast 字段原值，来源可能是网络、数据库或浏览器存储，一律不信任（§4.4.1 不变量 6）；
 *            传 null、标量或数组时以 invalid('unknown','kind') 拒下
 * @returns Result<ExpressionNode>：ok 分支是逐字段新建的树（未过表的输入不可能产出），
 *          其中 span 及其两个 Position 按引用透传自输入、其余数组均为新建副本；
 *          err 分支是 ARTIFACT_INVALID，错误包在 Result 里而非抛出（§13.2 规则 1）
 */
export function parseNode(raw: unknown): Result<ExpressionNode> {
  const seen = new Set<object>();

  /**
   * parseNode 的递归内核：先查所有 kind 共有的四条腿，再按 kind 分派到 §4.4.2 形状表对应的那一行。
   *
   * reject 的顺序即判据归属的顺序，且后者会覆盖前者的定位粒度：值不是普通记录报 invalid('unknown','kind')
   * （第 ① 项的「值即非节点」形态）；沿当前路径重入报 field='cycle'（§4.4.1 不变量 4/5 的违反，
   * §4.4.3 末段把「输入含环」明确归到 ARTIFACT_INVALID，同时避免深嵌套下的死循环）；
   * kind 不在 ALL_NODE_KINDS 报 field='kind'（第 ③ 项，含把 StaticKey 当节点传入的拒绝行为条目）；
   * id 非非空字符串报 field='id'、validSpan 不过报 field='span'（第 ① 项公共腿）。
   * 四条都在进 case 之前执行，所以 14 种 kind 无一例外都要过一遍，白名单外的 kind 不会漏到分派里。
   *
   * seen 用 add 配 finally 里的 delete 组成「当前路径集」而非「已访问集」：只拒真引用环，
   * 合法的不可变共享子树不被误杀（§4.4.1 不变量 7 允许内部复用结构）；经 JSON.parse 进来的输入本就不含环。
   * 代价是没有 memo——同一子树被引用多次会按树而非按 DAG 重复校验，而 maxAstNodes 属第 ④ 项、
   * 依赖本项先通过，故本函数运行期间不存在规模闸门（见交付报告）。
   *
   * @param x 当前待构造的原始值：根调用传 raw，之后传各节点的子字段值
   * @returns Result<ExpressionNode>：成功是按 base 加形状表字段新建的节点；失败是 ARTIFACT_INVALID，
   *          且其 details 已由 child/childArray/各 case 改写为父层的 { kind, field }
   */
  function walk(x: unknown): Result<ExpressionNode> {
    if (!isPlainRecord(x)) return err(invalid('unknown', 'kind'));
    if (seen.has(x)) return err(invalid(String(x.kind ?? 'unknown'), 'cycle'));
    seen.add(x);
    try {
      const kind = x.kind;
      if (typeof kind !== 'string' || !NODE_KINDS.has(kind)) return err(invalid(String(kind), 'kind'));
      if (typeof x.id !== 'string' || x.id.length === 0) return err(invalid(kind, 'id'));
      if (!validSpan(x.span)) return err(invalid(kind, 'span'));
      const k = kind as NodeKind;
      const base = { kind: k, id: x.id, span: x.span as ExpressionNode['span'] };

      /**
       * 单子节点字段的构造助手（§4.4.3 载体列的 node 腿）：递归 walk x[field]，失败时改写成父层定位。
       *
       * 用在 Member.object、Call.callee、Unary.argument、Binary.left 与 right、Conditional 三支、
       * ArrowFunction.body、Pipe.input、Await.argument——这些位置只接受 ExpressionNode，
       * StaticKey 在此属 §4.4.3「拒绝行为」条目、走 walk 的 kind 分支拒掉。
       * 「改写而非透传」是有意的：子层报出的 kind 是子节点自己的，而那个对象可能压根没通过形状校验，
       * 拿它当定位信息等于用被拒绝的数据构造诊断（附录 E 对该码 span=none 的同一条理由）。
       *
       * @param field 父节点上的字段名，同时充当失败时的 details.field；须与该 kind 在形状表里的必填字段一致
       * @returns 子节点的构造结果；x[field] 缺失、为 null、为标量或数组时经 walk 的首条判据得到同一失败
       */
      const child = (field: string): Result<ExpressionNode> => {
        const r = walk(x[field]);
        return r.ok ? r : err(invalid(kind, field));
      };
      /**
       * 节点数组字段的构造助手（载体列的 nodeList 腿）：Array.elements 与 Call.arguments 的逐项先序构造。
       *
       * 先判 Array.isArray 再逐项 walk：空数组合法（`[]` 字面量、零实参调用、以及 F-76 要求的
       * 「零实参管道阶段也物化为 Call」都靠它），但字段缺失、或把单个节点直接写成非数组，一律拒——
       * 这仍是 §4.4.2 第 ① 项禁止的「补默认值」形态。任一项失败即整体失败，不部分收集。
       * 保序是硬要求：数组下标进 childrenOf 序列、进 NodePath、也进附录 A.8 的求值序，
       * 任何一端重排都会让 §18.5 的逐节点比对失配（§4.4.3 要求「逐索引升序」）。
       *
       * @param field 父节点上的数组字段名，取值只有 'elements' 与 'arguments'；失败时作为 details.field 上抛
       * @returns Result<ExpressionNode[]>：成功是新建数组（元素为 walk 产出的新节点，不共享输入引用）；
       *          失败已改写为父层的 { kind, field }，调用方直接 err(r.error) 透传即可
       */
      const childArray = (field: string): Result<ExpressionNode[]> => {
        const arr = x[field];
        if (!Array.isArray(arr)) return err(invalid(kind, field));
        const out: ExpressionNode[] = [];
        for (const el of arr) {
          const r = walk(el);
          if (!r.ok) return err(invalid(kind, field));
          out.push(r.value);
        }
        return ok(out);
      };

      switch (k) {
        case 'Literal': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'value'])) return err(invalid(k, 'value'));
          const v = parseLiteralValue(x.value);
          if (!v.ok) return err(invalid(k, 'value'));
          return ok({ ...base, kind: 'Literal', value: v.value });
        }
        case 'Identifier': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'name'])) return err(invalid(k, 'name'));
          if (typeof x.name !== 'string') return err(invalid(k, 'name'));
          return ok({ ...base, kind: 'Identifier', name: x.name });
        }
        case 'Array': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'elements'])) return err(invalid(k, 'elements'));
          const r = childArray('elements');
          if (!r.ok) return err(r.error);
          return ok({ ...base, kind: 'Array', elements: r.value });
        }
        case 'Object': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'properties'])) return err(invalid(k, 'properties'));
          if (!Array.isArray(x.properties)) return err(invalid(k, 'properties'));
          const props: ObjectPropertyNode[] = [];
          for (const p of x.properties) {
            if (!isPlainRecord(p) || !hasExactKeys(p, ['key', 'value', 'computed', 'span'])) return err(invalid(k, 'properties'));
            if (typeof p.computed !== 'boolean' || !validSpan(p.span)) return err(invalid(k, 'properties'));
            let key: ObjectPropertyNode['key'];
            if (p.computed) {
              const r = walk(p.key);
              if (!r.ok) return err(invalid(k, 'properties'));
              key = r.value;
            } else {
              const sk = parseStaticKey(p.key);
              if (!sk) return err(invalid(k, 'properties'));
              key = sk;
            }
            const vr = walk(p.value);
            if (!vr.ok) return err(invalid(k, 'properties'));
            props.push({ key, value: vr.value, computed: p.computed, span: p.span as ObjectPropertyNode['span'] });
          }
          return ok({ ...base, kind: 'Object', properties: props });
        }
        case 'Member': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'object', 'property', 'computed', 'optional'])) return err(invalid(k, 'object'));
          if (typeof x.computed !== 'boolean' || typeof x.optional !== 'boolean') return err(invalid(k, 'computed'));
          const obj = child('object');
          if (!obj.ok) return obj;
          let property: ExpressionNode | StaticKeyRecord;
          if (x.computed) {
            const r = walk(x.property);
            if (!r.ok) return err(invalid(k, 'property'));
            property = r.value;
          } else {
            const sk = parseStaticKey(x.property);
            if (!sk) return err(invalid(k, 'property'));
            property = sk;
          }
          return ok({ ...base, kind: 'Member', object: obj.value, property, computed: x.computed, optional: x.optional });
        }
        case 'Call': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'callee', 'arguments'])) return err(invalid(k, 'callee'));
          const callee = child('callee');
          if (!callee.ok) return callee;
          const args = childArray('arguments');
          if (!args.ok) return err(args.error);
          return ok({ ...base, kind: 'Call', callee: callee.value, arguments: args.value });
        }
        case 'Unary': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'operator', 'argument'])) return err(invalid(k, 'operator'));
          if (typeof x.operator !== 'string' || !UNARY_OPS.has(x.operator)) return err(invalid(k, 'operator'));
          const arg = child('argument');
          if (!arg.ok) return arg;
          return ok({ ...base, kind: 'Unary', operator: x.operator as '!' | '+' | '-', argument: arg.value });
        }
        case 'Binary': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'operator', 'left', 'right'])) return err(invalid(k, 'operator'));
          if (typeof x.operator !== 'string' || !BINARY_OPS.has(x.operator)) return err(invalid(k, 'operator'));
          const l = child('left');
          if (!l.ok) return l;
          const r = child('right');
          if (!r.ok) return r;
          return ok({ ...base, kind: 'Binary', operator: x.operator as BinaryNode['operator'], left: l.value, right: r.value });
        }
        case 'Conditional': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'test', 'consequent', 'alternate'])) return err(invalid(k, 'test'));
          const t = child('test');
          if (!t.ok) return t;
          const c = child('consequent');
          if (!c.ok) return c;
          const a = child('alternate');
          if (!a.ok) return a;
          return ok({ ...base, kind: 'Conditional', test: t.value, consequent: c.value, alternate: a.value });
        }
        case 'ArrowFunction': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'params', 'body'])) return err(invalid(k, 'params'));
          if (!Array.isArray(x.params) || x.params.some(p => typeof p !== 'string')) return err(invalid(k, 'params'));
          const body = child('body');
          if (!body.ok) return body;
          return ok({ ...base, kind: 'ArrowFunction', params: [...(x.params as string[])], body: body.value });
        }
        case 'Let': {
          // 形状表 Let 行：name 是必填标量（非空字符串），value 与 body 是两个必填子节点
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'name', 'value', 'body'])) return err(invalid(k, 'name'));
          if (typeof x.name !== 'string' || x.name.length === 0) return err(invalid(k, 'name'));
          const val = child('value');
          if (!val.ok) return val;
          const body = child('body');
          if (!body.ok) return body;
          return ok({ ...base, kind: 'Let', name: x.name, value: val.value, body: body.value });
        }
        case 'Var': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'name', 'value', 'body'])) return err(invalid(k, 'name'));
          if (typeof x.name !== 'string' || x.name.length === 0) return err(invalid(k, 'name'));
          const val = child('value');
          if (!val.ok) return val;
          const body = child('body');
          if (!body.ok) return body;
          return ok({ ...base, kind: 'Var', name: x.name, value: val.value, body: body.value });
        }
        case 'Assign': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'name', 'value'])) return err(invalid(k, 'name'));
          if (typeof x.name !== 'string' || x.name.length === 0) return err(invalid(k, 'name'));
          const val = child('value');
          if (!val.ok) return val;
          return ok({ ...base, kind: 'Assign', name: x.name, value: val.value });
        }
        case 'Seq': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'first', 'second'])) return err(invalid(k, 'first'));
          const first = child('first');
          if (!first.ok) return first;
          const second = child('second');
          if (!second.ok) return second;
          return ok({ ...base, kind: 'Seq', first: first.value, second: second.value });
        }
        case 'While': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'test', 'body'])) return err(invalid(k, 'test'));
          const test = child('test');
          if (!test.ok) return test;
          const body = child('body');
          if (!body.ok) return body;
          return ok({ ...base, kind: 'While', test: test.value, body: body.value });
        }
        case 'Try': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'catchName', 'body', 'handler'])) return err(invalid(k, 'catchName'));
          if (typeof x.catchName !== 'string' || x.catchName.length === 0) return err(invalid(k, 'catchName'));
          const body = child('body');
          if (!body.ok) return body;
          const handler = child('handler');
          if (!handler.ok) return handler;
          return ok({ ...base, kind: 'Try', catchName: x.catchName, body: body.value, handler: handler.value });
        }
        case 'Throw': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'value'])) return err(invalid(k, 'value'));
          const val = child('value');
          if (!val.ok) return val;
          return ok({ ...base, kind: 'Throw', value: val.value });
        }
        case 'Template': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'parts'])) return err(invalid(k, 'parts'));
          if (!Array.isArray(x.parts)) return err(invalid(k, 'parts'));
          const parts: TemplateNode['parts'] = [];
          for (const p of x.parts) {
            if (!isPlainRecord(p)) return err(invalid(k, 'parts'));
            if (p.kind === 'Text') {
              if (!hasExactKeys(p, ['kind', 'value']) || typeof p.value !== 'string') return err(invalid(k, 'parts'));
              parts.push({ kind: 'Text', value: p.value });
            } else if (p.kind === 'Expression') {
              if (!hasExactKeys(p, ['kind', 'value'])) return err(invalid(k, 'parts'));
              const r = walk(p.value);
              if (!r.ok) return err(invalid(k, 'parts'));
              parts.push({ kind: 'Expression', value: r.value });
            } else {
              return err(invalid(k, 'parts'));
            }
          }
          return ok({ ...base, kind: 'Template', parts });
        }
        case 'Pipe': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'input', 'stages'])) return err(invalid(k, 'input'));
          const input = child('input');
          if (!input.ok) return input;
          if (!Array.isArray(x.stages)) return err(invalid(k, 'stages'));
          const stages: PipeStage[] = [];
          for (const s of x.stages) {
            const r = walk(s);
            // PipeStage（F-76）：恒为 Call 且 callee 恒为 Identifier；裸 Identifier 阶段在此拒绝
            if (!r.ok || r.value.kind !== 'Call' || r.value.callee.kind !== 'Identifier') {
              return err(invalid(k, 'stages'));
            }
            stages.push(r.value as PipeStage);
          }
          return ok({ ...base, kind: 'Pipe', input: input.value, stages });
        }
        case 'Await': {
          if (!hasExactKeys(x, ['kind', 'id', 'span', 'argument'])) return err(invalid(k, 'argument'));
          const arg = child('argument');
          if (!arg.ok) return arg;
          return ok({ ...base, kind: 'Await', argument: arg.value });
        }
      }
    } finally {
      seen.delete(x);
    }
  }

  return walk(raw);
}

export type { EncodedLiteral };