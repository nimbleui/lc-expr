# ADR-0002：实施中发现的契约衔接点与实现决策

日期：2026-12-14
状态：已实施（待用户审；契约缺口部分建议进入下一轮复审排名）
依据：实施契约 F-80 版。以下各条是「文档已冻结的判据」与「文档未提供的通道」之间的衔接决策；凡偏离冻结接口处均按 §16 末句「偏离需经 ADR 记录」登记。

## 1. compile() 的上下文通道（契约缺口，建议复审排名）

§5.4.1 与附录 D.6 要求编译结论依赖 `ScopeProvider.namespaces()/schema()`，但冻结的 `EngineOptions` 与 `CompileOptions` 都没有上下文输入通道；§16.2 的规范示例在不提供 scope 的情况下调用 compile。
**决策**：`EngineOptions` 增加可选 `scope?: ScopeProvider`（最小扩展，不破坏 §16 示例编译）。提供时 compile 用它做未知名判定与 contextFingerprint；缺省时以 `policy.allowedNamespaces` 为命名空间集、schema 视为未声明（`'__none__'`）。执行期 contextFingerprint 按实际 ctx.scope 复核，不一致 `VERSION_MISMATCH`（不静默降级）。

## 2. policyFingerprint 的 grant 侧输入在编译期不可得

附录 D.3 的输入集合含 `CapabilityGrant.profile/namespaces/functions/capabilities`，但 compile 没有 grant（grant 在 createContext 才出现）。
**决策**：产物 `policyFingerprint = SHA-256(策略侧指纹 + profile)`；grant 侧授权在运行期由 `CapabilityView` 交集强制（fail-closed 不减弱）。按授权等价类分片编译缓存属第三阶段缓存交付项，届时把 grant 侧并入缓存键（不是产物绑定）。

## 3. FUNCTION_VERSION_MISMATCH 的调用期通道

§7.3 项 1 要求调用期版本匹配，但冻结产物不携带逐函数版本绑定，DSL 调用也没有版本语法。
**决策**：版本匹配经 `resolveFunction(snapshot, name, expectedVersion?)` 显式暴露并由用例覆盖可达性；引擎调用路径按名解析。逐函数版本绑定若需要，须先改产物契约（§14.2 Major）。

## 4. recordRead 的 dynamic 标记

`DependencyTracker.recordRead(ns, path, version?)` 三参签名没有 dynamic 输入，而 `DependencyDescriptor.dynamic` 需要来源。
**决策**：契约接口不变；具体实现类以可选第四参 `dynamic?: boolean` 承载，解释器按「路径是否含计算键段」传入。

## 5. caseFold 冲突检测的作用面（§4.2.2）

「规范化后仅大小写不同的两个名字报 SEM_AMBIGUOUS_BINDING」若作用于全部数据键名，会把 `page.User` 与 `page.user` 这类合法键误拒。
**决策**：作用于绑定声明面——lambda 参数互撞、参数与命名空间/外层参数同名；数据键名只做 NFKC 规范化与危险键判定。

## 6. 函数 glob 的段数口径（§7.3.1）

函数模式串 glob 与 §7.5 路径 pattern 是两套约定（文档已明示），前者无路径语义，`maxGlobSegments` 的「段」无定义点。
**决策**：按 `'.'` 分隔计数（`checkPattern` 内注释登记）；产生式判定（`** [] {} () \ +`）与规模判定的先后顺序严格按 F-75。

## 7. 装配期「整体收紧」与异步配额

D.1 表头「平台配置只能整体收紧」+ §16.1 示例（timeoutMs 写 50 抛错，pure-sync 基线 10）→ `EngineOptions.limits` 的装配判据取**全部 Profile 基线的最小值**。推论：同步五 Profile 的异步额度恒 0，故引擎级异步配额只能收紧到 0（等效禁用异步）；运行期 `limitsOverride` 可按执行收紧。进程层 N+1 用例以 `maxAsyncTasks: 0` 覆盖。

## 8. extend() 的错误通道

`FunctionRegistryBuilder.extend` 的冻结签名返回 Builder，无 Result 通道；「同名同版本冲突整批拒绝」只能以抛出 ExpressionError 对象表达（试装副本成功后才替换，不产生半装状态）。

## 9. 读取边界的判定顺序

