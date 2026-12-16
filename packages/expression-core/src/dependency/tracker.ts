/**
 * 依赖记录（§8.1，P0 必经控制点——§5.4 规则 4 的 recordRead）。
 * Core 只交付 DependencyDescriptor 与 DependencyTracker；依赖图由平台实现（§8.3，F-52）。
 * 依赖追踪只记录读取；无法精确表达的依赖扩大失效范围，不能漏报。
 */

export interface DependencyDescriptor {
  /**
   * 被读取的数据命名空间（§3.3 的保留名之一或 Adapter 的注册名），与 `Provider.read` 的入参同源，
   * 由 `recordRead` 在读取边界的 ok / missing 分支写入。写入方是解释器，不是宿主。
   * 消费点在**平台侧**：§8.2 反向索引与 §8.3 失效联动按它分片；Core 内它只是去重键的前半
   * （`JSON.stringify([namespace, path])`）。Core 不复检它是否为合法命名空间——能进依赖集就说明
   * 已通过 §5.4 规则 7 与 §7.5 的命名空间判定，非法名在读取前就报 `SEM_UNKNOWN_NAMESPACE`。
   * 空串没有"整命名空间通配"的含义，只可能是宿主绕过判定直接调 tracker 的违约结果。
   */
  namespace: string;
  /**
   * §5.4 规则 4（F-60）折叠后的完整路径段序列，按源码序排列：对象键是 string、数组索引是 number。
   * **两者不可归一**——`page.rows[0]` 与 `page.rows['0']` 在 §7.2.2 访问器里行为不同，
   * 去重键由 JSON 序列化区分，于是记成两条依赖：合并会漏报、拆开至多虚报（§8.1 第三条）。
   * 空数组合法，含义是整命名空间级依赖（版本只到命名空间级时的退化形，§5.4 规则 6）。
   * 实现保存的是 `[...path]` 副本，调用方可复用传入的数组；descriptor 自身未冻结，
   * 但成员都声明为 readonly 且 `getDependencies` 返回的是内部实例，改写会污染后续快照，属调用方违约。
   */
  path: readonly (string | number)[];
  /**
   * 该路径是否含计算键段（`MemberNode.computed`，如 `page.user[form.field]`），§8.1 第二条。
   * 唯一来源是解释器经 `createDependencyTracker` 的可选第四参传入（ADR-0002 第 4 条：
   * 契约接口的三参签名不动），缺省按 false——方向是**放宽失效范围前先如实标注**：
   * 漏传会把动态依赖伪装成静态依赖，宿主改写计算键指向的字段时增量失效漏报（静默错值）。
   * 合并规则是取或且永久保持：同一 (namespace, path) 上一旦为 true，后续静态读取不会覆盖回 false。
   * 消费方是平台失效引擎——true 表示"这条记录还代表未列出的兄弟段"，须按前缀扩大失效；
   * Core 第一阶段不建图、不消费它（ADR-0001 §3）。
   */
  dynamic: boolean;
  /**
   * 依赖的动作类型，取值域被 §8.1 冻结成单值 `'read'`：原设计的 `'write'` 已废除，
   * 表达式没有写入语义（附录 A 全程无副作用）。写成字面量类型而非 `string`，是为了让
   * "出现第二种取值"在类型层就不可编译，而不是留一个没人读的运行期枚举位。
   * 实现里每次写入都硬编码 `'read'`，消费方因此可以无条件信任、无须分支。
   * 隐含的口径是：本集合里不会出现"尝试过但被拒"的读取——denied / error 分支不记依赖
   * （未授权的读取不该进依赖集），只有真正向数据源取过值的才落库。
   */
  access: 'read';
}

/**
 * 运行期依赖追踪契约（§8.1）：Core 在这一层只交付"本轮读过哪些路径"，不交付依赖图。
 * 实例按「一次执行一个」新建（宿主注入除外，§5.3），因此集合天然按执行隔离、不跨租户累积。
 * §8.2 的反向索引与 §8.3 的失效联动属平台侧、不在第一阶段（ADR-0001 §3），所以本接口没有
 * 判环、双向前缀匹配、版本对账或 dispose 的槽位，`DEPENDENCY_CYCLE` 也永不由 Core 产出。
 */
