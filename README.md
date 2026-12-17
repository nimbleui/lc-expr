# lc-expr

低代码平台企业级表达式引擎：TypeScript 实现的自定义 DSL，包含词法/语法分析、AST 编译与静态分析、同步/异步解释执行、能力授权、资源预算、隔离 Worker、服务端运行时、编辑器服务层与四端一致性验证。

设计契约见根目录《[低代码平台企业级表达式引擎设计方案.md](./低代码平台企业级表达式引擎设计方案.md)》，本仓库是其 TypeScript 参考实现。

## 特性

- **受控 DSL**：只做表达式与受控语句块，基于 AST 解释执行，不使用 `eval` / `new Function` / `with`。
- **语言能力**：字面量、运算符、管道 `|>`、箭头函数（一等值）、`const` / `let` 绑定、块语句与 `return`、`while` 循环、`throw` / `try` / `catch`、递归函数、模板字符串、可选链、空值合并与受控异步。
- **静态分析**：类型推导、纯度判定、作用域与遮蔽检查、依赖追踪。
- **安全与治理**：能力授权（命名空间 / 函数 / 属性路径）、危险键防护、步数/时间/深度预算、多租户隔离、执行审计。
- **多端一致**：浏览器主线程、Node、Web Worker、服务端四端执行结果逐字段差分比对。
- **完整工具链**：标准函数库（清单驱动注册）、平台适配层、编辑器服务层（高亮/补全/悬浮/格式化/诊断/预览/调试）、服务端运行时与文档站。

## 仓库结构

```
packages/
  expression-core/          @lc-expr/core         核心引擎：词法/语法/AST/编译/执行/安全/缓存
  expression-functions/     @lc-expr/functions    标准函数库（functions.manifest.json 为唯一权威清单）
  expression-adapter/       @lc-expr/adapter      低代码平台适配层：页面/组件/事件/API/表单/配置/治理
  expression-worker/        @lc-expr/worker       隔离计算：Worker 协议、入站复校与宿主
  expression-editor/        @lc-expr/editor       表达式编辑器服务层（框架无关）
  expression-server/        @lc-expr/server       服务端运行时与指标采样
  expression-consistency/   @lc-expr/consistency  四端一致性差分矩阵
  expression-testkit/       @lc-expr/testkit      语义 golden vectors 与一致性断言工具
apps/
  docs/                     @lc-expr/docs          Vue 3 + Vite 文档站与表达式实验台
docs/adr/                                          ADR-0001 ~ ADR-0012 架构决策记录
scripts/                                           构建资产拷贝脚本
```

## 快速开始

要求 Node.js 22+。

```bash
# 安装依赖（npm workspaces）
npm install

# 构建全部子包（tsc -b 并拷贝 functions.manifest.json）
npm run build

# 运行全部测试（当前 621 个用例）
npm test

# 启动文档站与表达式实验台
npm run dev -w @lc-expr/docs
```

文档站生产构建：`npm run build -w @lc-expr/docs`。

## DSL 示例

```text
// 管道与高阶函数
page.rows |> filter(r => r.age >= 18) |> map(r => r.name)

// const 绑定与函数值
const total = page.price * page.quantity; formatNumber(total, 2)
const adult = r => r.age >= 18; countIf(page.rows, adult)

// let、块语句与 while
{ let s = 0; let i = 0; while (i < 5) { s = s + i; i = i + 1 }; return s }

// 异常与递归
try { throw page.user.age } catch (e) { return e + 1 }
const fact = x => x <= 1 ? 1 : x * fact(x - 1); fact(5)
```

## 文档

- [低代码平台企业级表达式引擎设计方案](./低代码平台企业级表达式引擎设计方案.md)（实施契约）
- [设计方案审计报告](./表达式引擎设计方案-审计报告.md)
- [设计方案复审报告](./表达式引擎设计方案-复审报告.md)
- [第六轮复审报告](./表达式引擎设计方案-第六轮复审报告.md)
- 架构决策记录：[ADR-0001 ~ ADR-0012](./docs/adr)
- 在线文档站：`apps/docs`（API 文档、标准函数库、DSL 语法速查、错误码、表达式实验台）

## 开发约定

- TypeScript 7.0.2，`module` / `moduleResolution` 统一为 `nodenext`，`strict` 开启。
- 包管理使用 npm workspaces；包 scope 统一为 `@lc-expr/*`。
- 构建产物（`dist`、`dist-test`、`*.tsbuildinfo`）不入库。
- 新增或调整语义时需同步：实现、测试、编辑器适配、文档站与 ADR 记录。
