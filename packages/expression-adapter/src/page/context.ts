/**
 * 页面变量与全局变量上下文装配（§19 第二阶段首项、§5.4 规则 8、§7.2.1）。
 *
 * 为什么存在：§5.4 规则 8 废除了原可变 Scope（parent 链 + 可变 Map），但把
 * Global/Application/Page/Component/Event 五层保留为 **Adapter 组装 Provider 时的数据来源分层**，
 * 并冻结两条口径——「同名路径按就近覆盖」与「覆盖结果在装配期冻结」。Core 侧的
 * snapshotProvider/lazyProvider（scope/provider.ts）只消费合并后的结果，不做分层合并；
 * 本模块就是那条分层合并的唯一落点，产物是 ScopeSnapshot（小上下文）或供 lazyProvider
 * 闭包读取的冻结数据（大上下文由宿主自持 readPath，见 §16.3）。
 *
 * 边界（刻意不做）：
 * - 不做增量调度与依赖图（§8.2/§8.3 平台侧另见 dependency/，第三阶段才有增量计算）；
 * - 不消费 LazyProviderOptions.maxMaterializedBytes（第一阶段已登记的契约缺口，执行期由
 *   BudgetConsumer.consumeRead 兜底，本批不捆修）；
 * - 不识别 Proxy——§7.2.1 项 7 的响应式剥离靠本模块的深拷贝合并完成，宿主若交来带自定义
 *   原型的对象，normalizeContextValue 会整棵拒绝（fail-closed，不做部分放行）。
 */
import type { ExpressionValue, ScopeSnapshot } from '@lowcode-expr/core';
import {
  makeError, normalizeContextValue, PROFILE_BASELINES, RESERVED_NAMESPACES,
} from '@lowcode-expr/core';
import type { ExecutionLimits, FunctionRegistrySnapshot } from '@lowcode-expr/core';

/**
 * §5.4 规则 8 保留的五层数据来源，按「远 → 近」排序即覆盖优先级（后者覆盖前者）。
 * 这五个取值是装配期的分层标签，不是表达式可见的命名空间——表达式侧的命名空间清单
 * 由 §3.3 / §5.4 规则 7 冻结（page/global/form/…），两套词表不得混用。
 */
export type ContextLayerLevel =
  /**
   * 含义：业务全局变量层，跨页面共享的最低优先级数据（对应 §3.3 的 global 命名空间来源）。
   * 触发位置：平台启动装配时由全局状态管理器交出；同名路径被任何更近层覆盖。
   * 作用：提供兜底默认值，使页面未声明的变量仍有确定取值而不是 missing。
   */
  | 'global'
  /**
   * 含义：应用级变量层，介于全局与页面之间（如应用主题、当前租户的公共配置）。
   * 触发位置：应用初始化装配；覆盖 global、被 page/component/event 覆盖。
   * 作用：承载「整个应用一致、但允许页面个性化」的数据。
   */
  | 'application'
  /**
   * 含义：页面变量层，当前页面的状态树（对应 §3.3 的 page 命名空间来源）。
   * 触发位置：页面挂载装配；覆盖 global/application。
   * 作用：页面级计算的主数据源，§16.3 示例的 pageStore 即此层。
   */
  | 'page'
  /**
   * 含义：组件状态层，当前组件私有状态与 props（对应 component/props 命名空间来源）。
   * 触发位置：组件实例装配；覆盖 page 及更远层。
   * 作用：让组件内部变量遮蔽同名页面变量，且遮蔽结果在装配期冻结。
   */
  | 'component'
  /**
   * 含义：事件参数层，最近一层（对应 event 命名空间来源），只在事件链执行期存在。
   * 触发位置：事件触发时由事件引擎装配；覆盖一切远层。
   * 作用：事件载荷（如点击坐标、行记录）以最高优先级进入本次执行的上下文。
   */
  | 'event';

/** 五层的远近秩：数值越大越近。assembleScopeSnapshot 用它校验层序单调不减。 */
const LEVEL_RANK: Readonly<Record<ContextLayerLevel, number>> = Object.freeze({
  global: 0, application: 1, page: 2, component: 3, event: 4,
});

/**
 * 一层上下文数据。values 的键是命名空间名、值是该命名空间的根值（宿主原值，尚未规范化）；
 * 规范化与冻结在 assembleScopeSnapshot 内统一完成，本接口刻意收 unknown 而不是 ExpressionValue——
 * Adapter 的输入边界在 Core 值模型之外（§7.2.1 的七项义务正是为这段边界而设）。
 */
