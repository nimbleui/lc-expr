/**
 * 危险键名判定的唯一入口（§7.2.3，F-45/F-61/F-62）。
 * 三个调用点（compiler / interpreter / adapter）复用同一实现，禁止第二份黑名单（T2-PROTO-06）。
 * 入参是以 callSite 为判别式的联合：interpreter 必带 ctx，compiler/adapter 禁止带 ctx——
 * 两侧写错都不可编译（F-62），不依赖评审约定。
 * 违规抛出 SafeKeyViolation（内部哨兵），由各调用点按映射表转成契约载体：
 *   compiler    → Diagnostic.phase='security'
 *   interpreter → ExpressionError.phase='execute'
 *   adapter     → ProviderRead{status:'error', code:'UNSAFE_PROPERTY'}（不得直接构造 ExpressionError）
 */
import type { SourceSpan } from '../types';
import type { ExecutionContext } from '../runtime/context';

export type AssertSafeKeyOpts =
  | {
    /**
     * 判别式腿：本支只接受字面量 'interpreter'，由 runtime/accessor.ts 与 runtime/values.ts 的三处
     * assertSafeKey 调用点原样写入，再原样搬进 SafeKeyViolation.callSite。
     * 它决定失败后落哪一种契约载体——§7.2.3 映射表里 interpreter 对应 ExpressionError.phase='execute'，
     * 不是 'security'（那是 compiler 支的下落）。刻意用调用点身份而不是阶段名：F-61 已把 phase 一词
     * 占给 Diagnostic 六值与 ExpressionError 八值，'runtime' 也不在本取值域内；判别式写成别的串在
     * 类型层不可编译，联合收窄因此不依赖评审约定。
     * 两支都保持匿名内联而不抽成两个命名 interface：入参载体的全部意义是「作为这个联合的成员存在」，
     * 抽名后调用方可以单独引用 interpreter 支、绕开 compiler 支禁止带 ctx 的互斥约束，也会让两支
     * 脱离联合成为可独立外供的名字，平白扩张 Core 的导出面。
     */
    callSite: 'interpreter';
    /**
     * 本次执行的上下文，存在理由是让「运行期拒绝必须绑到某一次执行」成为编译期判据（F-62）：
     * 本支缺 ctx 直接 TS2345，于是 §7.5.1 禁止的「缺上下文就补一个默认对象」这条路写不出来。
     * 如实登记现状：assertSafeKey 的函数体从不读这个字段（判定只用 rawKey 走归一腿），它的价值全在
     * 约束调用侧；真实消费在调用点自己那边——拒绝要落到 §13.1 的 Trace 与 §13.3 的审计计数上。
     * 不参与 policyFingerprint / contextFingerprint（附录 D.3、D.6），也不进 §4.5.2 的两类缓存键；
     * 它是运行期活对象，含本字段的入参整体不可序列化，不得随产物落库或投递给 Worker（§7.6.1）。
     */
    ctx: ExecutionContext;
    /**
     * 违规键名（或计算键表达式）自己的区间，可缺省。写入点在调用方：accessor 传当前 node.span，
     * values.ts 的对象构造处省略——省略即由转换点回退到当前节点区间，而不是在本文件里兜一个零宽段。
     * 附录 E 把 UNSAFE_PROPERTY 的 span 归属冻结为 property，属 §13.2 规则 9 第 3 级的「该带必带」档，
     * 所以缺省策略归调用点负责，本类型只陈述「可以为 undefined」这一事实。
     * 与 rawKey 同样只作记录：危险与否看归一后的键名，不看区间；本字段不参与任何指纹与缓存键计算。
     */
    span?: SourceSpan
  }
  | {
    /**
     * 非运行期两条腿合用一支：'compiler' 覆盖编译期的静态键与计算键字面量判定，落
     * Diagnostic.phase='security'；'adapter' 覆盖 Context Adapter 的键名规范化（§7.2.1 项 4），落
     * ProviderRead{status:'error', code:'UNSAFE_PROPERTY'}，宿主侧不得自行构造 ExpressionError。
     * 两支的类型约束完全相同（都不许带上下文、区间都可缺省），差别只在下游映射表选哪一行，
     * 因此合并为一支而不是并列三支——多一支只会让判别式集合与 §7.2.3 的映射表各说各话。
     * 如实登记现状：本仓库这两个取值目前没有产出点，compiler 与 adapter 直接调 isDangerousKey
     * 自转载体；保留它们是「三个调用点复用同一入口」（T2-PROTO-06）的接口位，不是已打通的链路。
     */
    callSite: 'compiler' | 'adapter';
    /**
     * 反向锁：本支把 ctx 写成 `ctx?: undefined`，而不是干脆不声明这个字段。
     * 两个效果同时成立：塞一个真实 ExecutionContext 进来即 TS2345/TS2353，堵住编译期伪造上下文
     * （编译期本来没有执行实例，编一个出来就等于给 §7.5.1 的 fail-closed 开后门）；显式传 undefined
     * 则等价于不传，调用方展开入参时不必做条件删键。
     * 与 'interpreter' 支的 ctx 一样属运行期对象：不进指纹（D.3/D.6）也不进缓存键（§4.5.2）。
     */
    ctx?: undefined;
    /**
     * 键段区间，含义与 interpreter 支的同名成员一致，来源不同：编译期取自 AST 节点区间，或由源码
     * 回扫算出的键段（analyzer 的 keySegmentSpan 与 objectKeySpan，F-78 把归属钉在键那一段）；
     * adapter 支则来自 Provider 读到该键的位置。
     * 本支没有运行期节点栈可回退，缺省就得到一条不带 span 的诊断，而附录 E 对该码是「该带必带」，
     * 因此两个调用点都应在进入判定前算好区间，省略只作降级容忍看待，不是合法写法。
     */
    span?: SourceSpan
  };

