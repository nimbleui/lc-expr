/**
 * 标准库实现（§6.1 / §6.5 / 附录 A.7）。
 * 语义以 manifest 的 description 为准（manifest 是唯一权威清单）；
 * 宿主函数内部错误按 §1.3 用 INVALID_ARGUMENT / TYPE_OPERATOR_ERROR / RUNTIME_ERROR 等专用码，
 * 以抛出 ExpressionError plain 对象表达，由解释器边界收口。
 * 高阶原语：循环在 Core 内置函数内，求值权经 LambdaInvoker 交回解释器（§6.5 决策）。
 */
import type { ExpressionValue, PlainObject } from '@lowcode-expr/core';
import {
  makeError, numberToString, toTruth, looseEquals, isDangerousKey, brandHandle,
} from '@lowcode-expr/core';
import type { FunctionContext, HigherOrderContext, LambdaHandle } from '@lowcode-expr/core';

type Impl = (args: readonly ExpressionValue[], ctx: FunctionContext) => ExpressionValue;
type HoImpl = (args: readonly (ExpressionValue | LambdaHandle)[], ctx: HigherOrderContext) => ExpressionValue;

/**
 * 标准库唯一的"入参非法"抛出点，处在 §7.3 校验链项 4 的函数体侧延伸位置。
 * 产出的是 ExpressionError plain 对象（§13.2 规则 1：不带 cause、堆栈、上下文引用、AST 节点），
 * 由解释器边界按 code/phase/retryable 三字段识别后原样透出到 Result 的 error 分支，
 * 因此不会被降级成 RUNTIME_ERROR；code 固定 INVALID_ARGUMENT、phase 固定 function（附录 E 对本码
 * 只允许 function），本包不再出现第二处成码点。Span 归属按 §13.2 规则 9 的阶梯命中第 4 级（argument，
 * 与附录 E 第 5 列同值），但 §6.2 的 FunctionContext 不投递实参 AST 位置，函数体内成形的错误因此整枚
 * 省略 span。这不属于第 1 级"无可定位源码构造"的合法省略——实参在源码里确有区间，缺的是载体而非位置——
 * 属于实现与 E 第 5 列的缺口（本会话仅记录，不改代码）；定位靠 details.param
 * 与 §13.1 Trace 的 call 记录；解释器在 §7.3 项 4 自己抛的同码错误才携带 Span。
 * 上游已按 manifest 的 params[].type 校验过一次，这里守的是 any 位与"类型对但值越界"
 * （空数组求均值、precision 超出 0..20、缺 lambda 实参）这类文档内语义。
 *
 * @param message 面向开发者的安全消息；不得嵌入被拒绝的值原文（§13.2 规则 3），只写参数名与期望形状
 * @param param 出错参数在 manifest params 里的名字，写入 details.param 供编辑器定位；
 *              省略则整个 details 缺失（调用点无法指认参数位时才允许省略）
 * @throws 恒抛出 ExpressionError（INVALID_ARGUMENT / phase function / retryable false），本函数永不返回
 */
function badArg(message: string, param?: string): never {
  throw makeError('INVALID_ARGUMENT', 'function', message, param ? { details: { param } } : undefined);
}
/**
 * A.7 转换无定义时的抛出点，供 toNumber 使用（处在 §7.3 校验链之后的函数体内）。
 * 与 badArg 的分工要按附录 E 的两码职责读：INVALID_ARGUMENT 是"这次调用的参数不合约定"，
 * TYPE_OPERATOR_ERROR 是"该值在 A.7 表里没有定义的转换结果"——null、布尔、数组、对象
 * 转数字都属后者，不能因为"看起来像传错了"就统一成 INVALID_ARGUMENT。
 * phase 固定 type（附录 E 对本码只允许 type）。Span 归属按 §13.2 规则 9 的阶梯命中第 5 级（node，
 * 与附录 E 第 5 列同值），但 §6.2 的 FunctionContext
 * 不投递 AST 位置，解释器的补 Span 机制又只覆盖 TIMEOUT / CANCELLED / 预算类码，
 * 故函数体通道的 TYPE_OPERATOR_ERROR 整枚省略 span（缺口性质同 badArg），调用点定位依赖 message
 * 与 §13.1 Trace 的 call 记录。
 *
 * @param message 说明落在 A.7 的哪一行、为何无定义；不得回显被转换的值（脱敏，§13.2 规则 3）
 * @throws 恒抛出 ExpressionError（TYPE_OPERATOR_ERROR / phase type / retryable false），本函数永不返回
 */
function typeOp(message: string): never {
  throw makeError('TYPE_OPERATOR_ERROR', 'type', message);
}
/**
 * 危险键名的运行期成码点，被 get / has（读侧）与 plainObject（写侧，即 pick / omit / groupBy 的产物）共用。
 * 依据 §7.2.3 项 6：运行期违规同样是 UNSAFE_PROPERTY 且 phase='execute'——不是 'runtime'，
 * 该值不属于 PipelinePhase，附录 E 对本码只允许 security | execute；且不得降级为 warning。
 * 判定入口仍只有 Core 的 isDangerousKey 一处（§7.2.3 项 1 的"唯一黑名单"约束，T2-PROTO-06），
 * 本包只做成码与投递，不复制任何键名集合，因此不存在第二份可分叉的判定实现。
 * 与 §7.2.2 的 SafeObjectAccessor 相比，函数参数位是另一条到达同一键名的路径：
 * 属性访问被拦不等于 get(page.o, '__proto__') 能读通，故读侧与写侧都必须在函数内自校验。
 *
 * @param key 触发拒绝的原始键名，未经 NFKC / 同形字折叠即原样写入 details.key（审计要看调用方字面量）；
 *            归一化只用于判定，不作为对外暴露的键名
 * @throws 恒抛出 ExpressionError（UNSAFE_PROPERTY / phase execute / retryable false，无 Span——
 *         本码按 §13.2 规则 9 阶梯命中第 3 级 property，即违规键名所在那一段的区间、不得上浮到整条成员链，
 *         但函数体通道拿不到该位置的 AST 区间，理由同 badArg），本函数永不返回
 */
function unsafeKey(key: string): never {
  throw makeError('UNSAFE_PROPERTY', 'execute', 'dangerous property name', { details: { key } });
}

/**
 * 把实参收窄成 string 的守卫（§7.3 校验链项 4 的函数体侧纵深）。
 * 声明了 string 参数的函数在 manifest 里已由解释器判过一次类型，
 * 这里仍逐位再判的理由有两个：实现可被单测直接调用（不经解释器），
 * 以及 any 位（join 的元素、keys 数组的项）必须把"值模型合法但语义不合"转成可读错误。
 * 刻意不做 A.7 的隐式字符串化——null 传进 trim 应当报错，而不是静默变成空串再 trim。
 *
 * @param v 实参位上已求值的 ExpressionValue；只有 typeof string 通过，null/undefined/数字/布尔/数组/对象一律拒绝
 * @param param manifest params[].name，用作 details.param 与消息里的参数名（不影响判定结果，只影响可定位性）
 * @returns 同一字符串值（不做 trim、去零宽或大小写折叠——空白与规范化策略由各函数语义决定）
 */
