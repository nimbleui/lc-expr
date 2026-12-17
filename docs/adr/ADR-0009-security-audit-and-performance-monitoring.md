# ADR-0009：第四阶段批 4（安全审计与性能监控）交付范围与契约衔接决策

日期：2026-12-16
状态：已实施（待用户审）
依据：实施契约 F-80 版 §13.3 可观测字段映射表、§18.4 性能指标、§14.1 `expression_execution_audit` 写入契约、附录 D.5 审计采样与保留期、§13.4 保留期与清理策略、§7.7 多租户隔离、§19 第四阶段清单「安全审计和性能监控」。
承接：ADR-0006（服务端运行时）、ADR-0007（历史版本与函数版本治理）、ADR-0008（四端一致性差分矩阵）。

## 1. 交付范围

本批不改求值语义、不新增错误码、不触碰冻结信封，全部落在服务端可观测面与审计落盘治理：

| 能力 | 落点 | 测试（10 用例） |
|---|---|---|
| 运行时指标聚合器（按租户分桶 / 每租户有界环形窗口 / 最近秩分位 / 错误率 / byCode / 缓存命中率 / 预算消耗汇总） | `packages/expression-server/src/metrics.ts` `createRuntimeMetrics` | `packages/expression-server/test/metrics.test.ts`（5） |
| 运行时执行观测（五态全量记录、观测时刻来源 `clock`、监控故障隔离、装配 fail-closed） | `packages/expression-server/src/types.ts`、`src/runtime.ts`、`src/index.ts` | 同上 |
| 审计落盘桥接（运行时条目 → `expression_execution_audit` 脱敏行 → `store.recordAudit`） | `packages/expression-adapter/src/audit/executionAudit.ts` `toExecutionAuditRow` / `createExecutionAuditSink` | `packages/expression-adapter/test/audit.test.ts`（5） |
| 审计保留期治理（截断时刻 `clock() - retentionMs`、按租户清理、批量去重） | `src/audit/executionAudit.ts` `createAuditRetention` | 同上 |
| 存储面审计清理 `purgeAudit(tenantId, before)`（租户隔离 / 严格小于 / 非法参数 fail-safe） | `packages/expression-adapter/src/config/store.ts` | 同上 |
| adapter × server 端到端接线（`audit.sink = createExecutionAuditSink(store)`，失败/拒绝 100% 落行、成功按 traceId 采样、保留期清理） | `test/audit.test.ts` 端到端用例 | 1（含在 5 内） |

装配与工程面改动：`packages/expression-adapter/package.json` devDependencies 增 `@lowcode-expr/server`（仅测试期端到端接线用，不进运行时依赖）；`packages/expression-adapter/tsconfig.test.json` 增 `../expression-server` 引用；`package-lock.json` 同步登记。

## 2. 契约衔接决策

**C1 监控与审计分离（两种口径、两条通道）**：
- **审计**按 D.5：失败 / 拒绝 / 超预算 100% 记录，成功按 `traceId` 的 SHA-256 前 8 位确定性分桶采样（缺省采样率 0）；落盘行是"事后追责证据"，只存必要列 + 脱敏布尔标量。
- **监控**记录**全部**执行（含成功），不受采样率影响——错误率、延迟分位、缓存命中率若按采样口径统计会失真。两者由 `ServerRuntimeOptions.audit` 与 `ServerRuntimeOptions.metrics` 各自独立装配，可同时启用、互不依赖；测试用「`successSampleRate: 0` 时成功 0 条审计、但监控 `ok` 计数完整」正对照锁定分离口径。

**C2 观测记录字段口径（`ExecutionObservation`，对齐 §13.3 字段映射表）**：
- 单次响应产出一条观测：`tenantId / status / code / ok / cacheHit / elapsedMs / steps / functionCalls / functionCost / at`；
- `status` 为运行时五态 `ok / compile-error / context-error / runtime-error / rejected`；`code` 成功为 `'OK'`，失败为错误码或首条 error 诊断码；
- `elapsedMs / steps / functionCalls / functionCost` 取自响应 `stats`（`ExecutionStats` 子集）；**未进入执行**的响应（rejected / compile-error / context-error）这四项统一记 0，不伪造预算消耗；
- `at` 取 `ServerRuntimeOptions.clock()`（缺省 `Date.now`），与租户引擎内部 `clock`、审计 `audit.clock` 三者独立——测试注入假时钟分别驱动观测与审计时刻，避免引擎内部计时耦合；
- 未观测到 `stats` 时的零值语义与 `ExecutionStats` 九项在 §13.3「预算消耗」行的映射不冲突（§13.3 其余字段仍由 `statsOf()` / `ExecutionStats` 提供）。

