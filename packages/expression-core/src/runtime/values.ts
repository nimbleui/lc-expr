/**
 * ExpressionValue 值模型（§9.1）与附录 A.1/A.2 的判定函数。
 * 五个校验入口复用同一实现（§9.1 规则 8）；校验按子树执行，memo 由调用方（ReadMemo）持有。
 * 规范化序列化（附录 D.5）：对象键按字段名字典序、数组保序、各值构造唯一编码；
 * 字节计量按规范化序列化后的 UTF-8 字节数，禁止 JSON.stringify(x).length 近似。
 */
import type { ExpressionValue, PlainObject, TypeRef } from '../types';
import type { ExecutionLimits } from '../runtime/limits';
import { numberToString } from '../runtime/numberFormat';
import { assertSafeKey, isDangerousKey } from '../security/safeKey';
import { makeError } from '../errors/diagnostic';
import { brandHandle } from '../functions/types';
import { utf8ByteLength } from '../security/sha256';

/** 运行时类型标签（UnspecifiedSemanticsDetails 的 dynamic 腿词表，§9.1）。 */
export type ValueTag = 'string' | 'number' | 'boolean' | 'null' | 'undefined' | 'array' | 'object';

/**
 * 给值打运行时类型标签：§9.1 封闭联合在运行时的七值投影，也是诊断与 Trace 里"类型名"的唯一来源
 * （UnspecifiedSemanticsDetails 的 dynamic 腿、interpreter 的算子分派都取这里的输出）。
 *
 * 判序即语义，不可调换：null 与 undefined 必须最先显式判（typeof null 是 'object'，
 * 不先判会把 null 归进对象腿），数组次之（同样落 typeof 'object'），其余按 typeof 收三腿，
 * 兜底分支接 PlainObject。纯函数、无副作用，同一输入四端同一输出（§18.5）。
 * 本函数**不做值校验**：越域值（函数、Symbol、BigInt、Date、Proxy）也会被判成 object 腿返回，
 * 拒它们是 validateValue 与 §7.2 访问层的职责；调用方不得把标签当作"这是合法表达式值"的证据。
 * engine.ts 用它给执行结果打 tag，interpreter 用它区分数组与普通对象的成员访问。
 *
 * @param v 任一 ExpressionValue；类型上已排除函数与宿主对象，运行时不作任何保证（见上）
 * @returns 七个标签之一：string、number、boolean、null、undefined、array、object。
 *          没有 function 或 unknown 腿——值模型里不存在这两类，需要它们请走 §9.2 的 TypeRef
 */
export function valueTag(v: ExpressionValue): ValueTag {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (Array.isArray(v)) return 'array';
  switch (typeof v) {
    case 'string': return 'string';
    case 'number': return 'number';
    case 'boolean': return 'boolean';
    default: return 'object';
  }
}

/**
 * 把运行期值映射成 §9.2 的 TypeRef，只服务 §13.1 的 Trace 类型摘要（默认脱敏：记类型不记值）。
 * 依据 §9.1 规则 6：function / promise 只在函数签名位合法，值侧永远映射不到它们，故本映射是全覆盖的。
 * 刻意做浅——数组元素一律记 unknown、对象属性表留空：摘要要的是"这一层是什么"，
 * 全子树推类型会让每条事件都退化成一次深遍历，与 §13.1 可高采样的定位冲突。
 * 不参与任何判定（准入、可赋值、纯度都不走这里），所以宽松取值不会造成漏放行。
 *
 * 为什么落在 values.ts 而不是 interpreter.ts：read 臂（runtime/readPath.ts）与 eval/call 臂
 * （runtime/interpreter.ts）都要用它，而 readPath 被 interpreter 导入——把它留在 interpreter 里
 * 再反向导入会形成模块环。本函数只依赖同文件的 valueTag，是值模型到类型摘要的自然归属。
 *
 * @param v 已过 §5.1 控制点 6 的节点产出值，或 Provider 命中腿读回的值；
 *          越界的宿主对象不在定义域内（valueTag 会把它记成 object）
 * @returns array（element = unknown）/ object（properties 空表）/ primitive（string、number、boolean、null、undefined）
 *          三选一；恒不为 any / unknown / union / function / promise
 */
