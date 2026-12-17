/**
 * Lexer（§4.2）。
 * 拒绝顺序（§4.2.1）：最长匹配 Token → 关键字 → 字面量格式校验 → 规模预算 → 未知字符。
 * 位置为 UTF-16 code unit，end 排他；换行等价于空格（§4.2.5，无 ASI）。
 * 标识符字符集：AC-02 收敛前默认 ASCII 子集（ID_Start/ID_Continue 的 ASCII 部分 + $ _），
 * 非 ASCII 标识符报 LEX_UNEXPECTED_CHARACTER——完整 Unicode 15.1 位表待 AC-02 开关（见 ADR-0001）。
 * 词法层预算（§4.2.6）在词法/解析层生效，不得等到解释器。
 */
import type { SourcePosition, SourceSpan } from '../types';
import type { Diagnostic } from '../errors/diagnostic';
import { makeDiagnostic } from '../errors/diagnostic';

export type TokenKind =
  | 'ident' | 'keyword' | 'number' | 'string' | 'template' | 'punct' | 'eof';

/**
 * 词法层交给解析层的 Token 载体（§4.2 冻结的四字段形状，附录 G.3 的四端逐字段比对以此为单位）。
 * 一枚 Token 只陈述"源码里连续的一段"这一事实：种类、原文、可选烹煮值、区间。
 * 运算符与分隔符刻意不细分 kind（§4.2 的 TokenKind 注释），七值集合之外没有第八种，
 * 所以 punct 的全部语义都在 raw 上，由 Parser 按 §4.4 产生式表匹配。
 * 它是 Lexer 与 Parser 之间唯一的契约：Parser 不重扫源码即可构造节点；模板是唯一例外，
 * 词法层只给出整枚原文与边界合法性，插值槽由 Parser 展开后带区间重入词法（§4.2.4）。
 */
export interface Token {
  /**
   * Token 种类，取值是文件顶部 TokenKind 的七值封闭集合，一一对应 lex 主循环的七个产出口：
   * ident 与 keyword 出自标识符分支，按 RESERVED_WORDS 是否命中分岔（§4.2.1 第 2 步"关键字判定"）；
   * number 出自数值分支（§4.2.3，不含负号，一元减法是 Unary 节点，Lexer 不产负数字面量）；
   * string 出自单双引号分支、template 出自反引号分支（§4.2.4，整枚成一 Token，槽不展开）；
   * punct 出自 PUNCTS 的最长匹配分支（§4.2.1 第 1 步，运算符与分隔符共用该值）；
   * eof 在主循环结束后于区间末尾合成，不对应任何源码字符。
   * 种类同时决定 value 有无意义，Parser 的判别也以它为先、raw 只作二次区分。
   */
  kind: TokenKind;
  /**
   * 本 Token 在源码里的原文切片，起讫与 span 严格对应：span.end.offset 减 span.start.offset 恒等于其长度。
   * 由各产出分支推进游标后回切得到：ident 与 keyword 是标识符字符序列本身，number 是字面量文本
   * （含小数点与指数段），string 连两侧引号一起保留，template 连两侧反引号一起保留（槽内原文原样在内），
   * punct 就是匹配到的运算符文本，eof 恒为空串（不占码元，区间零宽）。
   * 消费面有两处：诊断消息引原文而不引上下文值（§13.2 规则 1 的脱敏口径），Parser 的 punct 与保留字
   * 判定全靠它比对。它不参与 NFKC 规范化——规范化结果另存 value，保真与归一两件事刻意分列，
   * 于是非法转义一类问题还能从原文回溯。
   */
  raw: string;
  /**
   * 烹煮值。键的存在性本身是信息：push 采用"实参非 undefined 才写键"，于是"值确为 undefined"
   * 与"本种类没有烹煮值"不可区分（类型联合里本就没有 undefined，与 §4.4.2 第 ① 项的节点特例不同源）。
   * 按 kind 分列语义：number 存 Number(raw)，已被判过有限（§4.2.3 的越界在前一步就报错了）；
   * string 存去转义后的文本；ident 存 NFKC 规范化名（当前 ASCII 子集下与 raw 相同，§4.2.2）；
   * keyword 只在 true、false、null 三字上写值，undefined 关键字与其余保留字都不写；
   * punct 与 template 恒不写——前者无语义值，后者的烹煮整体推迟到 Parser 展开槽位时统一做（§4.2.4），
   * 免得同一份原文被两条路径煮出不同结果。
   * 下游因此统一按"值缺省即回落 raw"取用（identifierFrom 与成员静态键段都是这一写法）；
   * 一处事实要记下：Parser 的 keyword 分支按 raw 重新推导字面量而不读本字段，故 keyword 的 value
   * 在当前实现里没有消费方，只是为四端载体同形而保留。
   */
  value?: string | number | boolean | null;
  /**
   * Token 覆盖的源码区间：起于首码元，止于其后的第一个码元（§4.2 冻结 end 为**排他**位置，
   * 于是相邻 Token 可首尾相接而不重复计数）。
   * 三个坐标一律按 UTF-16 code unit 计：offset 为 0-based 且可直接切 raw，line 与 column 为 1-based，
   * 与 Monaco 的定位口径一致；代理对算两个码元，所以列号不是字形簇计数（§4.2 首句）。
   * 写入点是主循环进入分支前捕获的起点与 push 时刻的游标三件套，两者不同步就会造出倒退或空白区间，
   * 直接违反 §4.4.1 不变量 3 的父子包含判定。
   * 模板槽重入词法时区间仍按完整源码计算：range 只限定扫描范围、不重设坐标原点，
   * 因此槽内 Token 与外层 Token 同尺，Parser 换算无需二次偏移。
   * eof 的区间零宽（start 与 end 同值），语义是"表达式的收尾位置"，供 §4.4.1 的位置校验与
   * PARSE_UNEXPECTED_TOKEN 的波浪线取用。
   */
  span: SourceSpan;
}

