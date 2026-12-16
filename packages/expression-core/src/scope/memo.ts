/**
 * ReadMemo（§5.2 / §5.4 规则 2）：单执行读取一致性。
 * 值只读一次 memo 到执行结束；版本每次访问都复核（漂移 → CONTEXT_UNSTABLE）。
 * 只 memo 值不复核版本会让该错误码永远不可达；只复核不 memo 又退化为逐次深读。
 */
import type { ProviderRead } from './provider';
import { canonicalBytes } from '../runtime/values';

/**
 * 单次执行专属的读取记忆容器（§5.2 的 ExecutionContext.memo 槽位，类型名与语义由 §5.4 规则 2 冻结）：
 * 一张 (namespace, path) → ProviderRead 的表加一张版本表，生命周期恰等于 executionId，由 §5.3 createContext
 * 新建、随上下文一起回收（不池化，故无需 dispose；§9.1 规则 8 的"memo 不跨边界共享"在 Worker 侧同样各持一份）。
 * 它同时兑现两件事：值只读一次（命中即不再进 Provider、不再计费，ADR-0002 第 9 条）与版本每次访问都复核
 * （漂移 → CONTEXT_UNSTABLE）——只做前者该错误码永不可达，只做后者则退化为逐次深读。
 */
export interface ReadMemo {
  /**
   * 取本次执行内该路径的既有读取结果——§5.4 规则 2 的单执行一致性由它落地，
   * ADR-0002 第 9 条「memo 命中不重复计费」也以它为前提：命中即不再进 Provider、不再 consumeRead。
   * 键按折叠后的完整路径计算（§5.4 规则 4，F-60），所以浅路径的记录不会顶替深路径的请求，反之亦然。
   * 命中不等于可以把值直接交出去：调用方仍须用 versionOf() 与当前 Provider.version() 复核一次。
   *
   * @param namespace 读取所属命名空间（§5.4 规则 7 的保留名或 Adapter 注册名），须与写入时同源，否则永不命中
   * @param path 折叠后的完整路径段序列；空数组表示命名空间根，段类型参与键编码，
   *             故数组下标 0 与对象键 '0' 是两条互不相干的记录，不会互相命中
   * @returns 命中时返回当初原样存入的 ProviderRead——missing / denied / error 三种负结果同样被 memo，
   *          调用方需按 status 分派（负状态在读取边界里仍会抛出对应错误码）；该键从未读取时返回 undefined
   */
  get(namespace: string, path: readonly (string | number)[]): ProviderRead | undefined;
  /**
   * 把一次读取连同其版本读数写进 memo。四种 ProviderRead 状态都要写（含 denied / error）：
   * 只 memo 成功读取会让被拒路径在同一次执行内被反复深读、反复拒绝，也破坏 §5.4 规则 5
   * 「校验失败的子树整体拒绝」只需判一次的前提。
   * 计量口径：仅当该键首次出现且 status 为 ok 时，把 canonicalBytes(read.value) 计入 materializedBytes，
   * 重复 set 不重复计量。
   *
   * @param namespace 与 get 同一含义；键由 namespace 与 path 联合编码（见 keyOf）
   * @param path 折叠后的完整路径段序列；本容器只取其编码结果，不持有也不改写调用方的数组引用
   * @param read Provider 原样返回的读取联合值。ok 分支应由调用方先过 §9.1 validateValue 再写入——
   *             此处刻意不复校，否则 §9.1 校验会绕开读取边界自己的判定位置，ADR-0002 第 9 条的
   *             「fetch + 校验后才 consumeRead」时序就失去落点
   * @param version 写入时刻 Provider.version() 的读数。Provider 无版本概念时传 undefined，
   *                后果是该键的漂移复核恒通过，CONTEXT_UNSTABLE 不可能再由它触发
   */
  set(namespace: string, path: readonly (string | number)[], read: ProviderRead, version: number | undefined): void;
  /**
   * 取该键首次 set 时记录的版本读数，供读取边界与当前 Provider.version() 比对（§5.4 规则 2）——
   * 这是 CONTEXT_UNSTABLE（附录 E：phase 为 execute、retryable 为 true）在实现里唯一的可达来源；
   * 删掉本方法该码即永不可达，只 memo 值不复核版本正是文件顶部登记的反例。
   *
   * @param namespace 与 set 同源的命名空间
   * @param path 与 set 同源的路径段序列（键编码规则同 get）
   * @returns 记录过的版本读数；键从未写入过、或写入时 Provider 就没有版本概念时为 undefined
   */
  versionOf(namespace: string, path: readonly (string | number)[]): number | undefined;
  /**
   * 本执行经 memo 累计的物化字节数（规范化序列化的 UTF-8 字节，口径见附录 D.5，不是 UTF-16 长度）。
   * §5.2 的槽位注释把本量写成 maxMaterializedBytes 的判定源，实际实现里判定与 CONTEXT_TOO_LARGE 的
   * 产出都在 BudgetConsumer.consumeRead（§5.1 控制点，读数进 §13.3 的 ExecutionStats）——
   * 本方法当前没有任何 Core 内消费点，属观测值：ok 路径上与账本计数等值，
   * denied / error / memo 命中路径上不等值（那三类都不调 consumeRead，见 ADR-0002 第 9 条）。
   *
   * @returns 已 memo 的 ok 读取子树字节数之和；没有任何 ok 读取时为 0
   */
  materializedBytes(): number;
}

