# ADR-0004：第三阶段（高级能力）批 1~4 交付范围与契约衔接决策

日期：2026-12-16
状态：已实施（批 1~4，待用户审）
依据：实施契约 F-80 版（3828 行 / 395,032 字节）§19 第三阶段、§8.3、§8.4、§4.5.2、§4.5.3、§9.2、§13.1、§13.4、§15、附录 D.1。
并行约束：第六轮复审 F-81/F-82 仍未闭合；第三阶段批 5 起的 Monaco 编辑器、智能补全和诊断尚未开工。

## 1. 交付范围（§19 第三阶段清单逐项）

| 清单项 | 批次 | 落点 | 状态 |
|---|---|---|---|
| 静态类型检查（§9.2） | 批 1 | `expression-core/src/compiler/analyzer.ts`（普通实参逐位静态核对，warning 级 `TYPE_MISMATCH`） | 已交付（14 用例） |
| 编译缓存与结果缓存（§8.4 / §4.5.2 / §4.5.3） | 批 2 | `expression-core/src/cache/keys.ts`、`cache/lru.ts`、`engine.ts`、`runtime/budget.ts` | 已交付（23 用例） |
| 依赖分析和增量计算（§8.3） | 批 3 | `expression-adapter/src/dependency/scheduler.ts`、`dependency/graph.ts`（`invalidateMany`） | 已交付（12 用例） |
| 异步运行时 | 第一阶段已交付 | 见 ADR-0001 §4；本阶段无新增 | 已交付 |
| 执行调试器（Trace 腿，§13.1） | 第一阶段已交付 | `expression-core/src/runtime/trace.ts`（`trace.test.ts` 4 用例） | 已交付 |
| 执行调试器（调试快照治理腿，§13.4） | 批 4 | `expression-adapter/src/debug/snapshot.ts` | 已交付（12 用例） |
| Monaco 编辑器（§12 / §15） | — | 规划的 `packages/expression-editor` 尚未创建 | **未开发** |
| 智能补全和诊断（§12.1） | — | 无 completion / hover / formatter / 实时校验等编辑器侧服务 | **未开发** |

**版本面**：`COMPILER_VERSION` 1.0.0 → 1.1.0（批 1，编译结论 diagnostics 面新增 warning 级 `TYPE_MISMATCH`，§14.1 Minor）；`CORE_API_VERSION` 1.0.0 → 1.1.0（批 2，`BudgetConsumer.markCacheHit` 方法 + `cache/` 键构造器与 LRU 导出）；`RUNTIME_VERSION` 保持 1.0.0（求值语义零改动）。

## 2. 契约衔接决策（未冻结自由度与实现自选口径）

### 2.1 静态类型检查（批 1）

**D1 告警准入与通道**：普通实参位做静态核对，口径镜像运行期浅判据 `argAlwaysRejected`（静态可定且运行期必然拒绝 → warning 级 `TYPE_MISMATCH`，span 钉违反侧实参）；不阻断编译，运行期 `INVALID_ARGUMENT` 通道原样保留（金样 `ERR-arg-type` / `ERR-arg-count` 冻结了 function 阶段）。`unknown` / `any` 静默放行、不得 warning 兜底（§13.2 规则 8）；实参个数核对留运行期；`object` / `array` 实参只判容器种类，不递字段 / 元素。

**D2 AC-06 继续延期**：`typeof` 守卫、`cast*` 清单、流敏感收窄仍未实现（ADR-0001 §2 降级口径），维持「unknown 经显式转换函数 `toNumber` / `toString` 处理、Schema 缺失不默认放宽为 any」。

### 2.2 缓存（批 2）

**D3 Parse Cache 键追加 `profile` 成分**：parser 依 profile 判 `await` 诊断（非 async-read 报 `ASYNC_NOT_ALLOWED`），跨 profile 复用成功条目会漏诊断；追加键只增 miss 不增 stale hit，是安全方向。`runtimeVersion` 仍刻意不入 Parse 键（§8.4 L2327，`T2-CACHE-05` 反向断言）。

**D4 Compile Cache 键追加 `expectedType` 成分**：结果约束参与分析结论（`expectedType` 判定），同源码不同约束不得共享产物。

**D5 `expressionId` 不入 Compile 键**：自动 id 由 `idFactory` 逐次生成，入键会让同源编译永不命中；宿主显式指定身份时由引擎命中侧身份检查承担——显式 id 与缓存产物不等 → 按 miss 重编译且不覆写槽位。

