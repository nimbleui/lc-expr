# ADR-0006：第四阶段批 1（服务端运行时）交付范围与契约衔接决策

日期：2026-12-16
状态：已实施（待用户审）
依据：实施契约 F-80 版（3828 行 / 395,032 字节）§7.6.1 规则 7、§19 第四阶段「服务端运行时」、§7.7、§14.1、§18.5、附录 D.5、附录 G.3。
对应 §19 第四阶段清单：**服务端运行时**（主交付），并交付**前后端一致性测试**的服务端腿（golden vectors 全量对账）。

## 1. 交付范围

新包 `packages/expression-server`（`@lowcode-expr/server` 0.1.0）：

| 能力 | 落点 | 测试（10 用例） |
|---|---|---|
| 按租户装配 in-process 引擎（独立 policy / registry / scope / 缓存 / 统计） | `src/runtime.ts` `createServerRuntime` | `server.test.ts`（9） |
| 请求前置校验（未知租户 / 字段缺失 / 非法 profile → `rejected`） | `src/runtime.ts` `precheck` | `server.test.ts` |
| 同步求值 `evaluate`（compile → createContext → evaluateSync） | `src/runtime.ts` `runSync` | `server.test.ts` |
| 异步求值 `evaluateAsync`（async-read 走 `evaluateAsync`，其余档走 `evaluateSync`） | `src/runtime.ts` `runAsync` | `server.test.ts` |
| D.5 审计采样（失败/拒绝 100%，成功默认 0、按 traceId 确定性采样） | `src/runtime.ts` `emitAudit` / `sampledByTraceId` | `server.test.ts` |
| 多租户隔离（引擎/缓存/统计隔离；跨租户 grant 被拒） | `src/runtime.ts` 租户 Map + Core `createContext` 对账 | `server.test.ts` |
| 生命周期 `dispose`（幂等释放，之后 `ENGINE_DISPOSED`） | `src/runtime.ts` | `server.test.ts` |
| 前后端一致性（服务端腿）：207 条 golden vectors 经服务端运行时与 oracle 逐条对账 | `test/consistency.test.ts` | `consistency.test.ts`（1，内部循环 207 条） |
| 公共类型面 | `src/types.ts`、`src/index.ts` | — |

## 2. 契约衔接决策

**S1 运行时定位（in-process，传输无关）**：按 §7.6.1 规则 7，Node / 流程服务端走同一 Core 的 in-process 引擎；本包只做「请求 → 结构化响应」的求值编排，不复制任何词法/语义/求值逻辑，不依赖 Node 内置模块或 Web 框架。HTTP / RPC 传输与鉴权由宿主完成：宿主把请求体映射为 `ServerEvalRequest` 后调用 `evaluate` / `evaluateAsync`，**tenantId 必须来自可信平台上下文**（§7.7），本层不解析任何 DSL 声明的租户。

**S2 租户装配 fail-closed**：`tenants` 必须非空数组；`tenantId` 非空且全局唯一（重复抛 `RangeError`）；`config.tenantId` 必须等于 `policy.tenantId`（不等抛 `TypeError`，否则所有请求都会在 Core `createContext` 处失败）；`languageVersion` 非空、`scope` 必须提供 `namespaces/read/schema/version` 四个方法、`registry` 必填。policy / registry / limits 的合法性仍由 Core `createExpressionEngine` 校验（`EngineConfigError` 原样上抛）。每租户一台独立引擎：编译缓存、结果缓存、AsyncRuntime、`EngineStats` 全部按租户隔离。

**S3 请求校验与响应状态**：进入引擎前逐项校验 `tenantId`（非空）、`traceId`（若给出须非空串）、`expressionId`（若给出须非空串）、`source`（字符串）、`profile`（§3.4 六档之一）、`grant`（对象）、`expectedType` / `limitsOverride`（若给出须对象）；字段非法 → `rejected` + `CONTEXT_INVALID`（phase `execute`，`details.field` 指出字段），不消耗编译计数。未知租户 → `rejected` + `ACCESS_DENIED`（phase `security`，`details.reason='tenant-not-registered'`）。响应状态五值：
- `ok`：求值成功，带 `value` + `trace` + `stats` + `cacheHit`；
- `compile-error`：编译失败，带 `diagnostics`（不进入执行）；
- `context-error`：`createContext` 失败（如 `grant.tenantId` 与策略租户不一致的 `CONTEXT_INVALID`、快照超限、档位不一致），带 `error`；
- `runtime-error`：求值返回 `ExpressionError`（越权 `ACCESS_DENIED`、除零 `DIVISION_BY_ZERO`、同步路径遇异步 `ASYNC_NOT_ALLOWED` 等），带 `error` + `trace` + `stats`；
- `rejected`：进入引擎前被拒（S3 前置校验、未知租户、运行时已 dispose、内部兜底）。
所有响应都带 `tenantId` 与 `traceId`（缺省 `srv-trace-<n>`，可由 `ServerRuntimeOptions.idFactory` 覆盖）；`evaluate` / `evaluateAsync` 永不抛异常（内部兜底为 `rejected` + `RUNTIME_ERROR`，`details.reason='internal-error'`）。

