/**
 * SafeObjectAccessor（§7.2.2）：MemberNode 求值的唯一访问入口（无旁路）。
 * 本层只做危险键名判定（唯一入口 assertSafeKey）与 own-data 读取；
 * 字段级 Capability 判定在 Provider read 边界完成（F-60），此处不做第二判定点。
 */
import type { ExpressionValue } from '../types';
import { makeError } from '../errors/diagnostic';
import type { ExecutionContext } from './context';
import type { ExpressionNode } from '../ast/nodes';
import { brandHandle } from '../functions/types';
import { assertSafeKey } from '../security/safeKey';

/**
 * 成员访问取值的唯一入口（§7.2.2 SafeObjectAccessor.get，规则 10：MemberNode 求值不得有任何旁路）。
 *
 * 处在解释器 Member 分支的位置：Provider 已经把命名空间根路径的授权与依赖记录做完（§5.4 规则 4），
 * 本层只负责"从一个已授权的值里再取下一层"。因此刻意不做三件事：不判字段级 Capability（F-60，
 * 第二判定点会让同一条表达式在折叠路径与逐层路径上得到相反结论）、不记依赖、不复校对象规模。
 * 做两件事：危险键名判定（唯一入口 assertSafeKey，callSite 'interpreter'，本层不维护第二份黑名单，
 * 规则 5）与 own-data 读取（规则 2：只看自有属性，不沿原型链，规则 9：不调用用户代码）。
 * 判定顺序有后果：assertSafeKey 在类型判定之前，所以 `arr.__proto__` 得到 UNSAFE_PROPERTY
 * 而不是 TYPE_OPERATOR_ERROR——安全结论优先于类型结论（§7.2.3 的映射表按 callSite 分派错误形态）。
 * 规则 3「不触发 getter」在这里是靠上游契约成立的：进入 Core 的对象一律由 §7.2.1 规范化、
 * §7.2.3 SafeValueFactory 以无访问器的数据属性构造，本层是直接属性读取，不额外做描述符防御。
 *
 * @param target 被访问的宿主值，类型域是 ExpressionValue（§9.1）：数组、无原型对象、原始值或 nullish；
 *               只有前两类会真正取到值，其余走留白分支
 * @param key 属性名或数组下标（string | number）。数组按数字索引访问；对象的数字键在调用方
 *             （interpreter 的模板计算键）已先经 numberToString 转成十进制串，故此处对象只接受字符串键
 * @param ctx 当前执行上下文，本函数只用它给 assertSafeKey 提供授权与诊断归属，不读 budget/limits
 *            （规模上限由 §5.1 控制点 6 的产出校验统一把关）
 * @param node 触发本次访问的 AST 节点，只为错误提供 span；附录 E 把 UNSAFE_PROPERTY 的归属记为
 *             property、TYPE_OPERATOR_ERROR 记为 node，取值直接取 node.span
 * @param functionProperty 函数值属性协议解析器（1.3.0）：命中协议属性（length / name）时返回其值，
 *             未命中返回 null（本层据此报 UNSPECIFIED_SEMANTICS）。解释器传入基于 lambdaBindings 的实现；
 *             未传时函数值一律按留白规则拒绝（保持 accessor 独立使用时的保守口径）
 * @returns 命中自有属性时返回其值（可能是 undefined，§7.2.2 规则 8）；数组越界返回 undefined（附录 A.5，
 *          依赖仍由 read 边界记录）；数组上的 'length' 返回其长度数字（规则 6 的唯一白名单只读属性）
 * @throws TYPE_OPERATOR_ERROR（非法/越界的数组索引、对象上的非字符串键，附录 A.5）；
 *         UNSAFE_PROPERTY（危险键名）；UNSPECIFIED_SEMANTICS（在 nullish 或原始值上取成员——
 *         Core 不做装箱，`'abc'.length` 同样落此分支，phase 'execute'、details.route='access'、
 *         basis 'dynamic'，走 Result 的 error 分支且不产出 Diagnostic，§1.3 留白规则）
 */
