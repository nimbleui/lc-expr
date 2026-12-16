/**
 * Provider 读取边界（§5.4 规则 2/4/5）：计费、授权、依赖记录三步都在此完成，
 * MemberNode 不得绕过。值校验在 read 返回时对该子树执行一次并 memo（消费侧判定，§9.1 规则 8 ①）。
 * 折叠规则（F-60）：判定单元 = 一次 read 的完整实际路径。
 */
import type { ExpressionValue } from '../types';
import { makeError } from '../errors/diagnostic';
import type { ExecutionContext } from './context';
import type { TraceRecorder } from './trace';
import type { ExpressionNode } from '../ast/nodes';
import type { DependencyTracker } from '../dependency/tracker';
import { isDangerousKey } from '../security/safeKey';
import { canonicalBytes, tagToType, validateValue } from './values';

/**
 * 具体 tracker 以可选第四参承载 dynamic 标记（契约三参签名不变）。
 *
 * 依据 ADR-0002 第 4 条：§8.1 冻结的 DependencyTracker.recordRead 只有 (namespace, path, version?) 三参，
 * 而 DependencyDescriptor.dynamic 需要一个来源，文档又没给第四条通道——于是契约接口原样不动，
 * 由具体实现类 createDependencyTracker 额外接受 dynamic，本类型只做调用面的窄化。
 * 交叉而非改签名的好处是替换 tracker（§5.3 createContext 的 input.tracker）时不需要新接口，
 * 老实现多收一个实参也只是被忽略；代价是本文件的调用点必须转型，类型层已不再保证第四参存在。
 */
type TrackerExt = DependencyTracker & {
  /**
   * 记录一次读取依赖（§5.4 规则 4 的第三步、§8.1 的运行期追踪入口）。
   * 只在真正向 Provider 取值成功或判缺失后调用：denied 与 error 分支都不记（未取到数据就记依赖等于凭空补边）。
   *
   * @param namespace 被读取的命名空间，与 Provider.read 的入参同源
   * @param path 折叠后的完整路径段（§5.4 规则 4 的判定单元，F-60）；实现内部复制一份保存，调用方可复用数组
   * @param version 本次读取时刻 Provider.version() 的读数。默认实现以下划线前缀的形参接收且不落库——
   *                DependencyDescriptor 没有版本字段；留着它是为 §8.2/§8.3 平台侧建图时的版本对账留通道
   *                （依赖图按 ADR-0001 不在第一阶段交付）
   * @param dynamic 该路径是否含计算键段（MemberNode.computed）。缺省按 false；
   *                同一 (namespace, path) 只要出现过一次 true 就永久记为 dynamic（实现侧取或），
   *                漏传的后果是把动态依赖伪装成静态依赖，宿主改写后增量失效会漏报
   */
  recordRead(namespace: string, path: readonly (string | number)[], version?: number, dynamic?: boolean): void;
};

/**
 * 值的出处（§5.4 规则 4 的折叠路径在运行期的载体）：命名空间根加一条完整折叠路径。
 * 字段刻意可变：链上每吃一段键就重建一次路径、折叠单元随之加深，于是计费/授权/依赖记录三者共用同一条
 * 完整路径（§5.4 规则 4，F-60）；解释器据此把后续成员访问继续引回 Provider 读取边界，而不是就地读对象属性。
 * 它是"数据从哪来"的凭据，只在读取边界与解释器之间流转，不是用户可见的绑定串，
 * 也不进 §4.5.2 的编译缓存键与附录 D.6 的 contextFingerprint 输入集合（后者只到命名空间与 Schema 粒度）。
 */
