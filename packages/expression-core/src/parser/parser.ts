/**
 * Pratt Parser（§4.3）。优先级表是文档内唯一契约，不得内置 JavaScript 优先级表。
 * 关键约束：链式比较左结合；?? 无括号混用禁令；管道阶段只允许裸标识符（可带实参列表）、
 * 同层连续 |> 扁平为单个 Pipe；箭头函数位置合法性留给语义层（LAMBDA_NOT_ALLOWED）。
 * 换行等价于空格（§4.2.5），行首 |> 续行天然合法。
 */
import type { SourceSpan } from '../types';
import type { Diagnostic } from '../errors/diagnostic';
import { makeDiagnostic } from '../errors/diagnostic';
import type { Token } from '../lexer/lexer';
import { lex } from '../lexer/lexer';
import type { LexLimits } from '../lexer/lexer';
import type {
  ArrowFunctionNode, BinaryNode, CallNode, ExpressionNode, IdentifierNode,
  MemberNode, ObjectPropertyNode, PipeStage, TemplateNode,
} from '../ast/nodes';
import type { ExpressionProfile } from '../types';

/**
 * 解析阶段的额度载体（§4.2.6 把预算钉在"词法/解析层"这一档，本接口是它在 Parser 侧的入口）。
 * 继承 LexLimits 不是形式上的复用：模板槽要对区间重入词法（§4.2.4），重入时四份额度必须原样透传，
 * 否则槽内内容就能拿到一份比外层更宽的预算，等于给深嵌套留了后门。
 * 调用方传的是同一个生效上限对象（engine 按 Profile 取 D.1 基线再叠加引擎声明与运行期收紧，§5.2），
 * 本接口不复制数值、不补默认值；缺字段会让对应维度无人拦截，而不是退化为不限。
 * 与 §5.2 ExecutionLimits 的关系同样是字段子集视图：maxAstNodes 与 maxSteps 一类
 * 属产物封装与执行期额度，不在本层读取（§4.4.3 的节点计数、§5.1 控制点）。
 */
export interface ParseLimits extends LexLimits {
  /**
   * Pratt 递归深度上限，单位是层数，出处 D.1 主表 maxDepth 行：
   * pure-sync、condition、validator 为 48；template、transform、async-read 为 64。
   * 判定在 enter 里逐构造进行（每成功下探一层加一、与 exit 配对），越界报 PARSE_DEPTH_LIMIT，
   * 阶段 parse；附录 E 第 5 列把该码的区间归属冻结为 whole，故诊断带的是整段源码区间而非越界处那一枚
   * Token——归属选错不会编译失败，只能靠逐码用例对账发现（§13.2 规则 9）。
   * 本声明只是把继承来的同名字段在解析层重新指名，类型与取值域完全一致，不改变任何约束；
   * 本层实际也只读这一项，其余字段仅为透传给重入的 lex。
   * 与词法层模板嵌套用的是同一个数值、两条独立计数链（lexer 的 scanSlot 与这里的 enter 各自从 0 起算），
   * 所以"最深"预算在两层各判一次，不是合并口径——模板槽重入解析时深度游标不重置，正是为了不被绕过。
   */
  maxDepth: number;
}

/**
 * 解析阶段的返回值载体（§4.3 流水线第 2 阶段的产物形状，parse 的唯一出口类型）。
 * 与 LexOutput、AnalysisOutput 同构：失败以值返回、绝不抛异常，让 §13.2 规则 5 的编译期通道
 * 只有一种形状可消费。两字段之间存在由 aborted 门保证的强关联：有 error 诊断即无 AST，
 * 因此调用方判 ast 是否为空即可决定是否继续走 §5.4.1 语义分析，不必自己配对阅读两个字段。
 */
export interface ParseOutput {
  /**
   * 表达式 AST 的根节点；只要出现过 error 级诊断就是 null——不交半成品树（§13.2 规则 5 同取向）。
   * 节点全部由本文件现场构造，每个都带 nextId() 分配的 id 与源码区间，满足 §4.4.1 不变量 2 与 3；
   * 显式括号不留分组节点，其 id 只记进 parenthesized 集合，供 ?? 混用禁令与管道扁平区分"同层/括号内"；
   * 连续管道扁平为单个 Pipe、阶段形态恒为 PipeStage（§4.4.1 不变量 9，F-76）。
   * 非空不等于可执行：节点数与深度额度、危险键名、未知名与 Profile 白名单都在下游判
   * （§4.4.3、§7.2.3、§5.4.1），本层拿不到 registry 与 scope。
   * 该树对下游是只读输入，analyze 不改写它——常量折叠与优化器未排期（ADR-0001 §3）。
   */
  ast: ExpressionNode | null;
  /**
   * 诊断集。正常路径至多一条：fail 的 aborted 门让首错之后的所有上报变成空操作，于是同一份源码在
   * Browser、Worker、Node、服务端四端得到同一条首错——这是 §18.5 一致性与 golden vector 逐条对账的前提，
   * 不是偷懒的错误恢复（本层不插虚拟 Token、不回退重试，§4.4.2 重校验要的是真实形状）。
   * 唯一能产出多条的通道是模板槽重入词法：parseTemplate 把槽内 lex 返回的 LEX_* 诊断整批并入并手动置
   * aborted，不经 fail 过滤——词法错误不该被"再当表达式试试"掩盖，故该路径上数组长度可大于 1。
   * 阶段随码而别（本层实际用到 lex、parse、semantic 三值，await 在非 async-read 下走 semantic），
   * §13.3 与 §12 编辑器按阶段分区展示；区间归属逐码取自附录 E 第 5 列。
   */
  diagnostics: Diagnostic[];
}

/** §4.3 优先级表（从高到低）。 */
const BINARY_PREC: Record<string, number> = {
  '*': 14, '/': 14, '%': 14,
  '+': 13, '-': 13,
  '<': 12, '<=': 12, '>': 12, '>=': 12,
  '==': 11, '!=': 11, '===': 11, '!==': 11,
  '&&': 10,
  '||': 9,
  '??': 8,
  '|>': 6,
};
const POSTFIX_PREC = 16;
const UNARY_PREC = 15;
const TERNARY_PREC = 7;
/**
 * 赋值表达式优先级（1.3.0）：全表最低（低于管道 6 与三元 7），右结合。
 * 所有「吃到本层为止」的表达式边界（括号、数组元素、实参、对象值、模板槽、箭头体、声明值/续体、顶层）
 * 都以它为下界，因此 `(x = 1)`、`f(x = 2)`、`a ? b : c = d` 都能自然解析。
 */
const ASSIGN_PREC = 5;

type BinaryOperator = BinaryNode['operator'];

/**
 * Pratt 解析入口（§4.3），流水线第 2 阶段：把词法层的 Token 流折叠成 AST，供 §5.4.1 语义分析与产物封装消费。
 * 调用方是 engine 的 compile、parse 与表达式校验通道（§16.2、§5.3），它们只在词法无 error 诊断后才走到这里。
 * 优先级契约就是本文件的 BINARY_PREC 加 POSTFIX/UNARY/TERNARY 三个常量：§4.3 的表是文档内唯一尺子，
 * 实现不得内置 JavaScript 优先级方言；表里没有的运算符在中缀循环处自然停下，
 * 剩余 Token 由函数末尾的 eof 检查报 PARSE_UNEXPECTED_TOKEN——这是"表达式后不许有尾巴"的唯一强制点。
 * 本层强制的不变量：每个节点都由本文件现场构造并携带 nextId() 与源码区间（§4.4.1 不变量 2、3）；
 * 显式括号的节点 id 记入 parenthesized，供 `??` 混用禁令与管道扁平区分"同层"与"括号内"；
 * 首错即停：fail 一旦落笔就把 aborted 置真，后续诊断被丢弃，AST 归 null，于是同一段源码在四端给出同一条错误。
 * 明确不做（都属语义/安全/预算层，本层拿不到 registry 与 scope）：箭头函数的合法位置（§6.5 LAMBDA_NOT_ALLOWED）、
 * 未知名与命名空间遮蔽（§5.4.1、§4.2.2）、危险键名（§7.2.3）、字面量精度告警（§4.2.3 SEM_IMPRECISE_LITERAL）、
 * 节点数与数组长度预算（§4.4.3 在产物侧判）、Profile 语法白名单（§7.1，本层只裁决 await 一项）。
 *
 * @param source 原始源码字符串，只用于两件事：构造 wholeSpan 供 PARSE_DEPTH_LIMIT 使用（附录 E 归 whole），
 *               以及模板槽重入 lex 时提供全文（传切片会让 Span 偏离全文坐标，§4.4.1 不变量 3 当场失效）
 * @param tokens 词法输出，须以 eof 收尾；本函数因模板槽会把局部引用整枚换成子流再换回（见 parseWithTokens），
 *               但不改动传入数组的任何元素——调用方复用同一数组不会看到被改写的内容
 * @param limits 词法/解析额度；本层只读 maxDepth 做递归闸门（超限 PARSE_DEPTH_LIMIT，附录 E 归 whole），
 *               其余字段随槽内重入 lex 原样透传，缺字段会让深层嵌套无人拦截
 * @param profile §3.4 六值之一，本层只用它判 `await`：非 async-read 出现 await 报 ASYNC_NOT_ALLOWED（§4.2.2、§10.1），
 *                其余 Profile 差异（可用函数集、能力标签）不在此裁决
 * @param nextId 节点 id 工厂（createIdFactory 产的 n1、n2… 序列）；只要求在一次编译产物内稳定唯一，
 *               不承诺跨版本持久（§4.4.1 不变量 8），故模板槽子解析与外层共用同一个计数器
 * @returns ParseOutput：无 error 诊断时 ast 非空，否则为 null；diagnostics 正常路径只有一条 error，
 *          模板槽重入词法产生的 LEX_* 诊断整批并入且不经 fail 过滤；失败以值返回，本函数不抛异常
 */
