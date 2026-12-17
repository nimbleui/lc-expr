/**
 * AST 序列化协议（§4.4.3，不变量 5）：JSON 往返等价必须显式编码——
 * LiteralNode.value === undefined 在裸 JSON 中会连键消失，故字面量值编码为
 * { t: 'undef'|'null'|'str'|'num'|'bool', v?: ... }；-0 编码为 num 且 Object.is 语义保留
 * （negZero 标记）；NaN/Infinity 无法出现（§4.2.3 已禁）。
 * 键按固定顺序（kind/id/span + 接口声明序），供产物规范化校验使用。
 */
import type { ExpressionNode, ObjectPropertyNode, StaticKeyRecord, TemplateNode } from './nodes';

export type EncodedLiteral =
  | {
      /**
       * 判别键，取值只有 'undef' 一字：encodeLiteral 在 value === undefined 的首个分支写出，
       * 是 undefined 进入产物的唯一合法形态（§4.4.3「序列化协议」）。消费侧 decodeLiteral 与
       * parseNode 的字面量解码都只按它分派、不靠"有没有 v"反推，本腿键集合恰为 t 一枚。
       * 为什么不能省掉标签改用缺键表示：JSON.stringify 会连值为 undefined 的键一起丢弃，那与
       * §4.4.2 给 LiteralNode.value 开的「键必须存在、值可为 undefined」特例在裸产物里同形，
       * §4.4.1 不变量 5 的 JSON 往返等价就无从判定；undef 与 null 各占一腿才是把两者钉开的做法。
       * 跨版本兼容：这个字符串属产物结构，改名、并入其他腿或新增第六枚标签都要按 §4.5.1 把
       * artifactVersion 升位并走 §14.2 Major，第一阶段冻结在 §4.4.3 列出的五枚之内。
       * 具名与内联：§4.4.3 把载体原样写成内联形状，本联合也只是序列化协议的内部形状——index.ts 只导出
       * serializeAst 与两个转换函数、不导出本类型（parseNode 的那条再导出同样没进对外入口），
       * 给只在判别联合里出现一次的单键腿另立命名 interface 只会扩张导出面。
       */
      t: 'undef'
    }
  | {
      /**
       * 判别键，取值只有 'null'：承载 §9.1 值模型里独立的 null，与上一腿的 undefined 是运行时两个
       * 不同的值，A.1 真值与 A.2 相等比较对它们的结论也不同，合并成一腿就读不回原值
       * （encodeLiteral 的前两行各判一枚，判据用 `===` 而非 typeof，因为 typeof null 是 'object'）。
       * 同样只有 t 一枚键：v 为 null 这种"拿值本身当标签"的写法被 parseNode 判拒，
       * 正是 §4.4.2 第 ① 项"逐键校验、不宽容忽略未知键"的落点。
       * reload 重检关系：外部产物里 t 若落在五枚标签之外（含大小写变体），整份 AST 在第 ① 项即
       * ARTIFACT_INVALID，span 归属 none、定位信息走 details 的 kind 与 field（§13.2 规则 9 第 1 级）。
       */
      t: 'null'
    }
  | {
      /**
       * 判别键，取值 'str'：声明 v 必为 §9.1 的字符串标量。两枚键必须同读同写——联合里只有 str 与
       * bool 带值，而"标签决定 v 的类型"是本协议唯一的类型来源，反序列化后没有任何 instanceof 可用。
       * 键序 t 前 v 后是产物文本的一部分：serializeAst 按声明序落键（见文件头注），
       * §4.4.3「指纹范围」让 AST 规范化序列化参与 sourceHash 之外的产物校验（但不参与 §6.4 的
       * registryFingerprint），随手换序等于改这份校验的输入文本，
       * 附录 G.3 的逐字节比对与附录 G.4 的往返用例会同时翻红。
       */
      t: 'str';
      /**
       * 字符串原值，值域是整个 string（含空串与仅空白串）。Lexer 已在 §4.2.4 解掉转义，
       * 本层存解码后的原值且刻意不再做规范化——不 trim、不大小写折叠、不做 Unicode 归一，
       * 否则产物读不回源码里那一份，§4.4.1 不变量 5 的往返等价即被打破。
       * 必填：parseNode 对 str 腿要求键集合恰为 t 与 v 两枚，缺 v 或 typeof 不符即 ARTIFACT_INVALID。
       * 长度不受本类型约束：字符串规模归 §7.4 的执行期预算管，节点规模归 §4.4.2 第 ④ 项，
       * 序列化层不设上限也不截断（截断会制造一个产物与源码不一致的假值）。
       */
      v: string
    }
  | {
      /**
       * 判别键，取值 'bool'：Parser 把 true / false 两个关键字折成布尔原值后由 encodeLiteral 的
       * typeof 分支落到这一腿。与 str 腿分开是必须的——布尔若按字符串落盘，产物里 "true" 与 true
       * 就成了两个可互相冒充的形态，四端一致性（§18.5）失去判据。
       */
      t: 'bool';
      /**
       * 布尔原值，只有 true 与 false 两个取值、无第三态：undefined 与 null 各有自己的独立标签，
       * 数字 0 走 num 腿，A.1 真值表因此不会被序列化层重新解释一遍。
       * 与 t 成对必现，键集合判据同 str 腿。这里刻意不用 0/1 或 "t"/"f" 之类紧凑编码：
       * 产物要能被四端与人工读日志直接按字段比对（附录 G.3 的 oracle 是逐字段相等，不是字节数最小）。
       */
      v: boolean
    }
  | {
      /**
       * 判别键，取值 'num'：统辖普通数与负零两种形态，后者由同腿的可选 negZero 标记区分。
       * 为什么负零不另立第六枚标签：§4.4.3 把载体标签冻结为 undef、null、str、num、bool 五枚，
       * 并单独写明 -0 编码为 num 且 Object.is 语义保留；新增标签属于改产物结构，要按 §4.5.1 升
       * artifactVersion 并走 §14.2 Major，第一阶段没有这个必要。
       * 本腿也是五腿里唯一带可选键的，键序 t、v、negZero 与 parseNode 里那份键集合列表逐项对位，
       * 两处不同步就会让 Core 自产的产物在 loadArtifact 第 ① 项被自己拒掉。
       */
      t: 'num';
      /**
       * 数值本身，类型是 number。本层不校验有限性：NaN 与 ±Infinity 按 §4.2.3 的数值字面量规则和
       * §9.1 规则 2 本就该挡在 AST 之外，encodeLiteral 因此不设兜底，它们会原样进 v 并在 JSON
       * 文本里退化成 null——兜底复校放在加载侧，parseNode 用 Number.isFinite 判拒（§4.5.1 的
       * reload 重检：不信任生产侧，也不信任外部手写的产物）。
       * 负零写成 v 为 0 加 negZero 标记，而不是直接把 -0 放进 v：后者 stringify 出来是文本 0，
       * 符号落盘即丢，这正是 negZero 存在的唯一理由。
       */
      v: number;
      /**
       * 负零标记，类型取字面量 true 而非 boolean：可选键只能"出现即真"，允许 false 就会造出
       * 显式 false 与整枚缺键两种等价的表示，产物文本不再唯一、逐字节比对因表示法分叉判红。
       * 写入点唯一：encodeLiteral 用 Object.is(value, -0) 判定（`=== 0` 判不出负零），且该分支
       * 必须排在兜底的 num 分支之前。与 t 为 num、v 为 0 三键绑定出现，构成 -0 的唯一合法编码。
       * 加载侧收紧到三条：缺省时只收 t/v 两键；出现时必须恰为 true 且 Object.is(v, 0)；
       * 否则连 v 为 5 配 negZero 为 true 这类矛盾输入也照旧 ARTIFACT_INVALID。
       * 静态类型层不区分正负零（§9.2 的 primitive 只有 number 一值），符号只在值层与产物层有意义。
       */
      negZero?: true
    };

