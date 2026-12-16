/**
 * Scope 与上下文 Provider（§5.4，F-43a）：路径级拉取模型。
 * Core 只以 (namespace, path) 取值，永不要求 Adapter 预先物化整棵状态树；
 * missing 与 denied 是不同状态，不能都折叠成 undefined。
 */
import type { ExpressionValue, TypeRef } from '../types';
import type { ExpressionErrorCode } from '../errors/codes';
import { canonicalBytes, validateValue } from '../runtime/values';
import { makeError } from '../errors/diagnostic';
import { isDangerousKey } from '../security/safeKey';
import type { ExecutionLimits } from '../runtime/limits';
import { PROFILE_BASELINES } from '../runtime/limits';

/**
 * §7.2.1 值规范化（进入 Core 前的唯一入口）：把宿主数据深拷贝成无原型普通对象 / 数组副本，
 * 拒绝函数 / Symbol / BigInt / 宿主对象 / 循环引用与危险键名，产出即 §9.1 的 ExpressionValue。
 *
 * 调用位置：snapshotProvider 在装配期逐命名空间调用，lazyProvider 在每次 read 返回后调用；
 * Adapter 组装 lazyProvider 数据时也应复用本函数。深拷贝顺带完成 §7.2.1 项 7 的响应式剥离——
 * 返回值一律冻结（数组 Object.freeze，对象 Object.create(null) + enumerable 非 writable 非 configurable），
 * 因此宿主在 read 之后改动原对象不会翻转运行的结果（§5.4 规则 2 的单执行一致性由此构造保证）。
 * 失败形态：抛出 ExpressionError，phase 统一为 execute（附录 E 的 Core 侧口径），不做"部分放行"
 * （§5.4 规则 5）。危险键名单独给 UNSAFE_PROPERTY，其余越界一律 INVALID_EXPRESSION_VALUE。
 * lazyProvider 会把抛出的错误折回 ProviderRead{status:'error'}，从而满足 §7.2.1 项 4
 * "Adapter 侧不得把 ExpressionError 直接回给 Core"的分工：抛出只是本函数的内部通道。
 * 不做的事：不检查字符串长度（§7.2.1 项 5 的 maxStringLength 由 §9.1 validateValue 判，
 * snapshotProvider 装配期跑一次，惰性侧交给消费侧按 §9.1 规则 8 ① 复校）；不识别 Proxy——
 * 结构上不可判别，只能靠 Adapter 事先剥离（values.ts 的 validateValue 同样只拦可判形态）。
 *
 * @param v 宿主原值。null / undefined / string / boolean / 有限 number 原样透传，其余对象类型走拷贝分支
 *          （非对象且非上述类型即 forbidden value type；NaN、±Infinity 按附录 A.3 直接拒绝，不静默转 null）
 * @param limits 生效预算，本函数只读 maxDepth、maxArrayLength、maxObjectProperties 三项（附录 D.1）；
 *               传窄 Profile 会把规范化提前收紧，越界即整棵子树抛错而非截断
 * @param depth 当前递归层号，顶层调用传 0，每下一层 +1；超过 limits.maxDepth 报"context data too deep"，
 *              既是 D.1 的规模约束也是防止超深链把调用栈打爆的手段
 * @param seen 从根到当前节点的祖先对象集，用于环检测；进入时 add、finally 里 delete，
 *             所以它只表示"祖先链"，同一子树在兄弟位置重复出现不报错（代价是重复拷贝，非共享引用）
 * @returns 规范化并冻结后的 ExpressionValue；抛错时不返回——错误码与原因见 details 或 message 文本
 */