**C3 缓存命中面优先级（两枚枚举不混用）**：`ExecutionStats.cacheHit` 为 `'none' | 'compile' | 'result'`，`CompileResult.cacheHit` 为 `'none' | 'parse' | 'compile'`。观测记录统一投影为四值 `'none' | 'parse' | 'compile' | 'result'`：执行路径 `stats.cacheHit !== 'none'` 时以执行侧为准（`'result'` 优先），否则回落到编译侧 `compiled.cacheHit`（`'parse'` / `'compile'` / `'none'`）；`rejected` 与 `internalError` 恒 `'none'`。测试用自定义聚合器抓取每条记录，逐条断言与响应口径一致。

**C4 指标聚合器设计（有界内存 + 按租户隔离 + 最近秩分位）**：
- **按租户分桶**：`Map<tenantId, ExecutionObservation[]>`，`snapshot(tenantId)` 只读本租户窗口，未知租户返回全零汇总；`snapshotAll()` 按 tenantId 字典序分键，**不产出跨租户混合数字**（§7.7 隔离面）。未知租户的 rejected 观测归入该请求 `tenantId` 自己的桶（`tx`），不污染已注册租户；
- **有界窗口**：每租户只保留最近 `maxSamplesPerTenant` 条（缺省 1000，须正整数，否则 `RangeError`），超出 `splice` 淘汰最旧；`record` 逐字段校验（tenantId 非空串、四个数值字段有限非负），非法观测抛错由运行时捕获忽略；
- **分位数最近秩法（nearest-rank）**：升序排序后取下标 `min(n−1, max(0, ceil(p·n)−1))`，空样本返回 0；汇总含 `latency{p50,p95,max,avg}`、`steps{total,avg}`、`functions{calls,cost}`、`byCode`（含 `'OK'`，键字典序）、`cacheHits{none,parse,compile,result}`、`errorRate=(n−ok)/n`、`cacheHitRate=(parse+compile+result)/n`；
- `reset(tenantId?)` 清指定租户或全部；汇总对象全部 `Object.freeze`。

**C5 监控面故障隔离**：运行时 `recordObservation` 捕获 `metrics.record` 抛出的任何异常并忽略，与审计 sink 同口径（ADR-0006 D4）——监控面不可用不得把一次求值变成异常。装配期仍 fail-closed：`metrics` 非对象或缺少 `record/snapshot/snapshotAll/reset` 任一方法 → `TypeError`；`clock` 非函数 → `TypeError`。

**C6 审计落盘桥接用结构兼容，不引入运行时依赖**：`ExecutionAuditEntryLike` 与 `ServerAuditEntry` 结构同形，`createExecutionAuditSink(store)` 返回 `(entry) => store.recordAudit(toExecutionAuditRow(entry))`，可直接作为 `createServerRuntime({ audit: { sink: createExecutionAuditSink(store) } })` 的 sink。adapter 对 server 的依赖仅存在于 devDependencies（测试期端到端接线），运行时依赖树保持 adapter → core 单向。

**C7 审计行脱敏与必备列口径**：
- 落盘行 `{ tenantId, executionId, expressionId, traceId, code, details:{ ok, sampled }, createdAt: at }`，行与 `details` 均冻结；载荷只含 `ok / sampled` 两个布尔标量，不含数据值原文、消息正文、用户标识（测试用夹带 `value/message/userId` 的条目证明不泄漏）；
- 必备列：`tenantId` / `code` 必须非空串；`executionId` 列必须存在且为字符串，但**允许空串**——请求在进入执行前失败（rejected / compile-error / context-error）时运行时没有 executionId，这类 100% 必记的失败审计若强制非空会被 sink 静默丢弃（运行时吞掉 sink 异常），故以 `traceId` 关联并保留空 `executionId`；`at` 非有限数或为负 → `RangeError`；其余字段类型不符 → `TypeError`（结构非法不得静默落坏行）。