export function parse(
  source: string,
  tokens: Token[],
  limits: ParseLimits,
  profile: ExpressionProfile,
  nextId: () => string,
): ParseOutput {
  const diagnostics: Diagnostic[] = [];
  /** 被显式括号包裹的节点 id：?? 混用判定与 Pipe 扁平化都要区分「括号内」与「同层」。 */
  const parenthesized = new Set<string>();
  let pos = 0;
  let depth = 0;
  let aborted = false;
  /**
   * 本次解析累计消费的词法 Token 数——§4.2.6 maxTokenCount 的真实分母。
   * 为什么要有这个计数器：lex 的 Token 闸门（lexer.ts 末尾 `tokens.length > limits.maxTokenCount`）
   * 是「单次 lex 调用」尺，而模板槽内容由本文件对区间重入 lex（parseTemplate 内唯一调用点），
   * 每个 `${}` 都拿到一份全新额度；实测 maxTokenCount=300 下 8 个 12 槽模板累计约 569 个 Token 仍编译通过，
   * 等于把「Token 总数」这条预算变成与槽数成正比的可选值，与 §4.2.6 的意图、§18.6 属性 1 的
   * 产物规模可预期性都不符（同一份源码在 Worker 侧 loadArtifact 与主线程 compile 会给出不同结论）。
   * 初值取外层流长度而非 0：外层已经过 lex 一次拦闸，把它的实耗计入总额才是"整段源码"的口径；
   * 累加时机只在 lex 成功返回之后，失败路径的槽内容不进入总额（该次解析已 aborted）。
   * 载体沿用 LEX_TOKEN_LIMIT / phase 'lex'，区间为触发超限的那个模板 Token——附录 E 第 5 列把该码
   * 冻结为 span:['token']，词法侧的 maxTemplateSlots 闸门也是同一码同一定位粒度，无需新增错误码。
   */
  let lexedTokens = tokens.length;

  const wholeSpan: SourceSpan = {
    start: tokens[0]?.span.start ?? { offset: 0, line: 1, column: 1 },
    end: tokens[tokens.length - 1]?.span.end ?? { offset: source.length, line: 1, column: 1 },
  };

  /**
   * 取当前待读 Token 而不移动游标——所有前瞻判定（at、matchParen 之后的箭头猜测）的唯一取数口。
   * 越界时回落到序列末尾的 eof，因此调用方永远拿到一个 Token，无需为 pos 冲出数组写判空；
   * 这条回落也正是"表达式在 eof 处自然结束"的实现口径：中缀循环看到 eof 就退出，不产生额外诊断。
   * 代价是"已越过末尾"与"正停在末尾"在本函数看来同形，依赖 advance 严格配平的调用方须自行保证不多吃 Token。
   *
   * @returns 游标 pos 所指 Token；pos 超出 tokens 时返回末尾的 eof（其区间为词法层的零宽区间）
   */
  function peek(): Token { return tokens[pos] ?? tokens[tokens.length - 1]; }
  /**
   * 前瞻断言：当前位置是否为指定种类、必要时再比对原文的 Token（§4.3 产生式的判别入口）。
   * 只读比较，绝不移动游标，因此可以安全用在"猜测—回退"路径上（如箭头函数的括号形态判定）。
   * 运算符与分隔符在本 DSL 里不分 kind，全靠 raw 区分（§4.2 的 punct 定义），所以判 `)` 与判 `|>` 同一条通道。
   * 注意 raw 相等即命中，不做优先级或结合性运算——那些留给 parseExpression 查表。
   *
   * @param kind 期望的 Token 种类，例如 punct、ident 或 eof；传错种类会整段规则静默不命中而非报错
   * @param raw 可选原文（如 `)`、`=>`、`|>`）：省略表示只判种类，传空串也是一次有效比较（punct 永不空串）
   * @returns 是否命中；false 不代表源码非法，通常只是让调用方走另一条产生式分支
   */
  function at(kind: Token['kind'], raw?: string): boolean {
    const t = peek();
    return t.kind === kind && (raw === undefined || t.raw === raw);
  }
  /**
   * 消费一枚 Token 并把游标前移一格，与 spanFrom 配对使用：先吃 Token，再用"上一枚的终点"收尾区间。
   * 与 peek 的关键差别是不做越界回落——`tokens[pos++]` 冲出序列会得到 undefined，
   * 紧跟其后的 `.span` 访问当场抛 TypeError。因此调用方必须先经 at/peek 确认命中（各 parse 规则都遵守），
   * eof 之所以永不被消费：中缀循环遇非 punct 即 break，前缀分支遇 eof 直接报错返回。
   *
   * @returns 被消费的那枚 Token（含 kind/raw/value/span）；调用方负责其后是否需要 enter/exit 与 expectPunct
   */
  function advance(): Token { return tokens[pos++]; }
  /**
   * 记录一条编译期诊断（§13.2 规则 5 的 Diagnostic 通道；运行期 ExpressionError 与本层无关）。
   * 核心不变量是 aborted 门：第一条诊断写完后本函数永久变为空操作，于是整个 parse 只留下首错——
   * 这不是偷懒的错误恢复，而是四端一致性的要求（§18.5）：错误序列若随实现细节浮动，golden vectors 无法逐条对账。
   * 注意它只负责"别再记"，不负责让调用链停下：各 parse 函数靠返回 null 逐层上抛，
   * 因此同一处语法错误在递归里被反复"尝试上报"也只有一条诊断落地。
   * 唯一绕过本入口的写点是 parseTemplate：它把槽内重入词法得到的诊断整批 push 进 diagnostics 并手动置 aborted。
   * 严重级别不传，取默认 error——本层没有 warning 级语法诊断（SEM_IMPRECISE_LITERAL 那类告警归 §5.4.1 语义层）。
   *
   * @param code 附录 E 内的错误码；阶段须与附录 E 的阶段列自洽——本层不做运行时校验，错位只会被逐码用例对账暴露
   * @param phase 诊断阶段（lex/parse/semantic 三值），供 §13.3 可观测性字段与编辑器分区展示使用
   * @param message 面向开发者的脱敏消息（§13.2 规则 1），只可嵌源码文本如 Token 原文，不得带上下文值
   * @param span 区间归属，取值域由附录 E 第 5 列逐码冻结（token/node/stage/whole）；
   *             归属选错时 §4.4.1 不变量 3 依旧成立、编译不报错，只有逐码用例能发现（§13.2 规则 9）
   */
  function fail(code: Parameters<typeof makeDiagnostic>[0], phase: 'lex' | 'parse' | 'semantic', message: string, span: SourceSpan): void {
    if (aborted) return;
    aborted = true;
    diagnostics.push(makeDiagnostic(code, phase, message, { span }));
  }
  /**
   * 消耗型断言：要求当前位置是原文为 raw 的 punct，命中即前进一格，否则报 PARSE_EXPECTED_TOKEN。
   * 服务对象是结构闭合点与分隔点——`)`、`]`、`}`、`:`——附录 E 把该码的区间归属冻结为 token，
   * 故诊断区间取"实际看到的那枚 Token"而非期望位置，编辑器才能把波浪线画在用户写错的地方。
   * 刻意不做错误恢复（不插入虚拟 Token、不回退重试）：本层的产物要进 AST 并被 §4.4.2 重校验，
   * 补出来的形状合法的错树比直接失败更危险；失败后调用方必须立即 return null 把错误上抛。
   *
   * @param raw 期望的运算符或分隔符原文，取值是词法层 punct 集合中的成员（本文件实际用到 `)`、`]`、`}`、`:`）；
   *             传错的字符只会让断言恒不命中，报出的 expected 文本正是调用方声明的这一枚
   * @returns 是否成功消费：true 表示游标已越过该 Token，可继续后续产生式；false 表示诊断已记录且 aborted 已置真
   */
  function expectPunct(raw: string): boolean {
    if (at('punct', raw)) { advance(); return true; }
    fail('PARSE_EXPECTED_TOKEN', 'parse', `expected '${raw}'`, peek().span);
    return false;
  }
  /**
   * 用"给定起点 + 上一枚已消费 Token 的终点"拼出一段区间（§4.2：end 排他；§4.4.1 不变量 3 要求子区间被父区间包含）。
   * 前置条件有二：至少一枚 Token 已被 advance 消费，且 `pos-1` 正是本构造的最后一枚——各规则严格线性推进游标，
   * 所以刚吃完子表达式时该位置就是子表达式末尾。晚一步调用（比如又前瞻了一枚）会让区间多出别人的尾巴。
   * 模板槽重入解析期间 tokens 被换成子流（见 parseWithTokens），但 pos 在 parseTemplate 里成对保存与恢复，
   * 因此拼出的区间始终属外层源码流；子构造自己的区间取自子 Token，两侧不会串位。
   *
   * @param start 区间起点，惯例取本构造首 Token 的 span.start（运算符、`{`、或左侧操作数的起点）
   * @returns 覆盖本构造的 SourceSpan；调用时机不对时表现为终点少算或多算一整枚 Token，编译不报错但 Span 对不上
   */
  function spanFrom(start: SourceSpan['start']): SourceSpan {
    const prev = tokens[pos - 1];
    return { start, end: prev.span.end };
  }
  /**
   * 递归闸门（Pratt 每下一层构造就调一次）：深度加一，超过 limits.maxDepth 立刻报 PARSE_DEPTH_LIMIT 并返回 false。
   * §4.2.6 明确要求解析深度预算在词法/解析层生效、不得推到解释器——解释器的控制点只在执行期运行，
   * 防不住"配置期编译一条深嵌套表达式"这类解析期 DoS；附录 E 把该码的区间归属冻结为 whole，故此处传整段源码区间。
   * 与词法层模板 `${` 的深度判定共用同一个 maxDepth 常量但各自独立计数：两条链合起来才覆盖全部嵌套形态。
   * 细节：失败时深度已被加过一格且不再回退，因为整棵解析随即沿 null 上抛终止，残留值无人再读；
   * 调用方拿到 false 必须直接 return null，且不执行配对的 exit（那一层并未成功下探）。
   *
   * @returns 是否允许继续下探：true 表示本层已计入深度、须与一次 exit 配对；false 表示诊断已记录且本层应立刻失败
   */
  function enter(): boolean {
    depth++;
    if (depth > limits.maxDepth) {
      fail('PARSE_DEPTH_LIMIT', 'parse', 'parse recursion depth exceeded', wholeSpan);
      return false;
    }
    return true;
  }
  /**
   * 递归闸门出栈：深度减一，与 enter 严格配对。
   * 为什么不像常规做法那样在每个构造外层套 try/finally：本文件的成功路径都在拿到子节点后立即 exit，
   * 失败路径要么在 enter 之前就已 return，要么由 parseExpression 唯一的那处 finally 兜住——
   * 逐个构造加 finally 只会让每条规则多出同样的样板，换不来更准的计数。
   * 风险要如实记下：新增规则若忘记配对 exit，depth 会单向累积，外层构造可能在远未越界时就被判
   * PARSE_DEPTH_LIMIT；模板槽重入解析共享同一个计数器，所以子解析里的不配对同样污染外层。
   */
  function exit(): void { depth--; }

  /**
   * 把一枚 ident Token 变成 `Identifier` 节点（§4.4 十三种 kind 之一），是裸名与命名空间根的唯一构造点。
   * 名字取词法层 NFKC 规范化后的 value、raw 仅兜底（§4.2.2 把规范化冻结在词法层这一个入口），
   * 于是组合序列与预组合形式在 AST 上是同一个名字，函数名与命名空间根的后续比对才有可比性；
   * 取值链用 `value ?? raw` 而非直接 raw：ident 的 value 恒存在，raw 是规范化前的原文，两者不同形。
   * 本函数不判任何东西：未知名（§5.4.1 步骤 3/5）、与保留名或命名空间同名（SEM_RESERVED_NAME、
   * SEM_AMBIGUOUS_BINDING）、函数是否存在（§7.3）都在语义层——Parser 拿不到 registry 与 ScopeProvider。
   *
   * @param t 词法层的 ident Token；kind 必须为 ident，传 keyword 会把保留字原文当普通名字建节点（上游已拦）
   * @returns 携带源码区间与规范化名字的 Identifier 节点，id 现场申请、与 Token 无对应关系（§4.4.1 不变量 8）
   */
  function identifierFrom(t: Token): IdentifierNode {
    return { kind: 'Identifier', id: nextId(), name: String(t.value ?? t.raw), span: t.span };
  }

  // ---------- 前缀 ----------

  /**
   * 前缀/原子解析（Pratt 的 nud 一侧）：先产出一个表达式的最小起始节点，再由 parseExpression 继续吃中缀。
   * 覆盖 §4.4 产生式的原子形态：数字、字符串、模板字面量、true/false/null/undefined 四个关键字面量、标识符、
   * 一元 `!` `+` `-`、`await`、括号分组、单参与多参箭头、数组、对象。
   * 两处需要超越一步的判别：ident 后紧跟 `=>` 时按单参箭头处理（此时游标停在 `=>` 上，参数 Token 由实参交出，
   * 故 parseArrow 的区间起点是标识符而非箭头）；`(` 需借 matchParen 找配对位置再看其后是否 `=>`，
   * 因为"分组"与"多参参数表"在第一步完全同形，猜不中就直接按分组走，让缺括号在结构处报错。
   * 括号分组与数组元素、对象值一律以 minPrec 6 下钻，即"吃到本层为止"，`(a |> f)` 因此能整枚进括号；
   * 分组结果把节点 id 记入 parenthesized——这是 `??` 混用禁令与管道扁平区分"同层/括号内"的唯一依据。
   * 失败码：表达式位置出现 punct/eof 报 PARSE_UNEXPECTED_TOKEN 或 PARSE_EXPECTED_TOKEN、
   * 保留字出现在表达式位报 LEX_RESERVED_WORD（§4.2.2 全集冻结）、await 不在 async-read 报 ASYNC_NOT_ALLOWED（§10.1）、
   * 子层越界报 PARSE_DEPTH_LIMIT。`undefined` 关键字构造的 Literal 其 value 键存在且值为 undefined（§4.4.2 第 ① 项特例）。
   *
   * @returns 起始节点（Literal/Identifier/Template/Unary/Await/ArrowFunction/Array/Object/括号内原节点）；
   *          任一诊断命中都返回 null，调用方据此上抛——绝不返回半构造对象（§4.4.1 不变量 2）
   */
  function parsePrefix(): ExpressionNode | null {
    const t = peek();
    if (t.kind === 'number') {
      advance();
      return { kind: 'Literal', id: nextId(), value: t.value as number, span: t.span };
    }
    if (t.kind === 'string') {
      advance();
      return { kind: 'Literal', id: nextId(), value: t.value as string, span: t.span };
    }
    if (t.kind === 'keyword') {
      if (t.raw === 'true' || t.raw === 'false' || t.raw === 'null' || t.raw === 'undefined') {
        advance();
        const value = t.raw === 'true' ? true : t.raw === 'false' ? false : t.raw === 'null' ? null : undefined;
        return { kind: 'Literal', id: nextId(), value, span: t.span };
      }
      if (t.raw === 'await') {
        advance();
        if (profile !== 'async-read') {
          fail('ASYNC_NOT_ALLOWED', 'semantic', 'await is only allowed in the async-read profile', t.span);
          return null;
        }
        if (!enter()) return null;
        const arg = parseExpression(UNARY_PREC);
        exit();
        if (!arg) return null;
        return { kind: 'Await', id: nextId(), argument: arg, span: spanFrom(t.span.start) };
      }
      if (t.raw === 'const') {
        return parseBindingDecl(t, 'Let', 'const');
      }
      if (t.raw === 'throw') {
        advance();
        if (!enter()) return null;
        const value = parseExpression(ASSIGN_PREC);
        exit();
        if (!value) return null;
        return { kind: 'Throw', id: nextId(), value, span: spanFrom(t.span.start) };
      }
      // 其余保留字不得出现在表达式位置（§4.2.2）
      fail('LEX_RESERVED_WORD', 'lex', `reserved word '${t.raw}' cannot be used here`, t.span);
      return null;
    }
    if (t.kind === 'ident') {
      const identName = String(t.value ?? t.raw);
      // 上下文关键字（1.3.0）：let 仅当后随标识符时按声明解析（不进入 RESERVED_WORDS，旧标识符 let 仍合法）；
      // while 仅当后随 '(' 时按循环解析；try 仅当后随 '{' 时按 try/catch 解析。
      if (identName === 'let' && tokens[pos + 1]?.kind === 'ident') {
        return parseBindingDecl(t, 'Var', 'let');
      }
      if (identName === 'while' && tokens[pos + 1]?.kind === 'punct' && tokens[pos + 1].raw === '(') {
        return parseWhile(t);
      }
      if (identName === 'try' && tokens[pos + 1]?.kind === 'punct' && tokens[pos + 1].raw === '{') {
        return parseTry(t);
      }
      // 单参箭头：x => body
      if (tokens[pos + 1]?.kind === 'punct' && tokens[pos + 1].raw === '=>') {
        advance(); // 吃掉参数标识符，pos 停在 =>
        return parseArrow([t], t.span.start);
      }
      advance();
      return identifierFrom(t);
    }
    if (t.kind === 'template') {
      advance();
      return parseTemplate(t);
    }
    if (t.kind === 'punct') {
      if (t.raw === '(') {
        // 括号分组 或 多参箭头（向前看匹配 ')' 后是否 '=>'）
        const close = matchParen(pos);
        if (close !== -1 && tokens[close + 1]?.kind === 'punct' && tokens[close + 1].raw === '=>') {
          return parseParenArrow(pos, close);
        }
        advance();
        if (!enter()) return null;
        const inner = parseExpression(ASSIGN_PREC);
        exit();
        if (!inner) return null;
        if (!expectPunct(')')) return null;
        parenthesized.add(inner.id);
        return inner;
      }
      if (t.raw === '!') {
        advance();
        if (!enter()) return null;
        const arg = parseExpression(UNARY_PREC);
        exit();
        if (!arg) return null;
        return { kind: 'Unary', id: nextId(), operator: '!', argument: arg, span: spanFrom(t.span.start) };
      }
      if (t.raw === '+' || t.raw === '-') {
        advance();
        if (!enter()) return null;
        const arg = parseExpression(UNARY_PREC);
        exit();
        if (!arg) return null;
        return { kind: 'Unary', id: nextId(), operator: t.raw as '+' | '-', argument: arg, span: spanFrom(t.span.start) };
      }
      if (t.raw === '[') {
        advance();
        const elements: ExpressionNode[] = [];
        if (!at('punct', ']')) {
          for (;;) {
            if (!enter()) return null;
            const el = parseExpression(ASSIGN_PREC);
            exit();
            if (!el) return null;
            elements.push(el);
            if (at('punct', ',')) { advance(); if (at('punct', ']')) break; continue; }
            break;
          }
        }
        if (!expectPunct(']')) return null;
        return { kind: 'Array', id: nextId(), elements, span: spanFrom(t.span.start) };
      }
      if (t.raw === '{') {
        // 1.3.0：`{` 既可能是对象字面量也可能是块语句（`{ let x = 1; return x }`）。
        // 判据看花括号后两枚 Token：const/return/throw 关键字（且非 `key:` 形态）或「标识符 + 非 ':' 第二枚」
        // 一律按块解析，其余保持对象字面量——旧写法 `{ a: 1 }`、`{ [k]: v }`、`{ 'k': v }`、`{}` 全部不受影响。
        if (isBlockStart()) return parseBlock(true);
        return parseObject();
      }
      fail('PARSE_UNEXPECTED_TOKEN', 'parse', `unexpected token '${t.raw}'`, t.span);
      return null;
    }
    if (t.kind === 'eof') {
      fail('PARSE_EXPECTED_TOKEN', 'parse', 'expected an expression', t.span);
      return null;
    }
    fail('PARSE_UNEXPECTED_TOKEN', 'parse', `unexpected token '${t.raw}'`, t.span);
    return null;
  }

  /**
   * 从 `(` 位置找匹配 `)`（token 级；模板已在词法层整体成 Token，无需处理字符串）。
   * 用途只有一个：为 parsePrefix 区分"(a + b) 分组"与"(a, b) => 多参箭头"——两者首字符相同，单步前瞻判不出来。
   * 只在 Token 层数括号，不进内容：字符串与模板都已是一枚 Token，其中的花括号/圆括号不会干扰计数，
   * 因此无需重复词法层的状态机；撞到 eof 立即停，避免在无界 Token 流上空转。
   * 纯前瞻：绝不移动游标 pos，也未消费的构造不留痕迹，所以箭头猜测失败可以零成本回退到分组路径。
   *
   * @param open `(` 在 tokens 中的下标（当前即 pos）；传非 `(` 的位置不会报错，只是计数从 0 起、
   *             可能把后续第一个 `)` 当配对而得到错误结论，故调用点固定传 `(` 所在下标
   * @returns 配对 `)` 的下标；未闭合或撞到 eof 返回 -1。返回 -1 时本函数不报错——
   *          缺右括号交给后续 expectPunct 在结构处报 PARSE_EXPECTED_TOKEN，消息更贴近用户写的地方
   */
  function matchParen(open: number): number {
    let d = 0;
    for (let i = open; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.kind === 'punct' && t.raw === '(') d++;
      else if (t.kind === 'punct' && t.raw === ')') { d--; if (d === 0) return i; }
      else if (t.kind === 'eof') break;
    }
    return -1;
  }

  /**
   * 构造 `ArrowFunction` 节点：参数 Token 已由调用方交出，本函数负责校验参数、消费 `=>`、解析体（§4.3 箭头约束）。
   * 前置条件是游标正停在 `=>` 上：单参形态由 parsePrefix 吃掉标识符后落下，多参形态由 parseParenArrow 把 pos 跳到这里，
   * 因而 `start` 形参存在的意义就是让 span 覆盖到第一个参数（或左括号）而不是从箭头起算。
   * 参数只允许简单标识符：非 ident 一律拒绝，保留字按 §4.2.2 报 LEX_RESERVED_WORD、其余形态报 PARSE_EXPECTED_TOKEN。
   * 解构、默认值、类型标注、剩余参数在本 DSL 中不存在（§4.4 的 ArrowFunctionNode 只有 params: string[]），
   * 遇到即视为语法非法，不做"接受后忽略"。参数名同样取 NFKC 规范化值，与 identifierFrom 同源以便绑定比对。
   * 刻意不判两件事：箭头出现在哪儿才合法（依赖函数元数据 higherOrder，§6.5）与参数是否遮蔽命名空间/外层参数
   * （依赖 ScopeProvider，§4.2.2、ADR-0002 第 5 条）——两者都在语义层出 LAMBDA_NOT_ALLOWED / SEM_AMBIGUOUS_BINDING，
   * 本层既无 registry 也无 scope，硬判会造成"文档说 A 实现说 B"的分叉。
   * 体以 minPrec 6 解析，故 `x => x |> f`、`x => a ? b : c` 整体归箭头所有；深度经 enter/exit 计入 maxDepth。
   *
   * @param paramTokens 参数 Token 序列，可空（`() => x`）；调用方已按逗号拆好，本函数不再处理分隔符
   * @param start 可选的节点起点：多参形态传 `(` 的位置、单参形态传参数标识符的位置；省略则取当前 `=>` 的位置，
   *              传错会让箭头 span 不覆盖参数，违反 §4.4.1 不变量 3 的包含关系
   * @returns 参数名列表、体、区间齐备的 ArrowFunctionNode；参数非法、深度越界或体解析失败返回 null
   */
  function parseArrow(paramTokens: Token[], start?: SourceSpan['start']): ExpressionNode | null {
    const arrowStart = start ?? peek().span.start;
    const params: string[] = [];
    for (const pt of paramTokens) {
      if (pt.kind !== 'ident') {
        fail(pt.kind === 'keyword' ? 'LEX_RESERVED_WORD' : 'PARSE_EXPECTED_TOKEN',
          pt.kind === 'keyword' ? 'lex' : 'parse',
          'arrow parameters must be simple identifiers', pt.span);
        return null;
      }
      params.push(String(pt.value ?? pt.raw));
    }
    advance(); // =>
    if (!enter()) return null;
    const body = parseExpression(ASSIGN_PREC);
    exit();
    if (!body) return null;
    const node: ArrowFunctionNode = { kind: 'ArrowFunction', id: nextId(), params, body, span: spanFrom(arrowStart) };
    return node;
  }

  /**
   * 多参箭头 `(a, b) => 体` 的参数表拆解：把 `(` 与 `)` 之间的 Token 切成序列再整枚交给 parseArrow（§4.3）。
   * 前置条件由调用方保证：matchParen 已确认 close 是配对 `)`，且 close 之后紧跟 `=>`；本函数不再重复前瞻。
   * 空参数表 `() => x` 走同一条路径（序列为空，parseArrow 直接消费箭头），因此 params 可为空数组。
   * 逗号只当分隔符处理，不校验相邻 Token 的种类：形状合法性统一在 parseArrow 一处判定，
   * 免得同一个错参数在两个函数里报出不同码、进而打乱四端的诊断序列（§18.5）。
   * 结构要求写死为"参数段结束时游标恰好落在 close"：因此 `(a, b,) => x` 这类尾随逗号、
   * `(a b) => x` 这类漏逗号都会命中 PARSE_EXPECTED_TOKEN，而不是被静默接受或静默丢弃。
   * 游标用 `pos = close + 1` 直跳到箭头而非逐格 advance：参数表尚未确认合法，提前消费会让失败路径的游标语义含混。
   *
   * @param open `(` 在 tokens 中的下标，同时提供节点 span 起点（让区间覆盖参数表而非从箭头起）
   * @param close matchParen 给出的配对 `)` 下标；参数段与它不等即判非法，故它同时充当"应当在此收尾"的哨兵
   * @returns ArrowFunction 节点；参数表形状非法或 parseArrow 失败返回 null，诊断由 fail 记录且不重复上报
   */
  function parseParenArrow(open: number, close: number): ExpressionNode | null {
    const paramTokens: Token[] = [];
    let i = open + 1;
    if (!(tokens[i]?.kind === 'punct' && tokens[i].raw === ')')) {
      for (;;) {
        const t = tokens[i];
        if (!t || t.kind === 'eof') { fail('PARSE_EXPECTED_TOKEN', 'parse', 'expected arrow parameter', peek().span); return null; }
        paramTokens.push(t);
        i++;
        if (tokens[i]?.kind === 'punct' && tokens[i].raw === ',') { i++; continue; }
        break;
      }
    }
    if (i !== close) { fail('PARSE_EXPECTED_TOKEN', 'parse', 'expected ) after arrow parameters', tokens[i]?.span ?? peek().span); return null; }
    const start = tokens[open].span.start;
    pos = close + 1; // 跳到 =>
    return parseArrow(paramTokens, start);
  }

  /**
   * 绑定声明表达式（1.2.0 const → Let；1.3.0 let → Var）：`const|let name = value ; body`。
   * 游标停在关键字 Token 上（尚未消费），本函数消费它到 body 末尾，产出 Let 或 Var 节点。
   * 值侧与续体侧都以最低优先级 ASSIGN_PREC 下钻（`let x = 1; x = x + 1` 的续体是赋值表达式）；
   * `;` 不是运算符，中缀循环自然在它处停下。名字只允许简单标识符（保留字作名报 LEX_RESERVED_WORD）。
   *
   * @param t 当前关键字 Token（const 为 keyword，let 为 ident），未消费；span.start 作节点区间起点
   * @param kind 产出的节点类型：const → 'Let'（不可变），let → 'Var'（可变）
   * @param keyword 关键字原文，只用于诊断消息
   * @returns Let/Var 节点；名字非法、缺 '=' / ';'、值或续体解析失败、深度越界时返回 null
   */
  function parseBindingDecl(t: Token, kind: 'Let' | 'Var', keyword: string): ExpressionNode | null {
    advance(); // const / let
    const nameTok = peek();
    if (nameTok.kind !== 'ident') {
      if (nameTok.kind === 'keyword') {
        fail('LEX_RESERVED_WORD', 'lex', `reserved word '${nameTok.raw}' cannot be a binding name`, nameTok.span);
      } else {
        fail('PARSE_EXPECTED_TOKEN', 'parse', `expected identifier after ${keyword}`, nameTok.span);
      }
      return null;
    }
    advance();
    const name = String(nameTok.value ?? nameTok.raw);
    if (!expectPunct('=')) return null;
    if (!enter()) return null;
    const value = parseExpression(ASSIGN_PREC);
    exit();
    if (!value) return null;
    if (!expectPunct(';')) return null;
    if (!enter()) return null;
    const body = parseExpression(ASSIGN_PREC);
    exit();
    if (!body) return null;
    return { kind, id: nextId(), name, value, body, span: spanFrom(t.span.start) };
  }

  /**
   * `{ ... }` 是否应按块语句解析（1.3.0）。只看 `{` 后的两枚 Token，保持所有合法对象字面量旧行为：
   * - `{` 后是 const/return/throw 关键字且再后一枚不是 ':' → 块（`{ const: 1 }` 仍走对象字面量报保留字错）；
   * - `{` 后是标识符且再后一枚不是 ':' → 块（覆盖 let 声明、赋值语句、表达式语句、while/try、嵌套块）；
   * - 其余（`}`、字符串/数字/计算键、`true` 等字面量关键字）→ 对象字面量。
   * `{ let: 1 }`、`{ a: 1 }` 等旧对象写法因此全部保持原解析路径。
   */
  function isBlockStart(): boolean {
    const t1 = tokens[pos + 1];
    const t2 = tokens[pos + 2];
    if (!t1) return false;
    if (t1.kind === 'keyword' && (t1.raw === 'const' || t1.raw === 'return' || t1.raw === 'throw')) {
      return !(t2 && t2.kind === 'punct' && t2.raw === ':');
    }
    if (t1.kind === 'ident') {
      return !(t2 && t2.kind === 'punct' && t2.raw === ':');
    }
    return false;
  }

  /**
   * 顶层语句序列（1.3.0）：与 parseBlock 同一套折叠规则（自尾向头包成 Let/Var/Seq），差别是
   * ① 顶层不要求 return（末位表达式直接作为续体，末尾分号后缺省为 undefined）；
   * ② `const`/`let` 声明按语句识别（`let x = 1; x = 2; x` → Var(x,1,Seq(Assign(x,2),x))），
   *    与旧语法 `const a = 1; const b = 2; a + b` 产出完全相同的嵌套 Let 树；
   * ③ `return` 仍是保留字，顶层出现即 LEX_RESERVED_WORD（只有块内允许 return）。
   */
  function parseProgram(): ExpressionNode | null {
    type Stmt =
      | { decl: true; mutable: boolean; name: string; value: ExpressionNode; start: SourceSpan['start'] }
      | { decl: false; expr: ExpressionNode };
    const stmts: Stmt[] = [];
    let tail: ExpressionNode | null = null;
    for (;;) {
      const t = peek();
      if (t.kind === 'eof') {
        tail = { kind: 'Literal', id: nextId(), value: undefined, span: t.span };
        break;
      }
      if (t.kind === 'keyword' && t.raw === 'const') {
        const d = parseBlockDecl(false);
        if (!d) return null;
        stmts.push(d);
        continue;
      }
      if (t.kind === 'ident' && String(t.value ?? t.raw) === 'let' && tokens[pos + 1]?.kind === 'ident') {
        const d = parseBlockDecl(true);
        if (!d) return null;
        stmts.push(d);
        continue;
      }
      if (!enter()) return null;
      const e = parseExpression(ASSIGN_PREC);
      exit();
      if (!e) return null;
      if (at('punct', ';')) {
        advance();
        stmts.push({ decl: false, expr: e });
        continue;
      }
      if (at('eof')) {
        tail = e;
        break;
      }
      fail('PARSE_UNEXPECTED_TOKEN', 'parse', `unexpected token '${peek().raw}' after expression`, peek().span);
      return null;
    }
    let acc = tail;
    if (!acc) return null;
    for (let i = stmts.length - 1; i >= 0; i--) {
      const s = stmts[i];
      if (s.decl) {
        acc = {
          kind: s.mutable ? 'Var' : 'Let',
          id: nextId(), name: s.name, value: s.value, body: acc,
          span: { start: s.start, end: acc.span.end },
        };
      } else {
        acc = {
          kind: 'Seq', id: nextId(), first: s.expr, second: acc,
          span: { start: s.expr.span.start, end: acc.span.end },
        };
      }
    }
    return acc;
  }

  /**
   * 块语句（1.3.0）：`{ stmt; ...; return expr }` 折叠为 Let/Var/Seq/While/Try/Throw 的嵌套表达式，
   * 不引入独立的 Block 节点。语句形态：const/let 声明语句（`const x = e;`）、表达式语句（赋值/调用/while/try 等）、
   * 终止语句 `return expr` 或 `throw expr`。`return` 必须是块的最后一条语句（`requireReturn` 为真时强制）；
   * 循环体以 `parseBlock(false)` 解析，不要求 return，空体折叠为字面量 undefined。
   * 折叠规则（自尾向头）：声明语句包成 Let/Var(name, value, 续体)；表达式语句包成 Seq(expr, 续体)；
   * 尾部 return 的值（或 throw 节点）直接作为最内层续体。节点区间按「语句起点到续体终点」计算。
   *
   * @param requireReturn true = 块必须显式 return/throw（普通块与 try/catch 块）；false = 循环体
   * @returns 折叠后的表达式节点；语法错误返回 null（诊断已由 fail 记录）
   */
  function parseBlock(requireReturn: boolean): ExpressionNode | null {
    advance(); // {
    type BlockStmt =
      | { decl: true; mutable: boolean; name: string; value: ExpressionNode; start: SourceSpan['start'] }
      | { decl: false; expr: ExpressionNode };
    const stmts: BlockStmt[] = [];
    let tail: ExpressionNode | null = null;
    for (;;) {
      const t = peek();
      if (t.kind === 'eof') {
        fail('PARSE_UNEXPECTED_TOKEN', 'parse', 'unterminated block', t.span);
        return null;
      }
      if (t.kind === 'punct' && t.raw === '}') {
        const close = advance();
        if (requireReturn) {
          fail('PARSE_EXPECTED_TOKEN', 'parse', 'expected return at the end of block', close.span);
          return null;
        }
        tail = { kind: 'Literal', id: nextId(), value: undefined, span: close.span };
        break;
      }
      if (t.kind === 'keyword' && t.raw === 'const') {
        const d = parseBlockDecl(false);
        if (!d) return null;
        stmts.push(d);
        continue;
      }
      if (t.kind === 'ident' && String(t.value ?? t.raw) === 'let' && tokens[pos + 1]?.kind === 'ident') {
        const d = parseBlockDecl(true);
        if (!d) return null;
        stmts.push(d);
        continue;
      }
      if (t.kind === 'keyword' && t.raw === 'return') {
        if (!requireReturn) {
          fail('PARSE_UNEXPECTED_TOKEN', 'parse', 'return is only allowed at the end of a block', t.span);
          return null;
        }
        advance();
        if (!enter()) return null;
        const v = parseExpression(ASSIGN_PREC);
        exit();
        if (!v) return null;
        if (at('punct', ';')) advance();
        if (!at('punct', '}')) {
          fail('PARSE_UNEXPECTED_TOKEN', 'parse', 'unexpected token after return', peek().span);
          return null;
        }
        advance(); // }
        tail = v;
        break;
      }
      if (t.kind === 'keyword' && t.raw === 'throw') {
        advance();
        if (!enter()) return null;
        const v = parseExpression(ASSIGN_PREC);
        exit();
        if (!v) return null;
        if (at('punct', ';')) advance();
        if (!at('punct', '}')) {
          fail('PARSE_UNEXPECTED_TOKEN', 'parse', 'unexpected token after throw', peek().span);
          return null;
        }
        advance(); // }
        tail = { kind: 'Throw', id: nextId(), value: v, span: spanFrom(t.span.start) };
        break;
      }
      if (!enter()) return null;
      const e = parseExpression(ASSIGN_PREC);
      exit();
      if (!e) return null;
      if (at('punct', '}') && e.kind === 'Throw') {
        // 以 throw 表达式收尾（如括号包裹或三元分支产出 Throw）
        advance();
        tail = e;
        break;
      }
      if (at('punct', ';')) {
        advance();
        stmts.push({ decl: false, expr: e });
        continue;
      }
      if (at('punct', '}') && !requireReturn) {
        stmts.push({ decl: false, expr: e });
        continue;
      }
      fail('PARSE_EXPECTED_TOKEN', 'parse', "expected ';' after statement", peek().span);
      return null;
    }
    let acc = tail;
    if (!acc) return null;
    for (let i = stmts.length - 1; i >= 0; i--) {
      const s = stmts[i];
      if (s.decl) {
        acc = {
          kind: s.mutable ? 'Var' : 'Let',
          id: nextId(), name: s.name, value: s.value, body: acc,
          span: { start: s.start, end: acc.span.end },
        };
      } else {
        acc = {
          kind: 'Seq', id: nextId(), first: s.expr, second: acc,
          span: { start: s.expr.span.start, end: acc.span.end },
        };
      }
    }
    return acc;
  }

  /** 块内声明语句：`const|let ident = expr ;`（不含续体，续体由 parseBlock 折叠）。 */
  function parseBlockDecl(mutable: boolean): { decl: true; mutable: boolean; name: string; value: ExpressionNode; start: SourceSpan['start'] } | null {
    const kw = advance(); // const / let
    const nameTok = peek();
    if (nameTok.kind !== 'ident') {
      if (nameTok.kind === 'keyword') {
        fail('LEX_RESERVED_WORD', 'lex', `reserved word '${nameTok.raw}' cannot be a binding name`, nameTok.span);
      } else {
        fail('PARSE_EXPECTED_TOKEN', 'parse', `expected identifier after ${mutable ? 'let' : 'const'}`, nameTok.span);
      }
      return null;
    }
    advance();
    const name = String(nameTok.value ?? nameTok.raw);
    if (!expectPunct('=')) return null;
    if (!enter()) return null;
    const value = parseExpression(ASSIGN_PREC);
    exit();
    if (!value) return null;
    if (!expectPunct(';')) return null;
    return { decl: true, mutable, name, value, start: kw.span.start };
  }

  /** while 循环表达式：`while ( test ) { statements }`（循环体按 parseBlock(false) 解析）。 */
  function parseWhile(t: Token): ExpressionNode | null {
    advance(); // while
    if (!expectPunct('(')) return null;
    if (!enter()) return null;
    const test = parseExpression(ASSIGN_PREC);
    exit();
    if (!test) return null;
    if (!expectPunct(')')) return null;
    if (!at('punct', '{')) {
      fail('PARSE_EXPECTED_TOKEN', 'parse', "expected '{' after while condition", peek().span);
      return null;
    }
    const body = parseBlock(false);
    if (!body) return null;
    return { kind: 'While', id: nextId(), test, body, span: spanFrom(t.span.start) };
  }

  /** try/catch 表达式：`try { ... } catch ( e ) { ... }`（两块都要求 return/throw 收尾）。 */
  function parseTry(t: Token): ExpressionNode | null {
    advance(); // try
    if (!at('punct', '{')) {
      fail('PARSE_EXPECTED_TOKEN', 'parse', "expected '{' after try", peek().span);
      return null;
    }
    const body = parseBlock(true);
    if (!body) return null;
    const catchTok = peek();
    if (!(catchTok.kind === 'ident' && String(catchTok.value ?? catchTok.raw) === 'catch')) {
      fail('PARSE_EXPECTED_TOKEN', 'parse', "expected 'catch' after try block", catchTok.span);
      return null;
    }
    advance();
    if (!expectPunct('(')) return null;
    const nameTok = peek();
    if (nameTok.kind !== 'ident') {
      if (nameTok.kind === 'keyword') {
        fail('LEX_RESERVED_WORD', 'lex', `reserved word '${nameTok.raw}' cannot be a binding name`, nameTok.span);
      } else {
        fail('PARSE_EXPECTED_TOKEN', 'parse', 'expected identifier in catch clause', nameTok.span);
      }
      return null;
    }
    advance();
    const catchName = String(nameTok.value ?? nameTok.raw);
    if (!expectPunct(')')) return null;
    if (!at('punct', '{')) {
      fail('PARSE_EXPECTED_TOKEN', 'parse', "expected '{' after catch clause", peek().span);
      return null;
    }
    const handler = parseBlock(true);
    if (!handler) return null;
    return { kind: 'Try', id: nextId(), body, catchName, handler, span: spanFrom(t.span.start) };
  }

  /**
   * 对象字面量 `{ ... }` → `Object` 节点（§4.3"仅显式属性"）：无方法简写、无展开、无赋值 shorthand，
   * 这些形态在 §4.4 的 ObjectPropertyNode 里没有对应槽位，出现即由键分支的兜底报 PARSE_EXPECTED_TOKEN。
   * 键的四条合法路径：`[expr]` 计算键（computed 置真，键本身是任意表达式节点）、ident、string、number；
   * keyword 单独报 LEX_RESERVED_WORD（§4.2.2 保留字不得作键名），值侧强制要求 `:`，缺失即 PARSE_EXPECTED_TOKEN。
   * ident 与 string 键取 NFKC 规范化后的文本作 StaticKey（§4.2.2 的规范化入口），number 键走宿主 String 取文本——
   * 这是现状偏差：§9.1 规则 2 与附录 A.7 把数字→文本唯一入口冻结为 numberFormat 的 numberToString，
   * 本层未调用它，极端量级（指数阈值两侧）的数字键文本可能与执行期分叉；本轮只补注释，不改代码。
   * 允许尾随逗号（`{ a: 1, }` 合法）：循环在吃到逗号后若下一 Token 即 `}` 就收尾；空对象产出空 properties。
   * 不判属性数上限（maxObjectProperties 在 §9.1 值校验侧执行）也不判危险键名（§7.2.3 编译期安全阶段，
   * 词法/语法阶段不产出 UNSAFE_PROPERTY），计算键的求值类型约束同样留给 §7.2.3 与执行期二次校验。
   *
   * @returns Object 节点，properties 元素的 span 覆盖"键起点到该属性最后一个 Token"；
   *          键、冒号、值或闭合花括号任一处失败返回 null
   */
  function parseObject(): ExpressionNode | null {
    const start = advance().span.start; // {
    const properties: ObjectPropertyNode[] = [];
    if (!at('punct', '}')) {
      for (;;) {
        const kt = peek();
        let key: ObjectPropertyNode['key'];
        let computed = false;
        const keyStart = kt.span.start;
        if (kt.kind === 'punct' && kt.raw === '[') {
          advance();
          if (!enter()) return null;
          const k = parseExpression(ASSIGN_PREC);
          exit();
          if (!k) return null;
          if (!expectPunct(']')) return null;
          key = k;
          computed = true;
        } else if (kt.kind === 'ident') {
          advance();
          key = { kind: 'StaticKey', value: String(kt.value ?? kt.raw).normalize('NFKC') };
        } else if (kt.kind === 'string') {
          advance();
          key = { kind: 'StaticKey', value: String(kt.value).normalize('NFKC') };
        } else if (kt.kind === 'number') {
          advance();
          key = { kind: 'StaticKey', value: String(kt.value) };
        } else if (kt.kind === 'keyword') {
          fail('LEX_RESERVED_WORD', 'lex', `reserved word '${kt.raw}' cannot be a property key`, kt.span);
          return null;
        } else {
          fail('PARSE_EXPECTED_TOKEN', 'parse', 'expected property key', kt.span);
          return null;
        }
        if (!expectPunct(':')) return null;
        if (!enter()) return null;
        const value = parseExpression(ASSIGN_PREC);
        exit();
        if (!value) return null;
        const prev = tokens[pos - 1];
        properties.push({ key, value, computed, span: { start: keyStart, end: prev.span.end } });
        if (at('punct', ',')) { advance(); if (at('punct', '}')) break; continue; }
        break;
      }
    }
    if (!expectPunct('}')) return null;
    return { kind: 'Object', id: nextId(), properties, span: spanFrom(start) };
  }

  // ---------- 模板展开（§4.2.4：槽内按完整表达式词法并重入） ----------

  /**
   * 把词法层整枚留下的 template Token 展开成 `Template` 节点，落实 §4.2.4「槽内按完整表达式词法并重入」。
   * 两步走：沿 raw（含两侧反引号）扫文本段并就地烹煮转义——`uXXXX` 与字符串同一合法集，反引号在此合法；
   * 遇 `${` 时用 findSlotEnd 定出槽体在 raw 内的边界，换算成全文绝对偏移后带 range 重入 lex，
   * 槽内词法一旦有诊断就整批并入并中止（词法错误不该被"再当表达式试试"掩盖，且 fail 的 aborted 门不参与这条通道）。
   * 转义兜底分支 `map[e] ?? e` 在合法输入下不可达：非法转义已由 scanTemplate 报 LEX_INVALID_ESCAPE 拦在词法层，
   * 走到这里说明上游漏判——它会把反斜杠静默丢掉，与 §4.2.4"禁止静默丢弃反斜杠"的口径相悖，故只作兜底不作语义。
   * 子解析共享同一 id 工厂、aborted、diagnostics 与 depth，只临时替换 tokens/pos（见 parseWithTokens）：
   * 深度游标不重置，否则 maxDepth 会被 `${}` 嵌套绕过（§4.2.6）；pos 成对保存恢复以保证外层区间拼接不错位。
   * 现状偏差：子解析只取一个表达式，闭合花括号之前剩余的 Token 不复查（parse 末尾的 eof 校验只看外层 Token 流），
   * 因此 `${a b}` 这类槽内多余尾随内容在本层静默取首个表达式，已按实际行为记录、不在本轮改动。
   * parts 的形态：无槽模板产出一段 Text；槽前文本为空则不产出空 Text（`${x}` 直接以 Expression 起头）；
   * 但整枚模板至少产出一段——空模板也留下一段空 Text，以保证 §4.4.3 的节点计数与序列化形状唯一。
   *
   * @param t kind 为 template 的 Token：raw 提供含反引号的原文、span.start.offset 提供 raw 下标到全文下标的换算基准，
   *          两者不同尺会让槽内 Token 的 Span 漂移到别的构造上
   * @returns Template 节点（span 直接沿用 Token.span，子节点区间由重入词法给出）；
   *          槽内词法或语法失败返回 null，此时诊断已并入输出且 aborted 已置真
   */
  function parseTemplate(t: Token): ExpressionNode | null {
    const raw = t.raw; // 含两侧反引号
    const base = t.span.start.offset;
    const parts: TemplateNode['parts'] = [];
    let i = 1; // 跳过开反引号
    let text = '';
    const end = raw.length - 1;
    while (i < end) {
      const ch = raw[i];
      if (ch === '\\') {
        const e = raw[i + 1];
        if (e === 'u') {
          text += String.fromCharCode(parseInt(raw.slice(i + 2, i + 6), 16));
          i += 6;
        } else {
          const map: Record<string, string> = {
            '\\': '\\', '\'': '\'', '"': '"', 'n': '\n', 'r': '\r',
            't': '\t', 'b': '\b', 'f': '\f', '`': '`',
          };
          text += map[e] ?? e;
          i += 2;
        }
        continue;
      }
      if (ch === '$' && raw[i + 1] === '{') {
        if (text.length > 0) { parts.push({ kind: 'Text', value: text }); text = ''; }
        const slotStart = i + 2;
        const slotEnd = findSlotEnd(raw, slotStart);
        if (slotEnd === -1) {
          fail('LEX_UNTERMINATED_STRING', 'lex', 'unterminated template interpolation', t.span);
          return null;
        }
        const absStart = base + slotStart;
        const absEnd = base + slotEnd;
        const sub = lex(source, limits, { start: absStart, end: absEnd });
        if (sub.diagnostics.length > 0) {
          diagnostics.push(...sub.diagnostics);
          aborted = true;
          return null;
        }
        // 槽内 Token 计入全局额度：lex 的闸门只看单次调用，跨槽累计只能在此处补（见 lexedTokens 注释）
        lexedTokens += sub.tokens.length;
        if (lexedTokens > limits.maxTokenCount) {
          fail('LEX_TOKEN_LIMIT', 'lex', 'cumulative token count of template slots exceeds maxTokenCount', t.span);
          return null;
        }
        const savedPos = pos;
        // 子解析复用同一 id 工厂与深度游标；tokens/pos 临时切换后恢复
        pos = 0;
        const subResult = parseWithTokens(sub.tokens, () => parseExpression(ASSIGN_PREC));
        pos = savedPos;
        if (!subResult) return null;
        parts.push({ kind: 'Expression', value: subResult });
        i = slotEnd + 1;
        continue;
      }
      text += ch;
      i++;
    }
    if (text.length > 0 || parts.length === 0) parts.push({ kind: 'Text', value: text });
    return { kind: 'Template', id: nextId(), parts, span: t.span };
  }

  /**
   * 在模板 raw 内从 from 起找当前插值槽的闭合花括号下标（跳过槽内字符串、嵌套模板与嵌套花括号）。
   * 规则与词法层的 scanSlot 刻意对齐，否则同一份模板会在两层得到不同的槽边界：
   * 反斜杠一次跳两码元（合法性已由词法层判过，这里不再校验转义集）、裸花括号自行计数以支持槽内对象字面量、
   * 引号内一路吃到配对引号、反引号递归跨过嵌套模板连同它自己的 `${}`。
   * 与 scanSlot 的差别只在职责：本函数工作在 raw 的下标空间里、不维护行列游标、也不产出任何诊断，
   * 找不到闭合时返回 -1，由 parseTemplate 统一报 LEX_UNTERMINATED_STRING（附录 E 该码归 lex 阶段，
   * 正常路径下词法层已先一步拦下同形输入，本分支实际是防御性兜底）。
   *
   * @param raw 模板 Token 的原文（含两侧反引号）；返回值是它内部的下标，调用方需加 span.start.offset 换算成全文偏移
   * @param from 槽体起始下标，即 `${` 之后第一个字符；指向闭合花括号之后传入不会报错，只会返回下一个边界或 -1
   * @returns 配对闭合花括号在 raw 中的下标（不含）；一路扫到 raw 末尾仍未闭合返回 -1，parseTemplate 据此中止
   */
  function findSlotEnd(raw: string, from: number): number {
    let braces = 0;
    let i = from;
    while (i < raw.length) {
      const ch = raw[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === '{') { braces++; i++; continue; }
      if (ch === '}') {
        if (braces === 0) return i;
        braces--; i++; continue;
      }
      if (ch === '\'' || ch === '"') {
        const q = ch; i++;
        while (i < raw.length && raw[i] !== q) { if (raw[i] === '\\') i++; i++; }
        i++;
        continue;
      }
      if (ch === '`') {
        i++;
        while (i < raw.length && raw[i] !== '`') {
          if (raw[i] === '\\') { i += 2; continue; }
          if (raw[i] === '$' && raw[i + 1] === '{') {
            const inner = findSlotEnd(raw, i + 2);
            if (inner === -1) return -1;
            i = inner + 1;
            continue;
          }
          i++;
        }
        i++;
        continue;
      }
      i++;
    }
    return -1;
  }

  /**
   * 临时把 tokens 换成子流执行一段解析，结束（含抛出）后原样换回——模板槽重入词法的执行外壳（§4.2.4）。
   * 为什么换引用而不把 tokens 改成形参：所有 parse 规则都直接读闭包里的 tokens，逐个改签名会把整棵递归
   * 连同 enter/exit、parenthesized、aborted 一起污染；换引用配合 parseTemplate 对 pos 的保存/恢复，
   * 就能把一段源码区间当作独立输入解析，而共享闭包正好保证"槽内外同一套语义尺"。
   * 共享的状态是有意的：nextId 让 id 序列跨槽连续，depth 让 maxDepth 覆盖嵌套（§4.2.6），
   * aborted 让首错即停跨层生效，parenthesized 让 `??` 与管道扁平在槽内外判定一致（§4.3）。
   * 约束：fn 必须同步执行且不得把 tokens 引用逃逸到返回之后（本层无异步，天然满足），
   * 否则 finally 复原后旧引用会指向已失效的子流；tokens 的复原放在 finally，异常路径同样回滚。
   *
   * @param subTokens 槽内区间重新词法得到的 Token 流，必须自带末尾 eof（lex 保证）；
   *                  缺失会让游标冲出序列，peek 回落到末 Token 而 advance 取到 undefined
   * @param fn 在子流上执行的解析闭包，实际调用点是 parseExpression(ASSIGN_PREC)（吃到该子层为止）
   * @returns fn 的返回值原样透传（泛型 T 由调用点闭包的结果类型决定），本函数不解释也不改写它
   */
  function parseWithTokens<T>(subTokens: Token[], fn: () => T): T {
    const saved = tokens;
    tokens = subTokens;
    try { return fn(); } finally { tokens = saved; }
  }

  // ---------- 中缀 ----------

  /**
   * 中缀主循环（Pratt 的 led 一侧），流水线第 2 阶段的唯一折叠点：先取前缀节点，再按 §4.3 的表不断吞噬运算符。
   * minPrec 是本层唯一的优先级入口，表内没有的运算符在此自然 break，交由上层继续处理或交给末尾 eof 检查——
   * 因此"实现不得内置 JavaScript 优先级表"这条约束在本文件的可执行形式就是：判据只看 BINARY_PREC 与三个常量。
   * 结合性完全由下钻时传的数值表达，不靠单独的递归函数：传 `prec + 1` 得左结合（链式比较 `1 < 2 < 3`
   * 即 `(1 < 2) < 3`，§4.3）、三元的中途分支传 TERNARY_PREC 得右结合、传 6 表示"吃到本层为止"、
   * 管道阶段传 7 从而把 `|>` 挡在阶段之外（否则 `a |> f |> g` 的第二个阶段无处安放）。
   * 四类分支：后缀成员/调用交 parsePostfix（POSTFIX_PREC 16，低于 minPrec 即让位）、三元 `?:`
   * （consequent 取 6、alternate 取 7）、管道交 parsePipe、其余二元按表取 prec 并左结合下钻。
   * `??` 混用禁令（§4.3）双向判定：左侧先看（未加括号的 `&&`/`||` 立即拒），右侧必须等 `||` 归约成形才看得见，
   * 故两处的区间都用 `spanFrom(left.span.start)`，与该码在附录 E 的 node 归属对齐。
   * 深度与栈安全：外层 try/finally 保证 exit 与 enter 配对，即便子规则中途 return null（本文件唯一一处 finally）。
   *
   * @param minPrec 允许消费的最低优先级；实际取值只有 6、7、8..15 与 prec+1 几档，
   *                传 0 之类越界值会让本层吞掉上层想留的运算符（含三元与管道），传 20 则什么都不吞
   * @returns 折叠完成的节点（Literal/Binary/Conditional/Pipe/Member/Call/…）；
   *          子规则失败或命中诊断返回 null——本函数自身不产错误码，码全部来自被调分支与 fail
   */
  function parseExpression(minPrec: number): ExpressionNode | null {
    if (!enter()) return null;
    try {
      let left = parsePrefix();
      if (!left) return null;
      for (;;) {
        const t = peek();
        if (t.kind !== 'punct') break;
        // 后缀：. ?. [] ()
        if (t.raw === '.' || t.raw === '?.' || t.raw === '[' || t.raw === '(') {
          if (POSTFIX_PREC < minPrec) break;
          left = parsePostfix(left);
          if (!left) return null;
          continue;
        }
        if (t.raw === '=') {
          // 赋值表达式（1.3.0）：最低优先级、右结合；目标只允许简单标识符
          if (ASSIGN_PREC < minPrec) break;
          if (left.kind !== 'Identifier') {
            fail('PARSE_UNEXPECTED_TOKEN', 'parse', 'invalid assignment target', t.span);
            return null;
          }
          advance();
          if (!enter()) return null;
          const value = parseExpression(ASSIGN_PREC);
          exit();
          if (!value) return null;
          left = { kind: 'Assign', id: nextId(), name: left.name, value, span: spanFrom(left.span.start) };
          continue;
        }
        if (t.raw === '?') {
          if (TERNARY_PREC < minPrec) break;
          advance();
          if (!enter()) return null;
          const consequent = parseExpression(ASSIGN_PREC);
          exit();
          if (!consequent) return null;
          if (!expectPunct(':')) return null;
          if (!enter()) return null;
          const alternate = parseExpression(TERNARY_PREC); // 右结合；管道优先级（6）低于三元（7），不被吸入分支
          exit();
          if (!alternate) return null;
          left = { kind: 'Conditional', id: nextId(), test: left, consequent, alternate, span: spanFrom(left.span.start) };
          continue;
        }
        const prec = BINARY_PREC[t.raw];
        if (prec === undefined || prec < minPrec) break;
        if (t.raw === '|>') {
          left = parsePipe(left);
          if (!left) return null;
          continue;
        }
        advance();
        const op = t.raw as BinaryOperator;
        // ?? 混用禁令（§4.3）：左操作数是未加括号的 &&/|| 即拒绝
        if (op === '??' && left.kind === 'Binary' && (left.operator === '&&' || left.operator === '||') && !parenthesized.has(left.id)) {
          fail('PARSE_NULLISH_LOGICAL_MIX', 'parse', '?? cannot mix with &&/|| without parentheses', spanFrom(left.span.start));
          return null;
        }
        if (!enter()) return null;
        const right = parseExpression(prec + 1); // 左结合
        exit();
        if (!right) return null;
        if (op === '??' && right.kind === 'Binary' && (right.operator === '&&' || right.operator === '||') && !parenthesized.has(right.id)) {
          fail('PARSE_NULLISH_LOGICAL_MIX', 'parse', '?? cannot mix with &&/|| without parentheses', spanFrom(left.span.start));
          return null;
        }
        left = { kind: 'Binary', id: nextId(), operator: op, left, right, span: spanFrom(left.span.start) };
      }
      return left;
    } finally {
      exit();
    }
  }

  /**
   * 后缀算子构造（优先级 16，全表最紧）：把 left 接上 `.`、`?.`、`[]`、`()` 之一，产出 Member 或 Call（§4.3）。
   * 进入时游标正停在后缀 Token 上，函数内部自行 advance，因此四种形态各走各的分支、互不干扰；
   * 是否"够紧到该由本层吃下"由调用方按 POSTFIX_PREC 与 minPrec 比较决定，本函数不参与优先级运算。
   * `[]` 与 `?.[]` 产出 computed Member（属性位是任意表达式）；`.` 与 `?.` 要求其后是 ident，
   * 静态键取词法层 NFKC 规范化值（§4.2.2），保留字作属性名报 LEX_RESERVED_WORD，其它 Token 报 PARSE_EXPECTED_TOKEN。
   * 现状：`?.` 之后不接受 `(`——可选调用在 §4.4 的 CallNode 里没有可选槽、附录 A.5 也只冻结了 `a?.b` 与 `a?.[k]`，
   * 所以 `a?.(b)` 在此命中"expected property name"而非悄悄退化成必选调用；附录 A 未列出的组合不补语义（§1.3 留白）。
   * 实参列表允许尾随逗号（`f(a, )` 合法、零实参 `f()` 合法），但空实参位 `f(a,,b)` 会走到前缀分支被判非法；
   * `[]` 下标位只接受单个表达式，写逗号会由 expectPunct 报 PARSE_EXPECTED_TOKEN。
   * 函数是否已注册、callee 是否函数名、路径是否越权都不在此（§7.3、§5.4.1、§7.5 归语义与执行层）。
   *
   * @param left 已被解析出的被访问对象，其 span.start 决定结果节点区间起点；链式后缀时它就是上一轮的返回值
   * @returns Member/Call 节点；属性名、下标、实参或闭合符非法时返回 null，诊断已由 fail 记录且不重复
   */
  function parsePostfix(left: ExpressionNode): ExpressionNode | null {
    const t = advance();
    if (t.raw === '(') {
      const args: ExpressionNode[] = [];
      if (!at('punct', ')')) {
        for (;;) {
          if (!enter()) return null;
          const a = parseExpression(ASSIGN_PREC);
          exit();
          if (!a) return null;
          args.push(a);
          if (at('punct', ',')) { advance(); if (at('punct', ')')) break; continue; }
          break;
        }
      }
      if (!expectPunct(')')) return null;
      const node: CallNode = { kind: 'Call', id: nextId(), callee: left, arguments: args, span: spanFrom(left.span.start) };
      return node;
    }
    if (t.raw === '[') {
      if (!enter()) return null;
      const prop = parseExpression(ASSIGN_PREC);
      exit();
      if (!prop) return null;
      if (!expectPunct(']')) return null;
      const node: MemberNode = {
        kind: 'Member', id: nextId(), object: left, property: prop,
        computed: true, optional: false, span: spanFrom(left.span.start),
      };
      return node;
    }
    // . 与 ?. 后必须是静态键（标识符）；?. 还允许 [ 计算键
    if (t.raw === '?.' && at('punct', '[')) {
      advance();
      if (!enter()) return null;
      const prop = parseExpression(ASSIGN_PREC);
      exit();
      if (!prop) return null;
      if (!expectPunct(']')) return null;
      const node: MemberNode = {
        kind: 'Member', id: nextId(), object: left, property: prop,
        computed: true, optional: true, span: spanFrom(left.span.start),
      };
      return node;
    }
    const kt = peek();
    if (kt.kind === 'ident') {
      advance();
      const node: MemberNode = {
        kind: 'Member', id: nextId(), object: left,
        property: { kind: 'StaticKey', value: String(kt.value ?? kt.raw).normalize('NFKC') },
        computed: false, optional: t.raw === '?.', span: spanFrom(left.span.start),
      };
      return node;
    }
    if (kt.kind === 'keyword') {
      fail('LEX_RESERVED_WORD', 'lex', `reserved word '${kt.raw}' cannot be a property name`, kt.span);
      return null;
    }
    fail('PARSE_EXPECTED_TOKEN', 'parse', 'expected property name after member access', kt.span);
    return null;
  }

  /**
   * 管道（§4.3 / §4.4.1 不变量 9）：阶段右值只允许裸标识符（可带一个实参列表）。
   * 其余形态按「先解析出该构造再拒绝」取首个非法阶段的区间（span 归属 stage，F-78）。
   * 实现方式就是那句的字面化：先以 minPrec TERNARY_PREC(7) 解析阶段一侧，让 `a |> b + 1`、`a |> f ? b : c`、
   * `a |> obj.method(x)`、`a |> await f` 这些"运算符被吃进管道右值"的形态先构造出完整节点再按 kind 拒绝——
   * 报 PIPE_STAGE_INVALID 而不是事后按人读直觉改优先级，两读歧义在语法层一次关掉（§4.3 给出的两条理由之一）。
   * 阶段形态归一（F-76）：Call 且 callee 为 Identifier 直接充当 PipeStage；裸 Identifier 物化为零实参 Call
   * （`a |> f` ≡ `f(a)`）；输入只存 `Pipe.input` 一处、不写进阶段的 arguments，否则同一节点被两条路径引用，
   * §4.4.3 的节点计数与 §8.1 的依赖记录同时翻倍——"等价于 f(v, a, b)"是求值语义，不是脱糖后的 AST。
   * 扁平化：left 已是 Pipe 且未被显式括号包裹时复用它的 id 与 input 追加阶段，于是 `a |> f |> g` 恒为单个 Pipe；
   * `(a |> f) |> g` 因命中 parenthesized 而走新建分支，得到两层 Pipe（此时内层括号的归属就是普通表达式）。
   * 不判阶段函数是否存在：`PIPE` 的目标解析属 §7.3/§5.4.1，本层只保证 §4.4 要求的元素形态唯一。
   *
   * @param left 管道左值，即本阶段的输入节点（首个阶段取左侧完整表达式，后续阶段是已折叠的 Pipe）；
   *             它的 span.start 提供结果区间起点，也是判断"是否同层连续"以决定扁平还是新建的依据
   * @returns 追加阶段后的 Pipe 节点（含 input 与按源码序排列的 stages）；阶段形态非法返回 PIPE_STAGE_INVALID、
   *          子层递归越界返回 PARSE_DEPTH_LIMIT，两种情况均为 null 且诊断已落笔
   */
  function parsePipe(left: ExpressionNode): ExpressionNode | null {
    advance(); // |>
    if (!enter()) return null;
    const stageExpr = parseExpression(TERNARY_PREC); // 7：吃掉阶段一侧的运算符/三元
    exit();
    if (!stageExpr) return null;
    let stage: PipeStage;
    if (stageExpr.kind === 'Call' && stageExpr.callee.kind === 'Identifier') {
      stage = stageExpr as PipeStage;
    } else if (stageExpr.kind === 'Identifier') {
      // a |> f ≡ f(a)：零实参阶段也物化为 Call（F-76）
      const callee: IdentifierNode = stageExpr;
      stage = { kind: 'Call', id: nextId(), callee, arguments: [], span: callee.span };
    } else {
      fail('PIPE_STAGE_INVALID', 'parse', 'pipe stage must be a bare function name with optional arguments', stageExpr.span);
      return null;
    }
    // 同层连续 |> 扁平为单个 Pipe；显式括号 (a |> f) |> g 则新建 Pipe
    if (left.kind === 'Pipe' && !parenthesized.has(left.id)) {
      return { kind: 'Pipe', id: left.id, input: left.input, stages: [...left.stages, stage], span: spanFrom(left.span.start) };
    }
    return { kind: 'Pipe', id: nextId(), input: left, stages: [stage], span: spanFrom(left.span.start) };
  }

  const ast = parseProgram();
  if (diagnostics.some(d => d.severity === 'error')) return { ast: null, diagnostics };
  return { ast, diagnostics };
}