/** §4.2.2 保留字全集（冻结）。 */
export const RESERVED_WORDS: ReadonlySet<string> = new Set([
  'true', 'false', 'null', 'undefined', 'await', 'in', 'this', 'new', 'function',
  'class', 'return', 'throw', 'import', 'export', 'typeof',
  // 1.2.0 新增：const 声明表达式（const name = value; body）。let 暂不纳入——
  // 它是可重赋值的起点，而可变绑定会让 purityReasons / estimatedCost 的静态结论失效。
  'const',
]);

/** 字面量关键字（可出现在表达式位置）；其余保留字一律 LEX_RESERVED_WORD。 */
export const LITERAL_KEYWORDS: ReadonlySet<string> = new Set(['true', 'false', 'null', 'undefined']);

/**
 * 词法阶段的四份额度载体（§4.2.6 词法层预算在代码里的入口，"不得等到解释器"这条硬要求的落点）。
 * 它是 §5.2 ExecutionLimits 的字段子集视图：调用方把按 Profile 取到的生效上限对象整个传进来，
 * 本接口只声明 lex 真正读取的四项，不复制数值、不补默认值，也不允许在此放宽（D.1 表头：
 * 平台配置只能整体收紧，不能放宽；超限的装配值构造期即 EngineConfigError limits-relaxed）。
 * 刻意不含 maxSourceLength：源码长度由调用方在 lex 之前判定并产出 SEM_SOURCE_TOO_LARGE（§4.2.6），
 * 长度已越界的输入进不到本层，词法层也不该有第二把长度尺。
 * 单位口径见 D.1 末段"单位"条：长度类按 UTF-16 code unit 或元素个数计，本接口四项皆属此列，无毫秒项。
 */
export interface LexLimits {
  /**
   * Token 总数上限，单位是个数，出处是 D.1 主表 maxTokenCount 行：
   * pure-sync、condition、validator 为 1024；template、transform、async-read 为 2048。
   * 判定发生在主循环收尾、且 eof 已压入之后，故这把尺含末尾的 eof（宁可早一格拒，不放行越界输入）。
   * 超限报 LEX_TOKEN_LIMIT（附录 E 该码阶段 lex、区间归属 token），并把 tokens 整体清空为 [] 返回——
   * 与其他词法失败"保留已产出前缀供编辑器提示"不同，因为那种输入整段作废、前缀没有展示价值。
   * 如实记录：闸门量的是"单次 lex 调用"，而模板槽会让 Parser 对区间重入本函数、每槽重新拿满额度；
   * 跨槽累计由 Parser 侧的累计计数器补拦，沿用同一码与同一定位粒度，不新增错误码。
   */
  maxTokenCount: number;
  /**
   * 单字符串字面量的长度上限，单位是 UTF-16 code unit，出处 D.1 主表 maxStringLength 行：
   * condition 与 validator 为 10000，pure-sync 为 100000，template、transform、async-read 为 200000。
   * §4.2.6 把"单 Token 长度"归到本字段而不另设字段，§4.2.4 则把它当作字符串的跨度来用；
   * 越界报 LEX_TOKEN_LIMIT，与 Token 总数超限同码（附录 E 该行把两种触发合在一行）。
   * 两点现状与规范措辞有差，按实际行为登记：判定对象是烹煮后的值长度而非含引号与反斜杠的源码跨度，
   * 于是转义密集的字符串实际可用跨度比声明值更宽；模板字面量自身完全不受本字段约束——
   * scanTemplate 只判槽数与嵌套深度，一条超长模板可整枚通过词法层，长度维度目前只有执行期补判。
   */
  maxStringLength: number;
  /**
   * 模板插值槽数上限，单位是个数，出处 D.1 主表 maxTemplateSlots 行：
   * pure-sync 16、condition 8、template 64、transform 32、validator 8、async-read 32。
   * 判定在 scanTemplate 每次槽开启处（计数自增后立即比较），越界报 LEX_TOKEN_LIMIT、区间取模板起点，
   * 属 §4.2.6 里"模板槽"那一档预算，与源码长度同属解析期 DoS 面，不能推到解释器。
   * 计数是每枚模板各自清零的局部值：同一段源码里并列的两枚模板各拿一份额度，槽内嵌套的模板亦重新起算，
   * 因此本字段实际是"单枚模板的槽数上限"而非"整段源码的槽数上限"——规范只写了槽数上限、未就此措辞冻结。
   */
  maxTemplateSlots: number;
  /**
   * 嵌套深度上限，单位是层数，出处 D.1 主表 maxDepth 行：
   * pure-sync、condition、validator 为 48；template、transform、async-read 为 64。
   * 在词法层只用于模板美元花括号的嵌套：scanSlot 每进一层就拿本字段比较，越界报 PARSE_DEPTH_LIMIT。
   * 该码的阶段在附录 E 冻结为 parse、区间归属为 whole，于是词法层发出的这条诊断阶段仍是 parse
   * （fail 里按码名改写，不改码名，以免绕过阶段对账），而区间给的是"模板起点到检出点"而非整段源码，
   * 与第 5 列不同，已按实际行为登记待复核。
   * 它与 Parser 的递归闸门共用同一个数值、各自独立计数（本层量槽的嵌套，parse 的 enter 量构造下探），
   * 两条链合起来才覆盖全部嵌套形态，任何一条单独放宽都堵不住深嵌套。
   */
  maxDepth: number;
}

