/**
 * expression-testkit（§15 / 附录 G.3）：一致性断言工具。
 * 编译期 vectors 比对 diagnostics[].code/severity/phase/span/params；
 * 运行期 vectors 比对 value / error.code / error.phase / error.details / span / stats.steps / 调用序列。
 * golden vectors 见 src/vectors/（附录 A 逐行 × 附录 E 逐码）。
 * 口径补注（本批按实现核对所得）：上面两行的完整断言面里，本文件导出的两个函数只覆盖
 * diagnostics 的 code/severity/phase/params 与 value / error.code / error.phase / error.details；
 * 诊断与错误的 span、stats.steps、调用序列由 test/ 下的用例直接读引擎返回值断言，testkit 暂无对应入口。
 */
import type { Diagnostic, ExpressionError, ExpressionValue, Result } from '@lowcode-expr/core';
import semanticsVectors from './vectors/semantics.vectors.json';

/** 冻结的语义 vectors 数据包（附录 A 逐行 × 附录 E 逐码导出，G.3 的 oracle）；原样转出 JSON，不做运行时改写或排序。 */
export { semanticsVectors };

/**
 * 编译期 vector 的期望形状：附录 G.3 冻结的 vectors JSON 在 TS 侧的投影，刻意不是 Diagnostic 的完整镜像。
 * 口径是"子集断言"——只有期望里出现的字段参与比对，缺省字段一律跳过，这样同一份比对器既能写最小用例也能写全量用例。
 */
export interface CompileExpectation {
  /**
   * 期望 compile() 的成功位，语义等于"诊断序列里没有 error 级条目"（§4.1 编译面的结论口径）。
   * 本文件的两个断言工具都不读它：assertDiagnostics 只吃下面的 diagnostics，
   * assertRuntime 判的是 RuntimeExpectation.ok，所以它由用例自己 assert.equal。
   * 保留在此是为了与 vectors 的期望面同形。诚实记录：semantics.vectors.json 的 expect 用的是
   * compileError 与 params 平铺形态，test/vectors.test.ts 也自建了局部 Vector 类型，
   * 因此本字段与 diagnostics 目前在库内没有生产者，只起契约声明作用。
   */
  success: boolean;
  /**
   * 期望的诊断序列：元素是 Diagnostic 的**投影**而不是完整镜像——code 必填，
   * severity / phase / params 可选，只有期望里出现的字段参与比对（子集断言，见 assertDiagnostics）。
   * 比对按下标逐条进行，产出序即数组序，不做集合包含；实参条数只要求不少于期望条数，
   * 多出来的诊断（一次编译常带 warning 与后续诊断）不算违规。
   * `undefined` 表示本用例不比诊断，直接得空问题集；传入前的过滤（例如只留 severity 为 error 的子集）
   * 由调用方完成，本字段不承担筛选语义。
   */
  diagnostics?: {
    /**
     * 期望序列里第 i 条诊断的码，本元素形状唯一的必填成员、也是唯一恒参与比对的字段
     * （assertDiagnostics 无条件读它）。写入方是用例：G.3 的 vectors JSON 用平铺的 expect.compileError
     * 表达，由 expression-testkit/test/vectors.test.ts 在 compile() 之后拼成单元素数组传入。
     * 取值域是附录 E 冻结的 53 码中属编译面的那批（产出者全是 makeDiagnostic，phase 取六值子集）。
     * 类型刻意写 string 而不是复用 Core 的 ExpressionErrorCode：vectors 是冻结 JSON 文本，
     * 接枚举会让新增码必须先改 testkit 才能落库；代价是拼错的码不在类型层翻红，
     * 只在比对时以 'diag[i].code: expected X, got Y' 暴露，如实记录。
     * 元素形状内联而不抽成 ExpectedDiagnostic：它只服务这一枚数组成员，命名等于把 vectors 的
     * 局部投影升格为 testkit 的公开契约，并与 Core Diagnostic 形成需要人工同步的双写口径。
     */
    code: string;
    /**
     * 期望的诊断等级，可选，给出才比对（子集断言）。合法三值是 error / warning / hint，
     * 含义与阻断性见 Core 的 Diagnostic.severity：只有 error 影响 CompileResult.success。
     * 现网用法是反向的：vectors.test.ts 在调用前先把实参按 severity === 'error' 过滤再传入，
     * 于是本枚在所有存量用例里都不出现——不写它等于"不比等级"，等级由调用方的筛选保证。
     * 保留它的理由是跨端差分：若某端把该拒绝的判定降级成 warning，过滤后条数会变，
     * 而只有显式写 severity 的用例能指出"第 i 条本身就是 warning"。
     * 同样写 string 以直落 JSON 文本，不做取值穷举。
     */
    severity?: string;
    /**
     * 期望的产出阶段，可选，给出才比对。取值域是 §13.2 的 DiagnosticPhase **六值**
     * （lex / parse / semantic / type / security / artifact）；execute 与 function 属运行期通道，
     * 出现在这里必然判不等，也顺带抓住"把编译期结论挪到执行面报"的通道违规（规则 5 的通道互斥）。
     * 用途是与附录 E 的"阶段"列对账：那一列是码允许的**集合**，本枚只锁本次实际产出的那一格，
     * 因此同码不同阶段的实现漂移只有写了它才看得见。语义按 F-74 是"判定域"而非"代码归属"，
     * 别拿它当模块路径读。
     */
    phase?: string;
    /**
     * 期望的结构化参数**键子集**（标量三值表，键名与 Core 的 Diagnostic.params 同源），
     * 由 assertDiagnostics 逐键严格判等：实参里多出的键不算违规，缺的键报 got undefined。
     * 写入方仍是 vectors JSON（expect.params 平铺），消费点是那个 Object.entries 循环——
     * 它是本形状里唯一做集合内包含而不是逐字段对齐的成员，因为一次诊断常带额外定位信息。
     * 值限标量有三处后果：数组/嵌套对象无法在此断言（另有专属用例）；JSON 侧的 number 与 string
     * 不互相放宽，故 5 与 "5" 判不等——序列化形态分叉正是 G.3 四端一致性要抓的对象；
     * 布尔与数字也不做隐式转换。键名须与产出点写入时一致（如 field / name / limit / effective）。
     */
    params?: Record<string, string | number | boolean>
  }[];
}