§5.4 规则 4 的三步（计费→授权→记录）中，字节数只有 fetch 后才可知。
**决策**：Capability 判定先于 fetch（fail-closed，不取未授权数据）；`consumeRead(bytes)` 在 fetch + §9.1 校验后调用；denied 读取不计 `contextReads`。memo 命中不重复计费，但版本每次复核（§5.4 规则 2）。

## 10. Provider missing 与 A.5 未定义组合的分界

Provider 路径缺失（含路径穿过原始类型）→ `missing → undefined`（§5.4.1 步骤 3 渐进式口径）；非 Provider 值上的成员访问（字面量对象/计算结果）→ `UNSPECIFIED_SEMANTICS` route=access（dynamic）。数组非法索引（`list['a']`/`list[1.5]`/`list[-1]`）在 read 边界**之前**判 `TYPE_OPERATOR_ERROR`（A.5 显式定义，不得折叠为 missing）；`length` 是数组唯一白名单属性，Provider 路径读取亦支持。

## 11. 解释器单实现双驱动

为避免同步/异步两份语义实现分叉（§18.5/§18.6），求值器实现为生成器：唯一 yield 点是异步函数调度的 Promise；同步驱动遇 yield 即 `ASYNC_NOT_ALLOWED`，异步驱动 await 后送回。lambda 体生成器同步驱动（§6.5 规则 7 禁异步）。

## 12. §9.1 规则 6 两道拦截的实装口径（2026-12-16 补记）

规则 6 冻结「`TypeRef` 的 `promise` 与 `function` 成员只用于函数签名，不得出现在变量 Schema、表达式推断结果或缓存值描述中——注册校验与编译检查各拦一次」。此前两道拦截都不存在：`registry.validateDefinition` 完全不校验 TypeRef 腿的合法性，Schema 侧只在 `PropertyType.type` 注释里登记「按宿主不得声明约束而不是机器拦」。本次实装，共享判据为 `types.hasSignatureOnlyLeg`（一处遍历，两个拦截点共用，避免第二份名单）。

- **注册侧**（`reason='signature-leg-invalid'`）按位置分三档：① `higherOrder.paramIndexes` 指到的参数位，其**顶层** `function` 腿合法（标准库 map/filter/reduce 即如此声明），但该签名的 `params`/`returns` 属值位、不得再含这两腿；② 其余参数位与 `returns` 一律不得含；③ `higherOrder.argumentTypes`/`returns` 属值位，同样不得含。
- **编译侧**（`TYPE_MISMATCH`，`phase='type'`，`params.locus` 三取一）检三面：`expectedType`（§11.1/§11.4 结果约束位）、`inferredType`（表达式推断结果；Schema 的非法腿经 `schemaTypeAt` 流进推导结果时在此兜住）、以及本次 `namespacesUsed` 里每个命名空间的 Schema 根（即使表达式没读到那条非法声明，Schema 本身也不得含它）。只查用到的命名空间：Core 经 `provider.schema(ns)` 惰性取 Schema，未引用的命名空间不在本趟判定面内。
- **偏离登记（§16 末句）**：`promise` 腿在注册侧**任何**位置都拒，比规则 6 字面（"只用于函数签名"）更严。理由是 §9.1 规则 5 规定解包在 Core 内部完成，异步函数的 `returns` 写的是解包后的类型（§6.2 字段注释），套一层 promise 会让 §7.3 项 6 的 `argumentTypeOk` 恒判不符、每次调用必败；`promise` 形参同样永不可满足。因此"签名位合法"对 promise 腿在本实现里没有可满足的取值，放行只会把装配期可判的错误推迟到运行期。
- **连带更正**：analyzer 对**游离箭头**（不在合法 lambda 位）此前返回 `{kind:'function',…}` 作推断结果，本身违反规则 6；改为返回 `unknown`（该路径已报 `LAMBDA_NOT_ALLOWED`，产物必被拒，合法 lambda 位的签名由 `walkCall` 直接取 spec，不读该返回值）。
- **缓存值描述**一面第一阶段无 Core 载体（编译/结果缓存属第三阶段，ADR-0001 §3），随缓存交付时须补第三道拦截。
- **不新增错误码**：附录 E 仍 53 项；注册侧复用 `REGISTRY_INVALID` + 新 reason 短码，编译侧复用 `TYPE_MISMATCH` + `params.locus` 区分三面。