/**
 * 把一个标量字面量编码成 §4.4.3「序列化协议」规定的显式载体，是全链路唯一处理 undefined 与 -0 的地方。
 *
 * 为什么不能用裸 JSON：不变量 5 要求 JSON 往返等价，而值为 undefined 的键会被 JSON.stringify 整枚丢弃，
 * 反序列化侧再也分不清「键不存在」与「值就是 undefined」；-0 序列化后变成 "0"，符号信息同样丢失。
 * 于是 undef 与 null 各占一个不带 v 的独立标签（不能靠"有没有 v"判别，那会把 `v:null` 混进来），
 * -0 走 num 加 negZero 标记，用 Object.is 判定（`=== 0` 判不出负零）。
 * 次序上 negZero 一支必须早于兜底的 num 分支，否则 -0 会以 v:-0 落盘、JSON 后塌成 0。
 * 明确不做的事：不校验有限性——NaN 与 ±Infinity 会原样落进 v 并在 JSON 里退化成 null，
 * 它们本就该被 §4.2.3 的字面量规则与 §9.1 规则 2 挡在 AST 之外，本函数按该前置条件不设兜底。
 *
 * @param value LiteralNode.value 的原值，值域是 §9.1 的标量五元（string、number、boolean、null、undefined）
 * @returns EncodedLiteral 判别联合的一腿：undef 与 null 只有 t；str、bool、num 带 v；
 *          -0 得 `{ t:'num', v:0, negZero:true }` 而普通 0 不带 negZero，两者文本不同、解码后可区分
 */