export function tagToType(v: ExpressionValue): TypeRef {
  // 1.2.0：函数成为一等值——闭包句柄在 Trace 里记成 function 腿（值类型里唯一的函数描述形状）
  if (typeof v === 'object' && v !== null && brandHandle in v) {
    return { kind: 'function', params: [], returns: { kind: 'unknown' } };
  }
  const t = valueTag(v);
  if (t === 'array') return { kind: 'array', element: { kind: 'unknown' } };
  if (t === 'object') return { kind: 'object', properties: {} };
  if (t === 'null') return { kind: 'primitive', name: 'null' };
  if (t === 'undefined') return { kind: 'primitive', name: 'undefined' };
  return { kind: 'primitive', name: t };
}

/**
 * 附录 A.1 的 ToTruth：把任意表达式值折成布尔，是 `!`、`&&`、`||`、`??` 与三元 test 的唯一真值判据。
 *
 * 判据逐行抄自 A.1 表，不复用宿主真值语义（附录 A 头注：实现不得以"宿主就是这么算的"作依据）。
 * 三条最易分叉的点写死在这里：字符串按长度判、不看内容，故 'false' 与 '0' 为 true（与直觉相悖，
 * 编辑器必须提示，§12）；数字里 0 与 -0 为 false，NaN 也为 false——后者本应被 §9.1 规则 2 拒在值域外，
 * 保留分支只为完备性；对象按**自有可枚举键数**判，所以描述符漏写 enumerable:true 的对象会恒为 false，
 * 这正是 §7.2.3 规则 3 强制 SafeValueFactory 显式写该位的原因（漏写会让真值与 keys 同时失效）。
 * 本函数只判真值、不改值：`&&` 与 `||` 返回的是操作数本身而非布尔（A.4），那部分在 interpreter 里；
 * condition Profile 要求结果本身是 Boolean、不做 ToTruth 兜底（§3.4 与 A.1 末段），属类型层判定。
 *
 * @param v 待判值；null 与 undefined 在真值层等价（A.1），数组与字符串按 length、对象按 Object.keys 计数
 * @returns 严格布尔。判 false 的有：null、undefined、false、0 与 -0 与 NaN、空串、空数组、
 *          无自有可枚举键的对象；其余一律 true，含非零数、任意非空串（'false'、'0'）、非空数组与非空对象
 */
export function toTruth(v: ExpressionValue): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  if (typeof v === 'string') return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return Object.keys(v).length > 0;
}

/**
 * 附录 A.2 的 `===` / `!==` 判据：标量同值、引用同对象，是 interpreter 里两个严格算子的唯一实现。
 *
 * 相对宿主 JS 的收紧都写死在表里：不做跨类型归一（`1 === '1'` 为 false），不做深比较
 * （`[1,2] === '1,2'` 为 false，深比较只有显式的 equals/deepEquals 函数一条路，§6.1 与 A.2 末注）。
 * 首行的 nullish 分支在结论上与后续路径等价（两者最终都落到引用比较），把它写成显式短路是为了让
 * A.2 的两行 null 判据在代码里可见，不依赖 `typeof null === 'object'` 这条宿主怪癖推导出来。
 * 数组与普通对象同走 'object' 腿、只比引用，这与 A.2 的 `[] == []` 为 false 一致。
 * 已知留白：`-0 === 0` 随宿主 `===` 得 true，A.2 表未单列该组合（A.3 只在输出层把 -0 归一为 0），
 * 故此处不采用 Object.is 语义——文档未冻结，取与四端 `===` 一致的口径。
 * "静态类型可知且不同"时应报 warning 级 TYPE_MISMATCH（A.2 注）属 §9.2 推导侧，第三阶段交付（ADR-0001 第 3 节）。
 *
 * @param a 左操作数，任一表达式值
 * @param b 右操作数，同域；本函数对称，交换参数不影响结果
 * @returns 严格相等布尔：nullish 只与自身相等；typeof 不同恒 false；数组与对象比引用；标量比 `===`
 */