/**
 * 运行期 vector 的期望形状：附录 A 逐行导出的语义向量在求值通道上的投影，
 * 与 CompileExpectation 同为"给出才比"的子集断言，值域对应 §13.2 的 ExpressionError 与
 * §9.1 的 ExpressionValue。字段集合刻意不含 stats、调用序列与 span：附录 G.3 要求断言它们，
 * 但各有专属用例（塞进 vectors 会让每条期望变成不可读的全字段快照）。
 * 消费点在 test/vectors.test.ts 的每条求值用例之后，属 §14.2 变更门禁与 §18.5 四端差分共用的一份 oracle。
 */
export interface RuntimeExpectation {
  /**
   * 期望的 Result 分支，必填且恒参与判定：true 走 value 比对，false 走 error 一侧的三字段比对。
   * 不等时只记一条 ok 问题串并立即短路返回——分支不同则 value 与 error 根本无从对照，
   * 继续逐字段比会在缺失那一侧上产出一串噪音（还会抛 TypeError，让用例看起来像工具坏了）。
   * 必填是刻意的：写成可选会让未填的用例恒判不等，把真实失败盖成形状错误。
   */
  ok: boolean;
  /**
   * 期望的求值结果，仅在 `ok` 为真且本字段给出（非 undefined）时参与比对。
   * 判等口径是宿主 JSON.stringify 的文本相等，不是附录 A.2 的相等规则：-0 与 0 因此同串（串化即归一），
   * 而键序不同的两个同内容对象判不等——这是刻意的，vectors 是冻结文本，序列化形态分叉本身就是要抓的缺陷
   * （§4.4.3 的 wire 编码与 §11.4 的 ValidationResult 结构都走这条路）。
   * "结果必须是 undefined"这类断言无法用本字段表达（undefined 等于不比对），
   * vectors 侧另用 valueUndefined 标记，由用例自己判，不经本接口。
   */
  value?: unknown;
  /**
   * 期望错误码，取值域是附录 E 冻结的 53 码集合（§13.2 的 ExpressionErrorCode）。
   * 给出才判，用于"只要求失败、不锁死码"的用例；与 errorPhase 各自独立判定，
   * 两者都不合会产出两条问题串。§13.2 规则 8 的通道互斥（同一次失败只在一条通道有记录）
   * 不由本字段表达，跨码另有专门用例；类型写 string 是为了直接落 JSON 原样文本。
   */
  errorCode?: string;
  /**
   * 期望的产出阶段，比对 ExpressionError.phase，取值域是 §13.2 的 PipelinePhase **八值**：
   * lex / parse / semantic / type / security / artifact / execute / function。
   * 后两值只出现在运行期通道；编译面的 Diagnostic 用的是六值子集 DiagnosticPhase（无 execute 与 function）。
   * 用途是区分编译期结论与执行期失败这两条互斥通道（§13.2 规则 4：phase 表示判定域，与码同记）。
   */
  errorPhase?: string;
  /**
   * 期望 ExpressionError.details 的**键子集**（附录 E 各码的结构化字段，如 limit / effective /
   * consumed / param / reason），逐键严格判等：实际多出的键不算违规，缺的键报 got undefined。
   * 值限标量三型，且 JSON 侧的 number 与 string 不互相放宽，因此同一读数在两端序列化不同时照样翻红——
   * 这正是 G.3 四端一致性要抓的形态。错误 span 与身份三件套（expressionId / executionId / traceId）
   * 刻意不在这里比，各有专属用例。
   */
  errorDetails?: Record<string, string | number | boolean>;
}