/**
 * 词法阶段的返回值载体（§4.2 流水线第 1 阶段的产物形状，lex 的唯一出口类型）。
 * 顶层契约是"永不抛异常"：一切失败以 Diagnostic 形式写进 diagnostics，由调用方折成
 * CompileResult 的拒绝分支——§13.2 规则 5 把编译期 Diagnostic 与运行期 ExpressionError 分成两条互斥通道。
 * 两个字段都声明为可变数组（未加 readonly），因为 lex 内部就地 push；约定上调用方只读不回写，
 * engine 也不会向 tokens 追加内容。
 */
export interface LexOutput {
  /**
   * 按源码序排列的 Token 流：Span 单调不回退，末尾恒附一枚零宽 eof，成功与失败路径都保持这一收尾形状。
   * 失败路径上的取值分两种，是刻意的差别而非疏漏——字面量、转义、未闭合、未知字符一类诊断
   * 保留出错之前已产出的前缀，供 §12 编辑器在已识别部分上做提示；唯有 Token 总数超限那一条把数组
   * 整体清空，提示调用方丢弃半成品。
   * 模板字面量在本流里是单枚 template Token，槽内内容不出现于此：Parser 拿 raw 与 span 定出槽区间后
   * 重入词法，另起一条子流（§4.2.4），所以"Token 数"与"源码可切段数"在含模板的表达式上并不相等。
   */
  tokens: Token[];
  /**
   * 本次词法的诊断集，至多一条：lex 里每个 fail 调用点都紧跟一次 return，即首错即停（§4.2.1
   * 的拒绝顺序因此可判定，同一份源码在四端得到同一条错误，§18.5 一致性才成立）。
   * 严重级别全为 error——词法没有"可忽略的坏输入"；阶段除 PARSE_DEPTH_LIMIT 外均为 lex，
   * 那条是 §4.2.6 把模板嵌套预算前移到词法层执行的结果，阶段仍按附录 E 保持 parse。
   * 声明成数组而非单个对象，是为了与 parse、analyze 两段的输出形状同构，便于调用方整批并入
   * CompileResult.diagnostics，也为将来"多错并列"留出载体而不改签名。
   */
  diagnostics: Diagnostic[];
}

const PUNCTS = [
  '===', '!==', '|>', '?.', '=>', '==', '!=', '<=', '>=', '&&', '||', '??',
  '.', '[', ']', '(', ')', '{', '}', ',', ':', '?', '!', '+', '-', '*', '/', '%', '<', '>',
  // 1.2.0 新增：'=' 供 const 声明使用（排在 '=>'/'==' 等两字符标点之后，最长匹配不受影响）；
  // ';' 是声明表达式 const name = value ; body 的分隔符，此前源码里出现 ';' 一律 LEX_UNEXPECTED_CHARACTER。
  '=', ';',
];

/**
 * §4.2.2 标识符首字符判定：当前只实现 ASCII 子集——大小写拉丁字母加 `$` 与 `_`。
 * 完整 Unicode 15.1 ID_Start 位表随 AC-02 开关延期（ADR-0001 延期项，规范原文要求构建期固化位表），
 * 因此非 ASCII 字母在本函数恒为 false，主循环不会进入标识符分支，最终落到末尾的
 * LEX_UNEXPECTED_CHARACTER 被显式拒绝——是拒绝而非静默截断，保证四端诊断一致（§18.5）。
 * 位置口径为 UTF-16 code unit，故中文、emoji 的代理对码元同样走此 false 路径。
 *
 * @param c 单个 UTF-16 码元；调用点传入越界或空串时四个比较全为 false，语义等同"不可作首字符"
 * @returns 该码元能否作为标识符或关键字的起始字符，即 §4.2.1 第 1 步最长匹配是否进入标识符形态
 */
function isIdentStart(c: string): boolean {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '$' || c === '_';
}
/**
 * §4.2.2 标识符后续字符判定：首字符集并入 ASCII 数字。
 * ID_Continue 的非 ASCII 部分与 ZWNJ/ZWJ 同随 AC-02 延期，所以本函数在 ASCII 域与 isIdentStart
 * 只差 0-9 这一档——数字不能起头却可续接，正是 `123abc` 这种写法要被判非法后缀的前提（§4.2.3 明令禁止）。
 * 主循环里它还兼任数值字面量的"越界探测器"：数字段扫完后若仍命中本函数，即进制前缀、
 * BigInt 后缀 `n` 或数字分隔符 `_` 一类非法形态，直接报 LEX_INVALID_NUMBER。
 *
 * @param c 单个 UTF-16 码元；越界或空串返回 false
 * @returns 该码元能否出现在标识符第 2 个字符之后的位置
 */
function isIdentPart(c: string): boolean {
  return isIdentStart(c) || (c >= '0' && c <= '9');
}
/**
 * ASCII 十进制数字判定，服务 §4.2.3 数值字面量的整数段、小数段与指数段扫描。
 * 只认 U+0030 到 U+0039：全角数字、印度-阿拉伯数字等非 ASCII 码元一律 false，
 * 于是它们进不了数值分支，最终在未知字符处被显式拒绝，而不是以"看起来像数字"的码元参与 Number 的转换——
 * 这是"实现不得以宿主 JS 行为作语义依据"（§4.3 末段）在词法层的落点。
 *
 * @param c 单个 UTF-16 码元；越界或空串返回 false（调用点用空串表示"已探到区间末尾"）
 * @returns 是否为 ASCII 0-9，决定数值分支的推进、前导零判定与指数合法性
 */