export function encodeLiteral(value: string | number | boolean | null | undefined): EncodedLiteral {
  if (value === undefined) return { t: 'undef' };
  if (value === null) return { t: 'null' };
  if (typeof value === 'string') return { t: 'str', v: value };
  if (typeof value === 'boolean') return { t: 'bool', v: value };
  if (Object.is(value, -0)) return { t: 'num', v: 0, negZero: true };
  return { t: 'num', v: value };
}

/**
 * encodeLiteral 的逆运算：把显式编码还原成 §9.1 的标量值，用于从产物里取 LiteralNode.value。
 *
 * 与 parseNode.ts 里的 parseLiteralValue 分工不同：那个是**校验器**（对任意 unknown 判形状与类型，
 * 表外即拒并产出 ARTIFACT_INVALID），本函数是**转换器**，前置条件是入参已被 EncodedLiteral 类型约束、
 * 或已经过 §4.4.2 第 ① 项。因此 switch 只覆盖五个 t 且不写 default 分支：运行时若真收到表外标签
 * （绕过 loadArtifact 直接喂进来的对象），函数走到末尾隐式返回 undefined，与 `t:'undef'` 不可区分——
 * 这是刻意把兜底判拒留给上游形状校验，而不是在本层重新实现一遍校验。
 * num 腿按 negZero 真值回到 -0（编码侧用 Object.is 写出，这里用同一语义读回），其余腿直取 v，
 * 不复检有限性、不做类型转换。
 *
 * @param enc encodeLiteral 产出的编码对象；五个 t 之外没有合法取值
 * @returns string、number（含 -0）、boolean、null、undefined 之一；undef 与 null 两腿分别给出
 *          undefined 与 null，绝不以其中之一的缺省冒充另一者
 */
export function decodeLiteral(enc: EncodedLiteral): string | number | boolean | null | undefined {
  switch (enc.t) {
    case 'undef': return undefined;
    case 'null': return null;
    case 'str': return enc.v;
    case 'bool': return enc.v;
    case 'num': return enc.negZero ? -0 : enc.v;
  }
}

