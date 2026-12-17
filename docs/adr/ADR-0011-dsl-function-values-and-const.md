# ADR-0011：DSL 函数值与 const 声明（一期）交付范围与契约衔接决策

日期：2026-12-16
状态：已实施（待用户审）
依据：实施契约 §4.2.2（保留字与遮蔽）、§4.3（Pratt Parser 优先级契约）、§4.4（AST 节点契约与形状表）、§4.5.3（纯度推导）、§6.5（lambda 协议）、§7.2.3（危险键与值模型）、§9.1 规则 6（函数/承诺腿不进值域）、§9.2（类型推导）、§14.1（七类版本递增判据）。
承接：ADR-0001（一期范围）、ADR-0010（DSL 版本迁移）。

## 1. 背景与范围

用户提出「加一个函数类型，让函数成为一等值，并支持 const/let」。一期只做两件事，不做 `let` 重赋值、块语句、循环、异常（它们是纯度与静态分析的分水岭，留待后续单独立项）：

1. **函数值**：箭头函数成为一等值——可绑定（`const f = x => x * 2`）、传参、返回（`const make = x => y => x + y`）、调用（`f(3)` / `(x => x)(1)` / `make(1)(2)`）。
2. **const 声明表达式**：`const name = value; body`。解析为右结合前缀表达式 `Let(name, value, body)`，`value` 只求值一次，绑定在 `body` 内可见、在 `value` 内不可见（天然禁止自引用/递归）。

不新增错误码（仍 53 个），不改变既有错误码的 phase 与 span 归属。

## 2. 语法与词法

| 项 | 决策 | 落点 |
|---|---|---|
| `const` | 加入 `RESERVED_WORDS`（保留字），不可作标识符/参数名 | `lexer/lexer.ts` |
| `=` / `;` | 加入 `PUNCTS`，排在两字符标点（`=>`、`==` 等）之后，最长匹配不受影响 | 同上 |
| 声明形态 | `const` `ident` `=` `expression` `;` `expression`，优先级同最低（作为前缀吞到表达式尾） | `parser/parser.ts` `parseConst` |
| 链式声明 | `const a = 1; const b = 2; a + b` 右结合为 `Let(a, Let(b, a+b))` | 同上 |

**C1 为什么是表达式而不是语句**：DSL 没有语句与 ASI（§4.2.5），把 `const` 做成前缀表达式可以让它出现在任何表达式位置（括号内、lambda 体内、箭头值、对象值等），无需引入语句列表、块作用域与分号插入规则；代价是续体必须是一个表达式，这正好与「一期不做块语句」一致。

**C2 注册函数实参位写箭头仍报 `LAMBDA_NOT_ALLOWED`**：冻结金样 `semantics.vectors.json` 的 `ERR-lambda-position` 把 `isEmpty(x => x)` 冻结在 `LAMBDA_NOT_ALLOWED`。函数虽是值，但注册函数的实参位按声明签名校验，不隐式接受箭头字面量；高阶位既可写箭头字面量，也可传已绑定的函数值（`const f = x => x; isEmpty(f)` 合法）。高阶位传非箭头且静态可定为非函数 → `TYPE_MISMATCH`。

## 3. AST 契约

- 新增第 14 种节点 `LetNode { kind:'Let'; name:string; value:ExpressionNode; body:ExpressionNode }`；`NodeKind` / `ALL_NODE_KINDS` / `ExpressionNode` 联合 / `NodeRequiredFields` / `NodeOfKind` / `NodeChildFields` 六处同步。
- `childrenOf(Let)` = `[value, body]`（求值序，与附录 A.8 同源；`name` 是标量绑定名，不进子节点序列）。
- `parseNode` 增加 `Let` 分支：精确键集 `['kind','id','span','name','value','body']`，`name` 非空字符串，`value`/`body` 递归校验；失败报 `ARTIFACT_INVALID`（`details.kind='Let'`）。
- `serializeAst` 增加 `Let` 分支。

## 4. 类型系统与静态分析

**C3 值位置的箭头推导为 function 类型**：`walkArrowValue` 推导 `{ kind:'function', params:[unknown…], returns }`，并登记进 `analyze` 内的 `dslFunctionTypes` 集合。§9.1 规则 6 的收尾检查改用 `hasForeignSignatureLeg`：Schema 声明的 function/promise 腿流进推断结果仍拦（`locus='inferredType'`），DSL 箭头自己产出的函数值放行（继续下钻 params/returns 拦嵌套的外来函数腿）。`expectedType` 与 `schema` 两面仍用 `hasSignatureOnlyLeg`。

**C4 返回类型为 union 时保守记 unknown**：箭头形参无类型标注，默认 `unknown`；体内 `x + 1` 的 `number|string` 并集是「参数不定」的产物而非静态结论。若原样带出，调用点 `f(1) * 2` 会被 `walkBinary` 当成「已知非全 number」误报 `TYPE_OPERATOR_ERROR`（违反 §1.3「不确定必须放行给运行期判定」）。故 `walkArrowValue` 在 `bodyType.kind === 'union'` 时把 `returns` 记 `unknown`；primitive/array/object 等照常带出。

**C5 遮蔽规则与箭头形参同源（§4.2.2）**：`const` 绑定名禁与已注册命名空间同名、禁与任一层外层绑定同名（含 NFKC/大小写折叠冲突），报 `SEM_AMBIGUOUS_BINDING`；与注册函数同名允许（局部绑定优先，与运行期 `lookup` 同序）。