**D6 授权面指纹是 Result Cache 追加的安全键成分**：结果命中跳过逐读 Capability 检查（§5.1 控制点 5 在 `readPath` 内），同租户不同授权面的两个 grant 若共享条目会把特权用户结果交给无权用户；`grantAuthFingerprint` 取 `namespaces / functions / capabilities / propertyRules / profile / policyVersion` 的规范化哈希，不含 `subjectId` / `tenantId`（逐用户签发会把基数变成用户数 × 表达式数；租户由独立键成分承载）。

**D7 依赖版本采集口径**：`collectDepVersions` 的 `scope.version()` 是元数据查询不是 read，不经 `readPath`、不消耗 `maxContextReads`、不 `recordRead`（§5.4 规则 4 的计费单元是 read）；任一依赖版本 `undefined` → 返回 null、整条不入结果缓存（无法复核即不缓存）；版本向量以 `(namespace, canonicalSerialize(path))` 排序去重后的三元组数组入键（文档未冻结聚合方式）。

**D8 缓存池与容量**：编译 + 结果两池共享一个 LRU 池（`cacheSize` 计两池，统一插入序即跨池 LRU）；Parse Cache 是独立池、上限同值但不计入 `cacheSize`（§8.4 上限冻结口径只约束编译 + 结果两池）。`maxCacheEntries` 超基线或非正整数 → `EngineConfigError('limits-relaxed')`，不静默 clamp（复用 ADR-0003 B3 先例）。

**D9 计数口径**：`cacheHits` / `cacheMisses` 只计 `compile()` 公共入口（`validate` / `analyze` 复用缓存但不计数，保「未命中一次对应一次真编译」对账等式）与 `evaluateSync` 的可缓存求值；Parse 命中不入计数，其观测面是 `CompileResult.cacheHit='parse'`（两枚 `cacheHit` 枚举不混用）。

**D10 缓存准入与失败不缓存**：编译失败分支（诊断含 error）不缓存；结果缓存只收 `ok` 结果（错误不缓存，避免把瞬态授权 / 缺失态钉成永久失败）；`dynamic` 依赖表达式不入结果缓存（`pure` 闸已蕴含）；`missing` provisional 结果不缓存。

**D11 在飞保护**：同步执行是单线程原子段无需 pin；`evaluateAsync` 在 begin 后 pin 产物的编译键、`finally` 里 unpin；全 pin 时允许临时越限（宁可超容量也不淘汰在飞条目）。异步腿不查询结果缓存（async-read 整档不纯 + 异步提交闸门使缓存语义不安全）。

**D12 结果命中观测面**：命中先过 `throwIfAborted`（取消 / 超时不因缓存豁免），再 `markCacheHit('result')`；Trace 结算为空事件集、`steps=0` 按 L2194 豁免（F-82 交界不选边）；值直接复用（`ExpressionValue` 全量冻结，跨执行共享无改写风险）。

### 2.3 增量调度（批 3）

**D13 推 / 拉模型与 glitch-freedom**：采用「宿主驱动推模型」——初始写目标一次 `invalidateMany` 取全局拓扑队列，重算写回逐条 `invalidate` 追加（直接命中，传递传播靠写回环承接，ADR-0003 B4 口径）。**残余 glitch 窗口如实登记**：动态边未补注册前拓扑序不含该边，读者可能先于写者重算；规则 2 的「补边前命名空间级扩大失效」只保证不漏失效、不保证序，宿主应在首轮前注册静态依赖。

**D14 调度边界**：`maxRecomputes` 缺省 1000，非正整数 `RangeError`，超限 `RangeError`（宿主回调违约的 fail-closed 第二道闸）；`recompute` 抛出原样上抛、`endRound` 在 `finally` 不泄漏轮状态；动态补边撞环记入 `cycleRejections` 且整批拒绝、旧登记保留、传播继续；`graph.beginRound/endRound` 承载规则 3 去抖（轮内已返回表达式不再返回）。

### 2.4 调试快照治理（批 4）

**D15 六项治理约束的载体**：① 显式启用并授权——构造必传 `authorize(tenantId, subject)` 回调，capture / view 逐次判定，无默认放行路径；② 字段脱敏策略——`RedactionPolicy { extraDenyKeys?, maxSummaryLength? }`（形状文档未冻结，实现自选）；③ 最大容量与保留期限——`maxSnapshotsPerTenant` 缺省 100（超限淘汰最旧 `createdAt`，同刻按 `expressionId` 字典序）、`retentionMs` 缺省 24h（`expiresAt = 写入时刻 + retentionMs`，访问 / 写入时清理）；④ 访问审计——`SnapshotAccessAuditRow{ tenantId, expressionId, viewer, accessedAt, outcome }`，`outcome` 四态 `ok | missing | expired | denied`，每次 view 含拒绝与未命中都落行；⑤ 按租户清理——`purgeTenant` 清快照与访问审计；⑥ 禁原文——`payload` 只收标量，值级摘要经脱敏 + 截断。