/**
 * 序列化 Object.key 与 Member.property 这对「节点或结构记录」两态字段（§4.4.3 载体列的 nodeOrKey 腿）。
 *
 * 两态必须分别落形：StaticKey 落成 `{ kind:'StaticKey', value }` 的双键记录，节点交回 serializeAst 递归。
 * 判别只看 kind、不看 computed——computed 位在 encodeProp 里独立保留，两侧的口径必须与 parseNode 的
 * parseStaticKey 分支严格对偶，否则 Core 自产的产物会在 loadArtifact 第 ① 项被自己拒掉。
 * 结构记录不计入 maxAstNodes 也不计深度（§4.4.3 计数单位），所以这里刻意不给 StaticKey 造 BaseNode 三件套：
 * 一旦补上 kind 之外的 id/span，它就长得像节点，而 §4.4.3「拒绝行为」条目要求把 StaticKey 当节点传入必须拒。
 *
 * @param key ObjectPropertyNode.key 或 MemberNode.property 的值；computed 为假时应是 StaticKeyRecord
 * @returns 可直接 JSON 化的纯数据：StaticKey 的两键记录，或该子树的 serializeAst 结果
 */
function encodeKey(key: ExpressionNode | StaticKeyRecord): unknown {
  if (key.kind === 'StaticKey') return { kind: 'StaticKey', value: key.value };
  return serializeAst(key);
}

/**
 * 序列化一条 ObjectPropertyNode（§4.4 的结构记录，不是节点）。
 *
 * 产出的键序 key、value、computed、span 与 parseNode 里 Object 分支 hasExactKeys 的那一行逐位对偶，
 * 四者缺一不可：computed 决定键侧走节点还是走 StaticKey（也就是决定 childrenOf 里多出一个还是零个子节点），
 * span 承载 §4.4.1 不变量 3 里"结构记录不持有区间之外的节点"这一事实，加载期由 validSpan 判其自洽。
 * 键侧与值侧的不对称（encodeKey 二态、serializeAst 单态）正是 §4.4.3 序列表「computed 为真才计入 key」
 * 的序列化镜像；两侧不同步会让同一段源码在计数与深度上得到两个答案（F-79 要消灭的形态）。
 *
 * @param p ObjectNode.properties 数组中的一项
 * @returns 四键纯数据对象；span 按引用透传（不深拷贝），故序列化后到 JSON 落盘之间不应改动原 AST
 */
function encodeProp(p: ObjectPropertyNode): unknown {
  return { key: encodeKey(p.key), value: serializeAst(p.value), computed: p.computed, span: p.span };
}

/**
 * 序列化 Template 的一个 part（§4.4 的 Text 与 Expression 包装，结构记录）。
 *
 * 两态各出两键 `{ kind, value }`：Text 的 value 是插值之间的原文（转义已在 Lexer 解掉，§4.2.4，
 * 这里不做反转义，否则往返不等价）；Expression 的 value 交回 serializeAst。
 * 包装层不进 childrenOf、既不计节点也不计深度（§4.4.3 计数单位与深度定义），所以模板串的规模
 * 只含 Template 本体加插值子树——§4.4.3 四条样例里两个 Text 各展开 0 个、`${a}${b}` 得 3 正是这个口径。
 * 与 parseNode 的 Template 分支对偶：那边同样按 kind 二选一，并要求 hasExactKeys 恰为 kind 与 value。
 *
 * @param p TemplateNode.parts 中的一项，kind 只有 Text 与 Expression 两个取值（§4.4 的联合类型已封闭）
 * @returns 两键纯数据对象；除 Text 的原文外不含 span——包装层没有自己的区间，
 *          插值相关的诊断一律归属到承载它的 Template 节点（§13.2 规则 9）
 */
function encodePart(p: TemplateNode['parts'][number]): unknown {
  if (p.kind === 'Text') return { kind: 'Text', value: p.value };
  return { kind: 'Expression', value: serializeAst(p.value) };
}