**C6 调用分叉**：`walkCall` 中 callee 为 `Identifier` 时先查局部绑定（`lookupParam`），命中走闭包调用（`callableOf` 取签名）；未命中才查 Registry。其余 callee 形态（箭头字面量、调用结果、条件表达式等）先 `walk` 再 `callableOf`。静态可定且不可调用 → `TYPE_MISMATCH 'value is not callable'`（span 归 callee）；`unknown`/`any` 放行给运行期。`Member` callee 保持 `UNKNOWN_FUNCTION`。

**C7 纯度**：`const` 与函数值不引入新的不纯原因；lambda 体内禁 `await` 与 async 调用（`inLambda` 层，§6.5 规则 7）照旧生效；纯度传递 `propagateLambdaPurity` 从 `walkCall` 提取为公共段，值位置箭头同样传递 `lambda:<NodePath>`。

## 5. 解释器与值模型

**C8 闭包句柄是原子值**：箭头求值返回 `LambdaHandle`（`brandHandle` Symbol + `nodeId`），`lambdaBindings` 记录 `{ node, env, spec: null, … }`；`spec === null` 表示函数值闭包（无高阶契约）。值模型五处配套：

| 位置 | 决策 |
|---|---|
| `validateValue` | `brandHandle in obj` → 原子放行（不可由 DSL 构造、不含用户数据、不可解构；伪造品牌对象调用时查不到绑定会落 `LAMBDA_NOT_ALLOWED`） |
| `tagToType` | 句柄映射为 `{ kind:'function', params:[], returns: unknown }` |
| `argumentTypeOk` | 句柄只匹配 `function` 腿或含 function 腿的 union |
| `accessorGet` | 对函数值取成员 → `UNSPECIFIED_SEMANTICS`（`route:'access'`，`leftType:'function'`） |
| `accessorHas` | 对函数值 `has` 返回 false |

**C9 闭包调用走独立通道 `evalClosureCall`**：无注册元数据、无 `LambdaSpec`；元数必须相等（不等报 `INVALID_ARGUMENT`，span 取多余/缺失实参或 callee）；非句柄或被调值非函数 → `UNSPECIFIED_SEMANTICS`（execute，`route:'call'`）；`ctx.budget.consumeFunction(1)` 计费；实参绑定 `origin: null`；形参绑定 `env` 取闭包创建时的词法环境。

**C10 `Let` 求值携带 origin**：`const u = page.user; u.name` 的绑定保留 `value` 的 `origin`，授权与依赖路径继续沿绑定传递。

**C11 高阶位接收函数值**：`evalCall` 的 lambda 位若实参是闭包句柄（`spec === null`），按其 `node`/`env` 重新包装成带 `LambdaSpec` 的句柄，再交给 `executeHigherOrder`；`lambdaInvoker.invoke` 拒绝 `spec === null` 的句柄（`LAMBDA_NOT_ALLOWED`）。

## 6. 版本与测试

按 §14.1 递增判据：

| 版本 | 旧 → 新 | 依据 |
|---|---|---|
| `compilerVersion` | 1.1.0 → **1.2.0** | 语法面新增 `const`/`=`/`;` 与第 14 种节点 `Let`；值位置箭头由报错改为类型推导（Minor） |
| `runtimeVersion` | 1.0.0 → **1.1.0** | 新写法可得出结果（旧写法结果不变），按「任一表达式的结果可能变化」升位 |
| `coreApiVersion` | 1.1.0 → **1.2.0** | 公共类型面新增导出 `LetNode` 与 `NodeKind` 成员 |
| `coreVersion` | 0.2.0 → **0.3.0** | 包发布版本聚合升位；7 个包的 `@lowcode-expr/core` 钉版与 lockfile 同步 |

测试新增：`packages/expression-core/test/const-function-values.test.ts`（19 用例：词法/语法、AST 契约、求值/作用域/遮蔽、函数值绑定调用传参返回、运行期拒绝码、纯度、类型推导、condition Profile、产物往返、外部 AST 形状校验）与 `packages/expression-editor/test/const-function-values.test.ts`（5 用例：高亮/补全、悬浮、格式化幂等、诊断与预览、调试视图）。全仓库 600 用例通过（含四端一致性 207 条金样向量，`ERR-lambda-position` 保持 `LAMBDA_NOT_ALLOWED`）。

编辑器配套：`formatter` 把 `=` 当二元运算符、`;` 前不留空格并进入一元触发集；`hover` 增加 `const` 与 `=`/`;` 说明并更新 `=>` 说明；`completion` 一般标识符位增加 `const` 关键字；`debug.summarizeNode` 增加 `Let name = …; …`。

文档站：`SyntaxPage.vue` 新增「const 声明与函数值」章节、更新语言边界规则表与常见错误表；`examples.ts` 增加 `const-read` / `const-fn` 两例；`errorDescriptions.ts` 更新 4 条说明；`HomePage.vue` 与 `CustomFunctionsPage.vue` 修正「只接受箭头/函数不是一等值」类表述并说明与宿主自定义函数的分工。

## 7. 非目标（留待后续）

- `let` 重赋值、块语句、循环、异常、提前返回；
- 递归（值侧绑定不可见即禁止自引用，递归需后续显式机制）；
- 函数值的成员/属性协议、类型标注语法、模式匹配。

## 8. 契约衔接提示

实施契约 §4.2.2 保留字全集、§4.4 `NodeKind` 表、附录 A.8 求值顺序表尚未写入 `const` / `Let`（本 ADR 是本次增量的事实记录）；后续若把本特性回写进实施契约，需按 §14.2 Minor 变更流程同步这三处与 §9.1 规则 6 的措辞。