**S4 求值链路与同步/异步分工**：`evaluate` 恒走 `engine.evaluateSync`（async-read 表达式调用异步函数会得到 `runtime-error` / `ASYNC_NOT_ALLOWED`）；`evaluateAsync` 在 `profile === 'async-read'` 时走 `engine.evaluateAsync`，其余档走 `evaluateSync`（结果与 `evaluate` 等价），返回的 Promise 永不 reject。`limitsOverride` 与 `signal` 原样透传 `createContext`；`expectedType` / `expressionId` 原样透传 `compile`；`cacheHit` 取 `CompileResult.cacheHit`（同源二请求命中 `'compile'`）。

**S5 审计（§14.1 / 附录 D.5）**：`audit` 可选（不传则不产审计条目）；`sink` 必填函数，`successSampleRate` 取值 `[0,1]` 缺省 `0`（成功默认不落审计），`clock` 缺省 `Date.now`。写入口径：
- 失败 / 拒绝 / 越权 / 超预算 / 编译失败 / 上下文失败 / 前置拒绝 **100% 记录**（`sampled: true`，`ok: false`，`code` 为错误码；编译失败取首条 error 诊断码）；
- 成功执行仅当按 `traceId` 的 SHA-256 前 8 位映射到 `[0,1)` 的桶值 `< successSampleRate` 时记录（`code: 'OK'`、`ok: true`、`sampled: true`），确定性可复现；
- 条目字段：`tenantId / expressionId / executionId / traceId / code / ok / sampled / at`（`executionId` 在上下文构造成功后取 `ctx.executionId`，之前为空串；`expressionId` 取编译产物 id，编译前取请求值或空串）；
- **sink 抛错不影响求值结果**（捕获并忽略，ADR 登记）：审计面故障不得把成功请求变成异常，宿主负责 sink 可靠性（异步批量落盘 / 重试属宿主集成面）。

**S6 多租户隔离与监控面**：跨租户 `grant`（`grant.tenantId !== tenantId`）由 Core `createContext` 拒为 `CONTEXT_INVALID`（`context-error`）；每租户独立引擎使编译缓存与结果缓存不跨租户共享。`engineOf(tenantId)` 与 `statsOf(tenantId)` 暴露只读引擎与 `EngineStats` 供宿主监控（dispose 后返回 `undefined`）；`tenants` 返回冻结的已注册租户清单，`hasTenant` 反映配置集合。

**S7 生命周期**：`dispose` 幂等，释放全部租户引擎（`AsyncRuntime` 中止在飞任务、缓存清空）；之后 `evaluate` / `evaluateAsync` 返回 `rejected` + `ENGINE_DISPOSED`（phase `artifact`）。

**S8 一致性验证（服务端腿）**：`test/consistency.test.ts` 把 `@lowcode-expr/testkit` 的 207 条 golden vectors（附录 A 逐行 × 附录 E 逐码）全量经服务端运行时求值，用 testkit 的 `assertDiagnostics` / `assertRuntime` 与冻结 oracle 逐条对账（编译期 `code/params`、`warning/noWarning`；运行期 `value/error.code/error.phase/error.details`），全部通过。服务端运行时只是 Core 的编排层，不持有第二套语义副本。

## 3. 携带的已知缺口（登记待排）

1. **传输层与鉴权未交付**：本包无 HTTP handler / 鉴权中间件；宿主负责把请求映射为 `ServerEvalRequest` 并从可信平台上下文取 `tenantId`（S1）。
2. **审计落盘与治理未接**：只提供回调 sink；异步批量写入、保留期清理、按租户清理、与 `ExpressionStore` 审计行（`expression_execution_audit`）的接线属宿主/后续批次（D.5 末段与 §13.4 同口径）。
3. **四端一致性只覆盖服务端腿**：本批用 golden vectors 验证服务端运行时与 oracle 一致；浏览器主线程 / Web Worker / 服务端三腿的逐字段差分矩阵（T3）尚未建立（Worker 已有独立协议测试，浏览器腿需 DOM 测试环境）。
4. **每租户固定 ScopeProvider**：按请求动态数据需宿主在 Provider 内按请求上下文实现（或后续增加 scopeFactory）；本批不做 per-request scope 注入。
5. **第四阶段其余项未做**：多租户权限隔离的跨五面专项审计、函数版本管理补齐（治理→存储接线）、表达式历史版本（恢复/差异）、安全审计与性能监控的完整面、DSL 版本迁移。
6. **ADR-0004 / ADR-0005 §3 既有缺口原样携带**（AC-06 延期、编辑器模板槽/异步预览等）。

## 4. 验证口径与实测数字（2026-12-16）

- 新包 `packages/expression-server` 已登记根 `workspaces`、`tsconfig.build.json`、根 `test` 脚本与 `package-lock.json`，`node_modules/@lowcode-expr/server` 工作区链接。
- 服务端测试：**10/10 通过**（`server.test.ts` 9 + `consistency.test.ts` 1，内部逐条对账 207 条 vectors）。
- 全仓终态：**531/531 绿，EXIT=0**（core 135 + functions 8 + adapter 105 + worker 24 + editor 41 + **server 10** + testkit 208）；`npm run build` 零错误。
- 设计文档基线未动（3828 行 / 395,032 字节 = F-80 版）。全部改动未提交（本目录非 git 仓库），等用户审。
