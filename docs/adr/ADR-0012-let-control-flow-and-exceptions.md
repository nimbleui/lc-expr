# ADR-0012：let 可变绑定、块语句、while 循环、异常与函数值属性协议（1.3.0）

日期：2026-12-17
状态：已实施（待用户审）
依据：实施契约 §1.3（留白规则）、§4.2.2（保留字与遮蔽）、§4.3（Pratt Parser 优先级）、§4.4（AST 节点契约与形状表）、§4.5.3（纯度推导）、§6.5（lambda 协议）、§7.2.2（SafeObjectAccessor）、§7.4（预算）、§9.1 / §9.2（值模型与类型推导）、§13.2（错误载荷）、§14.1（七类版本递增判据）。
承接：ADR-0011（函数值与 const 声明）。

## 1. 背景与范围

ADR-0011 的一期交付只做了函数值与 `const` 声明，明确把 `let` 重赋值、块语句、循环、异常、递归与函数值属性协议留待后续。本轮（1.3.0）一次补齐这些能力，同时守住防滑坡边界：

1. **`let` 可变绑定与赋值**：`let name = value; body`；赋值表达式 `target = value`（目标只允许简单标识符，右结合，优先级 5 为全表最低）。
2. **块语句与 `return`**：`{ 语句; ...; return expr }` 折叠为 `Let` / `Var` / `Seq` 组合；`return` 必须是块的最后一条语句，`throw` 同样可作为块尾终止。
3. **`while` 循环**：`while (test) { 循环体 }`，循环体不要求 `return`，结果恒为 `undefined`，受步数/超时预算约束。
4. **`throw` / `try` / `catch`**：`try { ... } catch (e) { ... }` 只捕获表达式级 `throw`；`catch` 绑定不可变、类型 `unknown`。
5. **递归函数**：`const f = x => ... f(x - 1)` 与 `let` 同形；仅当声明值侧是箭头字面量时允许自引用。
6. **函数值属性协议**：只读 `length`（形参个数）与 `name`（绑定显示名）；其余属性静态与运行期均按留白规则拒绝。

**明确不做**：`if` / `for` / `for..of` / `switch` / `break` / `continue`、`let` 进入 `RESERVED_WORDS`、类/原型/`this`/模块、异常对象的宿主语义（`Error` 实例、堆栈外泄）、函数值 `call`/`apply`/`bind` 等属性。不新增错误码（仍 53 个）。

## 2. 词法与语法

| 项 | 决策 | 落点 |
|---|---|---|
| `let` / `while` / `try` / `catch` | **上下文关键字**（不加入 `RESERVED_WORDS`）：`let` 后随 ident 时按声明解析；`while` 后随 `(` 时按循环解析；`try` 后随 `{` 时按 try/catch 解析；`catch` 仅出现在 `try` 块之后。旧标识符用法（`let + 1`、`{ let: 1 }`）保持合法 | `parser/parser.ts` |
| `return` / `throw` / `const` | 已是保留字（`RESERVED_WORDS` 冻结表内）；`return` 只在块内合法，顶层出现报 `LEX_RESERVED_WORD` | `lexer/lexer.ts` |
| 赋值 `=` | 新增 `ASSIGN_PREC = 5`（低于管道 6 与三元 7），右结合；目标只允许 `Identifier`，否则 `PARSE_UNEXPECTED_TOKEN 'invalid assignment target'` | `parser/parser.ts` |
| 子表达式边界 | 既有 `parseExpression(6)` 改为 `parseExpression(ASSIGN_PREC)`，使赋值可出现在实参/数组/对象/括号/箭头体等位置；**三元 alternate 保持 `parseExpression(TERNARY_PREC)`**，避免把 `|>` 吸入分支（冻结金样 `PREC-cond-pipe`） | 同上 |
| 块 vs 对象字面量 | `isBlockStart()` 看 `{` 后两枚 Token：`const/return/throw` 关键字且非 `key:`、或「标识符 + 非 `:`」→ 块；其余（`{}`、`{ a: 1 }`、`{ let: 1 }`、字符串/数字/计算键）仍走对象字面量 | 同上 |
| 顶层语句序列 | `parseProgram()` 与 `parseBlock` 同套折叠：`const`/`let` 声明为语句、表达式语句以 `;` 分隔、末位表达式为续体；`const a = 1; const b = 2; a + b` 产出与 1.2.0 完全相同的嵌套 `Let` 树 | 同上 |
| 块语句 | `parseBlock(requireReturn)`：普通块与 try/catch 块要求 `return`/`throw` 收尾（`requireReturn=true`）；循环体不要求（`false`，空体折叠为 `Literal undefined`）；`return` 后若还有语句报 `PARSE_UNEXPECTED_TOKEN` | 同上 |