/** 内部哨兵：不是公共错误契约（§13.2 规则 1），穿越公共边界前必须被转换。 */
export class SafeKeyViolation {
  readonly code = 'UNSAFE_PROPERTY' as const;
  /**
   * 哨兵构造器：只做字段搬运，不拼 message、不捕堆栈——刻意不是 Error 子类，
   * 让 §13.2 规则 1 的「公共错误对象不得携带堆栈/cause」在哨兵层就成立，转换后也带不出去。
   * 字段全部 readonly：转换点（interpreter 的 catch）只读不改，避免同一违规在两条通道被改写。
   *
   * @param rawKey 触发拒绝的**原始**键名（未归一形态）。判定用归一值，记录用原文：
   *               若把归一值回写进来，同形字/零宽变体在审计与 Trace 里会被「洗白」成 ASCII，
   *               §18.5 的逐字段比对与附录 D.5 的审计取证就看不到真实攻击输入
   * @param callSite 调用点身份，取值域等于 AssertSafeKeyOpts 的判别式集合（compiler | interpreter | adapter），
   *                 不是阶段名（F-61：phase 一词已被 Diagnostic.phase 六值与 ExpressionError.phase 八值占用）。
   *                 它决定哨兵被转成哪种契约载体，写错即偏离 §7.2.3 的映射表；'runtime' 不属于本集合
   * @param span 违规键名或计算键表达式的区间，原样取自 opts.span。缺省时由调用点回退到当前节点
   *             （见 runtime/accessor.ts 与 interpreter 的转换处），因为 UNSAFE_PROPERTY 的
   *             span 归属在附录 E 第 5 列是 property，非归属 none 的码该带必带（§13.2 规则 9 第 3 级）
   * @param executionId 触发违规的那一次执行标识，仅 'interpreter' 支有值（取自 opts.ctx.executionId）。
   *             这是 ctx 必填的**实际用途**：把拒绝在判定现场就钉到"哪一次执行的哪个键"（§7.2.3 / §13.1），
   * 转换点据此填 ExpressionError.executionId，bindError 的"缺则补、不覆盖"于是不会改写它。
   * 不携带 expressionId / traceId：那两枚由转换点的 ctx 补齐即可，哨兵只带"判定现场才知道、
   * 事后可能拿不到"的那一枚——跨上下文复用访问器时，catch 侧的 ctx 未必是触发违规的那一次执行。
   */
  constructor(
    readonly rawKey: string,
    readonly callSite: 'compiler' | 'interpreter' | 'adapter',
    readonly span?: SourceSpan,
    readonly executionId?: string,
  ) {}
}

/** 危险键名集合（冻结）：__proto__ / prototype / constructor。 */
const DANGEROUS = new Set(['__proto__', 'prototype', 'constructor']);