/**
 * 编译期 vectors 的比对器（附录 G.3 的编译通道），处在 test/vectors.test.ts 每条用例 compile() 之后。
 * 比较的是哪些字段：按下标 i 逐条对照 actual[i] 与 expected[i] 的
 * ① code（期望必填，恒比对）② severity（仅期望给出时比对）③ phase（仅期望给出时比对）
 * ④ params 的每个期望键（严格不等即记一条，实参里多出来的键不算违规）。
 * 条数只要求 actual.length >= expected.length，不要求相等：一次编译常带 warning 与后续诊断，
 * 用例只断言"前若干条覆盖期望"。计数不足时短路返回单条问题——继续逐字段比会在 undefined 上取属性，
 * 产出的全是噪音（且会抛 TypeError 让用例看起来像工具坏了）。
 * 刻意不比对：span（各码归属由附录 E 第 5 列逐码冻结，另有用例断言）、message 文本（i18n 未收敛，AC-09）、
 * expected/actual 的 TypeRef 细节、诊断条目的产出顺序之外的集合关系。
 * 诊断的过滤（如只留 severity==='error'）由调用方完成后传入，本函数不做任何筛选。
 *
 * @param actual compile() 产出的 Diagnostic 序列（可为过滤后的子集），下标即比对锚点
 * @param expected 期望序列，取自 CompileExpectation.diagnostics；undefined 或空数组表示"本用例不比诊断"，直接得空问题集
 * @returns 问题描述串数组，空即通过。格式固定为可拼进断言消息的单行文本：
 *          计数不足时 'diagnostic count: expected >= N, got M'；
 *          字段不合时 'diag[i].code: expected X, got Y'（severity / phase 同形），
 *          params 逐键 'diag[i].params.<键>: expected <期望>, got <实际>'（实际缺失显示 undefined）
 */