export function normalizeContextValue(v: unknown, limits: ExecutionLimits, depth = 0, seen: Set<object> = new Set()): ExpressionValue {
  if (v === null || v === undefined) return v;
  const t = typeof v;
  if (t === 'string' || t === 'boolean') return v as ExpressionValue;
  if (t === 'number') {
    if (!Number.isFinite(v as number)) {
      throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'non-finite number in context data');
    }
    return v as number;
  }
  if (t !== 'object') {
    throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'forbidden value type in context data', { details: { type: t } });
  }
  if (depth > limits.maxDepth) {
    throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'context data too deep');
  }
  const obj = v as object;
  if (seen.has(obj)) {
    throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'circular reference in context data');
  }
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      if (obj.length > limits.maxArrayLength) {
        throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'context array too long');
      }
      const out: ExpressionValue[] = [];
      for (let i = 0; i < obj.length; i++) {
        if (!Object.prototype.hasOwnProperty.call(obj, i)) {
          throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'array hole in context data');
        }
        out.push(normalizeContextValue(obj[i], limits, depth + 1, seen));
      }
      return Object.freeze(out);
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== null && proto !== Object.prototype) {
      throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'host object with custom prototype in context data');
    }
    const keys = Object.keys(obj);
    if (keys.length > limits.maxObjectProperties) {
      throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'too many properties in context data');
    }
    const out = Object.create(null) as Record<string, ExpressionValue>;
    for (const k of keys) {
      const desc = Object.getOwnPropertyDescriptor(obj, k)!;
      if (!('value' in desc)) {
        throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'accessor property in context data');
      }
      if (isDangerousKey(k)) {
        throw makeError('UNSAFE_PROPERTY', 'execute', 'dangerous key in context data', { details: { key: k, rule: 'dangerous-key' } });
      }
      Object.defineProperty(out, k, {
        value: normalizeContextValue(desc.value, limits, depth + 1, seen),
        enumerable: true, writable: false, configurable: false,
      });
    }
    return Object.freeze(out);
  } finally {
    seen.delete(obj);
  }
}

/**
 * Provider 单次路径读取的四态结果（§5.4）。四态互斥且不可折叠：missing 让表达式拿到 undefined 并记录依赖，
 * denied 走 ACCESS_DENIED（security 相位），error 由消费侧按 code 映射（UNSAFE_PROPERTY 原样、其余 RUNTIME_ERROR）。
 * 把 missing 与 denied 都折成 undefined 会同时丢掉 §7.5.1 的 fail-closed 语义与 §8.1 的依赖记录，故禁止。
 */
export type ProviderRead =
  | {
      /**
       * 四态判别位（discriminant），本支取 'ok' 表示"路径存在并取到了值"。
       * 写入方是 Provider 实现自身：snapshotProvider 在 readPath 返回 found=true 时给出，
       * lazyProvider 在 Adapter 自报 ok 且值再过一遍 §7.2.1 规范化成功时给出。
       * 消费方是 runtime/readPath.ts 的 readContext（按 status 分支的 switch），命中值还要按
       * §9.1 规则 8 复校——Provider 自称 ok 不作为值域豁免。
       * 该四态形状刻意写成内联匿名联合而非命名 interface：它只服务 §5.4 这一次读取的判别，
       * 拆成四个导出类型会把一个边界契约扩成四份导出面，且调用点从不单独引用某一支。
       */
      status: 'ok';
      /**
       * 命中的子树值，已完成 §7.2.1 规范化并被冻结（数组 Object.freeze，对象无原型且属性不可写不可删）。
       * undefined 与 null 都是合法载荷："键存在但值为 undefined"仍判命中，故本字段存在与否才是
       * 命中判据，值本身不是——这也是本支必须携带 value、而 'missing' 支不携带任何字段的分界（§5.4）。
       */
      value: ExpressionValue
    }
  | {
      /**
       * 本支取 'missing' 表示"该命名空间下这条路径不存在"（根未注册、路径断裂、不可索引）。
       * 与 denied 的关键区别：missing 是数据事实，表达式侧折叠为 undefined 求值并照常记一条 §8.1 依赖；
       * 折叠成同一个 undefined 就丢依赖记录，故两态必须共存。
       */
      status: 'missing'
    }
  | {
      /**
       * 本支取 'denied' 表示"路径存在但本次主体无权读"，是 §7.5.1 fail-closed 的取值形态：
       * 授权判定在 fetch 之前（ADR-0002 第 9 条），越权数据不因"取到了"而被放行。
       * 消费侧折叠为 ACCESS_DENIED（security 相位），与 missing 的 undefined 折叠是两条错误通道，不可合并。
       */
      status: 'denied';
      /**
       * 拒绝来源标签，当前唯一取值 'capability'，即 §7.5.1 判定链的 CapabilityView 交集未放行。
       * 它是刻意保留的单值枚举而不是自由字符串：字段级授权之外没有第二种拒绝来源，
       * 后续若新增（如租户隔离拒绝）必须同时扩本枚举并给出对应错误码，不得用文案表达差异。
       */
      reason: 'capability'
    }
  | {
      /**
       * 本支取 'error' 表示宿主数据源或值规范化本身失败，是 §5.4 规则 5"不得部分放行"的载体：
       * 出错的子树整棵作废，绝不退化为 missing 后继续求值。
       */
      status: 'error';
      /**
       * 宿主侧错误码，由实现写入：lazyProvider 把 normalizeContextValue 抛出的错误按码折叠——
       * UNSAFE_PROPERTY（§7.2.3 危险键名）原样保留，其余统一记 RUNTIME_ERROR（附录 E 口径）。
       * 消费侧据此映射最终对外错误码；Adapter 自报的本字段不直接出现在 Result 里，
       * 因为 §7.2.1 项 4 禁止把 ExpressionError 原样穿越 Adapter 边界回给 Core。
       */
      code: ExpressionErrorCode
    };