function asString(v: ExpressionValue, param: string): string {
  if (typeof v !== 'string') badArg(`${param} must be a string`, param);
  return v;
}
/**
 * 把实参收窄成 number 的守卫，服务 round / floor / ceil / sum / avg / pow / formatNumber / substring 下标。
 * 关键不变量：绝不做字符串→数字的隐式转换（§6.2 注册示例同条注释——静默转换会把非法入参变成 NaN，
 * 再顺着算术扩散成非有限结果）；需要转换只有显式 toNumber 一条路（A.7）。
 * 非有限数（NaN / ±Infinity）不在值域内（§9.1 规则 2、附录 A.3），已由值校验在上游拦住，
 * 本函数因此不重复判 isFinite；**结果**的溢出另有 NUMERIC_OVERFLOW 检查点（见 round / sum / avg / pow）。
 *
 * @param v 实参位上的 ExpressionValue；仅 typeof number 通过，数字串与布尔都要先经 toNumber 转换
 * @param param manifest params[].name（sum / avg 里数组元素复用数组名 'arr' 上报，指不出下标位，下标由调用方消息补充）
 * @returns 原数字值，未取整、未夹紧；小数性与范围合法性由调用方按各自参数域再判（如 precision 0..20）
 */
function asNumber(v: ExpressionValue, param: string): number {
  if (typeof v !== 'number') badArg(`${param} must be a number`, param);
  return v;
}
/**
 * 把实参收窄成数组的守卫（join 的分隔对象、高阶原语的集合位、pick / omit 的键数组位）。
 * 返回类型写成 readonly 是有意的：§9.1 的数组成员是 `readonly ExpressionValue[]`，
 * 标准库任何函数都不得就地改写调用方数据，
 * 结果一律新建再 Object.freeze（这也让高阶原语的重入与并行推定安全）。
 * 长度上限 maxArrayLength 不在此判——§9.1 规则 4 把规模约束交给 ExecutionLimits，超限拒绝由 Core
 * 的值校验与 §7.4 的预算统一执行（并携带导致超限的表达式 Span），
 * 本包只在新建集合时经 ctx.budget.checkCollection 记一次（见 map）。
 *
 * @param v 实参位上的 ExpressionValue；Array.isArray 为真才通过，字符串与对象不按"可迭代"放过
 * @param param manifest params[].name，进 details.param
 * @returns 同一数组引用（不拷贝、不逐元素校验）；元素仍属 ExpressionValue 值域，深校验由上游完成
 */
function asArray(v: ExpressionValue, param: string): readonly ExpressionValue[] {
  if (!Array.isArray(v)) badArg(`${param} must be an array`, param);
  return v;
}
/**
 * 把实参收窄成 PlainObject 的守卫，服务 get / has / keys / values / pick / omit。
 * null 与数组都按非法拒绝而非"当空对象读"：附录 A.7 把 null、数组、对象三行区分对待，
 * 把 null 静默当成 {} 会让 isEmpty、get、keys 在同一份数据上给出互相矛盾的结论。
 * 只接受无原型、仅自有数据属性的对象（§9.1 规则 3）；形状已由值校验保证，
 * 这里的分支是把"语义上不接受的键容器"转成带参数名的 INVALID_ARGUMENT。
 *
 * @param v 实参位上的 ExpressionValue；typeof object 且非 null、非 Array 才通过
 * @param param manifest params[].name，进 details.param
 * @returns 同一对象引用（不浅拷贝）；后续一律按自有键读取，不触碰原型链
 */
function asObject(v: ExpressionValue, param: string): PlainObject {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) badArg(`${param} must be an object`, param);
  return v as PlainObject;
}

/**
 * 附录 A.7 的字符串化实现，标准库内只有 toString 与 join 两个入口共用它（模板插值不走这里，
 * Core 侧另有同表的 stringifyForTemplate，处在 §5.1 解释执行的 Template 分支）。
 * 四条上表的口径逐字实现：null 与 undefined 同为空串；布尔出 'true' / 'false' 字面量；
 * 数字交 Core 自带的 numberToString（§9.1 规则 2：不依赖宿主 String(number) 的引擎方言），
 * 于是 1e21 出 '1e+21'、-0 在输出层归一为 '0'，四端同一数字同一文本；字符串原样。
 * 数组与对象刻意不兜底：A.7 要求显式 join(arr, sep) / jsonStringify(obj)，
 * 隐式串化会产出 '[object Object]' 这类随宿主分叉的文本，所以宁可失败。
 * 两通道错误码不同名是通道分工而非判定分叉：函数侧报 INVALID_ARGUMENT（phase function，§1.3 函数专用码），
 * 模板侧由 Core 报 INVALID_EXPRESSION_VALUE（A.7 表首列，phase execute）——文档未给函数通道冻结码名，
 * Phase 1 按"函数体内不合参数语义"归 INVALID_ARGUMENT，与 §13.2 的两条通道互斥规则并存。
 *
 * @param v 待串化的 ExpressionValue；由 toString 的 any 位或 join 的数组元素投递，不做二次值校验
 * @returns 定义内的十进制/字面量文本；nullish 为空串，字符串恒等；数组与对象永不返回（按上段成码抛出）
 */
function stringifyA7(v: ExpressionValue): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return numberToString(v);
  if (typeof v === 'string') return v;
  throw makeError('INVALID_ARGUMENT', 'function', 'array/object requires explicit join()/jsonStringify()');
}

/**
 * 把键值对装配成 §9.1 的 PlainObject，是 pick / omit / groupBy 三个"产出对象"的函数唯一的成形点。
 * 三重加固按 §7.2.3 的构造安全口径叠放：Object.create(null) 断开原型链（产物上永不存在 prototype /
 * constructor 可达路径）、逐键 defineProperty 设 enumerable 且只读不可配置、最后整体 freeze。
 * 键在写入前先过 isDangerousKey，即"写出侧"同样拒绝危险键名——与 get / has 的读侧拒绝成对，
 * 否则危险键可以借 pick 的入参或 groupBy 的 lambda 返回值被复制进结果对象再流向下游。
 * 值一律不深拷贝：上游投递的已是冻结值域内数据，复制只会破坏引用相等语义（附录 A.2）。
 * 属性数上限 maxObjectProperties 与深度不在此自查，由解释器按 §7.3 项 6 的返回值校验统一判定。
 *
 * @param entries 键值对序列；顺序即产物自有键序，keys / values / jsonStringify 的输出序都依赖它（清单 keys 项的插入序口径）。
 *                 同键重复出现时按 defineProperty 的 no-op 语义处理：值 SameValue 相同静默通过（pick 传重复键即此形），
 *                 值不同则抛宿主 TypeError，被解释器收口成 RUNTIME_ERROR——文档未冻结该场景，Phase 1 不去重、不兜底
 * @returns 冻结的无原型只读对象；entries 为空得到空对象（isEmpty 据此判 true）
 */