export function assertDiagnostics(actual: readonly Diagnostic[], expected: CompileExpectation['diagnostics']): string[] {
  const problems: string[] = [];
  if (!expected) return problems;
  if (actual.length < expected.length) {
    problems.push(`diagnostic count: expected >= ${expected.length}, got ${actual.length}`);
    return problems;
  }
  expected.forEach((e, i) => {
    const a = actual[i];
    if (a.code !== e.code) problems.push(`diag[${i}].code: expected ${e.code}, got ${a.code}`);
    if (e.severity !== undefined && a.severity !== e.severity) problems.push(`diag[${i}].severity: expected ${e.severity}, got ${a.severity}`);
    if (e.phase !== undefined && a.phase !== e.phase) problems.push(`diag[${i}].phase: expected ${e.phase}, got ${a.phase}`);
    if (e.params) {
      for (const [k, v] of Object.entries(e.params)) {
        if (a.params?.[k] !== v) problems.push(`diag[${i}].params.${k}: expected ${String(v)}, got ${String(a.params?.[k])}`);
      }
    }
  });
  return problems;
}

/**
 * 运行期 vectors 的比对器（附录 G.3 的求值通道），比较 Result 的分支与分支内被期望点名的字段。
 * 比较的是哪些字段：① ok 恒比对，不等即只记一条并短路返回（分支不同则 value 与 error 无从对照）；
 * ② ok 为真时比 value，且仅在期望给出（非 undefined）时比；③ ok 为假时比 error.code（期望给出即比）、
 * error.phase、以及 errorDetails 里逐个键的 details 值（严格不等即记，多出的实际键不算违规）。
 * 值的判等口径是宿主 JSON.stringify 的文本相等，不是 A.2 的相等规则：-0 与 0 因此同串（串化即归一），
 * 而键序不同的两个同内容对象会判不等——这是刻意的，vectors 是冻结文本，序列化形态分叉本身就是要抓的缺陷
 * （§4.4.3 的序列化口径与 §11.4 的 ValidationResult 结构都走这条路）。undefined 期望整体跳过比对，
 * 所以"结果必须是 undefined"这类断言由用例侧自己写（见 vectors 的 valueUndefined），不经过本函数。
 * 刻意不比对：stats（步数、函数成本、回调数）、调用序列、错误 Span、retryable、expressionId / executionId / traceId
 * ——它们各有专属用例，塞进这里会让 vectors 变成不可读的全字段快照。
 * 本函数不抛错也不断言，只汇报问题串，交由调用方决定是 deepEqual 空数组还是收集成报告。
 *
 * @param actual evaluate / evaluateSync 产出的 Result<ExpressionValue>；ok 分支决定下面比哪组字段
 * @param expected 期望（RuntimeExpectation）；ok 必填，其余字段按"给出才比"的子集口径生效
 * @returns 问题描述串数组，空即通过。格式为单行可拼接文本：
 *          分支不合时仅一条 'ok: expected <期望>, got <实际>'；值不合时 'value: expected <JSON>, got <JSON>'；
 *          错误面为 'error.code: expected X, got Y'、'error.phase: expected X, got Y'、
 *          'error.details.<键>: expected <期望>, got <实际>'（实际缺失显示 undefined）
 */
export function assertRuntime(actual: Result<ExpressionValue>, expected: RuntimeExpectation): string[] {
  const problems: string[] = [];
  if (actual.ok !== expected.ok) {
    problems.push(`ok: expected ${expected.ok}, got ${actual.ok}`);
    return problems;
  }
  if (actual.ok) {
    if (expected.value !== undefined) {
      const a = JSON.stringify(actual.value);
      const b = JSON.stringify(expected.value);
      if (a !== b) problems.push(`value: expected ${b}, got ${a}`);
    }
  } else {
    const e: ExpressionError = actual.error;
    if (expected.errorCode !== undefined && e.code !== expected.errorCode) problems.push(`error.code: expected ${expected.errorCode}, got ${e.code}`);
    if (expected.errorPhase !== undefined && e.phase !== expected.errorPhase) problems.push(`error.phase: expected ${expected.errorPhase}, got ${e.phase}`);
    if (expected.errorDetails) {
      for (const [k, v] of Object.entries(expected.errorDetails)) {
        if (e.details?.[k] !== v) problems.push(`error.details.${k}: expected ${String(v)}, got ${String(e.details?.[k])}`);
      }
    }
  }
  return problems;
}