export interface Origin {
  /**
   * 该值所属的命名空间根，取 §3.3 保留名（env、page、global、form、component、props、state、api、
   * event、route、constants）或 §5.4 规则 7 里 Adapter 自注册的名字。写入者有三处：本函数 ok / missing
   * 分支的返回点、evalMember 折叠链的根名种子、lambda 逐元素出处的续接点。消费方有四类：继续下钻时作为
   * read 的第一入参、capability.canReadNamespace 与 canReadProperty 的判定侧（§7.5 字段级授权按此匹配）、
   * recordRead 的依赖键首段（§8.1）。恒为非空字符串：没有"无命名空间"的 Origin 形态，
   * 非 Provider 来源的值在调用侧一律记 null，而不是构造一个空命名空间的出处。
   */
  namespace: string;
  /**
   * 折叠到当前深度的完整路径段序列，即 §5.4 规则 4（F-60）认定的唯一判定单元：计费、字段级授权、
   * 依赖记录三处都以它为准，不得各自另立"访问次数"口径。段类型承载结构语义——数组层为 number、
   * 对象层为 string，故 list[0] 与 list['0'] 是两条不同路径。空数组表示命名空间根本身，
   * 但运行期实际不可达：裸根名出现在值位置会先报 SEM_UNKNOWN_IDENTIFIER（§5.4.1 步骤 3）。
   * 可变数组、由持有者就地追加或以新数组重建（readFolded 拼 `[...curOrigin.path, ...keys]`，
   * lambda 侧拼 `[...collectionOrigin.path, meta.index]`），所以它是快照式增长而非共享尾巴——
   * 两条分支同时下钻不会互相污染。段序列与 §7.2.2 的本地取值路径无交集：origin 为 null 时
   * 成员访问才走 accessorGet，两者由"有没有 origin"这一条判据二分（§5.4 规则 4 的折叠单元即本字段）。
   */
  path: (string | number)[];
}

/**
 * readContext 的返回载体：值加它的出处（§5.4 规则 4 的折叠结果向解释器的传递形态）。
 * 两个字段都不做二次包装、不裹 Result——失败一律以抛出 ExpressionError 表达，由解释器收进 Result
 * （§5.3、§10.2 规则 6），所以这里没有 status 位，成功与"取到缺失值"共用同一形状。
 */
export interface ReadResult {
  /**
   * 读取结果值：Provider 判 ok 时是它的原值（不深拷贝，只读由 §7.2.1 规范化与 §7.2.2 访问器保证），
   * 判 missing 时是 undefined。两者在类型上无法区分——区分依据只有一个来源，即与之配套的 origin 是否存在：
   * 因此调用方不得用 `value === undefined` 反推"路径不存在"，也不得据此省略依赖记录（§5.4 规则 4
   * 的 missing 同样要 recordRead，否则宿主补上该键后增量不会失效）。
   * 该值已过消费侧的 §9.1 规则 8 ① 复校（§5.4 规则 5），越域类型与危险键在边界处就抛错，不会流到这里；
   * 它同时是求值生成器的返回类型（Eval 的 TReturn 位），两个驱动都从这一处取值——同步驱动直接读、
   * 异步驱动 await 后送回的值再包一层，故 ADR-0002 第 11 条的"单一实现双驱动"共用同一份载体。
   */
  value: ExpressionValue;
  /**
   * 出处；非 null 即"这个值来自 Provider，下一次取它的子成员仍须回到读取边界重新计费与授权"，
   * null 表示值不来自读取路径（局部 lambda 绑定、字面量、函数产出），后续成员访问改走
   * §7.2.2 的 SafeObjectAccessor，不产生 contextReads。
   * 写入者是 readContext 的三个 ok / missing 分支，path 按入参复制一份新数组（不与调用方的链共享），
   * 以免一条链被两条分支同时追加；本函数永不返回 null 出处，null 由解释器在绑定侧自行置入。
   */
  origin: Origin | null;
}