export interface DependencyTracker {
  /**
   * 记录一次「确实向数据源取过值」的读取（§8.1 的运行期追踪腿，§5.4 规则 4 三步中的第三步）。
   * 唯一调用点是 runtime/readPath.ts 的 `ok` 与 `missing` 两分支：`missing` 也要记，
   * 否则宿主后来补上该键时不会失效（漏报比虚报更贵，§8.1 第三条）。
   * `denied` / `error` 分支不记——未授权的读取不该进依赖集。
   * 键的粒度是 §5.4 规则 4（F-60）折叠后的完整路径，计费/授权/依赖三处共用同一序列，
   * 不得各自另立「访问次数」口径。
   * 契约刻意只有三参、没有 dynamic 输入，而 `DependencyDescriptor.dynamic` 需要来源（ADR-0002 第 4 条）：
   * 本签名原样不动，由 createDependencyTracker 的实现额外接受可选第四参，按接口调用时行为一致。
   *
   * @param namespace 被读取的数据命名空间（§5.4 规则 7 的保留名或 Adapter 注册名），与 Provider.read
   *                  的入参同源；空串或非法名应在读取边界前就报 SEM_UNKNOWN_NAMESPACE，走不到这里
   * @param path 折叠后的完整路径段序列，按源码序（对象键为 string、数组索引为 number）；
   *             实现内部复制一份保存，调用方可复用同一数组。含计算键时该路径按实际落到的段记录，
   *             并靠 dynamic 标记扩大失效范围
   * @param version 本次读取时刻 `Provider.version(namespace, path)` 的读数（§5.4 规则 2 的复核值）。
   *                本契约不持久化它——DependencyDescriptor 无版本字段；保留形参是为 §8.2 平台侧按版本建图
   *                留通道（依赖图不在第一阶段，ADR-0001 §3）
   */
  recordRead(namespace: string, path: readonly (string | number)[], version?: number): void;
  /**
   * 读出本次执行累计的依赖集合（§8.1 交付物的唯一读出通道，§8.3 由平台据此建图与失效）。
   * 顺序是**首次记录序**（Map 的迭代序），不是源码序：descriptor 里没有位置信息，
   * 文档也未冻结输出顺序，需要源码序的消费方自行按调用点排序。
   * 不做的事：不判环、不做双向前缀匹配失效（§8.3 规则 4 与 T2-DEP-05 属平台侧依赖图）。
   *
   * @returns 只读数组快照——每次调用新建外层数组（元素对象仍是内部实例），调用之后新增的读取
   *          不会反映在同一份返回值里；空数组表示本轮没有触达 Provider（如整段是纯字面量运算）
   */
  getDependencies(): readonly DependencyDescriptor[];
}

/**
 * DependencyTracker 的默认实现工厂（§8.1，P0 必经控制点的落地形态）。
 * 产出方是引擎：createContext 在宿主未注入 `input.tracker` 时按「一次执行一个实例」新建（§5.3），
 * 因此依赖集天然按执行隔离、不跨租户/跨执行累积；宿主注入自己的实现即可复用同一记录点。
 * dynamic 标记由解释器按「路径是否含计算键段」传入：
 * 契约接口 recordRead 的三参签名不变，具体类以可选第四参承载（按接口调用时行为一致，ADR-0002 第 4 条）。
 * 同一 (namespace, path) 去重；任一次动态读取使该路径记为 dynamic。
 * 返回类型用交叉而非直接改接口：替换 tracker 时不需要新接口，老实现多收一个实参也只是被忽略，
 * 代价是调用方（readPath.ts）必须转型，类型层不再保证第四参存在——该窄化在 readPath 的 TrackerExt 处登记。
 * 不做的事：不记写入（表达式无写入语义，access 恒 'read'）、不做 §8.2 反向索引与 §8.3 失效联动、
 * 不做规模上限（依赖条数不受附录 D 约束，文档未冻结该项，Phase 1 决定不设限）。
 *
 * @returns 单次执行专用的 tracker：recordRead 幂等合并、getDependencies 给快照；无 dispose 需求，
 *          实例随执行结束由 GC 回收（引擎不持有跨执行的引用，避免 §13.4 的快照堆积）
 */