/**
 * 同形字折叠（§7.2.3 规则 2 的「同形字」腿）：NFKC 不覆盖的西里尔/希腊形近字符，
 * 只收与三个危险键名字母形近的常见子集；完整 confusables 表随 AC-02 的 Unicode 位表交付。
 */
const CONFUSABLES: Record<string, string> = {
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x',
  'і': 'i', 'ј': 'j', 'ѕ': 's', 'ԁ': 'd', 'ո': 'n', 'ռ': 'r', 'տ': 't',
  'υ': 'u', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'α': 'a', 'ε': 'e', 'ι': 'i',
  'κ': 'k', 'ν': 'v', 'ω': 'w', '＿': '_',
};

/**
 * 变体归一：NFKC → 去零宽字符 → 同形字折叠 → toLowerCase，是危险键判定的唯一预处理腿
 * （§7.2.3 规则 1「判定入口唯一」、规则 2「变体归一后判定」）。四步顺序不可调换：
 * NFKC 先把兼容形式落回标准 ASCII（全角下划线 U+FF3F → `_`），此时同形字表才只需覆盖折叠后的形态；
 * 零宽字符（U+200B/200C/200D/FEFF）在 NFKC 之后清，否则 `__pro\u200bto__` 会先污染折叠输入；
 * 大小写折叠放最后，让折叠表本身只登记小写键（`__PROTO__` 与 `__proto__` 收敛到同一个判定结果，
 * 避免「部分宿主环境不构成污染但必须同样拒绝」的实现分歧，§7.2.3 规则 2 末句）。
 * CONFUSABLES 只收三个危险键名字母的**小写**形近字符（西里尔/希腊常见子集），不是完整 Unicode confusables 表——
 * 完整位表随 AC-02 交付（ADR-0001 §3 登记为「默认 ASCII 子集」），表外同形字不承诺命中。
 * 已知口径偏差（如实记录，不改代码）：折叠发生在 toLowerCase **之前**且表内只有小写键，
 * 因此「大写同形字」这一组合绕得过判定——实测 `isDangerousKey` 对西里尔大写 Er（U+0420）与
 * 希腊大写 Omicron（U+039F）替换后的 `__Рroto__`、`__PRΟTΟ__` 均返回 false，而对应小写形近字符
 * 与全角变体都能命中。该串本身不等于 `__proto__`、不会触发 setter，故不构成直接污染，
 * 但与 §7.2.3 规则 2「同形字与大小写变体」同时覆盖的口径不符：某端若先折叠再小写（或反之）
 * 就会与本合同给出相反答案，四端逐字段比对（§18.5）在此分叉。
 * 不做的事：不解码 `\u005f\u005fproto` 这类源码转义（转义在词法层解码，§4.2.4），
 * 也不判规模/深度（属 §4.2.6、§7.2.2 各自的预算），本函数是纯字符串映射、无副作用。
 *
 * @param raw 待归一的键名原文：静态键、标识符、计算键或模板键的求值结果、Adapter 侧的外部数据键名；
 *            必须是**已解码**的 UTF-16 字符串，传源码字面量原文会让转义绕过判定
 * @returns 归一后的键名：仅用于与 DANGEROUS 集合比对，禁止回写为对象键或用于取值
 *          （取值按原文，§7.2.2）；表外字符原样保留，只有兼容形式、零宽、同形字与大小写被改写
 */
export function normalizeKeyName(raw: string): string {
  let s = raw.normalize('NFKC');
  s = s.replace(/[​‌‍﻿]/g, '');
  let out = '';
  for (const ch of s) out += CONFUSABLES[ch] ?? ch;
  return out.toLowerCase();
}