function plainObject(entries: [string, ExpressionValue][]): PlainObject {
  const out = Object.create(null) as Record<string, ExpressionValue>;
  for (const [k, v] of entries) {
    if (isDangerousKey(k)) unsafeKey(k);
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: false, configurable: false });
  }
  return Object.freeze(out) as PlainObject;
}

/**
 * 判定一个实参位是不是 LambdaHandle，处在 §6.5 规则 0 的实参投递口径上，是全部高阶原语的准入前置。
 * 判据是 Core 导出的 brandHandle 符号：本包只用它做身份判定，宿主函数即便自造带该符号的对象也无从求值——
 * 解释器按编译期登记的 WeakMap 反查 lambda 绑定，查不到即 LAMBDA_NOT_ALLOWED（§4.4.1 不变量 2、6）。
 * 不能用"是不是对象"代替：LambdaHandle 不属 §9.1 值域、不参与值校验，
 * 与 PlainObject 在 typeof 层面完全同形，所以必须在任何值操作（串化、比较、写入结果）之前先判。
 *
 * @param a executeHigherOrder 收到的实参：higherOrder.paramIndexes 指向的位是句柄，其余位是已求值的 ExpressionValue
 * @returns true 表示该位可交给 ctx.lambda.invoke；false 表示收到的是普通值（含箭头被编译成值这类非法形态），
 *          调用方须按各自函数报 badArg（"requires a lambda"），不做隐式忽略也不做类型强转
 */
function isHandle(a: ExpressionValue | LambdaHandle): a is LambdaHandle {
  return typeof a === 'object' && a !== null && brandHandle in a;
}

/**
 * 高阶原语的单次回调投递，是"循环在 Core 内置函数内、求值权经 LambdaInvoker 交回解释器"（§6.5 决策）
 * 这条唯一通道在标准库里的收口点。每次 invoke 都在解释器侧走 §5.1 控制点：consumeCallback +
 * 体节点数的 consumeStep 记在同一次执行的 ctx.budget 上（F-63 同一账本，回调侧不得另立子账本），
 * 并检查 AbortSignal 与深度；回调上限取 LambdaSpec.maxInvocations 与 limits.maxCallbackInvocations
 * 的最小值——清单统一声明 50000，而 D.1 各档位在 1000..20000 之间，故真正生效的始终是 Profile 值。
 * 失败按规则 4 fail-fast 直接上抛而不是返回 Result：map / filter / reduce 无一处可以做"跳过这一项"的决定，
 * 静默截断成的部分聚合值在业务上看起来完全合法。上抛保留原语义码（规则 6），
 * Span 已由解释器指向箭头体、details.callbackIndex 记录迭代下标、retryable=false，本层不再改写；
 * 体内出现 await 或异步函数在 invoke 内即 ASYNC_NOT_ALLOWED（规则 7）。
 * 本函数自身不做预算记账，也不判 arity——两者分别由解释器与注册校验（§6.5 规则 2）负责。
 *
 * @param ctx 高阶原语上下文；lambda 槽必填（HigherOrderContext 把 FunctionContext 的可选槽收紧，§6.2）
 * @param handle isHandle 判定过的编译期句柄，其 nodeId 只在所属产物内稳定（§4.4.1 不变量 8）
 * @param args 按该函数 LambdaSpec.arity 组装的实参，单参原语传 [item]、reduce 传 [acc, item]；
 *             逐项须落在声明的 argumentTypes 内，越界由解释器报 TYPE_MISMATCH 而非本层拒绝
 * @param index 当前迭代下标，随 meta 投递：解释器据此对照回调上限（越界报 LAMBDA_INVOCATION_LIMIT）
 *              并写 Trace 的 callback 记录，同时给 lambda 形参挂元素级依赖 origin（§8.1），不参与体求值本身
 * @returns lambda 体的求值结果（值域内、已冻结）；非有限数等返回位违规由解释器的项 6 统一拦截
 */
function invokeOrThrow(ctx: HigherOrderContext, handle: LambdaHandle, args: readonly ExpressionValue[], index: number): ExpressionValue {
  const r = ctx.lambda.invoke(handle, args, { index });
  if (!r.ok) throw r.error; // fail-fast（§6.5 规则 5），错误传播保留原码（规则 6）
  return r.value;
}

/**
 * 普通函数（§6.1 六类中的 base / string / array / object / math / compare）的实现表，按 manifest `name` 装配。
 * 键集合必须与 functions.manifest.json 一一对应，且高阶原语（§6.5 的 map / filter / …）不得出现在这里——
 * 对账在 index.ts 的 registerStandardFunctions() 里做，缺口与越界都在装配期抛错（附录 G.4 T2-REG-01）。
 * 每个条目的契约由 `Impl` 固定：args 已由解释器按 §7.3 校验链项 1~5 过完（存在性、Profile、Capability、
 * 参数个数与 manifest 类型、成本预算），返回值还要过项 6（returns 类型 + §9.1 值模型 + 非有限数）。
 * 因此条目内部只做"文档语义层"的判定：不重复类型强转、不自建预算、不使用 lambda 槽
 * （§6.2 只在类型层面把 FunctionContext.lambda 标为"仅高阶函数可用"，解释器投给普通入口的 fnCtx 实际也带着它，
 * 故这是约定而非不可越过的边界——普通函数若要调用它即属违规，须走 §6.5 的高阶原语形态）。
 * 失败一律抛 ExpressionError plain 对象，经 badArg / typeOp / unsafeKey 三处成码，
 * 由解释器边界透出为 Result 的 error 分支；日期四函数按 AC-04 不出现在本表（§6.1、ADR-0001 第 2 节）。
 * 语义与签名以 manifest 的 description / params / returns 为唯一权威（§6.1 末段），下面的分组注释只解释代码里
 * manifest 装不下的分支与边界，不复述签名。
 */