**D1 为什么块折叠为 Let/Var/Seq 而不新增 Block/Return 节点**：新增 6 个节点已使 `NodeKind` 从 14 扩到 20；再引入 Block/Return 会让 `childrenOf`、`parseNode`、序列化、分析器、解释器、编辑器摘要六处继续膨胀，而块语义（顺序求值 + 词法作用域 + 尾值）恰好由既有 `Let`/`Var`（作用域与绑定）与 `Seq`（顺序求值丢弃前值）完整表达，`return` 只是「块尾表达式」的语法标记。

**D2 顶层为什么是语句序列**：1.2.0 的顶层是单个表达式，`const` 通过前缀嵌套实现链式声明；引入赋值语句后 `let x = 1; x = x + 1; x` 无法用单个表达式表达。把顶层改为语句序列后，旧声明写法产出的 AST 与 1.2.0 完全一致（右结合嵌套 `Let`），同时 `x = x + 1; x` 自然折叠为 `Seq(Assign, x)`。

**D3 `let` 不进保留字表**：`let` 在 1.2.0 及更早的表达式里可以作为普通标识符（虽然通常未绑定），把它加入保留字会改变旧表达式的诊断（`SEM_UNKNOWN_IDENTIFIER` → `LEX_RESERVED_WORD`）。用「后随 ident」这一两枚 Token 前瞻即可无歧义区分声明与标识符；`while`/`try` 同理。`catch` 只在 `try` 块后由 `parseTry` 显式消费，不作表达式前缀。

**D4 三元分支与赋值的优先级**：`?:` 的 alternate 使用 `TERNARY_PREC`（7），因此 `a ? b : c = d` 不会把 `= d` 吸进 alternate（需括号）；consequent 使用 `ASSIGN_PREC`。这是为了不破坏冻结金样中 `true ? 1 : 2 |> toString` = `"1"` 的既有解析（管道优先级 6 低于三元 7）。

## 3. AST 契约

- 新增 6 种节点（`NodeKind` / `ALL_NODE_KINDS` 共 20 种）：
  - `VarNode { kind:'Var'; name:string; value:ExpressionNode; body:ExpressionNode }`（与 `LetNode` 同形，语义为可变绑定）
  - `AssignNode { kind:'Assign'; name:string; value:ExpressionNode }`
  - `SeqNode { kind:'Seq'; first:ExpressionNode; second:ExpressionNode }`
  - `WhileNode { kind:'While'; test:ExpressionNode; body:ExpressionNode }`
  - `TryNode { kind:'Try'; body:ExpressionNode; catchName:string; handler:ExpressionNode }`
  - `ThrowNode { kind:'Throw'; value:ExpressionNode }`
- `NodeRequiredFields` / `NodeOfKind` / `NodeChildFields` / `childrenOf` / `serializeAst` / `parseNode` 六处同步；子节点序即求值序：`Var:[value,body]`、`Assign:[value]`、`Seq:[first,second]`、`While:[test,body]`、`Try:[body,handler]`、`Throw:[value]`。
- `parseNode` 精确键集校验：`Var` 键 `['kind','id','span','name','value','body']`（`name` 非空）；`Try` 键含 `catchName`（非空）；子层错误按既有口径逐层改写为父节点字段。
- 公共类型面补导出 `LetNode`（1.2.0 遗漏）与 6 个新节点类型。

## 4. 类型系统与静态分析

- **作用域与可变性**：`Scope` 增加 `mutables: ReadonlySet<string>`，仅 `let`（`Var`）登记；`const`、箭头形参、catch 绑定均不可变。`lookupBinding` 同时返回 `{ type, mutable }`。
- **绑定名遮蔽**：`checkBindingName` 从 `Let` 分支提取，供 `Let`/`Var`/`Try` 共用——禁与命名空间同名、禁与任一层外层绑定同名（含大小写折叠），报 `SEM_AMBIGUOUS_BINDING`。
- **赋值检查**（`Assign`）：
  - 未解析目标沿用 `SEM_UNKNOWN_IDENTIFIER`（命名空间根 hint `namespace-as-value` 消息 'namespace root cannot be assigned'）；
  - 目标不可变 → `UNSPECIFIED_SEMANTICS`（`semantic`，`route:'construct'`，`construct:'Assign'`，`basis:'static'`）；
  - 目标可变且两侧静态可定、不可赋值 → `TYPE_MISMATCH 'assignment type incompatible with binding type'`（span 归右值）。
- **`let` 初值为 null/undefined**：绑定类型记 `unknown`，避免 `let x = null; x = 1` 被误报类型不符。
- **递归**：`Let`/`Var` 的值侧为 `ArrowFunction` 时，在 `[...scopes, selfScope]` 中分析（`selfScope` 预置同名 `UNKNOWN` 绑定），允许体内解析到自身；普通值自引用仍走未解析标识符。
- **新节点推导**：`Seq` 取 `second`；`While` 恒 `primitive undefined`；`Try` 取 `body` 与 `handler` 的并集；`Throw` 返回 `UNKNOWN`。
- **函数值属性协议**：`Member` 分支在局部绑定类型为 `function` 时，静态键 `length` → `NUMBER`、`name` → `STRING`，其余键 `unspecified('access', …)`（`type` 阶段）；`(x => x).name` 这类非标识符根不静态判定，运行期由 accessor 协议处理。