/**
 * Provider 读取边界的唯一入口（§5.4 规则 4 的"读取即计费、即授权、即记录"三步 + §5.4 规则 5 的值校验
 * + §13.1 的 read Trace）：解释器 evalMember 折叠静态链后的四个读取点都汇到此处，MemberNode 不得绕过，
 * 否则 §7.4 的 maxContextReads、§7.5 的字段级授权、§8.1 的依赖记录会各立口径（F-60 的折叠单元即本函数的 path）。
 *
 * 判定顺序按 ADR-0002 第 9 条固定，与 §5.4 原文"计费→授权→记录"有一处必要偏离：字节数只有 fetch 后才可知，
 * 故实际顺序是 危险键（§7.2.3，非法路径根本不触 Provider）→ 命名空间与字段级 Capability（fail-closed，
 * 不取未授权数据）→ memo 命中判定 → Provider.read → §9.1 规则 8 ① 的消费侧复校 → consumeRead(bytes)
 * → recordRead → memo.set → Trace。denied / error 分支不调 consumeRead，故不计 contextReads、不记依赖、
 * 不写 Trace，但结果照样 memo（同一次执行内重复索取同一被拒路径不会反复触 Provider）。
 * memo 命中只复核版本不再计费（§5.4 规则 2）；版本漂移抛 CONTEXT_UNSTABLE，且按附录 E 该行省略 span。
 *
 * 明确不做的事：不深拷贝返回的子树（值即 Provider 给的对象，只读由 §7.2.1 规范化与 SafeObjectAccessor 保证）；
 * 不推进 version、不做 invalidate（§8.3 规则 1 的写侧顺序属平台侧依赖图，ADR-0001 已划出第一阶段）；
 * 不捕获异常再包装——所有失败都以 throw ExpressionError 表达，由解释器收进 Result（§5.3、§10.2 规则 6）。
 *
 * @param ctx 引擎工厂产出的执行上下文，本函数用它的 capability（授权）、scope（read 与 version）、
 *            budget（consumeRead）、tracker（recordRead）、memo、limits（值校验的规模上限）；
 *            memo 与 budget 必须属于同一次执行，跨执行复用会把上一轮的读取结果当命中（§9.1 规则 8 末段）
 * @param trace Trace 记录器，成功路径写一条 kind 为 read 的事件；超 maxTraceEvents 时静默截断，不影响读取
 * @param node 触发本次读取的 AST 节点，只取 id（写进 Trace 事件）与 span（挂到抛出的诊断上）；
 *             折叠链上多个成员节点共享同一个 node，且实现一律取该节点的 span——附录 E 对
 *             UNSAFE_PROPERTY / ACCESS_DENIED 期望的归属是 property，两者在此不细分（见交付报告）
 * @param namespace 命名空间名，须已在 Provider 注册；未注册名在解释器层就报 SEM_UNKNOWN_NAMESPACE，
 *                  不会走到本函数（§5.4.1 步骤 4）
 * @param path 折叠后的完整路径段序列，可为空数组（读整个命名空间根）；任何一段是危险键名即抛 UNSAFE_PROPERTY
 * @param dynamic 路径是否含计算键段：静态成员链传 false，`a[b]` 形态传 true，直接进 recordRead 的第四参。
 *                传错的后果是依赖图失效范围错判（漏报即脏值），本函数无法自行校验
 * @returns 成功时的 ReadResult：status 为 ok 给出 Provider 的原值，missing 给出 undefined，两者都带 origin
 *          （路径按传入值复制一份，供下一跳继续折叠）；不返回 Result——失败一律抛出 ExpressionError，
 *          可能产出的码是本函数自身的 UNSAFE_PROPERTY / ACCESS_DENIED / CONTEXT_UNSTABLE /
 *          INVALID_EXPRESSION_VALUE，外加 consumeRead 内部的 EXECUTION_LIMIT（maxContextReads 耗尽）
 *          与 CONTEXT_TOO_LARGE（maxMaterializedBytes 耗尽）
 */
