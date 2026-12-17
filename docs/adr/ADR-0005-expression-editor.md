# ADR-0005：第三阶段批 5（expression-editor 编辑器服务层）交付范围与适配决策

日期：2026-12-16
状态：已实施（待用户审）
依据：实施契约 F-80 版（3828 行 / 395,032 字节）§12.1、§12.2、§15、§5.3、§13.1、§9.2、§4.2、§4.3。
对应 §19 第三阶段清单：**Monaco 编辑器**、**智能补全和诊断**，以及执行调试器/依赖分析在编辑器侧的展示面。

## 1. 交付范围（§12.1 十二项能力逐项 + §12.2 + §15）

新包 `packages/expression-editor`（`@lowcode-expr/editor`），目录与 §15 对齐：

| §12.1 / §12.2 能力 | 落点 | 测试（41 用例） |
|---|---|---|
| 语法高亮（变量/函数/运算符/字符串） | `src/editor/highlight.ts`（复用 Core `lex` + 相邻 Token 语义分类 + 间隙注释扫描）+ `src/editor/monaco.ts` 的 Monarch 语法 | `editor-core.test.ts`、`monaco-controller.test.ts` |
| 智能补全（命名空间/变量/函数） | `src/completion/completion.ts`（general / member / pipe / none 四上下文） | `completion.test.ts`（8） |
| 类型提示（返回/参数类型） | `src/editor/typeText.ts`（`formatTypeRef` / `functionSignature`）贯穿补全 detail 与 hover | `completion.test.ts`、`hover.test.ts` |
| 实时校验（输入时解析检查） | `src/diagnostics/diagnostics.ts`（`engine.validate(stage:'compile')` 同源映射） | `diagnostics-preview-debug.test.ts` |
| 错误定位（精确到源码位置） | `EditorDiagnostic.range` 直接取 Core `SourceSpan`（UTF-16 偏移 + 1 起算行列） | `diagnostics-preview-debug.test.ts` |
| 悬浮提示（函数说明/参数文档） | `src/hover/hover.ts`（函数/命名空间/变量路径/字面量/运算符/未知路径） | `hover.test.ts`（5） |
| 变量面板（当前作用域变量） | `src/editor/panels.ts` `buildVariableItems`（Schema 展开，深度/总量双闸） | `editor-core.test.ts` |
| 函数面板（当前 Profile 可用函数） | `src/editor/panels.ts` `buildFunctionItems` + `groupFunctionsByCategory` | `editor-core.test.ts` |
| 依赖分析（展示依赖路径） | `src/editor/panels.ts` `analyzeDependencies`（复用 `engine.analyze`） | `editor-core.test.ts` |
| 执行预览（模拟上下文） | `src/editor/preview.ts`（compile → createContext → evaluateSync，四态返回） | `diagnostics-preview-debug.test.ts` |
| 格式化（自动格式化） | `src/formatter/formatter.ts`（Token 流 + 注释保留的规范空白重排） | `editor-core.test.ts` |
| 调试模式（AST 与执行轨迹） | `src/editor/debug.ts`（`childrenOf` 先序 AST 视图 + Trace 六事件文本化） | `diagnostics-preview-debug.test.ts` |
| §12.2 可视化条件构建器 | `src/editor/conditionBuilder.ts`（spec → 规范源码 → 同一解析/编译链路） | `diagnostics-preview-debug.test.ts` |
| Monaco 接入 | `src/editor/monaco.ts`（语言/配置/Monarch/补全/hover/格式化/markers 薄适配） | `monaco-controller.test.ts` |
| Vue 集成面 | `src/vue/controller.ts`（框架无关状态控制器） | `monaco-controller.test.ts` |

统一入口 `createExpressionEditor({ engine, profile?, expectedType?, expressionId?, maxCompletionItems? })`（`src/service.ts`），公开面见 `src/index.ts`。

## 2. 契约衔接决策（未冻结自由度与实现自选口径）