export const implementations: Record<string, Impl> = {
  // §6.1 基础函数：三条都属 A.7 的转换行，nullish 与布尔的分支必须与模板通道同结论。
  /** toString：直接委派 stringifyA7，故数组/对象在此报 INVALID_ARGUMENT（A.7 要求显式 join / jsonStringify）；
   *  与 Core 模板通道的 INVALID_EXPRESSION_VALUE 是同一张表的两条通道，不是两处判定。 */
  toString: ([v]: readonly ExpressionValue[]) => stringifyA7(v),
  /** toNumber：数字原样（含 -0，值域内保留，只在字符串化输出层归一）；字符串先 trim 再 Number()，
   *  空串与非有限结果都是 TYPE_OPERATOR_ERROR。A.7 只写"有限数字串"、未冻结语法子集，
   *  实际判定即宿主 Number() 的方言：'.5' / '1.' / '+12' / '0x10' 都能得到有限数而通过，
   *  '1_000'、'12abc' 得 NaN，'Infinity' 与 '1e500' 得非有限数——三者一律拒绝，四端在此同序（Number 行为已标准化）。 */
  toNumber: ([v]: readonly ExpressionValue[]) => {
    if (typeof v === 'number') return v;
    if (typeof v === 'string') {
      const t = v.trim();
      if (t.length === 0) typeOp('toNumber: empty string is not a finite number');
      const n = Number(t);
      if (!Number.isFinite(n)) typeOp('toNumber: string is not a finite numeric string');
      return n;
    }
    typeOp('toNumber: only numbers and finite numeric strings are allowed');
  },
  /** isEmpty：A.7 最后一列三条口径——nullish 为 true；串与数组按 length；对象按自有可枚举键数
   *  （§7.2.3 要求产物描述符显式 enumerable:true，就是为了让这条判定不恒为 0）；数字与布尔恒 false，
   *  A.7 括注明确 0 也算非空。与 A.1 的 ToTruth 无关：空串与 0 在这里是"有值"，在真值位是假。 */
  isEmpty: ([v]: readonly ExpressionValue[]) => {
    if (v === null || v === undefined) return true;
    if (typeof v === 'string' || Array.isArray(v)) return v.length === 0;
    if (typeof v === 'object') return Object.keys(v).length === 0;
    return false;
  },

  // §6.1 字符串函数：模式串一律按 manifest 的 patternPolicy:'literal' 处理（§7.3.1——把参数当正则解释
  // 等于让 ReDoS 从参数位绕回语法禁令，且宿主正则方言还会破坏四端一致），故本组不构造 RegExp、不做转义。
  /** trim：宿主 String.prototype.trim 去的是 WhiteSpace + LineTerminator 全集（含 NBSP、BOM、行分隔符 U+2028/2029），
   *  与只去空格的实现不同；四端同标准故一致，但表达式作者需知道"不可见字符会被吃掉"。 */
  trim: ([v]: readonly ExpressionValue[]) => asString(v, 'value').trim(),
  /** replace：search 与 replacement 都必须是字符串（null 不当空串）；第四位 all 只认严格 true，
   *  'true'、1 之类都按"只替换首个"处理——这里要的是缺省与非法值的确定性，刻意不套 A.1 的 ToTruth。
   *  空 search 是文档未冻结的边界（ADR-0002 未收录），Phase 1 定为：全量分支在每个字符两侧各插一次，
   *  非全量分支只在串首插一次；两种形态都不消费原字符，因此 rep 为空串时恒等。 */
  replace: ([subject, search, replacement, all]: readonly ExpressionValue[]) => {
    const s = asString(subject, 'subject');
    const pat = asString(search, 'search');
    const rep = asString(replacement, 'replacement');
    const every = all === true;
    if (pat.length === 0) return every ? rep + s.split('').join(rep) + rep : rep + s;
    // 精确串替换，逐字符实现（literal 策略，禁止编译为正则，§7.3.1）
    let out = '';
    let i = 0;
    let replaced = false;
    while (i < s.length) {
      if (s.startsWith(pat, i) && (every || !replaced)) {
        out += rep;
        i += pat.length;
        replaced = true;
      } else {
        out += s[i];
        i++;
      }
    }
    return out;
  },
  /** substring：半开区间 [start, end)，两端都过 clamp 后交给 slice；end 缺省取 length。
   *  与宿主同名方法的两处差异都由 manifest 冻结：负下标不报错而是落到 0；start 大于 end 直接给空串
   *  （宿主 substring 会交换端点，静默取到一段意外内容比空串更难排查，故这里刻意用 slice 的语义）。 */
  substring: ([v, start, end]: readonly ExpressionValue[]) => {
    const s = asString(v, 'value');
    /**
     * substring 的下标归一（manifest：裁剪到 [0, length]），闭包捕获当前串长以免再传参。
     * 先 Math.trunc 去小数（向零取整，与 A.3 的数值语义无冲突），再夹紧：负下标落 0、超长落 length，
     * 所以本函数永不因越界失败——越界等价于端点，这与 §7.3 项 4 的"参数非法即报错"是两种刻意的分工：
     * 下标越界在 DSL 里是常见的边界写法（end 传 length + 1），报错只会让表达式脆弱。
     * 端点关系（start > end）不在此纠正，由调用方按 manifest 直接给空串。
     *
     * @param n asNumber 收窄后的下标；非整数按去尾处理，缺省位（end 未传）不进本函数、直接取 length
     * @returns [0, s.length] 闭区间内的整数下标；NaN 不属 §9.1 值域（规则 2 已排除），故未做特判
     */
    const clamp = (n: number) => Math.max(0, Math.min(s.length, Math.trunc(n)));
    const a = clamp(asNumber(start, 'start'));
    const b = end === undefined ? s.length : clamp(asNumber(end, 'end'));
    return a > b ? '' : s.slice(a, b);
  },
  /** split：sep 是字面量分隔串（patternPolicy:'literal'，空串按码元逐字符切，与宿主 split('') 同）。
   *  切分粒度是 UTF-16 码元：代理对（emoji）与 ZWJ 序列会被劈成两半——文档未冻结字素簇口径，
   *  Phase 1 不引入 Intl.Segmenter（那会把 Locale 变成四端分叉源，同 AC-04 的顾虑）。
   *  结果冻结后再交出，避免调用方原地改写把新数组带回值域之外。 */
  split: ([v, sep]: readonly ExpressionValue[]) => {
    const s = asString(v, 'value');
    const d = asString(sep, 'sep');
    if (d.length === 0) return Object.freeze(s.split(''));
    return Object.freeze(s.split(d));
  },
  /** concat：A.3 的显式拼接路径——两位都必须是字符串，不做 toString 式隐式串化，也不接受数组；
   *  与 '+' 运算符的分工在 §3.1：字符串相加走运算符，需要显式意图或多段时用本函数。
   *  长度不在本函数查，超 maxStringLength 的结果由 §7.3 项 6 的值校验报 INVALID_EXPRESSION_VALUE。 */
  concat: ([a, b]: readonly ExpressionValue[]) => asString(a, 'first') + asString(b, 'second'),
  /** startsWith：字面前缀判定（patternPolicy:'literal'），不区分大小写、不做同形字折叠——
   *  比较语义与 §7.2.3 的键名归一化刻意无关，后者只服务危险键判定，不能被借来做用户数据的匹配。 */
  startsWith: ([v, prefix]: readonly ExpressionValue[]) => asString(v, 'value').startsWith(asString(prefix, 'prefix')),

  /** join：§6.1 把它归入数组函数，是 A.7 里数组唯一的合法串化出口（元素逐个走 stringifyA7，
   *  故 nullish 元素成空串、嵌套数组或对象元素报 INVALID_ARGUMENT）；sep 必填，缺省不会退化成逗号。
   *  宿主 Array.prototype.join 对 undefined/null 也出空串，本函数经 stringifyA7 与之同结论，
   *  但数字元素统一由 numberToString 成形（不用宿主的 String(number) 方言，保证四端同文本）。 */
  join: ([arr, sep]: readonly ExpressionValue[]) => {
    const a = asArray(arr, 'arr');
    const d = asString(sep, 'sep');
    return a.map(stringifyA7).join(d);
  },

  // §6.1 对象函数：全部只认自有属性（hasOwnProperty / Object.keys 系列），永不沿原型链读取——
  // 这是 §7.2.2 SafeObjectAccessor 在参数位的等价物：属性访问路径被拦下不等于 get(o,'constructor') 能通。
  /** get：命中自有键返回其值，否则返回第三位 default；default 未传时得到 undefined（落回 §9.1 值域，
   *  模板里按 A.7 串成空串）。危险键名在读侧先拒（unsafeKey），因此 get(o,'__proto__') 是错误而不是"取到原型"，
   *  与"缺失即默认值"的宽松形态刻意区分：静默返回默认值会把攻击探测伪装成正常分支。 */
  get: ([obj, key, dflt]: readonly ExpressionValue[]) => {
    const o = asObject(obj, 'obj');
    const k = asString(key, 'key');
    if (isDangerousKey(k)) unsafeKey(k);
    return Object.prototype.hasOwnProperty.call(o, k) ? o[k] : dflt;
  },
  /** has：自有键存在判定，不取值也不触发 getter（值域内本就没有访问器，§9.1 规则 1）；
   *  危险键名同样先拒——has 的布尔结果本身就足以探测原型成员，不能因为"只返回真假"而放过。 */
  has: ([obj, key]: readonly ExpressionValue[]) => {
    const o = asObject(obj, 'obj');
    const k = asString(key, 'key');
    if (isDangerousKey(k)) unsafeKey(k);
    return Object.prototype.hasOwnProperty.call(o, k);
  },
  /** keys：自有可枚举键的快照，冻结交出。排序口径是宿主 OrdinaryOwnPropertyKeys：
   *  整数型键（'0'、'12'）先按升序，其余键按插入序——清单 description 写的是"插入序"，
   *  对非整数键成立；整数键的这条差异四端一致（已由 ECMAScript 标准化），Phase 1 不再自建键序规范化。 */
  keys: ([obj]: readonly ExpressionValue[]) => Object.freeze(Object.keys(asObject(obj, 'obj'))),
  /** values：与 keys 同序的自有可枚举值快照（同一 OrdinaryOwnPropertyKeys 口径），元素不二次拷贝。 */
  values: ([obj]: readonly ExpressionValue[]) => Object.freeze(Object.values(asObject(obj, 'obj'))),
  /** pick：按 keys 数组的顺序取自有键，缺失键静默跳过（清单冻结"缺失跳过"，不报错）；
   *  产物经 plainObject 成形，故无原型、只读，且重复键在同值时按 defineProperty 的 no-op 收敛。
   *  keys 里的元素必须都是字符串：数组内混数字会报 INVALID_ARGUMENT，不做 String() 强转。 */
  pick: ([obj, keys]: readonly ExpressionValue[]) => {
    const o = asObject(obj, 'obj');
    const ks = asArray(keys, 'keys').map(k => asString(k, 'keys'));
    const entries: [string, ExpressionValue][] = [];
    for (const k of ks) {
      if (Object.prototype.hasOwnProperty.call(o, k)) entries.push([k, o[k]]);
    }
    return plainObject(entries);
  },
  /** omit：从源对象的自有可枚举键里剔除 drop 集合，保留键序沿用源对象（不是 keys 参数的顺序）；
   *  drop 中的未知键静默忽略，因此 omit 对同一对象幂等。危险键只在 plainObject 的写侧被拒——
   *  源对象本身不该含危险键（值校验与 Adapter 已拦），真含则产物会被拒而不是复制出去。 */
  omit: ([obj, keys]: readonly ExpressionValue[]) => {
    const o = asObject(obj, 'obj');
    const drop = new Set(asArray(keys, 'keys').map(k => asString(k, 'keys')));
    const entries: [string, ExpressionValue][] = Object.keys(o)
      .filter(k => !drop.has(k))
      .map(k => [k, o[k]] as [string, ExpressionValue]);
    return plainObject(entries);
  },
  /** jsonStringify：对象进文本的唯一显式出口（A.7 的 object 行）。顶层 undefined 经 ?? 补成 'null'，
   *  因为宿主 JSON.stringify(undefined) 返回 undefined 而不是文本，直接交出会撞 §9.1 之外的值；
   *  对象属性值为 undefined 时按 JSON 规则整键省略——这是清单 description 明示的不对称。
   *  长度上限按 §6.1 / §7.4 主动查 ctx.budget.checkString：越界抛 EXECUTION_LIMIT（带 limit/effective/consumed），
   *  与"返回值超串长由项 6 报 INVALID_EXPRESSION_VALUE"是两条不同通道，本函数选前者是为了在预算面记账。
   *  不排序键、不裁剪循环引用：§9.1 的值域本就无循环，且 canonicalSerialize（D.5）另有自己的口径，两者不得混用。 */
  jsonStringify: ([v], ctx) => {
    const s = JSON.stringify(v) ?? 'null';
    ctx.budget.checkString(s.length);
    return s;
  },

  // §6.1 数学函数：入参一律要求"已经是数"（asNumber），转换责任在 toNumber；
  // 非有限结果统一按附录 A.3 报 NUMERIC_OVERFLOW（本组自抛，phase execute，不等解释器的返回值校验兜底），
  // -0 的处置按 A.3"输出层归一为 0，避免四端显示与序列化差异"：round / pow 在数值出口即归一（比输出层更早），
  // floor / ceil / sum / avg 保留 -0 交由 numberToString 与 jsonStringify 在串化时归一，两条路都不改变比较结果。
  /** round：按 10^p 缩放后 Math.round 再反缩放。半值方向是宿主"向 +∞ 取整"（round(-1.5) 得 -1 而非 -2），
   *  与本组之外 formatNumber 的 toFixed 半值方向不一致，见该条说明；p 取 0..20 闭区间且必须整数（清单口径），
   *  越界或非整数报 INVALID_ARGUMENT。缩放本身可能溢出（大数乘 10^20），故结果再查一次非有限。 */
  round: ([v, precision]: readonly ExpressionValue[]) => {
    const n = asNumber(v, 'value');
    const p = precision === undefined ? 0 : asNumber(precision, 'precision');
    if (!Number.isInteger(p) || p < 0 || p > 20) badArg('precision must be an integer in [0, 20]', 'precision');
    const f = 10 ** p;
    const r = Math.round(n * f) / f;
    if (!Number.isFinite(r)) throw makeError('NUMERIC_OVERFLOW', 'execute', 'round result is not finite');
    return Object.is(r, -0) ? 0 : r;
  },
  /** floor / ceil：宿主取整，向 ±∞ 各一边；有限入参必得有限结果，故无需溢出检查。
   *  floor(-0) 与 ceil(-0.2) 一类的 -0 结果不在本层归一，理由见本组开头的 -0 处置说明。 */
  floor: ([v]: readonly ExpressionValue[]) => Math.floor(asNumber(v, 'value')),
  ceil: ([v]: readonly ExpressionValue[]) => Math.ceil(asNumber(v, 'value')),
  /** sum：空数组得 0（清单冻结，不报错）；逐元素 asNumber 且参数名统一报 'arr'（指不出下标位，
   *  元素级定位靠 §13.1 Trace 的 call 记录）。按索引升序左折叠累加——浮点加法不满足结合律，
   *  文档未冻结并行或分组求和口径，Phase 1 固定单序以保证四端逐位相同。溢出报 NUMERIC_OVERFLOW。 */
  sum: ([arr]: readonly ExpressionValue[]) => {
    const a = asArray(arr, 'arr');
    let s = 0;
    for (const el of a) s += asNumber(el, 'arr');
    if (!Number.isFinite(s)) throw makeError('NUMERIC_OVERFLOW', 'execute', 'sum result is not finite');
    return s;
  },
  /** avg：空数组按清单报 INVALID_ARGUMENT 而不是返回 NaN——NaN 不属 §9.1 值域，
   *  返回它只会在下游撞非有限值错误并丢掉"哪一步没数据"的信息。
   *  求和复用与 sum 相同的左折叠顺序再除长度；商或和为非有限（累加溢出）报 NUMERIC_OVERFLOW。 */
  avg: ([arr]: readonly ExpressionValue[]) => {
    const a = asArray(arr, 'arr');
    if (a.length === 0) badArg('avg of an empty array is undefined', 'arr');
    let s = 0;
    for (const el of a) s += asNumber(el, 'arr');
    const r = s / a.length;
    if (!Number.isFinite(r)) throw makeError('NUMERIC_OVERFLOW', 'execute', 'avg result is not finite');
    return r;
  },
  /** pow：A.3 里没有 ** 运算符，幂运算只有本函数一条路（清单 description 同注）。
   *  宿主 Math.pow 的边界随之进入 DSL：负底数配非整数指数得 NaN、溢出得 ±Infinity，两者都不是值域内的数，
   *  统一按 A.3 报 NUMERIC_OVERFLOW（而不是让 NaN 泄漏到下游），0 的负数次幂得 Infinity 同此处理。
   *  结果是 -0 时（负底数配极大负指数使幅值下溢）归一为 0。 */
  pow: ([base, exponent]: readonly ExpressionValue[]) => {
    const r = Math.pow(asNumber(base, 'base'), asNumber(exponent, 'exponent'));
    if (!Number.isFinite(r)) throw makeError('NUMERIC_OVERFLOW', 'execute', 'pow result is not finite');
    return Object.is(r, -0) ? 0 : r;
  },
  /** formatNumber：固定小数位的**显示**形态（A.7：最短表示之外要固定小数就用它），返回字符串而不是数——
   *  刻意不回到 number，否则尾零会被值域吃掉。decimals 缺省 2，且要求 0..20 的整数（宿主 toFixed 允许到 100，
   *  这里按清单收紧，越界报 INVALID_ARGUMENT）。两点实测差异需知晓：
   *  一是半值方向与 round 不同（toFixed 取"离原值最近的可表示十进制"，-1.5 出 '-2'，而 round(-1.5) 是 -1）；
   *  二是本函数不做 -0 归一，-0.4 配 decimals 0 得到 '-0' 文本——清单与 A.7 都未冻结该形态，Phase 1 保留宿主结果。
   *  千分位、货币符号、Locale 一律不提供（AC-01 / AC-04 收敛前引入即四端分叉）。 */
  formatNumber: ([v, decimals]: readonly ExpressionValue[]) => {
    const n = asNumber(v, 'value');
    const d = decimals === undefined ? 2 : asNumber(decimals, 'decimals');
    if (!Number.isInteger(d) || d < 0 || d > 20) badArg('decimals must be an integer in [0, 20]', 'decimals');
    return n.toFixed(d);
  },

  // §6.1 比较函数：A.2 冻结"隐式比较永不做深比较"，因此本组只有两个显式入口，
  // 且不做跨类型归一（数字串与数字不相等）、不做大小写或同形字折叠（那是 §7.2.3 的键名机制）。
  /** equals：直接复用 Core 的 looseEquals，即 A.2 的 == 语义——仅多 null≈undefined 一个宽松点，
   *  其余全是严格同值/同引用。数组与对象按引用相等，故结构相同的两个新数组在这里是 false（要 true 用 deepEquals）。 */
  equals: ([a, b]: readonly ExpressionValue[]) => looseEquals(a, b),
  /** deepEquals：递归体见下方同名函数；比 equals 多的只是"结构相等"，nullish 的宽松点保持与 A.2 一致。 */
  deepEquals: ([a, b]: readonly ExpressionValue[]) => deepEquals(a, b),
};