export function strictEquals(a: ExpressionValue, b: ExpressionValue): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a === 'object') return a === b; // 引用相等
  return a === b;
}

/**
 * 附录 A.2 的 `==` / `!=` 判据：严格相等加**唯一一个**宽松点——null 与 undefined 互相等价。
 *
 * 刻意不复刻宿主 JS 的隐式转换链：`1 == '1'`、`true == 1`、`[1,2] == '1,2'` 在 Core 里全是 false。
 * 理由是 §9.1 规则 1 同一条——静默归一会把类型错误伪装成合法比较，属低代码最难排查的一类缺陷；
 * 需要字符串化时必须显式走 toString/join（A.7），需要深比较时必须显式调 equals/deepEquals（§6.1）。
 * 实现上先归一 nullish、再原样交回 strictEquals，从而把「== 与 === 的行为差集」冻结为单点：
 * 任一日后被改动都会让差集不再只有一个组合，A.2 表就是逐组合断言的。
 * `!=` 不在本文件另写一份，由 interpreter 取反本函数得到，避免两个否定实现分叉。
 * 越界提示：本函数假定入参已是值模型成员；带原型的宿主对象落到 strictEquals 的引用比较，不会抛错。
 *
 * @param a 左操作数，任一表达式值
 * @param b 右操作数，同域；对称，交换不影响结果
 * @returns 两侧同为 nullish（null 或 undefined）时 true；恰有一侧 nullish 时 false；
 *          其余情形完全等于 strictEquals(a, b)
 */
export function looseEquals(a: ExpressionValue, b: ExpressionValue): boolean {
  const aNullish = a === null || a === undefined;
  const bNullish = b === null || b === undefined;
  if (aNullish || bNullish) return aNullish && bNullish;
  return strictEquals(a, b);
}

/**
 * 规范化序列化（附录 D.5 的字节计量口径，同时供 D.3/D.6 的指纹输入）：把值转成四端可复现的确定性文本。
 *
 * 三条约束逐条对应 D.5：对象键按字段名升序（Array.prototype.sort 的默认码元序，四端同实现）、数组保序、
 * 每种值有唯一编码。两个必须显式编码的角落——§9.1 的值域含 undefined 而 JSON 没有，故编码为
 * `{"$undef":1}`；-0 在输出层归一为 0（A.3），否则同一数字在不同宿主可能量出不同字节数。
 * 数字走 numberToString（Core 唯一的数字到文本入口，§9.1 规则 2 与 A.7），不用 JSON.stringify 的宿主方言；
 * 字符串走 JSON.stringify，因为它的转义集合在各宿主间是固定的。
 * 为什么不用 structuredClone 的实际帧长：宿主不公开编码字节数，四端各估一份就会打破 §18.5，
 * 因此本口径只作**判定值**，与真实帧长存在常数级偏差（D.5 第 2 条）。
 * 越域输入（函数、Symbol、BigInt 等）以裸 Error 抛出：调用方（engine.ts 的 contextFingerprint 与
 * policyFingerprint、functions/registry.ts 的签名串、readPath.ts 与 scope/memo.ts 的字节计量）只喂
 * 已过 §9.1 校验的数据，这条路径属实现缺陷哨兵，不是契约错误码，不走 §13.2 的错误通道，
 * 也不得当作 INVALID_EXPRESSION_VALUE 的替身。
 *
 * @param v 待序列化的值；类型上是 unknown 而非 ExpressionValue，因为指纹侧也会喂非表达式结构
 *          （TypeRef、策略快照行），这些输入同样必须无环、无函数、无宿主对象
 * @returns 确定性 JSON 风格文本：标量各自字面量、对象按键升序、数组保序、undefined 走 $undef 编码；
 *          非值域输入抛出 Error（不返回、不包进 Result）
 */