## 5. 解释器与值模型

- **`Binding.mutable`**：`Env` 每层 `Map<string, Binding>` 的绑定带 `mutable`；只有 `let` 写 `true`。`Assign` 用 `findBinding` 定位所在层并**原地替换**该层 Map 里的 Binding 对象，闭包捕获同一张 Map，因此外层重赋值对已创建闭包可见（`let x = 1; const f = () => x; x = 2; f()` = 2）。对不可变/未解析目标运行期兜底报 `UNSPECIFIED_SEMANTICS`（`execute`，`basis:'dynamic'`）。
- **递归**：`Let`/`Var` 的值侧为箭头时，先在新建 scope 中占位绑定，再以 `[...env, scope]` 求值箭头（闭包捕获的环境已含 scope），回填真实句柄后求 body。
- **`Seq` / `While`**：`Seq` 先求 `first` 丢弃结果再求 `second`；`While` 每轮 `test` 经 `toTruth`（A.1）判定、`body` 求值丢弃，二者均经 `evalNode` 统一控制点（步数、超时、取消、深度、授权、值校验），超限抛 `EXECUTION_LIMIT`。
- **`DslThrow` 信号**：`throw` 求值后抛内部 `DslThrow(value)`（**不是** `ExpressionError`）；`evalNode` 的 catch 对 `DslThrow` 原样上抛、不归因、不记 deny；`Try` 只捕获 `DslThrow` 并在新层绑定 `catchName`（不可变、`origin:null`），其余异常（越权、预算超限、参数/类型拒绝）原样穿透。未捕获的 `DslThrow` 在驱动收口 `fail()` 转成 `RUNTIME_ERROR`（`execute`），`details` 只记 `{ thrownType: valueTag(value) }`，不外泄被抛值原文；lambda 回调体内未捕获的 `throw` 同样在 `lambdaInvoker.invoke` 收口为 `RUNTIME_ERROR`（附带 `callbackIndex`）。
- **函数值属性协议**：`accessorGet` 增加可选解析器参数 `functionProperty?: (target, key) => ExpressionValue | null`，解释器传入基于 `lambdaBindings` 的实现：`length` → `node.params.length`、`name` → `displayName`；其余键返回 null 后仍按留白规则报 `UNSPECIFIED_SEMANTICS`（`route:'access'`，`leftType:'function'`）。`assertSafeKey` 仍在协议之前，危险键优先报 `UNSAFE_PROPERTY`。`LambdaBinding.displayName` 初始为空串，经 `const`/`let` 绑定或赋值到标识符时首次写入绑定名，别名保留首个名字；匿名立即调用 `(x => x).name === ''`。`accessorHas` 保持对函数值返回 false。

## 6. 版本与测试

按 §14.1 递增判据：

| 版本 | 旧 → 新 | 依据 |
|---|---|---|
| `compilerVersion` | 1.2.0 → **1.3.0** | 语法面新增 let/赋值/块/while/try/catch/throw 与 6 个 AST 节点；新增赋值静态检查、递归自引用放行与函数属性协议（Minor） |
| `runtimeVersion` | 1.1.0 → **1.2.0** | 新写法可得出结果（旧写法结果不变），按「任一表达式的结果可能变化」升位 |
| `coreApiVersion` | 1.2.0 → **1.3.0** | 公共类型面补导出 `LetNode` 并新增 6 个节点类型；`accessorGet` 增加可选参数 |
| `coreVersion` | 0.3.0 → **0.4.0** | 包发布版本聚合升位；7 个包的 `@lowcode-expr/core` 钉版与 lockfile 同步 |

测试新增：`packages/expression-core/test/control-flow-and-let.test.ts`（15 用例：词法/上下文关键字兼容、顶层/块解析形态、AST 契约与子节点序、语法错误、let/赋值/块/闭包捕获、赋值静态检查、while 与预算、try/catch 与未捕获 throw、catch 不吞引擎拒绝、递归与深度预算、函数值属性协议、产物往返、外部 AST 形状校验）与 `packages/expression-editor/test/control-flow-and-let.test.ts`（6 用例：高亮、补全、悬浮、格式化幂等、诊断与预览、调试视图）。全仓库 621 用例通过（含四端一致性金样向量与 `ERR-lambda-position`）。

编辑器配套：`highlight` 识别上下文关键字并新增 `;` 标点分类、Monarch 语法补充 `let/while/try/catch` 着色；`formatter` 为 `while (`/`catch (` 留空格；`hover` 增加 `let/while/try/catch/return/throw` 说明并更新 `=`/`;`/`=>` 文档；`completion` 增加 `let/while/try/return/throw` 关键字补全；`debug.summarizeNode` 增加 6 个新节点摘要。