/**
 * 上下文数据的唯一入口（§5.4，F-43a）：Core 只以 (namespace, path) 取值，
 * 永不要求 Adapter 预先物化整棵状态树。这是"接口层惰性"，不是 Proxy——
 * 实现必须返回 §9.1 允许的普通值，与 §7.2.1 项 7 同时成立。
 * Core 侧只接受本接口或 ScopeSnapshot（§5.4 规则 1），不接受宿主 Store 与任何带方法的对象。
 */
export interface ScopeProvider {
  /**
   * 已注册命名空间清单：决定 §3.3 的保留命名空间集合与 §5.4.1 的未知名判定分界。
   * 装配期冻结（§5.4 规则 7），执行期增删需重建 Provider；必须与 Registry 函数名集互斥，
   * 否则同一裸名在调用位与数据位二义，§5.4.1 的判定顺序失去意义（引擎侧快照构建报 REGISTRY_INVALID）。
   * @returns 只读命名空间名数组；本文件的两个实现都返回 Object.freeze 的副本，调用方不得原地改写
   */
  namespaces(): readonly string[];
  /**
   * 路径级读取，是 §5.4 规则 4 三步控制点（计费→授权→记录）的落点所在边界。
   * 判定单元是折叠后的最深路径（F-60）：解释器把 page.user.role 折成一次 read('page', ['user','role'])，
   * 计费/授权/依赖记录三口径共用这条路径，不得各自另立"访问次数"。Provider 本身不做这三步，
   * 由 runtime/readPath.ts 的 readContext 补齐（ADR-0002 第 9 条：授权先于 fetch）。
   * @param namespace 根命名空间名，取自 §5.4.1 解析出的成员链根；未注册根应返回 missing 而非抛错
   * @param path 属性路径段，对象层为 string、数组层为 number；空数组表示命名空间根（本仓库实现不保证该形态）
   * @returns ProviderRead 四态之一：ok 携 §7.2.1 规范化后的子树值；missing 表示路径不存在（表达式侧折叠为
   *          undefined，仍记依赖）；denied 表示字段未授权；error 携宿主数据源错误码（RUNTIME_ERROR 或 UNSAFE_PROPERTY）
   */
  read(namespace: string, path: readonly (string | number)[]): ProviderRead;
  /**
   * 命名空间的结构类型，供 §9 类型检查与 §4.5.1 的 contextFingerprint 使用（粒度到命名空间即可）。
   * @param namespace 目标命名空间
   * @returns TypeRef 或 undefined。返回 undefined 即"Schema 不封闭"，此时 §5.4.1 步骤 3 不报
   *          SEM_UNKNOWN_VARIABLE，交由运行时 missing 折叠为 undefined（§9 渐进式类型的既有口径）；
   *          snapshotProvider 恒定返回 undefined，故快照上下文永不做未声明键的编译期拒绝
   */
  schema(namespace: string): TypeRef | undefined;
  /**
   * 依赖失效用的版本号：readContext 每次访问（含 memo 命中）都会复核它，漂移即 CONTEXT_UNSTABLE（§5.4 规则 2）。
   * @param namespace 目标命名空间
   * @param path 与 read 同一条折叠路径；无法给出路径级版本时返回命名空间级版本，此时 §8.2 必须放宽失效范围到整命名空间
   *             （§5.4 规则 6，与 §8.1 "宁可扩大不能漏报"一致）
   * @returns 单调递增的版本号；undefined 表示不提供，消费侧按 undefined 与 memo 中的 undefined 相等处理
   */
  version(namespace: string, path: readonly (string | number)[]): number | undefined;
}