/**
 * 标准库 deepEquals 函数的递归体，处在 §7.3 校验链之后的函数执行阶段；
 * 附录 A.2 冻结"隐式比较永不做深比较"，深比较只有这一个显式入口，故本函数是唯一的递归点。
 * 四段判定按收缩顺序排列：nullish 只在"同为 null 或 undefined"时相等（与 looseEquals 同一宽松点）；
 * 双方皆数组 → 先比长度再逐元素按同序递归（顺序有关）；双方皆非数组对象 → 先把自有键排序比键集合
 * 再逐键递归（键顺序无关，这是 manifest"与顺序无关"口径的实现）；其余落到 looseEquals 走 A.2 标量规则。
 * 类型不同形（数组 vs 对象、对象 vs 标量）不做跨形归一，直接进标量分支得到 false。
 * 递归没有深度计数：§9.1 值域是无循环的冻结树（PlainObject 仅自有数据属性、数组浅层冻结），
 * 终止性由结构收缩保证，规模上限由值校验的 maxObjectProperties / maxArrayLength 与深度校验兜住。
 * 声明写在 implementations 之后，靠函数声明提升供其中的 deepEquals 入口引用（同文件内自洽，不外泄）。
 *
 * @param a 左侧 ExpressionValue；由函数实参位投递，形状已随值校验合法
 * @param b 右侧 ExpressionValue；与 a 对称，null 与 undefined 在本函数内互等且与其余一切值不等
 * @returns 深度相等布尔：结构相同（数组同序、对象键集合相同且各键值递归相等）为 true，否则 false；不抛错
 */