export interface ContextLayer {
  /** 本层在五层分层中的位置；装配数组内必须按秩单调不减排列（远层在前）。 */
  readonly level: ContextLayerLevel;
  /** 命名空间 → 根值。只读宿主对象（含响应式代理的快照）都可交入，深拷贝合并会剥离引用。 */
  readonly values: Readonly<Record<string, unknown>>;
  /**
   * 命名空间级版本（§5.4 规则 6：无法给出路径级版本时按命名空间级放宽失效范围）。
   * 缺省视为 0（与 ScopeSnapshot.versions 的缺省口径一致）；同一命名空间跨层取最大值，
   * 见 assembleScopeSnapshot 的 versions 合成注释。
   */
  readonly versions?: Readonly<Record<string, number>>;
}

/** assembleScopeSnapshot 的可选装配参数。 */
export interface AssembleScopeOptions {
  /**
   * 规范化用的生效预算：normalizeContextValue 只读 maxDepth/maxArrayLength/maxObjectProperties
   * 三项（§7.2.1 项 5）。缺省取 transform 最宽列（与 snapshotProvider 的缺省口径同源），
   * 保证装配期不会比任何 Profile 的执行期更早拒绝；宿主可按部署整体收紧。
   */
  readonly limits?: ExecutionLimits;
  /**
   * 可选的函数 Registry 快照：提供时执行 §5.4 规则 7 的互斥对账——
   * namespaces() 与 Registry 函数名集交集非空即报 REGISTRY_INVALID。
   * createContext 内已有同一判定（engine.ts），这里提前到装配期失败，两处共用同一码不另立判据。
   */
  readonly registry?: FunctionRegistrySnapshot;
}

/**
 * 把远 → 近排列的分层数据合并成一份装配期冻结的 ScopeSnapshot（§5.4 规则 8）。
 *
 * 合并口径（文档只冻结「同名路径按就近覆盖」，以下细化登记于 ADR-0003）：
 * - 两侧都是普通对象（非数组、非 null）→ 逐键递归合并，近层键覆盖远层同键；
 * - 其余形态（标量/数组/null/undefined/宿主对象）→ 近层值**整体替换**远层值，不做数组按下标合并；
 * - 合并只读自有可枚举键、产物用 Object.create(null)，不触发 getter、不写穿原型；
 *   访问器属性与循环引用在合并期即拒绝（与 normalizeContextValue 同码同因，提前失败）。
 * - 合并完成后逐命名空间过 normalizeContextValue（§7.2.1 七项），产出即冻结——
 *   宿主在装配后改动原对象不影响快照（深拷贝），这就是「覆盖结果在装配期冻结」的构造保证。
 *
 * 失败形态：抛出 ExpressionError（phase='execute'，与 normalizeContextValue 的 Core 侧口径一致）。
 * 装配期调用方（平台）负责把它转成装配失败；本函数不返回 Result——Core 公共 API 的 Result 约定
 * 只约束引擎边界（§5.3），Adapter 装配函数沿用 normalizeContextValue 的抛出通道。
 *
 * @param layers 远 → 近的分层数组；层序秩必须单调不减，乱序即拒绝（覆盖结果必须确定）
 * @param options 规范化预算与可选 Registry 互斥对账
 * @returns 冻结的 ScopeSnapshot：values 逐命名空间已规范化，versions 为跨层最大值（缺省 0）
 */