export function canonicalSerialize(v: unknown): string {
  if (v === undefined) return '{"$undef":1}';
  if (v === null) return 'null';
  if (typeof v === 'number') return numberToString(Object.is(v, -0) ? 0 : v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonicalSerialize).join(',') + ']';
  if (typeof v === 'object') {
    const keys = Object.keys(v as object).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalSerialize((v as Record<string, unknown>)[k])).join(',') + '}';
  }
  // 函数/Symbol/BigInt 等不属于值域；序列化入口只收已校验数据，这里兜底拒绝
  throw new Error('canonicalSerialize: non-value input');
}

/**
 * 按规范化序列化后的 UTF-8 字节数计量一个值——附录 D.5 冻结的唯一字节口径（F-65），
 * 适用于 D.1 全部字节类上限与 §7.6.1 规则 2 的跨边界判定。
 *
 * 两个被明令禁止的近似都不采用：`canonicalSerialize(v).length` 是 UTF-16 code unit 数，
 * 非 ASCII 场景会低估近一半；宿主对象内存占用则根本不具跨端可比性。
 * 编码走 security/sha256.ts 的 utf8ByteLength（Core 自带编码器，逐 code unit 合成合法代理对，
 * 落单代理按三字节产出非法 UTF-8 而非替换成 U+FFFD），从而四端同一值得到同一数（§18.5）。
 * 计量结果只作判定值：不要求精确复现 structuredClone 的真实帧长，也不用于放行超限消息。
 * 调用点：readPath.ts 的 ctx.budget.consumeRead 与 scope/memo.ts 的 materializedBytes 累计。
 * §7.6.1 的跨边界入站对账按同一口径，超限类拒绝（WORKER_RESULT_TOO_LARGE 与 CONTEXT_TOO_LARGE）按 D.5 末条
 * 100% 落审计且只记实测字节数与上限、不记载荷；但 Worker 协议本体属第二阶段交付（ADR-0001 第 3 节），
 * 当前 Core 内没有该触发点。
 * 无缓存：每次调用都完整重跑序列化，同一子树重复计量会重复付费，去重由调用方的 ReadMemo 负责。
 *
 * @param v 待计量值，须是已过 §9.1 校验的表达式值（或指纹侧的等价无环结构）；
 *          越域输入会先经 canonicalSerialize 抛 Error，本函数不兜底
 * @returns 该值规范化文本的 UTF-8 字节数（非负整数）：空对象与空数组各计 2，undefined 计其编码长度
 */
export function canonicalBytes(v: unknown): number {
  return utf8ByteLength(canonicalSerialize(v));
}

/**
 * validateValue 的失败载体：一条违规 = 一个原因码加一个位置，不含值原文（§13.4 的脱敏口径，
 * 超限载荷往往正是敏感数据本身）。reason 是本文件硬编码的字符串集合，不是契约错误码——
 * 契约码恒为 INVALID_EXPRESSION_VALUE，reason 只进它的 details（interpreter.ts 与 readPath.ts 均如此映射）。
 * path 从根起记：对象段是键名字符串、数组段是数字下标，故它天然是 NodePath 之外的"值路径"表述。
 */
export interface ValueViolation {
  /**
   * validateValue 命中的首个违规类别，本文件硬编码的封闭取值集（共 13 个）：string-too-long、
   * non-finite-number、forbidden-type、depth-exceeded、circular-reference、array-too-long、
   * array-with-custom-prototype、array-holes-or-extra-keys、array-hole-or-accessor、object-with-prototype、
   * too-many-properties、accessor-property、dangerous-key。
   * 它是违规分类而非契约错误码：附录 E 的 53 码集合里没有对应条目，对外码恒为 INVALID_EXPRESSION_VALUE，
   * reason 只进它的 details（interpreter.ts 的两处、readPath.ts 与 provider.ts 的快照装配都这么映射）。
   * 因此新增一类只改变 details 里的可观测文案，不触碰 §14.1 的版本轴；消费方按字符串分支时应留 default 兜底。
   */
  readonly reason: string;
  /**
   * 违规位置在值内部的路径，从被校验子树的根起记：对象段是键名字符串、数组段是数字下标，
   * 由递归调用逐层复制追加（`[...path, i]` / `[...path, k]`），故它指向首个违规点而非全部违规点。
   * 这是 §4.4.3 的 NodePath（AST 侧位置）之外的"值侧路径"表述——Provider 送来的数据没有 AST 对应物。
   * 现状需要如实说明：四个调用点（解释器的节点产出与函数返回两处、readPath 的读取复校、
   * provider 的快照装配）都只取 reason、把本字段丢弃，details 里因此没有位置信息——
   * 一是附录 D 侧的 details 只放标量（§13.2 规则 3），数组路径当前无处安放；
   * 二是 §13.4 的脱敏口径下键名本身也可能是业务数据。它属于留给修复建议用的观测字段，不是死代码。
   */
  readonly path: readonly (string | number)[];
}