/**
 * 危险键名的唯一谓词：归一后是否落在冻结集合 { __proto__, prototype, constructor }（§7.2.3 规则 1、2）。
 * 四个消费方共用它——Lexer/Compiler 的静态键与标识符（§4.2.2，共用同一入口、两个消费方，F-69）、
 * Interpreter 的成员访问与对象构造（§7.2.2 项 5、§7.2.3 项 3）、Context Adapter 的键名规范化（§7.2.1 项 4）。
 * 本函数**只判定不报错**：判定与载体分离，调用点才知道该产出 Diagnostic、ExpressionError 还是
 * ProviderRead（F-61 的映射表），也因此能在无 ExecutionContext 的编译期被复用。
 * 附录 G.4 的 T2-PROTO-06 以「代码扫描 + 变异测试」检查这里之外不得出现第二份黑名单副本。
 *
 * @param raw 键名原文（已解码的 UTF-16 字符串），与 normalizeKeyName 的入参同域；空串与非 ASCII
 *            字符都先走归一腿再比对，长度不受本函数约束
 * @returns 命中集合为 true。表外同形字返回 false——完整 confusables 位表随 AC-02 交付（ADR-0001 §3），
 *          这是已登记的延期口径而非漏判实现；**大写**同形字同样返回 false（折叠先于小写化），
 *          该偏差见 normalizeKeyName 的说明，属待复核项
 */
export function isDangerousKey(raw: string): boolean {
  return DANGEROUS.has(normalizeKeyName(raw));
}

/**
 * 危险键名进入对象构造前的最后一道闸（§7.2.3，F-45）：判定命中即抛 SafeKeyViolation，
 * 从而拦住 `{ '__proto__': {...} }`、`{ ['__pro'+'to__']: x }`、模板键三种不经 Adapter 的生产端形态
 * ——若放过去，`target[key] = value` 会触发 `Object.prototype.__proto__` setter 污染当前 realm 全局原型，
 * 并随结果缓存（§8.4）与平台状态扩散。规则 3 的无原型构造（Object.create(null) + defineProperty）
 * 只有在计算键先过本函数后才完整，两者缺一即失效。
 * 抛出后的载体由调用点按 §7.2.3 映射表决定，本函数不产出 Diagnostic/ExpressionError：
 * compiler → Diagnostic.phase='security'、interpreter → ExpressionError.phase='execute'、
 * adapter → ProviderRead{status:'error', code:'UNSAFE_PROPERTY'}（Adapter 不得自建 ExpressionError）。
 * 入参用**以 callSite 为判别式的联合**而非「单对象 + ctx?: + 注释写必填」（F-62）：
 * interpreter 缺 ctx 与 compiler/adapter 带 ctx 都是 TS2345，绕道改字段名是 TS2353，
 * 于是「复用同一实现、不得伪造上下文（§7.5.1 禁止默认对象补齐）」从散文禁令升级为编译期拒绝；
 * 刻意不用函数重载表达——重载只约束调用侧，实现侧仍可写成宽松形状而与声明漂移。
 * `ctx?: undefined` 允许显式传 undefined，是有意的：它等价于不传，且不会诱导实现造伪上下文。
 * 现状说明：本仓库的调用点只有 interpreter 侧（runtime/accessor.ts、runtime/values.ts 的对象构造），
 * compiler 与 adapter 目前直接调 isDangerousKey 自行转载体，'compiler'/'adapter' 两个取值无产出点。
 *
 * @param raw 待检键名原文：成员访问的 String(key)、计算键/模板键的求值结果、对象字面量的键；
 *            越界与非法一律由归一腿兜住，空串与仅零宽串判为安全（归一后不在集合内）
 * @param opts 调用点信息。callSite 三值之一，决定失败后的契约载体；ctx 仅在 'interpreter' 分支必填，
 *             用于把拒绝绑定到「哪一次执行的哪个键」（§13.1 Trace 与审计字段），另两分支类型锁死
 *             为 undefined；span 可选，供 §13.2 规则 9 第 3 级的 property 归属，缺省由调用点补当前节点区间
 * @throws SafeKeyViolation（内部哨兵，非公共错误契约）：调用点必须转换，禁止让它穿越公共边界
 */
export function assertSafeKey(raw: string, opts: AssertSafeKeyOpts): void {
  if (isDangerousKey(raw)) {
    // ctx 在此被真正消费：'interpreter' 支把执行标识钉进哨兵，另两支类型上不可能有 ctx。
    // 不读它的话，F-62 的判别式联合就只是"强制调用方传一个用不上的字段"，
    // §7.2.3 要求的"绑定到哪一次执行的哪个键"在判定现场并没有发生。
    const executionId = opts.callSite === 'interpreter' ? opts.ctx.executionId : undefined;
    throw new SafeKeyViolation(raw, opts.callSite, opts.span, executionId);
  }
}