export function accessorGet(
  target: ExpressionValue,
  key: string | number,
  ctx: ExecutionContext,
  node: ExpressionNode,
  functionProperty?: (target: object, key: string) => ExpressionValue | null,
): ExpressionValue {
  assertSafeKey(String(key), { callSite: 'interpreter', ctx, span: node.span });
  // 1.3.0：函数值（闭包句柄）只开放属性协议 length/name 两枚只读属性；
  // 其余键（含内部槽 nodeId 等）按留白规则拒绝
  if (typeof target === 'object' && target !== null && brandHandle in target) {
    if (typeof key === 'string' && functionProperty) {
      const v = functionProperty(target, key);
      if (v !== null) return v;
    }
    throw makeError('UNSPECIFIED_SEMANTICS', 'execute', 'member access on a function value', {
      span: node.span,
      details: { route: 'access', leftType: 'function', rightType: 'none', construct: 'Member', basis: 'dynamic' },
    });
  }
  if (Array.isArray(target)) {
    if (typeof key === 'number') {
      if (!Number.isInteger(key) || key < 0) {
        throw makeError('TYPE_OPERATOR_ERROR', 'type', 'invalid array index', { span: node.span });
      }
      return key < target.length ? target[key] : undefined; // 越界 → undefined（A.5，记依赖在 read 边界）
    }
    if (key === 'length') return target.length; // 白名单只读属性仅 length
    throw makeError('TYPE_OPERATOR_ERROR', 'type', 'invalid array index', { span: node.span });
  }
  if (target !== null && target !== undefined && typeof target === 'object') {
    if (typeof key !== 'string') {
      throw makeError('TYPE_OPERATOR_ERROR', 'type', 'object key must be a string', { span: node.span });
    }
    return Object.prototype.hasOwnProperty.call(target, key)
      ? (target as Record<string, ExpressionValue>)[key]
      : undefined;
  }
  // nullish / 原始类型上的成员访问：A.5 未定义 → 留白规则（dynamic 通道）
  const tag = target === null ? 'null' : target === undefined ? 'undefined' : typeof target;
  throw makeError('UNSPECIFIED_SEMANTICS', 'execute', 'member access on non-object value', {
    span: node.span,
    details: { route: 'access', leftType: tag, rightType: 'none', construct: 'Member', basis: 'dynamic' },
  });
}

/**
 * 成员存在性判定（§7.2.2 SafeObjectAccessor.has），与 accessorGet 同一入口层、同一套黑名单依赖。
 *
 * 语义是"这次取值会不会拿到一个自有属性"，不是"键名是否合法"：只认数组的合法下标与对象的自有数据属性，
 * 同样不沿原型链、不做装箱、不做字段级 Capability 判定（F-60）。
 * 危险键名仍然先抛 UNSAFE_PROPERTY 而不是返回 false——`__proto__` 是安全问题，不是"属性不存在"，
 * 折叠成 false 会让表达式作者误判数据（§7.2.3 的三处调用点共用同一判定）。
 * 与 accessorGet 的两处不对称（如实记录，非缺陷即文档未冻结点）：数组上的 'length' 在这里返回 false，
 * 而 get 会返回长度；原始值与 nullish 上的访问在 get 是 UNSPECIFIED_SEMANTICS，在这里直接返回 false。
 * 现状：`in` 在 §4.2.2 是保留字、语法层没有该运算符，Core 内部暂无调用点，本函数只为兑现 §7.2.2
 * 冻结的接口形状并由 index 导出给平台侧（编辑器与 Adapter 的字段存在性提示）。
 *
 * @param target 被探测的宿主值，取值域同 accessorGet：数组、无原型对象、原始值或 nullish
 * @param key 属性名或下标（string | number）。数组只认非负整数下标；字符串键（含 'length'）恒 false；
 *            对象的非字符串键恒 false
 * @param ctx 执行上下文，仅供 assertSafeKey 做危险键判定与错误归属
 * @param node 触发判定的节点，为可能抛出的 UNSAFE_PROPERTY 提供 span
 * @returns 命中自有属性或合法数组下标为 true；其余一律 false（含不存在的普通属性，§7.2.2 规则 8；
 *          nullish 与原始值上的探测不抛错）
 * @throws UNSAFE_PROPERTY（危险键名，判定先于一切存在性计算）
 */
export function accessorHas(target: ExpressionValue, key: string | number, ctx: ExecutionContext, node: ExpressionNode): boolean {
  assertSafeKey(String(key), { callSite: 'interpreter', ctx, span: node.span });
  if (typeof target === 'object' && target !== null && brandHandle in target) return false; // 函数值无可见属性
  if (Array.isArray(target)) {
    return typeof key === 'number' && Number.isInteger(key) && key >= 0 && key < target.length;
  }
  if (target !== null && target !== undefined && typeof target === 'object' && typeof key === 'string') {
    return Object.prototype.hasOwnProperty.call(target, key);
  }
  return false;
}