/**
 * 把 (namespace, path) 编成本容器唯一的 Map 键。用 JSON 编码而非点号拼接是刻意的：段类型必须可区分——
 * 数组下标 0 与对象键 '0' 在同一条成员链上指向不同位置（§5.4 规则 4 的折叠路径按实际段类型记录），
 * 拼成 a.b.0 这类文本会把两者折叠成同一条 memo 记录，让一个路径的值冒充另一个。
 * 编码形状与 DependencyTracker 的键构造同形，保证一次执行内 memo 记录与依赖记录一一对应。
 *
 * @param namespace 命名空间名；空串也作为一个合法段参与编码，不与任何前缀混淆（外层是数组首元素）
 * @param path 路径段序列，可为空数组（命名空间根）；段值只可能是 string 或 number 两种类型
 * @returns 形如 ["ns",["user",0]] 的 JSON 文本；仅在本模块内部当键用，
 *          不进 §4.5.2 的编译缓存键、也不跨 §7.6.1 的边界传输
 */
function keyOf(namespace: string, path: readonly (string | number)[]): string {
  return JSON.stringify([namespace, path]);
}

/**
 * 构造一次执行专属的 ReadMemo（§5.2 槽位 memo，语义见 §5.4 规则 2）：由 §5.3 createContext
 * 在装配 ctx 时新建并挂到 ctx.memo，生命周期 = executionId。引擎不复用、不池化，因此无需 dispose，
 * 也不会随执行数累积（每次执行各持一份，执行结束随 ctx 一起丢弃）。
 * 为什么必须是容器而不是「每次直接问 Provider」：值只读一次是 Provider 侧的语义承诺
 * （§7.6.1 边界表里 RemoteScopeProvider 也靠同一条承诺满足单执行一致性），
 * 而版本每次复核——两者缺一，§5.4 规则 2 的 CONTEXT_UNSTABLE 就不可达或退化为逐次深读。
 * 无容量上限、无 LRU：条数由 §5.4 规则 4 的 maxContextReads、字节由 §5.4 规则 3 的 maxMaterializedBytes
 * 在读取边界那侧间接封住（基线见附录 D.1）；整体物化协议 PagedArray 不在 V1.0（附录 C 的 AC-08，ADR-0001）。
 *
 * @returns 一个 ReadMemo 实例：两张 Map（读取结果、版本读数）加一个字节计数器，无定时器、无外部依赖；
 *          四个方法都同步、都不抛错，越界判定全部在调用方
 */
export function createReadMemo(): ReadMemo {
  const reads = new Map<string, ProviderRead>();
  const versions = new Map<string, number | undefined>();
  let bytes = 0;
  return {
    /**
     * 按 keyOf 计算的键查一次读取结果，纯查找、零副作用（契约见 ReadMemo.get）。
     *
     * @param namespace 命名空间名，参与键编码的首段
     * @param path 折叠后的完整路径段序列，空数组表示命名空间根
     * @returns 命中时返回当初存入的 ProviderRead 对象本身（不复制，调用方按只读处理）；未命中 undefined
     */
    get(namespace, path) {
      return reads.get(keyOf(namespace, path));
    },
    /**
     * 写入一条读取记录（契约见 ReadMemo.set）：结果表与版本表用同一个键各自 set，
     * 因此即便 read 是 denied / error，版本读数也一并留下——后续访问复核到的仍是首见的读数。
     * 字节只在键首次出现且 status 为 ok 时累加，同键二次覆盖不会双计。
     *
     * @param namespace 命名空间名
     * @param path 折叠后的完整路径段序列
     * @param read Provider 返回的四态联合值；本方法不判读它的合法性，校验责任在读取边界（§9.1 规则 8 ①）
     * @param version 与本次 read 同一时刻取到的版本读数，undefined 表示 Provider 无版本概念
     */
    set(namespace, path, read, version) {
      const k = keyOf(namespace, path);
      if (!reads.has(k) && read.status === 'ok') {
        bytes += canonicalBytes(read.value);
      }
      reads.set(k, read);
      versions.set(k, version);
    },
    /**
     * 回读该键写入时留下的版本读数（契约见 ReadMemo.versionOf），比对逻辑在读取边界，本方法只取值。
     *
     * @param namespace 命名空间名
     * @param path 折叠后的完整路径段序列
     * @returns 首次 set 记录的版本；键不存在，或存在但写入时版本读数就是 undefined，都返回 undefined
     *          （Map 里显式存了 undefined，故无法区分这两种情形——调用方两侧同取 undefined 即判不漂移）
     */
    versionOf(namespace, path) {
      return versions.get(keyOf(namespace, path));
    },
    /**
     * 返回本容器累计的物化字节数（契约见 ReadMemo.materializedBytes），只有一个累加器，不做窗口统计。
     * 口径提醒：本值不是 §5.4 规则 3 的拒绝依据——超限判定走 ctx.budget.consumeRead（ADR-0002 第 9 条）。
     *
     * @returns 各次首见 ok 读取的 canonicalBytes 之和，初始为 0；单调不减，无重置入口
     */
    materializedBytes() {
      return bytes;
    },
  };
}