/**
 * 不可变上下文快照（§5.4）：§7.2.1 剥离响应式代理之后的纯数据形态，
 * 只允许出现在小上下文（表单、组件属性、单行计算），整体规模受 maxSnapshotBytes 约束（§5.4 规则 3）。
 * 引擎 createContext 先算 snapshotBytes 再交给 snapshotProvider，因此它也是 Core 接受 ScopeSnapshot
 * 与 ScopeProvider 两种 scope 形态之一（§5.4 规则 1）。
 */
export interface ScopeSnapshot {
  /**
   * 命名空间根名 → 该根的整体值，小上下文的全部内容都在这里。键集即 Provider 的命名空间清单
   * （snapshotProvider 用 Object.keys 取序并冻结返回），所以加一个键等于注册一个命名空间，删一个等于撤销。
   * 值在装配期逐项过 §7.2.1 规范化（剥离响应式代理与 getter）加 §9.1 值校验，任一子树违规整棵拒绝：
   * details 只带 namespace 与 reason、不带值（§13.4）。构造完成后不再回看本字段，故调用方随后改写不影响判定。
   * 空表合法（读任何路径都折叠为 missing）；整体规模受 maxSnapshotBytes 约束，且必须是小上下文
   * （表单、组件属性、单行计算），大上下文用 lazyProvider（§5.4 规则 1、3）。
   */
  readonly values: Readonly<Record<string, unknown>>;
  /**
   * 命名空间根名 → 版本号，供 §5.4 规则 2 的单执行复核（含 memo 命中路径）与 §8 依赖失效使用。
   * snapshotProvider 直接以 `versions[namespace] ?? 0` 现取，因此缺键等价于 0、空表等价于全体恒 0，
   * 同一次执行内永不漂移、CONTEXT_UNSTABLE 不可能由快照形态触发；宿主更新数据时必须整对象换新值。
   * 粒度只到命名空间：无法定位到路径，故失效范围必须放宽到该命名空间的**所有**依赖表达式（§5.4 规则 6）。
   * 数字不参与 maxSnapshotBytes 的累计（§5.4 规则 3 只量 values 的根值），也不进附录 D.6 的指纹输入。
   */
  readonly versions: Readonly<Record<string, number>>;
}

/**
 * 路径级惰性 Provider 的构造参数（§5.4）：Adapter 只需实现读路径，计费/授权/依赖记录由引擎在
 * read 边界补齐（规则 4）。Provider 层保持同步——异步宿主数据源由 §10.1 的 async-read 函数读完后更新快照。
 */