function isDigit(c: string): boolean {
  return c >= '0' && c <= '9';
}
/**
 * 十六进制位判定，唯一用途是 §4.2.4 的 `uXXXX` 转义（字符串分支经 readEscape、模板分支在 scanTemplate 内各调一次）。
 * 大小写 a-f 与 A-F 均可；规范冻结的转义集里没有 `xXX`、没有 `u{...}`、没有八进制，
 * 附录 A 未列出的组合属留白，因此本函数刻意不"贪婪读数"——逐位判定由调用方计数，
 * 不足四位即 LEX_INVALID_ESCAPE，绝不退化成截断后继续。
 *
 * @param c 单个 UTF-16 码元；越界或空串返回 false，从而中断四位循环并触发非法转义诊断
 * @returns 该码元能否充当 `uXXXX` 中的一位十六进制数字
 */
function isHex(c: string): boolean {
  return isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

/**
 * 词法分析入口（§4.2），流水线第 1 阶段：把 source 的指定区间扫成带 Span 的 Token 序列，末尾恒附一枚 eof。
 * 调用方是 engine 的 compile、parse 与校验通道（§16.2、§5.3），它们在进入本函数前已判过源码长度；
 * Parser 展开模板插值槽时带 range 重入本函数（§4.2.4「槽内按完整表达式词法并重入」），
 * 位置一律按完整源码计算（区间外只参与行列游标推算），保证槽内 Token 的 Span 仍能在全文定位。
 * 拒绝顺序按 §4.2.1 冻结：最长匹配 Token → 关键字（§4.2.2）→ 字面量格式校验（§4.2.3/§4.2.4）→
 * 规模预算（§4.2.6）→ 未知字符；禁止"先宽松接受、后语义修正"，否则同一份源码在不同版本会得到不同 Token。
 * 换行等价于空格（§4.2.5，DSL 无语句、无 ASI），所以行首 `|>` 续行天然合法；三处例外都在本状态机内部发生：
 * 行注释以换行终止、字符串内原始换行报错、模板内原始换行保留。
 * 失败不抛异常，诊断写进返回值；aborted 语义由"每条诊断后立即 return"承担，故本函数至多产出一条诊断。
 * 明确不做：源码长度与 SEM_SOURCE_TOO_LARGE 由调用方判定；NFKC 之后的危险键名、caseFold 遮蔽、
 * 命名空间判定都不属于词法层（§4.2.2 要求词法阶段不产出 UNSAFE_PROPERTY），这里只做规范化与保留字集合。
 *
 * @param source 完整表达式源码字符串（非区间切片）；本函数只读不改，模板槽重入时仍是同一份全文
 * @param limits 词法/解析额度，来自调用方按 Profile 取的附录 D.1 基线：maxTokenCount 判 Token 总数、
 *               maxStringLength 判单字符串长度（现状比较的是烹煮后的值长度，规范措辞是"跨度"）、
 *               maxTemplateSlots 判模板槽数、maxDepth 判 `${` 嵌套；本函数不自行放宽或补默认值
 * @param range 可选扫描区间，start/end 为 source 的 code unit 下标且 end 排他；省略即全文。
 *              越界值不会报错，只会退化为"提前结束"或"扫到源码末尾"，故调用方（parseTemplate）
 *              传的是自己按模板 raw 下标换算出的绝对偏移，与 Token.span 同尺
 * @returns LexOutput：tokens 按源码序、Span 单调不回退且以 eof 收尾；diagnostics 至多一条词法错误
 *          （未闭合块注释、非法数字、非法转义、未闭合字符串/模板、未知字符均即时 return），
 *          唯一例外是 Token 总数超限那一支会连带把 tokens 清空为 `[]`，提示调用方丢弃半成品
 */
export function lex(
  source: string,
  limits: LexLimits,
  range?: {
    /**
     * 区间起点的 code unit 下标，0 起算，省略整个 range 时按 0 处理（即全文扫描）。
     * 全仓唯一写入点是 parser 展开模板插值槽时按 raw 下标换算出的绝对偏移（§4.2.4 的重入分支），
     * engine 的 compile 与 validate 两路都不传。它只决定"从哪一码元开始
     * 产 Token"，不重设坐标原点：主循环前有一段把 line 与 column 逐码元推到 start 的预热，
     * 起点之前的换行照样计行，因此槽内 Token 的 span 与外层 Token 同尺，可直接回指全文。
     * 越界没有判据也没有诊断（§4.2.1 的拒绝顺序里不含"区间非法"）：start 超过源码长度时预热循环
     * 读到的是 undefined、只把 column 继续累加，主循环随即退出，产物退化为仅一枚零宽 eof。
     * 该形状刻意不具名成 Range 一类导出类型——它是一次调用的私有约定、只在一处出现，
     * 命名会平白扩掉 §15 的公共面，而 §4.2 的规范文本只说"指定区间"。
     */
    start: number;
    /**
     * 区间终点的 code unit 下标，**排他**：主循环条件即 `i < end`，所以它指向槽内最后一段内容之后
     * 而不是该成员本身，与 SourceSpan.end 同口径（§4.2）；调用方传的是 findSlotEnd 找到的收尾花括号
     * 下标，也就是花括号本身不参与槽内词法。小于源码长度时它只是"提前结束"，省略则取 source.length；
     * 若 end 不大于 start，本层扫不出任何 Token 也不报诊断，收尾 eof 落在 start 处，
     * 空序列由 Parser 一侧按 PARSE_UNEXPECTED_TOKEN 处理（附录 E 该行 phase 'parse'）。
     * 它与行列游标没有直接关系：区间终点不参与预热，游标只随实际消费的码元推进，
     * 越出 end 之后的换行因此不影响本区间内 Token 的行号。
     */
    end: number
  },
): LexOutput {
  const start = range?.start ?? 0;
  const end = range?.end ?? source.length;
  const tokens: Token[] = [];
  const diagnostics: Diagnostic[] = [];

  // 行/列游标：先扫到区间起点（模板槽重入时保持全局定位）
  let line = 1, column = 1;
  for (let i = 0; i < start; i++) {
    if (source[i] === '\n') { line++; column = 1; } else { column++; }
  }
  const startLine = line, startColumn = column;
  let i = start;

  /**
   * 把三个独立维护的游标打包成一个 SourcePosition（§4.2，全文唯一的位置类型定义点，F-70）。
   * 存在的理由不是省事而是防漂移：offset/line/column 必须取自同一次读取，调用点手写三元组
   * 很容易在换行处漏掉列归一，产出一个自相矛盾的位置，进而破坏 §4.4.1 不变量 3 的区间包含判定。
   * 本函数不推进任何游标，纯打包；end 位置的排他语义由调用方保证（取"已消费完"处的游标值）。
   *
   * @param offset UTF-16 code unit 偏移，0-based，可直接用于 Monaco 定位
   * @param l 1-based 行号；每遇到换行符由扫描循环归 1 并让行加一
   * @param c 1-based 列号，同样按 code unit 计（非字形簇、非码点）
   * @returns 由三游标当前值构成的位置对象，供 Token.span 与诊断 span 引用
   */
  function pos(offset: number, l: number, c: number): SourcePosition {
    return { offset, line: l, column: c };
  }
  /**
   * 记录一条词法诊断并追加到输出（§13.2 规则 5 的编译期 Diagnostic 通道，运行期 ExpressionError 不在本层）。
   * 阶段归属在此就地裁决：词法层只允许产出 LEX_* 码，唯一例外是 PARSE_DEPTH_LIMIT——
   * 模板 `${` 的嵌套预算被 §4.2.6 前移到词法层执行，但附录 E 把该码的阶段冻结为 parse，
   * 于是它带着 parse 阶段从本文件发出，而不是被改写成某个 LEX_* 码骗过阶段对账。
   * 严重级别不传，取 makeDiagnostic 的默认 error：词法没有"可忽略的坏输入"，任何命中都终止整个 lex。
   * 调用契约：每条 fail 之后调用点都立即 return，所以一次 lex 至多一条诊断；本函数不做去重、限流或聚合。
   * span 归属由附录 E 第 5 列决定：本层六个 LEX_* 码全是 token，故区间取自当前 Token；
   * PARSE_DEPTH_LIMIT 的规范归属是 whole（Parser 侧 enter 取整段源码），而本文件模板深度那一支
   * 传的是"模板起点到检出点"，与第 5 列不同，详见 scanSlot 说明。传错归属 §4.4.1 不变量 3 依然成立，
   * 机器判不出来，只能靠附录 G.4 的逐码用例对账。
   *
   * @param code 错误码，类型取自 makeDiagnostic 首参；新增码必须先在附录 E 登记阶段与归属
   * @param message 面向开发者的脱敏消息（§13.2 规则 1），只可携带源码文本，不得带上下文值
   * @param s 诊断区间起点，通常是本 Token 或本构造（模板）的起始位置
   * @param e 诊断区间终点，排他，通常是错误检出瞬间的游标位置
   */
  function fail(code: Parameters<typeof makeDiagnostic>[0], message: string, s: SourcePosition, e: SourcePosition): void {
    // 词法层只产出 lex 码；唯一例外 PARSE_DEPTH_LIMIT（模板 ${ 嵌套深度，§4.2.6）归 parse
    const phase = code === 'PARSE_DEPTH_LIMIT' ? 'parse' : 'lex';
    diagnostics.push(makeDiagnostic(code, phase, message, { span: { start: s, end: e } }));
  }
  /**
   * 以当前游标闭合一枚 Token 并追加到序列尾（§4.2：Span 的 end 为排他位置）。
   * 隐含契约：s 必须是本 Token 首码元处的位置，而 i/line/column 已被调用方推进到 Token 之后——
   * 两者不同步就会造出倒退或空白的区间，直接违反 §4.4.1 不变量 3 的父子包含判定。
   * value 采用"有值才写键"：`undefined` 关键字与 punct 不填该键（Token.value 的类型本就不含 undefined），
   * 与"烹煮结果确为 undefined"在下游不可区分，因此 Parser 对这两类一律回落到 raw 判定（§4.4 产生式）。
   * 不判额度：maxTokenCount 在循环结束后一次性核对（§4.2.6），逐 Token 计数拿不到更多信息；
   * 单字符串长度在字符串分支里判，模板槽数在 scanTemplate 里判。
   *
   * @param kind Token 种类，七值封闭集合（ident/keyword/number/string/template/punct/eof，§4.2 注释冻结）
   * @param raw 源码原文切片，保真回显用：诊断消息、关键字判定、模板整枚交 Parser 二次烹饪都读它
   * @param s 本 Token 的起始位置（进入分支前由主循环捕获，不随游标移动而变）
   * @param value 可选烹煮值：ident 存 NFKC 规范化名、number 存已校验有限的数值、string 存去转义文本、
   *              true/false/null 存对应字面量；传 undefined 等价于"不写该键"，无法显式表达 undefined 值
   */
  function push(kind: TokenKind, raw: string, s: SourcePosition, value?: string | number | boolean | null): void {
    tokens.push({ kind, raw, span: { start: s, end: pos(i, line, column) }, ...(value !== undefined ? { value } : {}) });
  }

  while (i < end) {
    const c = source[i];
    const s = pos(i, line, column);

    // 空白与换行（换行等价于空格，§4.2.5）
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\v') {
      if (c === '\n') { line++; column = 1; } else { column++; }
      i++;
      continue;
    }
    // 注释：// 行注释以换行终止；/* */ 块注释不嵌套（§4.2.5）
    if (c === '/' && source[i + 1] === '/') {
      while (i < end && source[i] !== '\n') { i++; column++; }
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2; column += 2;
      let closed = false;
      while (i < end) {
        if (source[i] === '*' && source[i + 1] === '/') { i += 2; column += 2; closed = true; break; }
        if (source[i] === '\n') { line++; column = 1; } else { column++; }
        i++;
      }
      if (!closed) {
        fail('LEX_UNEXPECTED_CHARACTER', 'unterminated block comment', s, pos(i, line, column));
        return { tokens, diagnostics };
      }
      continue;
    }

    // 标识符 / 关键字（最长匹配 → 关键字判定，§4.2.1）
    if (isIdentStart(c)) {
      const rawStart = i;
      while (i < end && isIdentPart(source[i])) { i++; column++; }
      const raw = source.slice(rawStart, i);
      if (RESERVED_WORDS.has(raw)) {
        let value: string | number | boolean | null | undefined;
        if (raw === 'true') value = true;
        else if (raw === 'false') value = false;
        else if (raw === 'null') value = null;
        // undefined 关键字的 value 保持缺省（Token.value 类型不含 undefined）
        push('keyword', raw, s, value);
      } else {
        // NFKC 规范化（§4.2.2）；ASCII 子集下为恒等，仍走同一入口
        push('ident', raw, s, raw.normalize('NFKC'));
      }
      continue;
    }

    // 数值字面量（§4.2.3）：十进制/小数/科学计数法；禁前导零、进制前缀、n、_、NaN/Infinity
    if (isDigit(c) || (c === '.' && isDigit(source[i + 1] ?? ''))) {
      const rawStart = i;
      if (c === '0' && isDigit(source[i + 1] ?? '')) {
        while (i < end && isIdentPart(source[i])) { i++; column++; }
        fail('LEX_INVALID_NUMBER', 'leading-zero numeric literals are forbidden', s, pos(i, line, column));
        return { tokens, diagnostics };
      }
      while (i < end && isDigit(source[i])) { i++; column++; }
      if (source[i] === '.' && source[i + 1] !== '.') {
        i++; column++;
        while (i < end && isDigit(source[i])) { i++; column++; }
      }
      if (source[i] === 'e' || source[i] === 'E') {
        i++; column++;
        if (source[i] === '+' || source[i] === '-') { i++; column++; }
        if (!isDigit(source[i] ?? '')) {
          while (i < end && isIdentPart(source[i])) { i++; column++; }
          fail('LEX_INVALID_NUMBER', 'malformed exponent', s, pos(i, line, column));
          return { tokens, diagnostics };
        }
        while (i < end && isDigit(source[i])) { i++; column++; }
      }
      // 数字后紧跟标识符字符（123abc / 1n / 0x10 / 1_000）一律非法
      if (i < end && isIdentPart(source[i])) {
        while (i < end && isIdentPart(source[i])) { i++; column++; }
        fail('LEX_INVALID_NUMBER', 'invalid numeric literal suffix', s, pos(i, line, column));
        return { tokens, diagnostics };
      }
      const raw = source.slice(rawStart, i);
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        fail('LEX_INVALID_NUMBER', 'numeric literal is not a finite IEEE-754 double', s, pos(i, line, column));
        return { tokens, diagnostics };
      }
      push('number', raw, s, value);
      continue;
    }

    // 字符串（§4.2.4）
    if (c === '\'' || c === '"') {
      const quote = c;
      i++; column++;
      let cooked = '';
      let closed = false;
      while (i < end) {
        const ch = source[i];
        if (ch === quote) { i++; column++; closed = true; break; }
        if (ch === '\n' || ch === '\r') {
          fail('LEX_UNTERMINATED_STRING', 'raw newline inside string literal', s, pos(i, line, column));
          return { tokens, diagnostics };
        }
        if (ch === '\\') {
          const r = readEscape(cooked);
          if (r === null) return { tokens, diagnostics };
          cooked = r;
          continue;
        }
        cooked += ch;
        i++; column++;
      }
      if (!closed) {
        fail('LEX_UNTERMINATED_STRING', 'unterminated string literal', s, pos(i, line, column));
        return { tokens, diagnostics };
      }
      if (cooked.length > limits.maxStringLength) {
        fail('LEX_TOKEN_LIMIT', 'string literal exceeds maxStringLength', s, pos(i, line, column));
        return { tokens, diagnostics };
      }
      push('string', source.slice(s.offset, i), s, cooked);
      continue;
    }

    // 模板字面量（§4.2.4）：整体成一个 Token，插值槽由 Parser 展开；
    // 槽内可再嵌套模板与字符串，${ 嵌套深度计入 maxDepth，槽数上限 maxTemplateSlots。
    if (c === '`') {
      const r = scanTemplate(s, 0, true);
      if (r === null) return { tokens, diagnostics };
      continue;
    }

    // 运算符/分隔符（最长匹配；?. 后跟数字时让位给三元 + 小数，如 a ? .5 : b）
    let matched: string | null = null;
    for (const p of PUNCTS) {
      if (source.startsWith(p, i)) {
        if (p === '?.' && isDigit(source[i + 2] ?? '')) continue;
        matched = p;
        break;
      }
    }
    if (matched !== null) {
      i += matched.length; column += matched.length;
      push('punct', matched, s);
      continue;
    }

    fail('LEX_UNEXPECTED_CHARACTER', `unexpected character '${c}'`, s, pos(i + 1, line, column + 1));
    return { tokens, diagnostics };
  }

  tokens.push({ kind: 'eof', raw: '', span: { start: pos(i, line, column), end: pos(i, line, column) } });
  if (tokens.length > limits.maxTokenCount) {
    fail('LEX_TOKEN_LIMIT', 'token count exceeds maxTokenCount', pos(start, startLine, startColumn), pos(i, line, column));
    return { tokens: [], diagnostics };
  }
  return { tokens, diagnostics };

  // ---- 内部状态机 ----

  /**
   * 读取一枚转义序列，把它烹煮后的文本接到 prefix 之后（字符串分支与槽内字符串共用）。
   * 合法集按 §4.2.4 冻结：反斜杠、单双引号、n/r/t/b/f 五个控制字符，外加恰好四位的 `uXXXX`；
   * `xXX`、八进制、`u{...}`、未列出的转义一律 LEX_INVALID_ESCAPE——规范明确要求"必须产出诊断，
   * 禁止静默丢弃反斜杠"，所以失败返回 null 而不是 prefix，调用方据此立刻结束整个 lex。
   * 反引号不在本表内：它只在模板字面量里是合法转义，那条路径由 scanTemplate 自行处理同一套规则，
   * 两处刻意分开，免得字符串里出现 `\`` 被误接受（附录 A 未定义的组合不补语义）。
   * 每枚 `uXXXX` 只产出一个 UTF-16 code unit，不合并代理对，与 §4.2 的位置口径一致；
   * 因此区间外的"半个代理对"原样进值，四端比较仍按 code unit 成立（§18.5）。
   * 副作用：成功时把 i/line/column 推进到转义之后（反斜杠与后续码元都算已消费），失败时停在检出位置不回退。
   *
   * @param prefix 已烹煮的前文文本，返回值是 prefix 与本转义烹煮结果之串；
   *               槽内字符串只需校验不需留值时传空串，避免为丢弃的文本做拼接
   * @returns 烹煮后的累积字符串；反斜杠位于区间末尾、后跟非法字符或 `u` 不足四位时返回 null，
   *          此时 LEX_INVALID_ESCAPE 诊断已写入输出，调用方只需 return 不需再补错
   */
  function readEscape(prefix: string): string | null {
    const es = pos(i, line, column);
    i++; column++; // 吃掉反斜杠
    const e = source[i];
    const simple: Record<string, string> = {
      '\\': '\\', '\'': '\'', '"': '"', 'n': '\n', 'r': '\r',
      't': '\t', 'b': '\b', 'f': '\f',
      // 注意：\` 只在模板内合法（§4.2.4 字符串转义集不含反引号），模板路径自行处理
    };
    if (e !== undefined && e in simple) {
      i++; column++;
      return prefix + simple[e];
    }
    if (e === 'u') {
      i++; column++;
      let hex = '';
      for (let k = 0; k < 4; k++) {
        if (i < end && isHex(source[i])) { hex += source[i]; i++; column++; }
        else break;
      }
      if (hex.length === 4) return prefix + String.fromCharCode(parseInt(hex, 16));
      fail('LEX_INVALID_ESCAPE', 'invalid \\u escape (expect exactly 4 hex digits)', es, pos(i, line, column));
      return null;
    }
    fail('LEX_INVALID_ESCAPE', `invalid escape sequence '\\${e ?? ''}'`, es, pos(i + 1, line, column + 1));
    return null;
  }

  /**
   * 扫描一枚模板字面量：从开反引号起，到配对的闭反引号止（§4.2.4），是主循环反引号分支的状态机。
   * 职责边界很窄——只找边界并校验合法性：模板整体成一枚 Token，槽内表达式由 Parser 拿区间重入 lex 再扫一遍，
   * 所以这里的转义只消费不烹煮（烹煮统一延到 parseTemplate），保证同一份原文不会被两条路径煮出不同结果。
   * 边界判定的关键在于嵌套：遇到 `${` 就交给 scanSlot 跨过整个槽体，因此槽内字符串与嵌套模板里的
   * 右花括号不会被误当成槽闭合；模板内原始换行允许并保留为换行（与字符串刻意不同，§4.2.4，需在 §12 编辑器提示）。
   * 预算：槽数超 maxTemplateSlots 报 LEX_TOKEN_LIMIT；`${` 嵌套深度交 scanSlot 对 maxDepth 判定（§4.2.6），
   * 两者都在词法层生效，不等解释器。未找到闭反引号报 LEX_UNTERMINATED_STRING，与字符串同码。
   * 现状偏差：模板自身长度不受 maxStringLength 约束——§4.2.6 把"单 Token 长度"归到该字段，但本分支只判槽数与深度，
   * 一条超长模板可整体成一枚 Token 通过词法层；按实际行为登记，不在本轮注释改动里修。
   *
   * @param s 模板起始位置（开反引号处），用作 Token.span.start 与本分支所有诊断的区间起点
   * @param depth 进入本模板时已有的 `${` 嵌套层数：顶层为 0，scanSlot 递归进来时带上当前层数，
   *              越界的后果是 PARSE_DEPTH_LIMIT 并使整个 lex 返回 null，不会静默截断模板
   * @param emit 是否产出 Token：顶层调用为 true；scanSlot 为跨过槽内嵌套模板传 false，
   *             此时只推进游标、只在校验失败时写诊断，不污染外层 Token 流（槽内容由 Parser 重入词法）
   * @returns 成功返回 true 且游标停在闭反引号之后；非法转义、未闭合、槽数超限、深度超限四类分别
   *          产出 LEX_INVALID_ESCAPE / LEX_UNTERMINATED_STRING / LEX_TOKEN_LIMIT / PARSE_DEPTH_LIMIT
   *          并返回 null，调用方据此结束本次 lex
   */
  function scanTemplate(s: SourcePosition, depth: number, emit: boolean): true | null {
    i++; column++; // 开反引号
    let slots = 0;
    let closed = false;
    while (i < end) {
      const ch = source[i];
      if (ch === '`') { i++; column++; closed = true; break; }
      if (ch === '\\') {
        // 模板内转义与字符串同规则（含 \`）；这里只消费不烹煮，Parser 展开时统一烹煮
        const es = pos(i, line, column);
        i++; column++;
        const e = source[i];
        if (e === 'u') {
          i++; column++;
          let hex = '';
          for (let k = 0; k < 4 && i < end && isHex(source[i]); k++) { hex += source[i]; i++; column++; }
          if (hex.length !== 4) {
            fail('LEX_INVALID_ESCAPE', 'invalid \\u escape in template', es, pos(i, line, column));
            return null;
          }
        } else if (e !== undefined && '\\\'"nrtbf`'.includes(e)) {
          i++; column++;
        } else {
          fail('LEX_INVALID_ESCAPE', `invalid escape sequence '\\${e ?? ''}' in template`, es, pos(i + 1, line, column + 1));
          return null;
        }
        continue;
      }
      if (ch === '$' && source[i + 1] === '{') {
        slots++;
        if (slots > limits.maxTemplateSlots) {
          fail('LEX_TOKEN_LIMIT', 'template slot count exceeds maxTemplateSlots', s, pos(i, line, column));
          return null;
        }
        i += 2; column += 2;
        const r = scanSlot(s, depth + 1);
        if (r === null) return null;
        continue;
      }
      // 模板内原始换行允许并保留（与字符串刻意不同，§4.2.4）
      if (ch === '\n') { line++; column = 1; } else { column++; }
      i++;
    }
    if (!closed) {
      fail('LEX_UNTERMINATED_STRING', 'unterminated template literal', s, pos(i, line, column));
      return null;
    }
    // 槽内嵌套模板只消费不产出 Token（槽内容由 Parser 对区间重入词法，§4.2.4）
    if (emit) push('template', source.slice(s.offset, i), s);
    return true;
  }

  /**
   * 跨过一整个插值槽体：调用时游标已被 scanTemplate 推过 `${`，本函数把它停到配对的右花括号之后，
   * 对应 §4.2.4「槽内按完整表达式词法并重入字符串状态机」里的"槽内合法"这一半（内容解析归 Parser）。
   * 只做边界与合法性扫描，不烹煮也不产出 Token：裸花括号自行计数以支持槽内对象字面量这类构造；
   * 单双引号字符串复用 readEscape 的转义集与"原始换行即 LEX_UNTERMINATED_STRING"规则；
   * 反引号递归进 scanTemplate 且 emit 传 false，以便跳过槽内模板自己的右花括号；其余码元按普通字符消费。
   * 深度闸门在这里而非 scanTemplate：`${` 每开一层计一次，嵌套模板自身的槽继续沿用同一条链，
   * 于是 maxDepth 覆盖全部 `${` 嵌套形态（§4.2.6 把该预算前移的词法层落点）。
   * 现状偏差：本处 PARSE_DEPTH_LIMIT 的区间是"模板起点到检出点"，而附录 E 第 5 列把该码冻结为 whole，
   * Parser 侧的 enter 才给整段源码；本文件不改代码，按实际行为登记待复核。
   *
   * @param templateStart 所属模板的起始位置，用作深度诊断与"未闭合插值"诊断的区间起点
   * @param depth 含本槽在内的当前 `${` 嵌套层数；超过 limits.maxDepth 立即 PARSE_DEPTH_LIMIT 并返回 null，
   *              调用方（scanTemplate）随后把失败上抛到整个 lex
   * @returns 游标落在配对右花括号之后时返回 true；扫到区间末仍未闭合报 LEX_UNTERMINATED_STRING，
   *          槽内字符串/模板/转义非法时由被调分支给出对应码，两种情况均返回 null
   */
  function scanSlot(templateStart: SourcePosition, depth: number): true | null {
    if (depth > limits.maxDepth) {
      fail('PARSE_DEPTH_LIMIT', 'template interpolation nesting exceeds maxDepth', templateStart, pos(i, line, column));
      return null;
    }
    let braces = 0;
    while (i < end) {
      const ch = source[i];
      if (ch === '{') { braces++; i++; column++; continue; }
      if (ch === '}') {
        if (braces === 0) { i++; column++; return true; }
        braces--; i++; column++; continue;
      }
      if (ch === '\'' || ch === '"') {
        // 槽内字符串：复用同一套转义/闭合规则
        const quote = ch;
        const ss = pos(i, line, column);
        i++; column++;
        let closed = false;
        while (i < end) {
          const sc = source[i];
          if (sc === quote) { i++; column++; closed = true; break; }
          if (sc === '\n' || sc === '\r') {
            fail('LEX_UNTERMINATED_STRING', 'raw newline inside string literal', ss, pos(i, line, column));
            return null;
          }
          if (sc === '\\') {
            if (readEscape('') === null) return null;
            continue;
          }
          i++; column++;
        }
        if (!closed) {
          fail('LEX_UNTERMINATED_STRING', 'unterminated string literal', ss, pos(i, line, column));
          return null;
        }
        continue;
      }
      if (ch === '`') {
        if (scanTemplate(pos(i, line, column), depth, false) === null) return null;
        continue;
      }
      if (ch === '\n') { line++; column = 1; } else { column++; }
      i++;
    }
    fail('LEX_UNTERMINATED_STRING', 'unterminated template interpolation', templateStart, pos(i, line, column));
    return null;
  }
}