/**
 * §9.1 值模型的校验器（规则 1~4），是五个校验入口复用的**同一实现**（规则 8，F-80 逐条标了判定方）；
 * 处在"值进入表达式世界"的边界上：Provider 读取值的消费侧、宿主函数返回、解释器节点产出、缓存写入侧、
 * §7.6.1 跨边界入站复校。返回违规描述而不抛错、不返回布尔，把码的选择权留给调用点。
 *
 * 判据与 §9.1 规则的对应：非有限数对规则 2；函数/Symbol/BigInt 等越域类型（forbidden-type）与
 * 带原型对象（object-with-prototype / array-with-custom-prototype）对规则 1 与规则 3；
 * 自有键数与 length 不符或描述符是 accessor（array-hole-or-extra-keys、array-hole-or-accessor、
 * accessor-property）对规则 1 的"仅自有数据属性、无访问器"；字符串长度、数组长度、属性数、层数四个上限
 * 对规则 4（超限的表达式 Span 由调用方补，本函数只有值路径）；当前路径重入对循环引用；
 * 键名命中 §7.2.3 的 isDangerousKey 对危险键（这里只**拒绝**、不清洗，NFKC 与同形字折叠在 isDangerousKey 内部）。
 * 与 ast/parseNode.ts 的分工：那边判 AST 节点形状，这里判数据值，两者都只判合法成员、都不做修复式宽容。
 *
 * 明确拦不到的两类（诚实登记）：Proxy 在结构上与目标无差别，无法在此判别，靠 §7.2.1 第 7 条由 Adapter 剥离；
 * Date/Map/Set/RegExp/Error 等宿主对象没有独立类名黑名单，是被"原型必须为 null 或 Array.prototype"顺带拒掉的。
 * 另两处口径：非枚举的自有属性对 Object.keys 不可见，因而既不计数也不递归（A.1 的"自有可枚举键"同此语义）；
 * maxDepth 只在对象与数组这一层判，标量层不占深度。
 * 无 memo、无剪枝：命中首个违规即返回，同一子树重复校验会重复付费（缓存由调用方 ReadMemo 承担，§5.4 规则 5）；
 * seen 用 add 配 finally 里的 delete 组成"当前路径集"，故合法的共享子树不被误杀。
 *
 * @param v 待校验的任意未知值：网络、宿主函数或响应式对象的返回皆可能，不做任何前置假设
 * @param limits 生效上限（附录 D.1 按 Profile 取、运行期 limitsOverride 已在上游取小）；
 *               本函数只读 maxStringLength、maxArrayLength、maxObjectProperties、maxDepth 四个字段，
 *               缺字段会在比较处得到 undefined 从而让所有上限判据恒不触发——调用方必须传完整快照
 * @param path 从根到当前值的键序列（对象段用键名、数组段用下标），随递归复制增长，仅用于违规定位与脱敏；
 *             当前四个调用点都只取 reason、把它丢弃
 * @param depth 当前对象层数，根调用为 0；与 limits.maxDepth 比较，越界给出 depth-exceeded
 * @param seen 当前路径上的对象集合，供循环引用判定；调用方不得跨次 validateValue 复用同一个 Set，
 *             否则合法的同值不同引用会被误判为循环
 * @returns null 表示整棵子树通过规则 1~4；否则 ValueViolation，reason 是本文件硬编码的取值之一
 *          （string-too-long、non-finite-number、forbidden-type、depth-exceeded、circular-reference、
 *          array-too-long、array-with-custom-prototype、array-holes-or-extra-keys、array-hole-or-accessor、
 *          object-with-prototype、too-many-properties、accessor-property、dangerous-key），
 *          path 指向首个违规位置。失败以返回值表达、不抛异常；抛异常的是 §7.2.3 的 assertSafeKey，不是这里
 */
