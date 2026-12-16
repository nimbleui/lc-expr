# ADR-0001：第一阶段（核心引擎 P0）交付范围与 V1.0 降级说明

日期：2026-12-14
状态：已实施（待用户审）
依据：《低代码平台企业级表达式引擎设计方案.md》（F-80 版，3828 行）§19 第一阶段、附录 C 门禁（L3555）、§1.3 约束力度分级。

## 1. 交付范围（§19 第一阶段清单逐项）

| 清单项 | 落点 |
|---|---|
| Lexer（§4.2.2~§4.2.6 拒绝顺序与词法预算） | `packages/expression-core/src/lexer/lexer.ts` |
| Pratt Parser（§4.3 唯一优先级契约） | `packages/expression-core/src/parser/parser.ts` |
| AST 类型、Visitor（childrenOf）、计数/序列化（§4.4.3） | `src/ast/{nodes,children,serialize,parseNode}.ts` |
| AST Interpreter 与 §5.1 统一控制点 | `src/runtime/interpreter.ts`（生成器单实现、同步/异步双驱动） |
| 基础运算符与短路（附录 A + 金样） | `src/runtime/{interpreter,values,numberFormat}.ts` + testkit vectors |
| ScopeProvider 路径级读取与 ReadMemo（§5.4） | `src/scope/{provider,memo}.ts`、`src/runtime/readPath.ts` |
| LambdaInvoker 与内置高阶原语（§6.5） | `src/functions/types.ts`、interpreter 内 invoke、`expression-functions` 10 原语 |
| Function Registry（Builder + Snapshot + fingerprint） | `src/functions/registry.ts` |
| assertSafeKey / SafeValueFactory / SafeObjectAccessor | `src/security/safeKey.ts`、`src/runtime/{values,accessor}.ts` |
| 执行资源限制（附录 D 基线） | `src/runtime/{limits,budget}.ts` |
| 基础单元/安全测试与 golden vectors（附录 G.3） | 各包 `test/`、`expression-testkit/src/vectors/` |

按 §19 遗留冲突注（L3364）的拆分口径：**依赖记录**（§8.1 `DependencyTracker.recordRead`，P0 必经控制点）已随第一阶段交付；**依赖图/增量调度**（§8.2/§8.3 平台侧）不在本阶段。

## 2. 附录 C 四项阻塞 AC 的 V1.0 降级说明（门禁 L3555 要求）

- **AC-01（Date/Decimal 品牌值协议）**：按 §9.1 规则 7 的过渡口径执行——金额/日期以 string（ISO-8601 / 数字串）+ 专用函数过渡；`number` 不得伪装精确金额；超 `2^53-1` 整数字面量报 `SEM_IMPRECISE_LITERAL` warning。品牌值协议本体待 ADR + 附录 A 增行，涉及金额/日期的业务模块接入前必须收敛。
- **AC-03（isolated-extension 部署形态）**：按附录 F 末段执行——V1.0 不开放注册，注册返回 `REGISTRY_INVALID`（`details.reason='ac-03-pending'`），已实现并有负向用例。
- **AC-04（日期函数时区/Locale/夏令时）**：按 §6.1 执行——`now/formatDate/dateDiff/addDays` 不随标准库发布（manifest 不含四函数，T2-REG-01 对账断言）；当前时间由平台以数据注入（如 `env.nowIso`）。
- **AC-06（unknown 收窄手段）**：第一阶段无完整静态类型检查（§19 第三阶段），unknown 值按 §13.2 规则 8 的 dynamic 通道在运行期判定；收窄经显式转换函数 `toNumber/toString`（附录 A.7 语义）；Schema 缺失不默认放宽为 any（§10.1 项 4）。`typeof` 守卫与 `cast*` 清单待 ADR + 附录 A 增行。

## 3. 明确延期项（登记而非遗漏）

| 项 | 归属阶段 | 第一阶段口径 |
|---|---|---|
| 编译缓存 / 结果缓存 / Parse 缓存（§8.4） | 第三阶段 | `CompileResult.cacheHit` 恒 `'none'`；`ExecutionStats.cacheHit` 恒 `'none'`；缓存键不变式（T2-CACHE-05/06）随缓存交付 |
| 完整静态类型检查（§9.2） | 第三阶段 | 只做 Schema 已声明类型的最小推导（A.2 注的第一阶段口径）：condition 结果约束、expectedType、lambda 体类型、静态可定的算子/留白判定 |
| 依赖图 / 增量调度（§8.2/§8.3） | 第三阶段（平台侧） | Core 只交付 descriptor + tracker；`DEPENDENCY_CYCLE` 由平台构造，Core 永不产出（T2-DEP-06 反向断言已测） |
| Worker 协议（§7.6.1） | 第二阶段 | `WORKER_PROTOCOL_MISMATCH / WORKER_UNAVAILABLE / WORKER_RESULT_TOO_LARGE` 三码在 union 内但第一阶段无触发点（覆盖报告如实登记）；`EngineOptions.maxWorkerMessageBytes/maxWorkerChunkBytes` 的装配期校验已实现 |
| Monaco / 补全 / 诊断 UI（§12） | 第三阶段 | 不交付 |
| 优化器（常量折叠重写 AST） | 未排期 | 第一阶段不做 AST 重写；字面量边界（除零/溢出）仍在编译期判定（附录 E 的编译期通道可达），Span/依赖不受影响 |
| 完整 Unicode 15.1 标识符位表（§4.2.2） | AC-02 开关 | 默认 ASCII 子集（AC-02 的非阻塞默认）；NFKC 规范化与危险键同形字折叠已实现 |
| 朴素参考实现（testkit/reference，G.3） | 随四端差分交付 | golden vectors 直接由附录 A/E 逐行导出并冻结（oracle 是冻结 vectors）；独立朴素参考实现与四端差分在 T3 阶段交付 |

## 4. 异步运行时提前交付的说明

§19 把「异步运行时」列在第三阶段，但 `ExecutionContext.asyncRuntime` 是第一阶段上下文契约的必填槽位（§5.2 F-64），留空壳即 fail-open。契约（§10.2 九条规则）已完全冻结且体量可控，故随第一阶段实现：引擎级单例、begin/end 取代语义、schedule 唯一发起点、超时先 abort、双层配额、提交闸门。`evaluateSync` 对异步工作一律 `ASYNC_NOT_ALLOWED`（§10.1）。§19 与 §3.1/§17 的 V1.0 范围冲突（L3364）按「§3.1 V1.0 含受控异步」收敛，排期评审可复核。