function deepEquals(a: ExpressionValue, b: ExpressionValue): boolean {
  const aNullish = a === null || a === undefined;
  const bNullish = b === null || b === undefined;
  if (aNullish || bNullish) return aNullish && bNullish;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((el, i) => deepEquals(el, b[i]));
  }
  if (typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
    return ka.every(k => deepEquals((a as PlainObject)[k], (b as PlainObject)[k]));
  }
  return looseEquals(a, b);
}

/**
 * §6.5 内置高阶原语的实现表：map / filter / reduce / find / findIndex / every / some / sortBy / groupBy / countIf，
 * 与 §6.1 数组函数清单、清单里 higherOrder 声明的三处必须逐字一致（缺一即 T2-REG-01 装配期失败）。
 * 共同形态：`args` 里 paramIndexes 指向的位是 LambdaHandle（先 isHandle 再求值），其余位是已求值的
 * ExpressionValue；循环写在本文件的 for 里，逐次经 invokeOrThrow 把 lambda 体交回解释器（§6.5 决策），
 * 求值顺序一律索引升序 sequential（规则 5，等同 A.8 的源码序在数组构造上的实例），优化器不得重排或折叠。
 * 共同的准入与预算：集合位先 asArray，lambda 位缺失按 badArg 报 INVALID_ARGUMENT；
 * 每次回调由解释器 consumeCallback 并计入同一次执行的 ctx.budget（F-63），
 * 越上限即 LAMBDA_INVOCATION_LIMIT 且不得截断成部分结果；nested 在 V1.0 全为 false（注册校验拒嵌套声明）。
 * 产出的集合/对象一律冻结，且长度不超过已通过值校验的输入数组，故除 map 外不再重复 checkCollection。
 * 本表条目签名是 HoImpl（第二参为 HigherOrderContext），与 implementations 的 Impl 互斥使用（§6.5 规则 0）。
 */