export function validateValue(
  v: unknown,
  limits: ExecutionLimits,
  path: readonly (string | number)[] = [],
  depth = 0,
  seen: Set<object> = new Set(),
): ValueViolation | null {
  if (v === null || v === undefined) return null;
  const t = typeof v;
  if (t === 'string') {
    if ((v as string).length > limits.maxStringLength) return { reason: 'string-too-long', path };
    return null;
  }
  if (t === 'number') {
    if (!Number.isFinite(v as number)) return { reason: 'non-finite-number', path };
    return null;
  }
  if (t === 'boolean') return null;
  if (t !== 'object') return { reason: 'forbidden-type', path }; // function/symbol/bigint
  // 1.2.0：闭包句柄（函数值）是解释器发放的不透明原子值——不可由 DSL 构造、不含用户数据、
  // 也不能被解构读取，故整棵子树按原子放行（与标量同档）。伪造带品牌的普通对象能过本函数，
  // 但调用时查不到 lambdaBindings 记录会落 LAMBDA_NOT_ALLOWED，不构成能力面。
  const obj = v as object;
  if (brandHandle in obj) return null;
  if (depth > limits.maxDepth) return { reason: 'depth-exceeded', path };
  if (seen.has(obj)) return { reason: 'circular-reference', path };
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      if (obj.length > limits.maxArrayLength) return { reason: 'array-too-long', path };
      const proto = Object.getPrototypeOf(obj);
      if (proto !== Array.prototype && proto !== null) return { reason: 'array-with-custom-prototype', path };
      const ownKeys = Object.keys(obj);
      if (ownKeys.length !== obj.length) return { reason: 'array-holes-or-extra-keys', path };
      for (let i = 0; i < obj.length; i++) {
        const desc = Object.getOwnPropertyDescriptor(obj, i);
        if (!desc || !('value' in desc)) return { reason: 'array-hole-or-accessor', path: [...path, i] };
        const r = validateValue(desc.value, limits, [...path, i], depth + 1, seen);
        if (r) return r;
      }
      return null;
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== null) return { reason: 'object-with-prototype', path };
    const keys = Object.keys(obj);
    if (keys.length > limits.maxObjectProperties) return { reason: 'too-many-properties', path };
    for (const k of keys) {
      const desc = Object.getOwnPropertyDescriptor(obj, k)!;
      if (!('value' in desc)) return { reason: 'accessor-property', path: [...path, k] };
      if (isDangerousKey(k)) return { reason: 'dangerous-key', path: [...path, k] };
      const r = validateValue(desc.value, limits, [...path, k], depth + 1, seen);
      if (r) return r;
    }
    return null;
  } finally {
    seen.delete(obj);
  }
}

/**
 * §7.2.3 SafeValueFactory：无原型构造 + defineProperty 唯一写入通道 + 收尾校验冻结。
 * 三个阶段合起来是 DSL 构造对象的唯一合法路径（§9.1 规则 3 指名由本工厂构造）：解释器在模块级持有一个
 * 实例、跨执行与跨租户复用（无状态，上限一律从每次调用传入的 ctx 取）。
 * 绕过任一步（例如自己写方括号赋值）都直接违反 §7.2.3 规则 1 与 3，且没有补偿性检测——
 * 值层的兜底拒绝要到 validateValue 才发生，那时原型污染可能已经写进当前 realm。
 */