export function assembleScopeSnapshot(
  layers: readonly ContextLayer[],
  options: AssembleScopeOptions = {},
): ScopeSnapshot {
  if (!Array.isArray(layers)) {
    throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'context layers must be an array', { details: { field: 'layers' } });
  }
  // Array.isArray 的守卫签名是 any[]，会把 readonly ContextLayer[] 收窄成 any[]；
  // 守卫只做运行期形状判定，元素类型在边界后按契约重断言。
  const list = layers as readonly ContextLayer[];
  const limits = options.limits ?? PROFILE_BASELINES.transform;

  // 层序校验：秩单调不减。同秩多层合法（同层多数据源按数组序后者覆盖），
  // 但「近层排在远层前面」会让覆盖结果依赖调用方的错误排序，必须拒绝而不是静默重排。
  let lastRank = -1;
  for (let i = 0; i < list.length; i++) {
    const layer = list[i];
    if (layer === null || typeof layer !== 'object') {
      throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'context layer must be an object', { details: { field: `layers[${i}]` } });
    }
    const rank = LEVEL_RANK[layer.level];
    if (rank === undefined) {
      throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'unknown context layer level', { details: { field: `layers[${i}].level` } });
    }
    if (rank < lastRank) {
      throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'context layers must be ordered far-to-near', { details: { field: `layers[${i}].level` } });
    }
    lastRank = rank;
    if (layer.values === null || typeof layer.values !== 'object' || Array.isArray(layer.values)) {
      throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'context layer values must be a record', { details: { field: `layers[${i}].values` } });
    }
  }

  // 逐命名空间合并。merged 用 null 原型承载，键只来自各层自有键，
  // 危险键（__proto__ 等）此时只是普通数据键，随后由 normalizeContextValue 统一拒绝。
  const merged: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const versionOf: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const layer of list) {
    for (const ns of Object.keys(layer.values)) {
      const incoming = (layer.values as Record<string, unknown>)[ns];
      merged[ns] = ns in merged ? mergeValues(merged[ns], incoming, new Set()) : incoming;
      // versions 合成口径（ADR-0003 登记）：跨层取最大值、缺省 0。
      // 取最大是因为版本号语义是「数据新鲜度单调计数」，任何一层推进都代表该命名空间的一次变更；
      // 取「最近层的值」会让远层的高版本被近层旧计数掩盖，违反单调性。
      const v = layer.versions?.[ns] ?? 0;
      versionOf[ns] = Math.max(versionOf[ns] ?? 0, v);
    }
  }

  // §5.4 规则 7 互斥对账（可选腿）：与 createContext 同一判据、同一码。
  if (options.registry) {
    const fnNames = new Set(options.registry.definitions.map((d) => d.name));
    for (const ns of Object.keys(merged)) {
      if (fnNames.has(ns)) {
        throw makeError('REGISTRY_INVALID', 'semantic', 'namespace collides with a function name', { details: { name: ns } });
      }
    }
  }

  // §7.2.1 规范化 + 冻结：逐命名空间整棵校验，失败即整体抛出（§5.4 规则 5 不得部分放行）。
  const values: Record<string, ExpressionValue> = Object.create(null) as Record<string, ExpressionValue>;
  for (const ns of Object.keys(merged)) {
    values[ns] = normalizeContextValue(merged[ns], limits);
  }
  return Object.freeze({ values: Object.freeze(values), versions: Object.freeze(versionOf) });
}

/**
 * 就近覆盖的递归合并（仅内部使用）。base 是远层值、override 是近层值：
 * 双方都是普通对象才逐键递归，否则近层整体替换。seen 是祖先链环检测——
 * 宿主数据里的循环引用在合并期就拒绝，不等 normalizeContextValue（两处同码，提前失败省一次深拷贝）。
 */
function mergeValues(base: unknown, override: unknown, seen: Set<object>): unknown {
  if (!isPlainRecord(base) || !isPlainRecord(override)) return override;
  if (seen.has(override)) {
    throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'circular reference in context layer');
  }
  seen.add(override);
  try {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    // 先铺远层键，再用近层键覆盖；两侧都只读自有可枚举键与数据属性描述符。
    for (const src of [base, override]) {
      for (const key of Object.keys(src)) {
        const desc = Object.getOwnPropertyDescriptor(src, key)!;
        if (!('value' in desc)) {
          throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'accessor property in context layer', { details: { key } });
        }
        const prev = key in out ? out[key] : undefined;
        // 远层值在 out 里可能已被规范化前的合并产物占据；递归时 base 取 out 里的现值，
        // 使「global → page → component」三层同键对象能逐层叠加而不是两两合并丢中间层。
        out[key] = key in out && src === override ? mergeValues(prev, desc.value, seen) : desc.value;
      }
    }
    return out;
  } finally {
    seen.delete(override);
  }
}

/** 普通对象判定：非 null、非数组的 object。带自定义原型的宿主对象也判真，交给规范化拒绝。 */
function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 命名空间注册面校验（§5.4 规则 7）：保留清单 11 名由**平台**装配期注册，
 * 租户级/页面级注册请求一律拒绝报 SEM_RESERVED_NAME。
 *
 * 与 createContext 里那条 RESERVED_WORDS 腿的分工：那条拦的是 DSL 保留字（true/await 等，
 * 词法层词表），本条拦的是保留**命名空间**（page/global/…，RESERVED_NAMESPACES）——
 * 两个词表不同源，平台注册 page 合法、租户注册 page 非法。
 *
 * @param name 请求注册的命名空间名
 * @param level 注册请求的来源层级：platform=平台装配（允许保留名）；tenant/page=租户或页面配置（拒绝保留名）
 * @throws ExpressionError SEM_RESERVED_NAME（phase='semantic'，details.name）当非平台层请求保留名
 */
export function assertNamespaceRegistration(name: string, level: 'platform' | 'tenant' | 'page'): void {
  if (typeof name !== 'string' || name.length === 0) {
    throw makeError('SEM_RESERVED_NAME', 'semantic', 'namespace name must be a non-empty string', { details: { name: String(name) } });
  }
  if (level !== 'platform' && RESERVED_NAMESPACES.includes(name)) {
    throw makeError('SEM_RESERVED_NAME', 'semantic', 'reserved namespace may only be registered by the platform', { details: { name } });
  }
}