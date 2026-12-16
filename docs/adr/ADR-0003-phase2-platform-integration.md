# ADR-0003：第二阶段（平台集成）交付范围与契约衔接决策

日期：2026-12-16
状态：已实施（待用户审）
依据：实施契约 F-80 版（3828 行 / 395,032 字节）§19 第二阶段、§15 工程目录、§7.6.1、§8.3、§11、§14。
并行约束：第六轮复审 F-81/F-82 仍未闭合（与开发并行）；第一阶段审计队列未闭合项不与本批捆修。

## 1. 交付范围（§19 第二阶段清单逐项）

| 清单项 | 落点 |
|---|---|
| 页面/全局变量上下文（lazyProvider/snapshotProvider） | 两工厂第一阶段已实现（core/scope/provider.ts）；本批补 Adapter 侧分层装配 `expression-adapter/src/page/context.ts`（§5.4 规则 8 就近覆盖 + 装配期冻结）与注册面校验（规则 7） |
| expression-worker 消息协议与版本握手 | 新包 `packages/expression-worker`：protocol.ts（v1 信封逐字）/ worker.ts（接收侧）/ host.ts（发起侧）/ inbound.ts（约束 8 复校） |
| 组件属性绑定 | `adapter/src/component/binding.ts`（§11.1 ComponentExpressionBinding + compile/evaluate） |
| API 参数与响应映射 | `adapter/src/api/mapping.ts`（§11.3 五类，固定 transform 档） |
| 事件链条件判断 | `adapter/src/event/condition.ts`（condition 档 + §11.2 流程级外层预算 FlowBudget） |
| 自定义函数注册（§11.5 三类分域） | `adapter/src/functions/governance.ts`（业务动作独立注册面 + 七态发布流程 + 回滚动作；表达式函数静态校验复用 Core Builder；隔离扩展继承 AC-03 拒绝腿） |
| 统一表达式配置模型（§14） | `adapter/src/config/definition.ts` + `store.ts`（ExpressionDefinition + 七表行契约 + 租户隔离内存存储 + 只读 mode 迁移规划） |
| （§8.3 规则 6 硬交付）依赖图成环检查 | `adapter/src/dependency/graph.ts`（平台侧 DependencyGraph：register 成环拒绝 / 双向前缀失效 / 拓扑序 / 轮次去抖 / 租户隔离） |

## 2. 契约衔接决策（文档冻结判据与未提供通道之间的取舍）

**B1 目录扩展**：§15 的 adapter 只列 page/component/event/api/form 五目录；本批新增
dependency/、config/、functions/ 三目录承载 §8.3/§14/§11.5 的平台侧义务。属登记扩展，不改五目录职责。

**B2 分层合并口径**（§5.4 规则 8 只冻结「同名路径按就近覆盖、装配期冻结」）：
两侧皆普通对象 → 逐键递归合并；其余形态近层整体替换（数组不按下标合并）；
层序秩必须单调不减（乱序拒绝，覆盖结果必须确定）；versions 跨层取最大值、缺省 0
（版本号语义是新鲜度单调计数，取最近层值会被远层旧计数掩盖）。

**B3 持久化边界拒绝通道**：绑定/映射/字段规则/定义的形状校验无冻结码（附录 E 无 CONFIG_*），
复用 53 码集合：形状非法 → ARTIFACT_INVALID（params.kind='binding'|'api-mapping'|'form-field'|'definition' + field）；
绑定 profile 越档 → PROFILE_NOT_ALLOWED（security）；绑定 languageVersion 漂移 → VERSION_MISMATCH。
不新增错误码。治理迁移拒绝复用 REGISTRY_INVALID + details.reason='publish-transition-invalid' 等短码。

