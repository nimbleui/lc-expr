/**
 * 数字最短十进制表示（附录 A.7）：Core 自带格式化算法，不调用宿主 String(number)。
 * 最短往返精度搜索 + ECMA-262 Number::toString 的布局规则（指数阈值 21 / -6），
 * 保证四端同一数字得到同一字符串（1e21 → '1e+21'）。
 * -0 在输出层归一为 0（附录 A.3）；NaN/±Infinity 不允许到达本函数（§9.1 规则 2）。
 */
/**
 * 把有限双精度数格式化成最短十进制字符串，是 Core 唯一的数字→文本入口：模板插值、toString 类函数、
 * 计算键名与附录 D.5 的规范化序列化（含字节计量与指纹输入）全部收敛到这一个函数。
 *
 * 依据 §9.1 规则 2 与附录 A.7 的 number 行：Core 不得依赖宿主 String(number) 的方言
 * （历史上方差在极值与小数位数上分叉，是 env.locale 之外影响四端一致的第二大来源），
 * 因此本文件自带"最短往返精度搜索 + ECMA-262 Number::toString 布局规则（指数阈值 21 与 -6）"。
 * 算法三步：① 用 toPrecision(k) 从 1 到 17 找能原样往返的最小有效位数 p（找不到取 17）；
 * ② 以 toExponential(p-1) 取出十进制数字串与十进制指数；③ 按 nn = exp + 1 落进四条布局分支
 * 之一（补零整数 / 小数点居中 / 0.000digits / 科学计数）。
 * 仍然调用宿主的 toPrecision 与 toExponential 而不自己写十进制转换：这两个方法在 ECMA-262 里有
 * 确定性定义，跨端可复现，被禁止的只是 String(number) 这一层的方言差异；附录 G.3 的 golden vectors
 * 负责兜住任何残余分叉。
 * 前置条件：n 必须是有限数。NaN 与 ±Infinity 应在上游按 §9.1 规则 2 的 NUMERIC_OVERFLOW /
 * TYPE_OPERATOR_ERROR 拦下，本函数不为它们兜底，也不会报错——实测 NaN 产出 N.aNe-NaN、
 * Infinity 产出 I.nfinitye-NaN 这类无意义串，所以调用方不得依赖越界返回。-0 在输出层归一为 "0"（附录 A.3）。
 *
 * @param n 待格式化的有限双精度数，取值域是全体有限 number（含 -0、±5e-324 与最大规格化数）；
 *          由 valueTag 判为 number 的表达式值直接传入，本函数不做二次校验。
 *          超有限域的输入不会抛错，只会产出损坏文本（见前置条件）
 * @returns 十进制文本：整数段（1≤nn≤21 且位数足够）走定点；0<nn≤21 带小数点；-6<nn≤0 走 0.000 形式；
 *          其余（nn≤-6 或 nn>21）走 `d.dddde±x` 科学计数，例如 1e21 → '1e+21'、1e-7 → '1e-7'。
 *          负号仅在 n<0 时前置一次，-0 返回 '0'，其余数字与 String(n) 的常规区间逐字符一致
 */
export function numberToString(n: number): string {
  if (Object.is(n, -0)) return '0';
  // 最短往返精度：p 位有效数字能往返回原值的最小 p
  let p = 17;
  for (let k = 1; k <= 17; k++) {
    if (Number(n.toPrecision(k)) === n) { p = k; break; }
  }
  const expStr = n.toExponential(p - 1); // d.dddde±x
  const [mantissa, expPart] = expStr.split('e');
  const exp = Number(expPart);           // value = mantissa × 10^exp
  const digits = mantissa.replace('.', '').replace('-', '');
  const neg = n < 0;
  const k = digits.length;
  const nn = exp + 1;                    // value = 0.digits × 10^nn
  let body: string;
  if (k <= nn && nn <= 21) {
    body = digits + '0'.repeat(nn - k);
  } else if (0 < nn && nn <= 21) {
    body = digits.slice(0, nn) + '.' + digits.slice(nn);
  } else if (-6 < nn && nn <= 0) {
    body = '0.' + '0'.repeat(-nn) + digits;
  } else {
    const e = nn - 1;
    const tail = k > 1 ? '.' + digits.slice(1) : '';
    body = digits[0] + tail + 'e' + (e >= 0 ? '+' : '-') + Math.abs(e);
  }
  return neg ? '-' + body : body;
}