/**
 * 规范化 AST 序列化（§4.4.3「序列化协议」与「指纹范围」）：把一棵节点树转成键序固定的纯数据对象图，
 * 是产物比对与 JSON 往返用例共用的唯一出口。
 *
 * 键序写死为 kind、id、span 加接口声明序，且每类子字段走各自的编码器（字面量走 encodeLiteral、
 * 键走 encodeKey、属性与模板包装走 encodeProp 与 encodePart）——顺序与键集合的稳定性是 §4.4.3
 * 「AST 规范化序列化参与产物校验」以及附录 G.3 逐节点比对的前提，随手改字段序就等于改指纹输入。
 * 返回对象图而非 JSON 文本：调用方既能直接 stringify 进信封，也能喂给 canonicalSerialize 与 sha256Hex，
 * 避免先转文本再解析回来的无谓往返。返回型是 unknown，因为 14 种 kind 的产出形状互不相同、没有共同接口。
 * 刻意不做的三件事：不冻结返回值（产出即丢弃的一次性结构，§4.4.1 不变量 7 的只读约束落在节点树上）、
 * 不检测环或共享子树（含环的节点图会让本函数无限递归，而按不变量 4/5 那种输入根本不该存在）、
 * 不写 default 分支（运行时遇到表外 kind 会隐式返回 undefined，拒判归 §4.4.2 第 ①③ 项）。
 * 事实登记：Core 内部的 compile 直接把节点树放进产物信封，本函数目前没有引擎内调用点，
 * 消费方是 index.ts 的对外导出与 contract/smoke 的 serializeAst 到 loadArtifact 往返用例。
 *
 * @param node 任一 ExpressionNode，通常是产物信封 ast 字段的根；深度不受本函数约束，
 *             超 maxAstNodes 的树仍会被完整展开（阈值判定归 loadArtifact 第 ④ 项）
 * @returns 与输入同构的可 JSON 化对象：Literal 的 value 已被换成 EncodedLiteral 标签对象，
 *          StaticKey 与模板包装保持双键记录形态；span 及其中两个 Position 按引用透传
 */
export function serializeAst(node: ExpressionNode): unknown {
  const base = { kind: node.kind, id: node.id, span: node.span };
  switch (node.kind) {
    case 'Literal': return { ...base, value: encodeLiteral(node.value) };
    case 'Identifier': return { ...base, name: node.name };
    case 'Array': return { ...base, elements: node.elements.map(serializeAst) };
    case 'Object': return { ...base, properties: node.properties.map(encodeProp) };
    case 'Member': return { ...base, object: serializeAst(node.object), property: encodeKey(node.property), computed: node.computed, optional: node.optional };
    case 'Call': return { ...base, callee: serializeAst(node.callee), arguments: node.arguments.map(serializeAst) };
    case 'Unary': return { ...base, operator: node.operator, argument: serializeAst(node.argument) };
    case 'Binary': return { ...base, operator: node.operator, left: serializeAst(node.left), right: serializeAst(node.right) };
    case 'Conditional': return { ...base, test: serializeAst(node.test), consequent: serializeAst(node.consequent), alternate: serializeAst(node.alternate) };
    case 'ArrowFunction': return { ...base, params: [...node.params], body: serializeAst(node.body) };
    case 'Let': return { ...base, name: node.name, value: serializeAst(node.value), body: serializeAst(node.body) };
    case 'Var': return { ...base, name: node.name, value: serializeAst(node.value), body: serializeAst(node.body) };
    case 'Assign': return { ...base, name: node.name, value: serializeAst(node.value) };
    case 'Seq': return { ...base, first: serializeAst(node.first), second: serializeAst(node.second) };
    case 'While': return { ...base, test: serializeAst(node.test), body: serializeAst(node.body) };
    case 'Try': return { ...base, catchName: node.catchName, body: serializeAst(node.body), handler: serializeAst(node.handler) };
    case 'Throw': return { ...base, value: serializeAst(node.value) };
    case 'Template': return { ...base, parts: node.parts.map(encodePart) };
    case 'Pipe': return { ...base, input: serializeAst(node.input), stages: node.stages.map(serializeAst) };
    case 'Await': return { ...base, argument: serializeAst(node.argument) };
  }
}