**D16 内置敏感键词表与匹配口径**：`password / token / secret / authorization / cookie` 五词，键名转小写后**包含**任一即命中（`userPassword` / `X-Auth-Token` 不漏网）；策略追加键 `extraDenyKeys` 走全等（大小写不敏感）；命中键恒替换 `'[REDACTED]'`；字符串摘要超 `maxSummaryLength`（缺省 64）截断加 `'…'`，数值 / 布尔原样。

**D17 值级准入线**：`capture` 缺省 `valueLevel=false` 只收结构信息；`valueLevel=true` 且 `valueSummaries` 存在才合并值级摘要（仍经脱敏）；「显式授权 + 显式置真」双闸，缺一不产全值载荷（§13.1 L2693/L2717）。

**D18 过期腿判定顺序**：view 先取行判 `expiresAt <= now` → 删除并记 `expired` 审计；再执行 `purgeExpired` 后查行，未命中记 `missing`。先清后查会把「过期」退化成「不存在」，四态审计丢一态（本轮收尾修正）。

**D19 拒绝码与存储归属**：不新增错误码——授权不过 → `ACCESS_DENIED`（security，`details.reason`）；形状非法 → `ARTIFACT_INVALID`（artifact，`details.kind='debug-snapshot'` + `field`，走 `makeError` 的 `details` 槽，不是 `Diagnostic.params`）；服务自带内存存储（行形状与 `ExpressionDebugSnapshotRow` 兼容），持久化到 `ExpressionStore` / 数据库属宿主集成面（ADR-0003 B5 同口径）。

## 3. 携带的已知缺口（登记待排）

1. **Monaco 编辑器 / 智能补全和诊断**：§15 规划的 `expression-editor` 包（editor / completion / diagnostics / hover / formatter / vue）未创建，`package.json` workspaces 未登记；§12.1 的 12 项能力均未交付。
2. **执行调试器范围**：当前交付 = 执行轨迹（第一阶段 Trace）+ 调试快照治理（批 4）；无独立调试会话 / 断点 / 单步编排（文档口径的调试器 = 执行轨迹 + 变量快照，是否加交互控制待评审）。
3. **AC-06 unknown 收窄**：`typeof` 守卫、`cast*` 清单、流敏感收窄仍延期（D2）。
4. **§8.4 第四类 Dependency Cache**：无独立载体，静态依赖随编译产物 / 编译缓存携带；是否单列缓存池待确认。
5. **动态补边首轮 glitch 窗口**：见 D13，属推模型取舍而非漏实现。
6. **调试快照内存存储**：SQL DDL 与持久化驱动属平台部署面（D19）。
7. **ADR-0003 §3 既有缺口原样携带**：F-82 三口径未闭合；`argumentTypeOk` object 腿只比标签（interpreter.ts）；`LazyProviderOptions.maxMaterializedBytes` 无消费点；`registryFingerprint` 15 元组 vs D.4 冻结 13 元组；core 旧 API 边界 fail-open。

## 4. 验证口径与实测数字（2026-12-16）

终态全量：**480/480 绿，EXIT=0**（core 135 + functions 8 + adapter 105 + worker 24 + testkit 208）。
第三阶段新增测试文件：`static-types.test.ts` 14 + `cache.test.ts` 23 + `scheduler.test.ts` 12 + `debug-snapshot.test.ts` 12 = 61 个用例。

**批 4 收尾记录（本 ADR 落盘同批）**：
- 编译面：`debug/snapshot.ts` 两处 `makeError` 误传 `{ params: ... }`（该入口只收 `{ details: ... }`）改为 `details`；`debug-snapshot.test.ts` 6 处对 `Result` 联合直接取 `.value`（`assert.equal(...).ok` 不参与 TS 收窄，或在 `assert.ok(...)` 内直接取 `.value`），改为 `if (x.ok)` 收窄。
- 行为面：`view()` 的 `expired` 审计态原先不可达（`purgeExpired` 先删行导致落 `missing`），改为先判过期再清理（D18）。
- 测试面：值级准入线用例改用不与默认 `structural` 撞名的键（`page.user.email`），避免结构项本身遮蔽断言；按租户清理用例把「审计为空」断言移到再次 `view` 之前（`view` 会重新落审计行）。
- 结果：批 4 的 12 个用例由 8 过 4 挂转为 12/12 全过；全仓构建零错误。

设计文档基线未动（3828 行 / 395,032 字节 = F-80 版）。全部改动未提交（本目录非 git 仓库），等用户审。