**B4 DependencyGraph 写侧通道**：冻结 register(expressionId, deps) 只有读侧，而 §8.2 示意图与
cyclePath=['expr-a','expr-b','expr-a'] 要求表达式间成环可判——环必须经「A 写 p、B 读 p」成立。
实现给 register 增可选第三参 writes（写目标清单），两参调用与冻结签名兼容。配套口径：
invalidate 返回**直接命中**（双向前缀 + dynamic 命名空间级扩大），传递传播由宿主写回再 invalidate
完成；beginRound/endRound 承载规则 3 去抖（轮内已返回表达式不再返回）；同 id 重注册按替换；
cyclePath 归一 = 字典序最小起点 + 次小邻接方向（文档只冻结起点，方向是补充确定性口径）；
DEPENDENCY_CYCLE 由本模块构造（F-74 四条口径全满足），Core 永不产出。

**B5 §14 存储载体**：本仓无数据库，交付行类型（七表必备列逐字）+ ExpressionStore 接口 +
内存参考实现（租户过滤、frozen 不可改、审计追加、快照过期拒返）。SQL DDL 与持久化驱动属平台部署面。
存储一实例多租户（行带 tenant_id 可过滤）与依赖图一实例一租户（实例不携带租户判据）是两种隔离落地，均满足 §7.7。

**B6 发布治理**：七态（回滚是动作不是状态，L2610）；DEFINITION_STATUS_PROJECTION 冻结七态→五值映射；
isCallable 仅 published/frozen；retire/rollback 发 onStateChange 事件——第一阶段无缓存本体，
事件即「使相关缓存失效」的交付面（宿主接缓存时消费）。submit 经 Core Builder 试装做静态校验，
isolated-extension 自然继承 ac-03-pending 拒绝。

**B7 Worker 传输与 read 应答信封**：文档冻结信封与判定义务、未冻结传输载体。WorkerChannel
（post/onMessage/onCrash/terminate）是薄适配点，测试用内存通道对。read 应答复用 result 信封
（v1 未单列专用变体，L2174/L2204 已登记相邻缺口）：Worker 只消费 value 面，stats 槽位是占位零值、
不进任何账本（F-63 跨界读数不进账）；信封补行时判据原样接入。

**B8 同步 read 与异步 RPC**：ScopeProvider.read 是同步签名，JS 无法阻塞等 RPC。实现用预取轮：
每轮求值用记录型 Provider 收集未命中路径（missing 占位），轮末经 read RPC 取回、入站复校后写入
执行内缓存，再跑下一轮；零未命中轮才是真执行（stats 取它的账本）。轮数上界 maxContextReads+1，
超限 EXECUTION_LIMIT。「同一次执行内 memo」由执行内缓存满足；pendingReads 计在飞 RPC 数。

**B9 握手三枚指纹的本地权威**：init.policyFingerprint = 策略快照指纹（policySnapshotFingerprint，
D.3 末段可重算）；Worker 重算比对 init.policy.fingerprint 与 init.policyFingerprint 两者（F-59）。
产物侧 policyFingerprint（策略+profile，ADR-0002 第 2 条）在 eval 期由引擎 checkBindings 用
ctx.security（源自 init.policy）现场重算比对——握手期没有 profile，无法也不应重算产物侧指纹。
contextFingerprint 由 Worker 从 init.schemas 经 core 导出的 contextFingerprintOf 重算（D.6 同一实现，
四端同源）；eval.artifact.contextFingerprint 再与 init 材料比对。registryFingerprint 与 Worker 自建
快照比。coreVersion 只进审计（F-72）。

**B10 deadline 与时钟**：deadlineAt 换算剩余毫秒假设两端墙钟粗同步（登记假设）；主线程另有
定时器到点 terminate() + TIMEOUT 兜底（规则 3），被 terminate 的执行不重放。宿主侧构造的
TIMEOUT/WORKER_UNAVAILABLE 省略 span（Worker 边界，§13.2 规则 9 第 1 级；宿主无源码现场）。