**E1 纯 TS 服务层 + 宿主注入 Monaco / Vue**：本仓不安装 `monaco-editor`、`vue` 运行时依赖。Monaco 侧只声明所需 API 的最小子集 `MonacoLike`（`languages.register / setLanguageConfiguration / setMonarchTokensProvider / registerCompletionItemProvider / registerHoverProvider / registerDocumentFormattingEditProvider`、`editor.setModelMarkers`），由宿主把真实 `monaco` 命名空间断言传入；Vue 侧只交付 `createExpressionEditorController`（`getState / subscribe / setSource / refresh / dispose`），组件用 `shallowRef + subscribe` 接入。理由：服务层可在 Node / Worker 直接测试（无需 DOM/jsdom），Monaco 与 Vue 的版本升级不波及补全/诊断/hover/格式化的判定逻辑。包依赖仅 `@lowcode-expr/core`（测试 devDependency 为 `@lowcode-expr/functions`）。

**E2 编辑器不拥有引擎**：`engine` 必传且复用宿主同一套 policy / registry / scope / languageVersion——「编辑器里看到的诊断」与「保存后编译的结果」同源；编辑器不调用 `engine.dispose()`。装配期 fail-closed：缺 `parse/compile/validate/analyze/options` 抛 `TypeError`；`profile` 不在六档内、`maxCompletionItems` 非正整数抛 `RangeError`。命名空间清单取 `engine.options.scope.namespaces()`，无 scope 时退化为 `policy.allowedNamespaces`（Schema 视为未声明）。

**E3 诊断映射（不新增码、不改写语义）**：`diagnose` 直接调 `engine.validate(source, { profile, stage:'compile', expectedType?, expressionId? })`，逐条投影 `code / severity / phase / message / params / expected / actual` 原值；`span` 经 `rangeFromSpan` 直接采用 Core 算好的偏移与行列（不二次计算，防口径漂移）。`span` 缺失（归属 none 的码，如 dispose 后的 `ENGINE_DISPOSED`）映射为 `range: null`，不伪造零宽区间；Monaco 适配层对 `range: null` 落 `(1,1)-(1,1)` 零宽 marker。

**E4 补全上下文判定**：只读光标前文本与词法 Token，四类上下文——
- `member`：光标前以 `.` / `?.` 结尾（去尾后按成员链正则回溯根与路径段）→ 沿 `schemaOf(root)` + `schemaTypeAtPath` 解析对象属性；`union` 的 object 腿合并键（同名保留先出现者）；数组/未声明 Schema/未知根返回空列表；
- `pipe`：光标前以 `|>` 结尾 → 只给 `allowedProfiles` 含当前档位的函数（§4.3 管道阶段右值只允许裸函数名）；
- `general`：命名空间 + 当前档位可用函数 + 字面量（`true/false/null/undefined`）+ `await`（仅 `async-read` 档）；
- `none`：字符串 / 模板 / 数字 Token 内、注释内、词法错误片段内、数字后 → 空列表。
每个条目带**替换区间**（当前标识符前缀 `[A-Za-z_$][A-Za-z0-9_$]*`，无前缀时零宽），排序键 `类别优先级:label`（namespace 0 / property 1 / function 2 / variable 3 / keyword 4 / literal 5），总数受 `maxCompletionItems`（缺省 200）截断。

**E5 hover 命中与内容**：光标落在 Token 内或紧贴词尾（`offset === token.end`）命中；恰在两 Token 交界处**左偏取前一枚**（贴词尾直觉）。函数文档全部来自 Registry 的 `FunctionDefinition`（`description / params / returns / category / version / pure / async`），不另存文案；变量沿成员链逐层解析 Schema，未声明路径给 `unknown` 并注明「未在 Schema 中声明」；未注册函数给 `UNKNOWN_FUNCTION` 提示；字面量/字符串/数字/模板/`await` 与常用运算符（`|> ?? && || === !== == != ?. => ! ?`）各有说明，其余标点返回 null；注释内与空白处返回 null。`markdown` 字段可直接喂 Monaco Hover。