export function createDependencyTracker(): DependencyTracker & {
  /**
   * 三参契约的窄化扩展：多出的 dynamic 是 §8.1 第二条「动态属性访问记 dynamic: true」的唯一来源。
   * 缺省按 false；漏传的后果是把动态依赖伪装成静态依赖，宿主改写后增量失效漏报。
   *
   * @param namespace 被读取的命名空间，含义同契约接口同名形参
   * @param path 折叠后的完整路径段，含义同契约接口同名形参；实现内复制后保存
   * @param version 读取时刻的版本读数，本实现按未命名参数接收且不落库（descriptor 无版本字段）
   * @param dynamic 该路径是否含计算键段（MemberNode.computed）；同一 (namespace, path) 上取或，
   *                一旦为 true 便永久保持，不会被后续静态读取覆盖回 false
   */
  recordRead(namespace: string, path: readonly (string | number)[], version?: number, dynamic?: boolean): void;
} {
  const map = new Map<string, DependencyDescriptor>();
  return {
    /**
     * 写入/合并一条读取依赖（§5.4 规则 4 的第三步在 Core 内的落点）。
     * 去重键用 JSON.stringify([namespace, path])：这保证 `page.rows[0]`（number 段）与
     * `page.rows['0']`（string 段）记成**两条**依赖——两者在 §7.2.2 的访问器里行为不同，
     * 合并会漏报，拆开至多虚报，符合 §8.1「宁可扩大不能漏报」。
     * 键名里的引号与转义由 JSON 负责，路径段含特殊字符（如带引号的宿主键）也不会串键。
     * 每次写入都新建 descriptor 并复制 path（`[...path]`）：调用方传入的是可变的解释器内部数组，
     * 不复制会让后续复用悄悄改写已记录的依赖。
     *
     * @param namespace 命名空间名，与 Provider.read 入参同源
     * @param path 折叠后的完整路径段序列；空数组表示整命名空间级依赖（版本只到命名空间级时的退化形，
     *             §5.4 规则 6）
     * @param _version 版本读数，刻意不用（下划线前缀 = 有意的未使用）：DependencyDescriptor 由 §8.1 冻结为
     *                 四字段、无版本项，平台侧要版本对账得自行调 Provider.version()
     * @param dynamic 是否含计算键段，缺省 false；与既有记录取或后写回，实现「一次动态即永久动态」
     */
    recordRead(namespace: string, path: readonly (string | number)[], _version?: number, dynamic: boolean = false) {
      const k = JSON.stringify([namespace, path]);
      const prev = map.get(k);
      map.set(k, {
        namespace,
        path: [...path],
        dynamic: dynamic || prev?.dynamic === true,
        access: 'read',
      });
    },
    /**
     * 导出依赖快照。消费方是**平台侧**：evaluate 返回后取它去 §8.2 建反向索引、§8.3 做失效联动
     * （Core 内部不消费，本仓库只有 contract/semantic 用例断言其内容）；
     * §4.5.3 的纯度与 §5.3 analyze 的 dependencies 走编译期静态提取，不读这份运行期快照——
     * 两者口径不同源，合并会把「未走到的分支」当成依赖。
     * 外层 `[...map.values()]` 每次新建，元素对象未复制：descriptor 字段全为 readonly，
     * 消费方拿不到写入口，因此不额外深拷贝（大依赖集下这是有意的成本取舍）。
     *
     * @returns 首次记录序的只读数组；无读取时为空数组而非 undefined，调用方可直接判 length
     */
    getDependencies() {
      return [...map.values()];
    },
  };
}