export interface SafeValueFactory {
  /**
   * 造一个空的可写构造目标：唯一合法形态是 Object.create(null)（§7.2.3 规则 3）。
   * 禁止对象字面量、禁止 Object()、禁止复用宿主字面量的原型——否则写出的对象仍带 Object.prototype，
   * 会被 validateValue 以 object-with-prototype 拒在值模型之外（§9.1 规则 3）。
   * 返回值是**可变**缓冲、不是最终值：只有经 finish 之后才是 §9.1 意义上的 PlainObject。
   *
   * @returns 原型为 null 且无自有键的可写记录；调用方只能把它交给 defineOwn 与 finish，
   *          不得直接返回给 DSL 或赋回宿主对象（§7.2.3 规则 5）
   */
  emptyObject(): Record<string, ExpressionValue>;
  /**
   * 对象字面量的**唯一**写入通道（§7.2.3 规则 1 与 3）：键名判定加 defineProperty，杜绝语法直写。
   *
   * 直写 target 的 __proto__ 键会命中 Object.prototype 上的 setter，把污染写进当前 realm 的全局原型，
   * 且该对象随后可能带着污染进入结果缓存与平台状态——这是契约点名的最大可利用缺陷（§7.2.3 首段）。
   * 描述符固定为 `{ value, enumerable: true, writable: false, configurable: false }`：
   * enumerable 缺省是 false，漏写会让 A.1 的对象真值恒为 false、keys 与 jsonStringify 恒空，
   * 对象字面量语义整体失效；后两位为 false 才使 finish 的产出成为只读快照（§4.4.1 不变量 7）。
   * 键名判定复用唯一入口 assertSafeKey（callSite 为 interpreter，F-62 要求该分支必带 ctx），
   * 违规抛 UNSAFE_PROPERTY 语义的哨兵并按 §7.2.3 映射表转成 phase='execute'；本方法不清洗、不改写键名。
   *
   * @param target emptyObject 产出的无原型缓冲；传入带原型对象在结构上判不出来，但产出值过不了值校验
   * @param key 已求值的键名（计算键与模板键同样走这里，§7.2.2 项 5）；危险键在此抛出
   * @param value 待绑定的属性值，须是已过 §9.1 校验的表达式值（规则 4 的"产出即校验"在调用点完成）
   * @param ctx 当前执行上下文；审计与 Trace 要绑定"哪一次执行的哪个键"，缺它在该分支直接不可编译
   */
  defineOwn(target: object, key: string, value: ExpressionValue, ctx: import('../runtime/context').ExecutionContext): void;
  /**
   * 收尾判定（§7.2.3 规则 4 的产出前闸门）：规模复校加冻结为只读快照，供 §9.1 值校验与缓存准入。
   *
   * 键数复校不是冗余：defineOwn 是逐次的 O(1) 写入、不查上限，批量判定只有这一处，
   * 缺了它 maxObjectProperties 对对象字面量形同虚设。冻结使产出满足不变量 7 的对外只读，
   * 并让结果缓存（§8.4）拿到不可变对象。
   * 本方法刻意只做这两件事：不再判危险键（写入侧已判）、不跑 validateValue 的深度与元素校验（调用点负责）。
   *
   * @param target 已写完的构造缓冲，通常是 emptyObject 的返回值
   * @param ctx 上限来源，取 ctx.limits.maxObjectProperties（本次执行的合成值，非 Profile 缺省）
   * @returns 冻结后的 ExpressionValue（实际为 PlainObject）；超限抛 EXECUTION_LIMIT——
   *          解释器路径以异常上抛、由执行边界统一包成 Result，不返回 Result
   */
  finish(target: object, ctx: import('../runtime/context').ExecutionContext): ExpressionValue;
}