export interface LazyProviderOptions {
  /**
   * 装配期冻结的命名空间清单，对应 §5.4 规则 7。
   * lazyProvider 在构造时 `[...opts.namespaces]` 拷贝一份再 Object.freeze，因此执行期改写调用方的数组、
   * 增删根名都不生效——新增命名空间必须重建 Provider；namespaces() 返回的就是这个冻结数组本身（不复制）。
   * 未列出的根名在 read 处直接折成 missing（不抛 UNKNOWN_NAMESPACE：未注册名的判定优先级属 §5.4.1，
   * 编译期由 SEM_UNKNOWN_NAMESPACE / SEM_UNKNOWN_IDENTIFIER 分码，运行期只负责折叠）。
   * 与 Registry 名集必须互斥，交集非空时快照构建报 REGISTRY_INVALID，但那条检查在引擎侧，本层不判；
   * 空数组合法，语义是"该 Provider 不提供任何命名空间"。
   */
  readonly namespaces: readonly string[];
  /**
   * Adapter 自己的路径级读取实现，对应 §5.4 规则 4 的折叠最深路径。
   * @param namespace 根命名空间，必定来自上面的 namespaces
   * @param path 折叠后的属性路径段序列，对象层 string、数组层 number
   * @returns 四态 ProviderRead。返回 ok 时值会由 lazyProvider 再过一遍 §7.2.1 规范化，
   *          规范化抛错被折成 error 态；返回 denied 表示字段未授权，透传不做改写
   */
  read(namespace: string, path: readonly (string | number)[]): ProviderRead;
  /**
   * 可选的结构类型下发，供 §9 类型检查与 contextFingerprint 使用。
   * @param namespace 目标命名空间
   * @returns TypeRef 或 undefined；省略该成员（或返回 undefined）即 Schema 不封闭，
   *          §5.4.1 步骤 3 不再报 SEM_UNKNOWN_VARIABLE，未声明键运行期折叠为 missing
   */
  schema?(namespace: string): TypeRef | undefined;
  /**
   * 版本提供者，必须每次访问都能现取：readContext 在 memo 命中时也会调它复核（§5.4 规则 2）。
   * @param namespace 目标命名空间
   * @param path 与 read 一致的折叠路径；只能给命名空间级版本时对所有路径返回同一个数即可
   * @returns 版本号；同一执行内先后两次返回不同值即触发 CONTEXT_UNSTABLE
   */
  version(namespace: string, path: readonly (string | number)[]): number | undefined;
  /**
   * 物化字节预算（§5.4 规则 3）。注意：lazyProvider 目前不读该字段，实际拦截点是
   * budget.consumeRead 对 limits.maxMaterializedBytes 的累计判定（超限报 CONTEXT_TOO_LARGE）；
   * 保留它只为契约对齐，平台不应依赖它单独生效。
   */
  maxMaterializedBytes?: number;
}

/**
 * Worker / 跨端场景的 ScopeProvider 形态（§7.6.1）：read/version 转成一次请求-响应，
 * 结果 memo 到执行结束以满足 §5.4 规则 2，namespaces/schema 在装配阶段一次性下发，
 * pendingReads 暴露未完成的两端往返数供排障。纯类型声明——Worker 协议属第二阶段（ADR-0001 §3 延期项），
 * 本仓库第一阶段无实现，因此 WORKER_PROTOCOL_MISMATCH / WORKER_UNAVAILABLE / WORKER_RESULT_TOO_LARGE 无触发点。
 */
export type RemoteScopeProvider = ScopeProvider & {
  /**
   * 已发出但两端往返未完成的 read 请求数，单位"条"、非负整数：§7.6.1 把 read/version 转成
   * 请求-响应后，协议层在发出时加一、响应（含失败响应）落账时减一，供排障与 §13.3 观测消费。
   * Core 判定链不读它——它不影响任何授权或折叠语义，纯粹是跨边界的在途深度自证。
   * 第一阶段没有任何写入点：Worker 协议属延期项（ADR-0001 §3 延期清单），本类型是纯声明；
   * 宿主若本地实现，应在每次响应回调里维护该计数，而非在 read 内同步递减（memo 命中不计数）。
   * 为什么用交叉里的匿名内联而不是 interface extends：只有一枚增量成员、且只在这一处签名出现，
   * 命名为独立 interface 会把"ScopeProvider + 一枚观测字段"的增量关系拆成两个导出名，
   * 反而诱导实现者误以为该字段属于 §5.4 的 Provider 核心契约。
   */
  readonly pendingReads: number
};