export const higherOrderImplementations: Record<string, HoImpl> = {
  /** map：arity 1，逐元素把回调结果压入新数组，返回冻结副本；不改写原数组（值域内它本就只读）。 */
  map: (args, ctx) => {
    const arr = asArray(args[0] as ExpressionValue, 'arr');
    const fn = args[1];
    if (!isHandle(fn)) badArg('map requires a lambda', 'fn');
    const out: ExpressionValue[] = [];
    for (let i = 0; i < arr.length; i++) out.push(invokeOrThrow(ctx, fn, [arr[i]], i));
    ctx.budget.checkCollection(out.length);
    return Object.freeze(out);
  },
  /** filter：谓词按 A.1 的 ToTruth 判真（不是"严格 true"），返回 1、'x' 也算保留；
   *  保留的是原元素引用而非拷贝，A.2 的引用相等据此成立。空结果是合法的空冻结数组。 */
  filter: (args, ctx) => {
    const arr = asArray(args[0] as ExpressionValue, 'arr');
    const fn = args[1];
    if (!isHandle(fn)) badArg('filter requires a lambda', 'fn');
    const out: ExpressionValue[] = [];
    for (let i = 0; i < arr.length; i++) {
      if (toTruth(invokeOrThrow(ctx, fn, [arr[i]], i))) out.push(arr[i]);
    }
    return Object.freeze(out);
  },
  /** reduce：arity 2（acc, item），累加器从第三位初值起步，空数组直接返回初值而不报错——
   *  宿主 reduce 缺初值时的 TypeError 在此不可能出现：清单把 initial 标为必填，§7.3 项 4 的个数校验先拦住缺位；
   *  显式传 null 则算合法初值参与折叠（null 属 §9.1 值域）。累加器每轮可换类型（manifest 的 returns 因此是 any），
   *  最终返回位由解释器的项 6 统一校验；顺序即索引升序，规则 5 禁止并行归约或重排。 */
  reduce: (args, ctx) => {
    const arr = asArray(args[0] as ExpressionValue, 'arr');
    const fn = args[1];
    if (!isHandle(fn)) badArg('reduce requires a lambda', 'fn');
    let acc = args[2] as ExpressionValue;
    for (let i = 0; i < arr.length; i++) acc = invokeOrThrow(ctx, fn, [acc, arr[i]], i);
    return acc;
  },
  /** find：命中即返回该元素并停止后续回调（短路口径同 A.4，尾部因此不再产生回调与依赖记录）；
   *  未命中返回 undefined，落回 §9.1 值域并在模板里串成空串——与"命中的元素本身是 nullish"不可区分，
   *  需要区分时改用 findIndex。 */
  find: (args, ctx) => {
    const arr = asArray(args[0] as ExpressionValue, 'arr');
    const fn = args[1];
    if (!isHandle(fn)) badArg('find requires a lambda', 'fn');
    for (let i = 0; i < arr.length; i++) {
      if (toTruth(invokeOrThrow(ctx, fn, [arr[i]], i))) return arr[i];
    }
    return undefined;
  },
  /** findIndex：与 find 同序同短路（首个真值命中即返回，不再遍历尾部），未命中给 -1 而不是 undefined，
   *  便于直接与下标比较；returns 声明为 number，故这里不能借用 nullish 表达"没有"。 */
  findIndex: (args, ctx) => {
    const arr = asArray(args[0] as ExpressionValue, 'arr');
    const fn = args[1];
    if (!isHandle(fn)) badArg('findIndex requires a lambda', 'fn');
    for (let i = 0; i < arr.length; i++) {
      if (toTruth(invokeOrThrow(ctx, fn, [arr[i]], i))) return i;
    }
    return -1;
  },
  /** every：空数组恒 true（全称量词口径，与宿主一致）；首个假即短路返回 false，
   *  短路之后的元素不产生回调，也就不并入 §8.1 依赖——改这些元素不会触发重算，这是短路的必然后果。 */
  every: (args, ctx) => {
    const arr = asArray(args[0] as ExpressionValue, 'arr');
    const fn = args[1];
    if (!isHandle(fn)) badArg('every requires a lambda', 'fn');
    for (let i = 0; i < arr.length; i++) {
      if (!toTruth(invokeOrThrow(ctx, fn, [arr[i]], i))) return false;
    }
    return true;
  },
  /** some：空数组恒 false；首个真即短路返回 true。真值判定与 filter / find 共用 A.1 的 ToTruth，
   *  两者对"什么算真"必须同结论，否则同一 lambda 在 filter 与 some 上会给出矛盾的视图。 */
  some: (args, ctx) => {
    const arr = asArray(args[0] as ExpressionValue, 'arr');
    const fn = args[1];
    if (!isHandle(fn)) badArg('some requires a lambda', 'fn');
    for (let i = 0; i < arr.length; i++) {
      if (toTruth(invokeOrThrow(ctx, fn, [arr[i]], i))) return true;
    }
    return false;
  },
  /** sortBy：先把整表键值一次性求完（回调次数恒等于数组长度，不因排序比较而增加），再按键排序。
   *  键只允许 number 或 string，且全表必须同种（混用报 INVALID_ARGUMENT）——跨类型比较会退化成宿主方言的
   *  隐式转换，正是四端排序结果分叉的来源，对应 manifest 里 union 的两分支。
   *  比较用裸的小于/大于，不用 localeCompare（Locale 属 AC-04 未收敛项）；相等时以下标 i 定序，
   *  于是同键元素保持原相对位置（稳定排序），与宿主 sort 的稳定性不依赖同一实现细节。
   *  产物是新冻结数组，原数组顺序不受影响。 */
  sortBy: (args, ctx) => {
    const arr = asArray(args[0] as ExpressionValue, 'arr');
    const fn = args[1];
    if (!isHandle(fn)) badArg('sortBy requires a lambda', 'fn');
    const keyed: {
      /**
       * 该次收集对应的原数组元素本体（`arr[i]`），由 sortBy 的遍历循环写入，唯一消费者是排序完成后
       * 那次 `map` 取值——它构成 sortBy 的返回数组本身（新数组、整体 Object.freeze，原数组顺序不受影响）。
       * 刻意与 key 分列存放：比较只看 key，item 全程不参与判定，因此元素值再复杂也不会被重复深走；
       * 也不做拷贝，值模型下 ExpressionValue 本就是只读快照（§9.1 规则 3 的无原型冻结结构）。
       * 允许重复：同值元素各自占一格，靠下标列保序，这也是本形状必须自带第三枚字段的原因。
       * 三枚字段只服务 sortBy 一次调用、从不跨函数边界，抽成具名类型会给本包多一个可依赖的导出面
       * （§15 的包边界），文档也未冻结这一中间形状，故就地内联。
       */
      item: ExpressionValue;
      /**
       * 回调对该元素求出的排序键，由 invokeOrThrow 的产出直接写入，消费者是紧随的 sort 比较器。
       * 取值域只有两型：string 或 number，其余（含 boolean、null、undefined、对象、数组）当场
       * badArg 抛 INVALID_ARGUMENT（phase='function'，details.param='fn'），与"键混用"共用同一枚 param。
       * 第二条跨元素约束由 keyKind 把守：整表必须同种，number 与 string 混排即报
       * 'sortBy keys must not mix number and string'——跨型比较会退化成宿主方言的隐式转换，
       * 正是四端排序结果分叉的来源（§18.5），对应 manifest union 的两分支。
       * 有限性不在这里复核：回调体的产出已在解释器控制点按 §9.1 规则 2 拒掉非有限数（NUMERIC_OVERFLOW）。
       * 空串与 0 是合法键，不被当作缺失；比较用裸的小于/大于而不用 localeCompare（Locale 属 AC-04 未收敛项）。
       */
      key: string | number;
      /**
       * 收集时的原始下标，0 起、单位"个元素"，由 for 循环写入，唯一用途是 sort 比较器的末位裁决
       * （两枚 key 相等时返回 `x.i - y.i`）。它把"稳定排序"变成本函数的显式实现而不是宿主
       * Array#sort 的实现细节，于是同键元素保持原相对位置这一承诺在四端同源（§6.5 的回调协议不保证宿主排序稳定）。
       * 为何在收集期写死而非排序后回查 indexOf：indexOf 在重复元素上恒返回首个下标，
       * 会把同键重复项的相对次序打乱，并把比较代价从常数抬到线性。
       * 本枚不参与任何对外结论，排序后即随局部数组一起丢弃，不出现在返回值里。
       */
      i: number
    }[] = [];
    let keyKind: 'string' | 'number' | null = null;
    for (let i = 0; i < arr.length; i++) {
      const k = invokeOrThrow(ctx, fn, [arr[i]], i);
      if (typeof k !== 'string' && typeof k !== 'number') badArg('sortBy key must be number or string', 'fn');
      if (keyKind === null) keyKind = typeof k === 'string' ? 'string' : 'number';
      else if (keyKind !== typeof k) badArg('sortBy keys must not mix number and string', 'fn');
      keyed.push({ item: arr[i], key: k, i });
    }
    keyed.sort((x, y) => {
      if (x.key < y.key) return -1;
      if (x.key > y.key) return 1;
      return x.i - y.i; // 稳定
    });
    return Object.freeze(keyed.map(k => k.item));
  },
  /** groupBy：键必须是 string（数字键一律先由表达式自己 toString，避免 Map 键与对象键的字符串化差异），
   *  分组保持首次出现序、组内保持原序，故同一输入在四端得到同一文本（jsonStringify 的输出序也随它）。
   *  产物经 plainObject 成形：无原型 + 每组的数组单独 freeze，因此 lambda 返回 '__proto__' 之类的键
   *  不会污染结果对象的原型，而是按 §7.2.3 走 UNSAFE_PROPERTY。 */
  groupBy: (args, ctx) => {
    const arr = asArray(args[0] as ExpressionValue, 'arr');
    const fn = args[1];
    if (!isHandle(fn)) badArg('groupBy requires a lambda', 'fn');
    const groups = new Map<string, ExpressionValue[]>();
    for (let i = 0; i < arr.length; i++) {
      const k = invokeOrThrow(ctx, fn, [arr[i]], i);
      if (typeof k !== 'string') badArg('groupBy key must be a string', 'fn');
      let g = groups.get(k);
      if (!g) { g = []; groups.set(k, g); }
      g.push(arr[i]);
    }
    return plainObject([...groups.entries()].map(([k, g]) => [k, Object.freeze(g)]));
  },
  /** countIf：全表求值（无短路，回调次数恒等于长度）后计数，返回自然数；
   *  与 filter(...).length 等值但少一次数组分配，清单为它单列一条是为了让预算侧能看到调用意图。
   *  真值口径同样是 A.1 的 ToTruth。 */
  countIf: (args, ctx) => {
    const arr = asArray(args[0] as ExpressionValue, 'arr');
    const fn = args[1];
    if (!isHandle(fn)) badArg('countIf requires a lambda', 'fn');
    let n = 0;
    for (let i = 0; i < arr.length; i++) {
      if (toTruth(invokeOrThrow(ctx, fn, [arr[i]], i))) n++;
    }
    return n;
  },
};