**E6 格式化策略（Token 流，不做 AST 重打印）**：先 `engine.parse`，存在 error 级诊断时**原样返回**并携带诊断（半成品输入不格式化）；否则对 `lex` Token 流与间隙注释做规范空白重排：
- 字面量原文（字符串转义/数值写法/模板）与注释逐字保留，语义零改写；输出为确定的**单行规范形式**；
- 行注释保留并强制换行（换行后不缩进）；块注释按原子操作数处理，两侧留空格；
- 三元 `? :` 与对象键 `: ` 用「括号深度 + 三元栈」区分（`cond ? a : b` vs `{ a: 1 }`）；一元 `+/-/!` 由前一枚 Token 判定（`a * -b`、`- -a` 不粘连）；
- 幂等（`format(format(x)) === format(x)`）且格式化前后 Token 序列逐字一致（测试机器判）。

**E7 面板数据源**：变量面板把 `namespaces + schemaOf` 深度优先展开为 `path / type / optional / readonly / depth / hasChildren`，深度上限 8、总量上限 2000（防病态 Schema 拖垮编辑器）；数组只显示元素类型不展开下标，union 的 object 腿合并键，未声明 Schema 只给根条目（`unknown`）。函数面板按 `allowedProfiles.includes(profile)` 过滤并保留注册顺序，`groupFunctionsByCategory` 按首次出现顺序分组。依赖分析直接调 `engine.analyze`，`ok` 判据为诊断无 error（失败时 `engine.analyze` 返回保守空结论，不把空依赖误报为「无依赖」）。

**E8 执行预览（显式模拟上下文，fail-closed）**：`preview(source, { grant, scope, traceId?, tenantId? })` 走 `engine.compile → engine.createContext → engine.evaluateSync`，不复制求值器、不绕过 Capability/预算；**不内置默认放行 grant**，grant / scope 必须由宿主显式传入。返回四态：`compile-error`（带诊断）/ `context-error`（带 `ExpressionError`，如租户不一致的 `CONTEXT_INVALID`）/ `ok`（`value` + `trace` + `stats`）/ `runtime-error`（`error` + `trace` + `stats`）。`traceId` 缺省 `'editor-preview'`（只作日志关联键）；`tenantId` 缺省取 `grant.tenantId`。仅同步求值（`evaluateSync`）。

**E9 调试视图**：`debug(source, input?)` 的 AST 来自 `engine.parse`，按 `childrenOf` 先序展平为 `{ id, kind, depth, path, spanText, summary }`（`path` 根为 `'0'`，子节点追加 `.i`），并生成缩进文本 `astText`；诊断取完整 `diagnose`（语义错误也在内）。给了 `input` 时复用 `preview` 的 `ExecutionTrace`，六类事件（read/eval/call/callback/deny/exit）逐条渲染为 `[i] …` 行并汇总 `traceText`；语法错误时 `ast: []`、`astText: ''`，诊断非空。

**E10 可视化条件构建器**：`conditionSpecToSource(spec)` 是纯函数：比较叶子 → `path op literal`（字符串 `JSON.stringify` 转义、数字必须有限、布尔/null 字面量）；`group` → ` && ` / ` || ` 连接，**不同组合符的多元素子组加括号、同组合符扁平、单元素组不加括号**。路径仅允许点分标识符（`page.user.age`），运算符限定 `== != === !== < <= > >=`；非法 spec 在装配边界 fail-closed：类型错 `TypeError`、取值越界 `RangeError`。`buildCondition` 把生成的源码交给 `engine.parse`（AST）+ `engine.validate`（完整诊断），与代码编辑器共用同一解析/编译链路，不另造条件 AST。