/**
 * 沿路径在已规范化的普通数据里取下一层，是 snapshotProvider.read 的唯一取值手段（§5.4 路径级语义）。
 * found 与 missing 的分界只看"路径是否存在"，不看值是否为 undefined：
 * 键存在但值为 undefined 仍算 found，从而回 ProviderRead{status:'ok'}，与真正的缺键（missing）区分开，
 * 否则 §8.1 的依赖记录与 §5.4.1 的渐进式口径就无从判断这条路径曾经命中。
 * 本函数与 runtime/readPath.ts 不是同一层：后者是解释器的读取边界（危险键、授权、计费、依赖记录、memo），
 * 折叠路径之外的逐层取值另有 runtime/accessor.ts；这里只是 Provider 内部的树导航。
 * 前置条件：root 已过 §7.2.1 规范化——因此这里不再判危险键名、原型链与访问器，只判可索引性。
 *
 * @param root 命名空间根值（规范化后的 ExpressionValue 子树）；非对象时任何非空路径都判 missing
 * @param path 属性路径段。数组段必须是 0 ≤ 且小于长度的整数（含 length 这个白名单只读属性，§7.2.2 规则 6）；
 *             对象段必须是 string 且 own property 存在，不查原型链（§7.2.2 规则 2）。
 *             非法索引（list['a']、list[1.5]、list[-1]）按 ADR-0002 第 10 条不得折叠为 missing，
 *             实际由成员访问层（runtime/accessor.ts、interpreter 的计算成员分支）在 read 边界之前判
 *             TYPE_OPERATOR_ERROR，因此走到这里的越界索引只会返回 missing，不构成第二道判定
 * @returns found=true 时 value 是命中的子值（可能为 undefined）；found=false 表示路径不可继续索引，
 *          调用方据此回 ProviderRead{status:'missing'}；空路径直接 found=true 返回根值
 */
function readPath(root: unknown, path: readonly (string | number)[]): {
  /**
   * 路径是否逐段导航到底的布尔判别位，只看"路径存在性"，与值内容无关：
   * 键存在但值为 undefined 也为 true（此时调用方回 ok 而非 missing，见上方口径）。
   * 写入方是本函数的四个 return 点（三处 false、一处 true），唯一消费方是 snapshotProvider.read：
   * true 折成 ProviderRead ok、false 折成 missing，因此本字段就是快照侧 missing 的制造者。
   */
  found: boolean;
  /**
   * found=true 时为命中的子值（子树保持装配期规范化后的冻结形态，本函数不重新拷贝也不深冻结）；
   * found=false 时恒为 undefined——该 undefined 是占位而非命中结果，不判 found 直接读本字段
   * 就会把"路径断裂"与"键在值为空"折叠成同一态，正是 §5.4 明令禁止的那种坍缩。
   * 形状刻意匿名内联：它是模块私有函数的进程内交接对，仅活在本签名一处，
   * 命名它等于把 Provider 内部树导航的细节抬进导出面。
   */
  value: unknown
} {
  let cur: unknown = root;
  for (const seg of path) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return { found: false, value: undefined };
    if (Array.isArray(cur)) {
      if (seg === 'length') { cur = cur.length; continue; } // 白名单只读属性仅 length（§7.2.2 规则 6）
      if (typeof seg !== 'number' || !Number.isInteger(seg) || seg < 0 || seg >= cur.length) {
        return { found: false, value: undefined };
      }
      cur = cur[seg];
    } else {
      if (typeof seg !== 'string' || !Object.prototype.hasOwnProperty.call(cur, seg)) {
        return { found: false, value: undefined };
      }
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return { found: true, value: cur };
}

/**
 * 小上下文的不可变快照实现（§5.4）：把 ScopeSnapshot 适配成同一个 ScopeProvider，零额外成本，
 * 是"整棵树"唯一合法来源（§5.4.1 末段——需要一次拿多个字段时由 Adapter 装配决定，不是表达式侧的取值能力）。
 * 调用方是引擎 createContext：先按生效 Profile 的 maxSnapshotBytes 拦规模，再构造本 Provider；
 * Core 内部不再自查 maxSnapshotBytes，也没有名为 checkSnapshotSize 的辅助函数，规模判定用的就是 snapshotBytes。
 *
 * 装配期做两件事：逐命名空间过 §7.2.1 规范化（normalizeContextValue）+ §9.1 值校验（validateValue），
 * 任一子树违规整棵拒绝（§5.4 规则 5），抛 INVALID_EXPRESSION_VALUE 且 details 带命名空间与 reason（不带值原文，脱敏）。
 * 装配后 values 被冻结副本取代，宿主原对象的后续改动不会影响执行，也不提供路径级失效（版本只到命名空间）。
 *
 * @param snapshot 命名空间 → 根值 + 命名空间级版本。键序即 names 的返回序，保留命名空间冲突与
 *                 Registry 名集互斥由引擎侧检查（§5.4 规则 7），本函数不判；versions 缺键按 0 处理
 * @param limits 可选的生效预算，决定规范化与 §9.1 校验用到的 maxDepth / maxArrayLength / maxObjectProperties /
 *               maxStringLength。缺省时取附录 D.1 最宽的 transform 列（§5.4 契约签名只收 snapshot，
 *               宽化只影响装配期能否通过，执行侧仍按生效 Profile 的 limits 复核）；传窄列会提前拒绝
 * @returns ScopeProvider：namespaces 返回冻结键清单；read 走 readPath 只产 ok / missing 两态
 *          （快照里没有授权概念，denied 由引擎 CapabilityView 在执行边界补，见 §5.4 规则 4 与 ADR-0002 第 9 条）；
 *          schema 恒 undefined；version 恒命名空间级、缺键 0。构造失败以抛出 ExpressionError 表达，不走 Result
 */
export function snapshotProvider(snapshot: ScopeSnapshot, limits?: ExecutionLimits): ScopeProvider {
  const names = Object.freeze(Object.keys(snapshot.values));
  const versions = snapshot.versions;
  // §7.2.1 规范化 + §9.1 校验：非法子树整体拒绝（§5.4 规则 5），不得部分放行。
  // 契约签名只收 snapshot：未给 limits 时按最宽 Profile 基线规范化，执行侧再按生效 limits 复核。
  const effective = limits ?? PROFILE_BASELINES.transform;
  const normalized: Record<string, ExpressionValue> = Object.create(null) as Record<string, ExpressionValue>;
  for (const ns of names) {
    const v = normalizeContextValue(snapshot.values[ns], effective);
    const violation = validateValue(v, effective);
    if (violation) {
      throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'snapshot value violates the value model', {
        details: { namespace: ns, reason: violation.reason },
      });
    }
    normalized[ns] = v;
  }
  return {
    namespaces: () => names,
    /**
     * 快照侧的路径级读取：只在装配期已规范化的子树上导航，因此永不抛错、永不出 error 态。
     * @param namespace 根名；不在装配期冻结的 names 内即判 missing（未注册根属 §5.4.1 步骤 4 的
     *                  SEM_UNKNOWN_NAMESPACE 编译期面，运行期这里只负责折叠为 undefined）
     * @param path 折叠后的属性路径，段类型与白名单规则见 readPath；空路径取整个命名空间根值
     * @returns ok（路径命中，含值为 undefined 的键）或 missing（路径断裂 / 根未注册）；
     *          快照不判授权，故不产 denied / error，这两态由引擎在执行边界与 Adapter 侧补足
     */
    read(namespace, path) {
      if (!names.includes(namespace)) return { status: 'missing' };
      const r = readPath(normalized[namespace], path);
      if (!r.found) return { status: 'missing' };
      return { status: 'ok', value: r.value as ExpressionValue };
    },
    schema: () => undefined,
    version: (namespace) => versions[namespace] ?? 0,
  };
}