**C8 保留期治理与 `purgeAudit` 语义**：
- `ExpressionStore.purgeAudit(tenantId, before)`：删除该租户 `createdAt < before`（**严格小于**）的审计行，返回删除条数；租户隔离只动该 `tenantId` 名下；`tenantId` 为空串或 `before` 非有限数时返回 0（fail-safe 不删）；
- `createAuditRetention(store, { retentionMs, clock? })`：`retentionMs` 有限非负（0 表示只保留当前时刻及之后的行，等于截断时刻的行保留）；`cutoff() = clock() − retentionMs`；`sweep(tenantId)` 清理单租户并返回条数；`sweepAll(tenantIds)` 校验数组、`new Set` 去重、所有租户共用**同一截断时刻**（一次 `cutoff()` 计算）、返回删除总数；
- 与 §13.4 / D.5 保留期口径一致：保留期由宿主按租户配置，本模块不自行调度定时任务（调度属宿主运维面）。

**C9 验证结构（正负对照）**：
- 聚合器：装配校验（非对象 / 非正整数 / NaN / Infinity）、记录校验逐字段、未知租户全零汇总、8 条记录进 5 条窗口后的状态计数 / errorRate / byCode 字典序 / 最近秩 p50=60 p95=80 / steps 与 functions 汇总 / cacheHits 与 cacheHitRate、snapshotAll 键序与冻结、reset 单租户与全量；
- 运行时观测：五态全量记录（同步 ok ×2、compile-error、context-error、runtime-error、未知租户 rejected、坏请求 rejected、第二租户 ok、异步 evaluateAsync）与各租户桶计数、监控与审计分离（采样率 0 下成功 0 审计、监控全量）、自定义聚合器抓取每条记录逐字段对照响应（含 cacheHit 优先级、未执行响应零 stats）、`metrics.record` 抛错不影响求值、装配校验、缺省 `clock` 为 `Date.now`；
- 审计：`toExecutionAuditRow` 映射/冻结/脱敏/空 executionId/逐字段非法、`createExecutionAuditSink` 写入与装配校验、`purgeAudit` 租户隔离/严格小于/非法参数 fail-safe、`createAuditRetention` cutoff/sweep/sweepAll 去重与单截断时刻（spy 记录调用）/retentionMs=0/装配校验；
- 端到端：server runtime 的 `audit.sink` 直接接 `createExecutionAuditSink(store)`——默认采样率 0 成功 0 行、compile/context/runtime/未知租户拒绝各 1 行且 `details={ok:false,sampled:true}`、未知租户行归 `tx`、采样率 1 成功落 `OK` 行、推进时钟后 `createAuditRetention(...).sweep` 只清过期行。

## 3. 携带的已知缺口（登记待排）

1. **无异步批量落盘 / 真实数据库存储**：`ExpressionStore` 为内存实现，审计行同步写入；真实数据库（批量写、索引、分区、异步队列）与跨进程指标汇聚（Prometheus/OpenTelemetry 导出）由宿主实现，本批只交付存储契约与内存参考实现。
2. **指标窗口为进程内、无持久化**：`createRuntimeMetrics` 是单实例内存窗口，不跨实例聚合、不落盘、无滑动时间窗（只按样本条数限界）；服务端多副本部署需宿主接入外部指标系统。
3. **无定时清理调度**：`createAuditRetention` 只提供 `sweep` / `sweepAll` 能力，何时触发由宿主调度器决定；未内置按保留期自动周期清理。
4. **§13.3 其余可观测字段**：本批观测记录覆盖状态 / 错误码 / 预算消耗四项 / 延迟 / 缓存命中；`ExecutionTrace` 事件级观测、函数级耗时拆分、上下文读取字节数等仍由 Core 的 `ExecutionStats` / `ExecutionTrace` 提供，未进指标聚合器汇总。
5. **既有携带缺口原样保留**：AC-06 延期、编辑器模板槽与异步预览、服务端无 HTTP/鉴权传输层、每租户固定 ScopeProvider、浏览器腿非真实浏览器、Worker v1 错误回包无 stats 槽位、异步/传输/多租户差分矩阵未覆盖、F-82 三口径。
6. **第四阶段未开始项**：DSL 版本迁移（§14.1 升级前兼容性检测 / 表达式重编译 / 静态诊断 / 回归测试、只读迁移报告、`languageVersion` 版本升级规划）、多租户五面隔离专项审计。

## 4. 实测数字

- `npm run build`：零错误。
- 新增测试：`packages/expression-server/test/metrics.test.ts` 5 用例、`packages/expression-adapter/test/audit.test.ts` 5 用例，全部通过。
- 全仓 `npm test`：**569 / 569 通过**（批 3 基线 559 + 本批 10），0 失败、0 跳过。