/**
 * 构造 SafeValueFactory 实例（§7.2.3 的对象构造侧契约，F-45）：解释器在模块级持有一个
 * （runtime/interpreter.ts 顶部），DSL 里全部对象字面量与计算键对象的构造都经它。
 *
 * 无状态是刻意的：工厂不缓存、不计数，上限一律从**每次调用传入的 ctx** 取，
 * 因此同一实例可跨执行、跨租户安全复用（§7.7 的隔离靠上下文而非实例边界），也不留下跨调用的可观测副作用。
 * 三个方法合起来构成"无原型构造 → 唯一写入通道 → 收尾冻结"的闭环，
 * 绕过其中任一步（例如自己写 target 的方括号赋值）都直接违反 §7.2.3 规则 1 与 3，
 * 且不会有任何补偿性检测——值层的兜底拒绝要到 validateValue 才发生，那时污染可能已经写进全局原型。
 *
 * @returns 新的工厂对象（方法集为字面量而非 class 实例，无闭包状态，可当纯函数式的单例使用）
 */
export function createSafeValueFactory(): SafeValueFactory {
  return {
    /**
     * 契约侧见上方 SafeValueFactory 的 emptyObject 签名。实现只有 Object.create(null) 加一次类型断言：
     * 断言不产生任何运行时校验，返回的仍是可写缓冲，值模型意义上的不可变要到 finish 才成立；
     * 刻意不做冻结——冻结后的对象无法再走 defineOwn，闭环顺序由调用方保证。
     *
     * @returns 原型为 null 的空记录；自有键数为 0，故 A.1 下真值为 false，jsonStringify 得空对象
     */
    emptyObject(): Record<string, ExpressionValue> {
      return Object.create(null) as Record<string, ExpressionValue>;
    },
    /**
     * 契约侧见上方接口签名。落地顺序不可颠倒：先 assertSafeKey 再 defineProperty——
     * 键名判定走全文唯一入口（callSite 为 interpreter，interpreter 分支必带 ctx，F-62），
     * 命中危险键时哨兵先抛出、写入不发生，目标对象因此不会留下半成品键；
     * 描述符三位的取舍（enumerable 必须显式 true，另两位必须 false）见接口注释的理由。
     * 本实现不判 value 的合法性，也不查累计键数：前者由解释器在节点出口校验，后者集中在 finish。
     *
     * @param target 无原型构造缓冲
     * @param key 待写入键名；危险键在此抛 SafeKeyViolation，由解释器转成 UNSAFE_PROPERTY（phase='execute'）
     * @param value 绑定的属性值，原样写入描述符的 value 位，不做复制或规范化
     * @param ctx 仅供 assertSafeKey 做审计绑定，不参与写入语义本身
     */
    defineOwn(target, key, value, ctx): void {
      assertSafeKey(key, { callSite: 'interpreter', ctx });
      Object.defineProperty(target, key, {
        value, enumerable: true, writable: false, configurable: false,
      });
    },
    /**
     * 契约侧见上方接口签名。超限判定按 Object.keys 计数（自有可枚举键），与 A.1 的对象真值口径同源；
     * 抛出的是 EXECUTION_LIMIT 加 phase='execute'，details 带 limit、effective、consumed 三个标量，
     * 让审计侧直接读出"生效上限是多少、这次写到几个"，不含键名与值（§13.4 脱敏，details 只允许标量）。
     * Object.freeze 只锁自有属性的增删改、不递归：嵌套值应是各自 finish 出来的冻结对象，
     * 未冻结的越域内层由 validateValue 在执行边界拒下，本方法不承担深度遍历（避免与值校验重复付费）。
     *
     * @param target 待收尾的构造缓冲
     * @param ctx 提供 ctx.limits.maxObjectProperties，即本次执行的合成上限
     * @returns 冻结后的 ExpressionValue（断言成 PlainObject）；键数越界时抛 EXECUTION_LIMIT 而非返回违规体
     */
    finish(target, ctx): ExpressionValue {
      const keys = Object.keys(target);
      if (keys.length > ctx.limits.maxObjectProperties) {
        throw makeError('EXECUTION_LIMIT', 'execute', 'object property count exceeded', {
          details: { limit: 'maxObjectProperties', effective: ctx.limits.maxObjectProperties, consumed: keys.length },
        });
      }
      return Object.freeze(target) as PlainObject;
    },
  };
}