/**
 * 大上下文（列表、流程变量）的路径级惰性实现（§5.4）：Core 只按 (namespace, path) 拉，不整树物化，
 * 避免"每次执行前深拷贝整个命名空间"这类随绑定数线性膨胀的开销。
 * 计费 / 字段级授权 / recordRead 三步不在本层，由引擎在 read 边界补齐（§5.4 规则 4，F-60 折叠口径），
 * 因此本函数只做两件事：把未注册根名折成 missing，以及把 Adapter 自称合法的值再过一遍 §7.2.1 规范化
 * （Adapter 边界职责）；消费侧仍按 §9.1 规则 8 ① 复校——Provider 自证"已校验"不作为豁免。
 * 冻结点：names 在构造时拷贝并冻结，执行期改 opts.namespaces 不生效（§5.4 规则 7）。
 * 规范化预算写死为附录 D.1 最宽的 transform 列（不像 snapshotProvider 那样收 limits 参数）：
 * 效果是 Provider 侧只拦"任何 Profile 都不允许"的形态，Profile 专属上限由消费侧的 validateValue 判，
 * 于是同一个 Adapter 可服务多个 Profile，代价是超宽数据要到读取边界才被拒（错误码仍是 §9.1 那一套）。
 *
 * @param opts Adapter 提供的读取通道：namespaces 冻结清单、read 同步取值、version 每次现取（漂移即
 *             CONTEXT_UNSTABLE）、schema 可选；maxMaterializedBytes 当前未被本函数消费
 * @returns 包一层的 ScopeProvider：denied 与 missing 原样透传，非 ok 态不做规范化，
 *          因此也就不会为越权数据付拷贝代价。错误通道只覆盖规范化一步——normalizeContextValue 抛出的
 *          非法值按 code 折成 error 态（UNSAFE_PROPERTY 原样保留，其余统一记 RUNTIME_ERROR）；
 *          Adapter 自己在 read / version 里抛出的异常不在 try 范围内，会直接冒泡给上层——§5.4 的 error 态是
 *          留给 Adapter 自报宿主数据源异常的通道（映射为 RUNTIME_ERROR），不是本函数代其捕获的兜底
 */