**E11 控制器状态口径**：状态对象每次更新整体替换（`{ source, diagnostics, dependencies, variables, functions, version }`），旧快照不被改写；`setSource` 同值不通知、不同值重算诊断与依赖并递增 `version`；`refresh` 强制重算全部派生数据；`subscribe` 返回取消函数；`dispose` 清空订阅且之后 `setSource/refresh` 为空操作（不拥有 engine，不 dispose 它）。

**E12 Monaco 适配细节**：语言 ID 缺省 `expression-dsl`（扩展名 `.expr`），markers owner 缺省同语言 ID；语言配置含 `//`、`/* */` 注释与括号自动闭合；Monarch 关键字/字面量取自 Core `RESERVED_WORDS`（`true/false/null/undefined` 归 `keyword.literal`，其余归 `keyword`），注释/字符串/模板各有状态；补全 `triggerCharacters` 为 `. 空格 ( [ , |`；格式化 provider 仅 `changed` 时返回全文编辑；`CompletionItemKind` 与 `MarkerSeverity` 优先读 `monaco` 命名空间上的表，缺失时回退内置数值（Function 1 / Module 7 / Property 8 / Keyword 16 / Value 12 / Variable 4；Error 8 / Warning 4 / Hint 1）。`refreshDiagnostics(model)` 由宿主在模型内容变化时调用（本层不自动订阅 `onDidChangeModelContent`）。`dispose` 释放全部注册且幂等。

## 3. 携带的已知缺口（登记待排）

1. **模板插值槽内不细分**：词法层把模板整体作为单枚 `template` Token（§4.2.4 槽由 Parser 重入词法），高亮整枚按字符串、槽内不提供补全/hover（避免在字符串内误触发）；后续可复用 Core 的槽区间重入词法补齐。
2. **格式化仅单行规范形式**：不做长行折行、缩进宽度配置与对象多行展开；行注释后不缩进。Token 序列与语义保持不变（E6）。
3. **执行预览仅同步**：`evaluateSync` 路径；`async-read` 档的异步函数预览未接 `evaluateAsync`（会得到运行期 `ASYNC_NOT_ALLOWED`）。
4. **Monaco 诊断刷新需宿主驱动**：未自动挂 `onDidChangeModelContent`（避免对 `MonacoLike` 提出更多 API 要求）；宿主在内容变化时调 `binding.refreshDiagnostics(model)`。
5. **Vue 仅框架无关控制器**：未交付 `.vue` 组件 / 组合式函数（不引入 Vue 运行时依赖，E1）。
6. **补全与 hover 的增强项**：补全不含 lambda 形参变量、代码片段（snippet）与 `|>` 后的自动补 `(`；hover 不含示例代码（`FunctionDefinition` 无 examples 字段）。
7. **编辑器不读 grant**：函数面板按 Profile 过滤而非按 Capability 授权过滤；授权差异在预览/运行时由 `ACCESS_DENIED` 体现（E8）。
8. **ADR-0004 §3 既有缺口原样携带**（F-82、argumentTypeOk object 腿、Dependency Cache 无独立载体等）。

## 4. 验证口径与实测数字（2026-12-16）

- 新包：`packages/expression-editor`（`@lowcode-expr/editor` 0.1.0），已登记根 `workspaces`、`tsconfig.build.json`、根 `test` 脚本与 `package-lock.json`；`node_modules/@lowcode-expr/editor` 工作区链接。
- 测试：**41/41 通过**（`editor-core.test.ts` 9 + `completion.test.ts` 8 + `hover.test.ts` 5 + `diagnostics-preview-debug.test.ts` 10 + `monaco-controller.test.ts` 9）。
- 全仓终态：**521/521 绿，EXIT=0**（core 135 + functions 8 + adapter 105 + worker 24 + **editor 41** + testkit 208）；`npm run build` 零错误。
- 设计文档基线未动（3828 行 / 395,032 字节 = F-80 版）。全部改动未提交（本目录非 git 仓库），等用户审。