**B11 core 纯增量导出**：contextFingerprintOf（engine.ts，D.6 唯一实现）与 newAbortController
（globals.ts，宿主能力探测）经 index.ts 导出供 worker 复用——四端指纹同源与取消器构造不得各写一份。
无行为改动。

**B12 read 方向入站违规的终态码**：Worker 复校违规 → ProviderRead{status:'error',
code:'INVALID_EXPRESSION_VALUE'} → core readPath 冻结映射（UNSAFE_PROPERTY 原样、其余 RUNTIME_ERROR）
→ 最终 RUNTIME_ERROR。约束 8 的「按 ProviderRead error 形态失败、不得回退 undefined/null」满足；
result 方向仍按约束 8 处置二出 INVALID_EXPRESSION_VALUE + 四键 details。

## 3. 携带的已知缺口（刻意不在本批修，登记待排）

1. **F-82 三口径**（steps/Trace/控制点）：文档未闭合，worker 透传 stats 按现状口径，不修三尺。
2. **argumentTypeOk object 腿只比标签**（interpreter.ts:244）：动态来源的任意对象可过
   ValidationResult 的 object 腿（编译期静态可判时不受影响）。属 core 语义面，改动牵动
   runtimeVersion 递增判据（§14.1），排队列。
3. **LazyProviderOptions.maxMaterializedBytes 无消费点**（第一阶段登记）：执行期由
   BudgetConsumer.consumeRead 兜底，本批不捆修。
4. **registryFingerprint 15 元组 vs D.4 冻结 13 元组**（审计队列 ⑤）：worker 握手复用同一实现，
   两端同源不分叉；跨实现一致性问题留队列。
5. **core 旧 API 边界 fail-open**（审计队列 ④）：本批新代码一律 fail-closed，core 旧边界不捆修。
6. **增量调度/缓存**：第三阶段（ADR-0001 §3）；FlowBudget/DependencyGraph/发布事件为其预留接入面。

## 4. 验证口径与实测数字（2026-12-16）

每批：实现 + 测试 + 变异矩阵（变异体单独跑全量、复原 touch + 重建、sha256 逐字节对账）。

| 批 | 新增用例 | 变异体 | 结果 |
|---|---|---|---|
| 1 page/component | 22 | 6 | 全杀（M5 首轮存活——引擎 expectedType 第一道闸先拒，补「产物无 expectedType」独立靶后杀） |
| 2 event/api/form | 22 | 7 | 全杀 |
| 3 dependency | 18 | 8 | 全杀（M2/M3 首轮为不可编译变异体，改可编译形态重跑；M3 需补「非环根从大 id 进环」靶用例才杀） |
| 4 config/functions | 19 | 9 | 全杀（M6 两轮不可编译：null 收窄 / TS2367 字面量矛盾比较，改删守卫形态后杀） |
| 5 worker | 24 | 13 | 全杀（M6/M7/M8/M10 首轮不可编译，改保类型形态重跑；M10 需 IIFE 阻断 const 字面量收窄） |

终态全量：**415/415 绿 EXIT=0**（core 98 + functions 8 + adapter 81 + worker 24 + testkit 204）。
core 的 98 含并行会话 +17（293→310 的 P1/P2/P3 修复批，见项目记忆）；本批未改 core 测试，
core 源码仅两处纯增量导出（B11）。coverage-report.json：53/53 覆盖、deferred 清零
（WORKER_* 三码随批 5 转正，DEPENDENCY_CYCLE 增平台正向来源）。
设计文档基线未动（3828 行 / 395,032 字节 = F-80 版）。全部改动未提交，等用户审。

**变异脚本复用教训**：`const x = null` 变异体会让消费点收窄成 never（TS2339）；
`if (false)` 守卫在字面量比较场景触发 TS2367；保类型形态（`null as null | T`、
联合类型 IIFE、`> Number.MAX_SAFE_INTEGER`）是可编译变异体的通用写法。