export function lazyProvider(opts: LazyProviderOptions): ScopeProvider {
  const names = Object.freeze([...opts.namespaces]);
  const limits = PROFILE_BASELINES.transform;
  return {
    namespaces: () => names,
    read: (namespace, path) => {
      if (!names.includes(namespace)) return { status: 'missing' };
      const r = opts.read(namespace, path);
      if (r.status !== 'ok') return r;
      try {
        return { status: 'ok', value: normalizeContextValue(r.value, limits) };
      } catch (x) {
        const code = (x as {
          /**
           * 从被 catch 的未知值上按结构探测错误码：ExpressionError 携带必选的 code 字段（附录 E 全集），
           * 但宿主 Adapter 可能抛非结构化异常，故此处收窄为可选——取不到 code（undefined）时
           * 调用处的三元式统一折成 RUNTIME_ERROR，UNSAFE_PROPERTY 是唯一被原样保留的码（§7.2.3）。
           * 匿名内联而不命名成 interface：catch 变量类型是 unknown，这里只为取一枚字段做一次性结构收窄，
           * 它不代表任何可流通的契约形状，命名只会给模块内部细节凭空加一个导出名。
           */
          code?: ExpressionErrorCode
        }).code;
        return { status: 'error', code: code === 'UNSAFE_PROPERTY' ? 'UNSAFE_PROPERTY' : 'RUNTIME_ERROR' };
      }
    },
    schema: (namespace) => opts.schema?.(namespace),
    version: (namespace, path) => opts.version(namespace, path),
  };
}

/**
 * §5.4 规则 3 的规模度量：算出整个快照的规范化字节总量，供引擎与 limits.maxSnapshotBytes 比对，
 * 超限在装配执行上下文时报 CONTEXT_TOO_LARGE（附录 E：phase=execute、retryable=true），
 * 而不是执行到一半 OOM——这也是禁止"为方便而整体物化命名空间"的可执行判据。
 * 计量口径按附录 D.5：取规范化序列化（键字典序、数组保序、undefined 有独立编码）后的 UTF-8 字节数，
 * 不是 JSON.stringify 的 UTF-16 code unit 数，也不是宿主内存占用；同一实现复用于 D.3/D.4 的指纹计算，
 * 故四端对同一快照得到同一数字（§18.5）。
 * 只累计 values 的根值，versions 的数字不计；单个命名空间不做单独判定，因此一个巨型命名空间
 * 与多个小命名空间在总量上等价（附录 D.1 的 maxSnapshotBytes 就是总量口径）。
 *
 * @param snapshot 待度量的不可变快照；未过 §7.2.1 的原始值同样会被 canonicalSerialize 计入
 *                 （undefined 记作其规范化编码而非 0），因此空命名空间也会占到根值的编码长度
 * @returns 全部命名空间根值的规范化 UTF-8 字节数之和，单位 byte；空快照返回 0。纯计算，不抛错、
 *          不做判定——是否拒绝由调用方拿生效 Profile 的上限比对决定
 */
export function snapshotBytes(snapshot: ScopeSnapshot): number {
  let total = 0;
  for (const ns of Object.keys(snapshot.values)) total += canonicalBytes(snapshot.values[ns]);
  return total;
}