export function readContext(
  ctx: ExecutionContext,
  trace: TraceRecorder,
  node: ExpressionNode,
  namespace: string,
  path: readonly (string | number)[],
  dynamic: boolean,
): ReadResult {
  const pathKey = path.join('.');
  // 危险键名（§7.2.3 唯一判定入口的运行时消费点）：读取路径任何一段都不得是危险键
  for (const seg of path) {
    if (typeof seg === 'string' && isDangerousKey(seg)) {
      throw makeError('UNSAFE_PROPERTY', 'execute', 'dangerous property name in read path', {
        span: node.span, details: { namespace, path: pathKey, rule: 'dangerous-key' },
      });
    }
  }
  // 授权（fail-closed）：命名空间交集 + 字段级 pattern（策略层与授权层都须放行）
  if (!ctx.capability.canReadNamespace(namespace)) {
    throw makeError('ACCESS_DENIED', 'security', 'namespace not granted', {
      span: node.span, details: { namespace, rule: 'namespace' },
    });
  }
  if (!ctx.capability.canReadProperty(namespace, path)) {
    throw makeError('ACCESS_DENIED', 'security', 'property path not granted', {
      span: node.span, details: { namespace, path: pathKey, rule: 'property-path' },
    });
  }

  const memoized = ctx.memo.get(namespace, path);
  if (memoized) {
    // 值只读一次；版本每次访问都复核（§5.4 规则 2）
    const current = ctx.scope.version(namespace, path);
    if (current !== ctx.memo.versionOf(namespace, path)) {
      throw makeError('CONTEXT_UNSTABLE', 'execute', 'context version drifted within one execution', {
        details: { namespace, path: pathKey },
      });
    }
    if (memoized.status === 'ok') return { value: memoized.value, origin: { namespace, path: [...path] } };
    if (memoized.status === 'missing') return { value: undefined, origin: { namespace, path: [...path] } };
    if (memoized.status === 'denied') {
      throw makeError('ACCESS_DENIED', 'security', 'property path not granted', { span: node.span, details: { namespace, path: pathKey, rule: 'property-path' } });
    }
    throw makeError(memoized.code === 'UNSAFE_PROPERTY' ? 'UNSAFE_PROPERTY' : 'RUNTIME_ERROR', 'execute', 'provider read failed', { span: node.span });
  }

  const read = ctx.scope.read(namespace, path);
  const version = ctx.scope.version(namespace, path);
  switch (read.status) {
    case 'ok': {
      // 消费侧复校（Provider 自称「已校验」不作为豁免）
      const violation = validateValue(read.value, ctx.limits);
      if (violation) {
        throw makeError('INVALID_EXPRESSION_VALUE', 'execute', 'provider value violates the value model', {
          span: node.span, details: { reason: violation.reason, namespace },
        });
      }
      ctx.budget.consumeRead(canonicalBytes(read.value));
      (ctx.tracker as TrackerExt).recordRead(namespace, path, version, dynamic);
      ctx.memo.set(namespace, path, read, version);
      // 类型摘要取**实际读回的值**（§13.1「可记录节点类型」）：此前恒写 unknown，
      // 于是 read 臂的类型字段不携带任何信息，宿主无法据它区分"读到数字"与"读到对象"。
      // 与 eval/call 臂共用 tagToType，口径一致且同样只到容器这一层、不展开内部（默认脱敏）。
      trace.push({ kind: 'read', nodeId: node.id, namespace, path, dynamic, type: tagToType(read.value) });
      return { value: read.value, origin: { namespace, path: [...path] } };
    }
    case 'missing': {
      ctx.budget.consumeRead(0);
      (ctx.tracker as TrackerExt).recordRead(namespace, path, version, dynamic);
      ctx.memo.set(namespace, path, read, version);
      trace.push({ kind: 'read', nodeId: node.id, namespace, path, dynamic, type: { kind: 'primitive', name: 'undefined' } });
      return { value: undefined, origin: { namespace, path: [...path] } };
    }
    case 'denied': {
      ctx.memo.set(namespace, path, read, version);
      throw makeError('ACCESS_DENIED', 'security', 'property path not granted', {
        span: node.span, details: { namespace, path: pathKey, rule: 'property-path' },
      });
    }
    case 'error': {
      ctx.memo.set(namespace, path, read, version);
      if (read.code === 'UNSAFE_PROPERTY') {
        throw makeError('UNSAFE_PROPERTY', 'execute', 'provider rejected a dangerous key', { span: node.span, details: { namespace, path: pathKey, rule: 'dangerous-key' } });
      }
      throw makeError('RUNTIME_ERROR', 'execute', 'provider data source failed', { span: node.span, details: { namespace } });
    }
  }
}