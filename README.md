# lc-expr

面向低代码平台的企业级表达式引擎：用 TypeScript 实现的自定义 DSL，提供解析、静态分析、受控执行、能力授权、资源预算与跨端一致性验证。

本仓库是实施契约《[低代码平台企业级表达式引擎设计方案.md](./低代码平台企业级表达式引擎设计方案.md)》的参考实现，采用 npm workspaces 管理多包，所有子包统一发布在 `@lc-expr` scope 下。

## 项目简介

低代码平台里的表单联动、页面绑定、事件条件、API 参数映射、流程分支等逻辑，如果直接使用 JavaScript 字符串求值，会面临安全、性能、可治理性和跨端一致性等风险。lc-expr 用一套**受控 DSL + AST 解释器**解决这些问题：

- 表达式只能访问平台显式授权的命名空间、函数与属性路径，不能接触宿主环境；
- 编译期给出结构化诊断与类型推导，运行期统一返回 `Result`，不抛裸异常；
- 每次执行都受步数、耗时、深度等预算约束，可审计、可追踪、可调试；
- 同一份表达式在浏览器主线程、Node、Web Worker、服务端四端执行结果逐字段一致。

## 核心特性

**语言能力**

- 字面量、算术/比较/逻辑运算符、条件表达式 `?:`、空值合并 `??`、可选链 `?.`、模板字符串；
- 管道 `|>` 与高阶函数（`map` / `filter` / `reduce` / `sortBy` / `groupBy` / `countIf` 等）；
- 箭头函数是一等值：可绑定、传参、返回、调用，支持递归与只读属性 `length` / `name`；
- `const` / `let` 绑定与赋值、块语句 `{ ...; return expr }`、`while` 循环、`throw` / `try` / `catch`；
- 受控异步（仅 `async-read` Profile）。

**静态分析与安全**

- 编译期类型推导、纯度判定、作用域与遮蔽检查、依赖追踪；
- 能力授权：命名空间、函数白名单、属性路径 glob 规则、租户与策略版本绑定；
- 危险键防护（`__proto__` / `constructor` / `prototype` 及同形变体）；
- 执行预算：步数、时间、深度、集合长度、Worker 消息字节上限等；
- 多租户隔离、执行审计记录、脱敏调试快照。

**工具链**

- 标准函数库：36 条标准函数 + 10 条高阶原语，`functions.manifest.json` 为唯一权威清单；
- 平台适配层：页面上下文、组件绑定、事件条件、API 映射、表单规则、依赖图与增量调度、配置存储与修订历史、函数版本治理、DSL 迁移；
- 编辑器服务层：高亮、补全、悬浮、格式化、诊断、变量/函数面板、执行预览、调试视图、Monaco 适配与条件构建器；
- 隔离 Worker 与服务端运行时：协议握手、入站复校、租户级引擎装配与指标采样；
- 四端一致性差分矩阵与语义 golden vectors；
- Vue 3 + Vite 文档站与在线表达式实验台。

## 仓库结构

```
lc-expr/
├── packages/
│   ├── expression-core/          核心引擎（词法/语法/AST/编译/执行/安全/缓存）
│   ├── expression-functions/     标准函数库与清单驱动注册
│   ├── expression-adapter/       低代码平台适配层
│   ├── expression-worker/        隔离计算 Worker 协议与宿主
│   ├── expression-editor/        表达式编辑器服务层
│   ├── expression-server/        服务端运行时与指标采样
│   ├── expression-consistency/   四端一致性差分矩阵
│   └── expression-testkit/       语义向量与一致性断言工具
├── apps/
│   └── docs/                     文档站与表达式实验台（Vue 3 + Vite）
├── docs/adr/                     架构决策记录 ADR-0001 ~ ADR-0012
├── scripts/                      构建资产拷贝脚本
├── 低代码平台企业级表达式引擎设计方案.md
├── 表达式引擎设计方案-审计报告.md
├── 表达式引擎设计方案-复审报告.md
├── 表达式引擎设计方案-第六轮复审报告.md
└── package.json                  工作区根配置与构建/测试脚本
```

### 包一览

| 包名 | 目录 | 职责 | 主要依赖 |
|---|---|---|---|
| `@lc-expr/core` | `packages/expression-core` | 词法/语法分析、AST、编译与静态分析、同步/异步解释器、预算、安全策略、缓存与依赖追踪、错误码与诊断 | 无（纯 TypeScript） |
| `@lc-expr/functions` | `packages/expression-functions` | 标准函数库实现与注册，清单与实现双向对账 | `@lc-expr/core` |
| `@lc-expr/adapter` | `packages/expression-adapter` | 页面/组件/事件/API/表单装配、依赖图与增量调度、定义存储与修订历史、函数治理、审计、调试快照、语言迁移 | `@lc-expr/core` |
| `@lc-expr/worker` | `packages/expression-worker` | v1 Worker 消息协议、版本握手、入站结果/统计复校、字节上限、RPC 代理 | `@lc-expr/core`、`@lc-expr/functions` |
| `@lc-expr/editor` | `packages/expression-editor` | 高亮、补全、悬浮、格式化、诊断、面板、预览、调试视图、Monaco 适配、条件构建器、框架无关控制器 | `@lc-expr/core` |
| `@lc-expr/server` | `packages/expression-server` | 按租户装配引擎、请求级校验、同步/异步求值、指标与审计采样 | `@lc-expr/core` |
| `@lc-expr/consistency` | `packages/expression-consistency` | 浏览器主线程 / Node / Web Worker / 服务端四腿差分比对与报告 | core、functions、server、worker |
| `@lc-expr/testkit` | `packages/expression-testkit` | 编译期/运行期 golden vectors 断言工具与语义向量数据 | core、functions |
| `@lc-expr/docs` | `apps/docs` | 文档站：API 文档、函数库、语法速查、错误码、自定义函数与表达式实验台 | 直接引用工作区源码 |

## 环境要求

- Node.js 22 及以上
- npm（使用 workspaces，无需额外包管理器）
- TypeScript 7.0.2 已作为根 devDependency 安装

## 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 构建全部子包（tsc -b，并拷贝 functions.manifest.json 到 dist）
npm run build

# 3. 运行全部测试（当前 621 个用例）
npm test

# 4. 启动文档站与表达式实验台（默认 Vite 开发服务器）
npm run dev -w @lc-expr/docs

# 5. 文档站生产构建
npm run build -w @lc-expr/docs
```

## 编程接入示例

以下示例装配标准函数库与安全策略，编译并执行一条带 `const` 声明的表达式（输出 `"30.00"`）：

```ts
import { createExpressionEngine, snapshotProvider } from '@lc-expr/core';
import type { CapabilityGrant } from '@lc-expr/core';
import { registerStandardFunctions } from '@lc-expr/functions';

// 1. 构建标准函数注册表快照（不可变）
const registry = registerStandardFunctions().buildSnapshot();

// 2. 声明平台安全策略：允许访问的命名空间、函数与属性路径
const allowedProperties = [
  { namespace: 'page', pathPattern: '**', access: 'read' as const },
  { namespace: 'form', pathPattern: '**', access: 'read' as const },
  { namespace: 'env', pathPattern: '**', access: 'read' as const },
];
const policy = {
  tenantId: 'demo',
  policyVersion: '2026-12-17.1',
  userId: 'demo-user',
  permissions: [],
  allowedNamespaces: ['page', 'form', 'env'],
  allowedFunctions: registry.definitions.map(d => d.name),
  allowedProperties,
  maxExecutionTime: 50,
};

// 3. 准备作用域快照（值 + 版本号，版本号用于依赖追踪与缓存失效）
const scope = snapshotProvider({
  values: {
    page: { user: { name: '张三', age: 20 }, price: 10, quantity: 3 },
    form: {},
    env: {},
  },
  versions: { page: 1, form: 1, env: 1 },
});

// 4. 创建引擎
const engine = createExpressionEngine({ languageVersion: '1.0', registry, policy, scope });

// 5. 编译表达式：得到结构化诊断或编译产物
const compiled = engine.compile('const total = page.price * page.quantity; formatNumber(total, 2)', {
  profile: 'transform',
});
if (!compiled.success) throw new Error(compiled.diagnostics.map(d => d.code).join(','));

// 6. 创建执行上下文（携带本次调用的能力授权）
const grant: CapabilityGrant = {
  subjectId: 'demo-user',
  tenantId: 'demo',
  profile: 'transform',
  namespaces: ['page', 'form', 'env'],
  functions: registry.definitions.map(d => d.name),
  capabilities: [],
  propertyRules: allowedProperties,
  policyVersion: policy.policyVersion,
};
const ctx = engine.createContext({
  profile: 'transform',
  grant,
  scope,
  expression: compiled.artifact,
  traceId: 'trace-1',
  tenantId: 'demo',
});
if (!ctx.ok) throw ctx.error;

// 7. 同步执行：失败也走 Result 通道，不抛裸异常
const result = engine.evaluateSync(compiled.artifact, ctx.value);
console.log(result.ok ? result.value : result.error.code); // "30.00"
```

更多接口（异步求值、Worker 宿主、编辑器、服务端运行时、适配层）见 `packages/*/src/index.ts` 的公共导出与文档站 API 页面。

## DSL 示例

```text
// 管道与高阶函数：输入固定注入第 0 个实参位
page.rows |> filter(r => r.age >= 18) |> map(r => r.name)

// const 绑定与函数值
const total = page.price * page.quantity; formatNumber(total, 2)
const adult = r => r.age >= 18; countIf(page.rows, adult)

// let 可变绑定、块语句与 while 循环
{ let s = 0; let i = 0; while (i < 5) { s = s + i; i = i + 1 }; return s }

// throw / try / catch：只捕获表达式级 throw
try { throw page.user.age } catch (e) { return e + 1 }

// 递归函数：箭头字面量值允许自引用
const fact = x => x <= 1 ? 1 : x * fact(x - 1); fact(5)

// 函数值只读属性协议
const add = (a, b) => a + b; `${add.name}(${add.length})`
```

## 文档

| 文档 | 说明 |
|---|---|
| [低代码平台企业级表达式引擎设计方案](./低代码平台企业级表达式引擎设计方案.md) | 实施契约：语义、类型、安全、运行时、错误码与验收门禁 |
| [设计方案审计报告](./表达式引擎设计方案-审计报告.md) | 对设计方案的全文审计与问题清单 |
| [设计方案复审报告](./表达式引擎设计方案-复审报告.md) | 修订后的复审结论 |
| [第六轮复审报告](./表达式引擎设计方案-第六轮复审报告.md) | 第六轮复审与收口记录 |
| [docs/adr](./docs/adr) | 架构决策记录 ADR-0001 ~ ADR-0012，记录各阶段交付范围、契约衔接与版本递增依据 |
| `apps/docs` | 文档站：核心概念、DSL 语法、标准函数库、错误码、API 文档、包说明、自定义函数、表达式实验台 |

ADR 主题一览：阶段一核心引擎、契约衔接点、阶段二平台集成、阶段三高级能力、编辑器服务层、服务端运行时、历史版本与函数版本、四端一致性矩阵、安全审计与性能监控、DSL 版本迁移、函数值与 `const` 声明、`let`/控制流/异常与函数值属性协议。

## 开发约定

- **语言与模块**：TypeScript 7.0.2，`target: es2022`，`module` / `moduleResolution` 统一 `nodenext`，`strict` 开启。
- **包命名**：根包 `lc-expr`，子包统一 `@lc-expr/<name>`；目录名沿用 `packages/expression-*`。
- **构建产物**：`dist/`、`dist-test/`、`*.tsbuildinfo` 不入库；`functions.manifest.json` 由 `scripts/copy-assets.mjs` 拷入 `dist`。
- **测试**：`npm test` 先构建再以 `node --test` 运行各包 `dist-test/*.test.js`，当前共 621 个用例（含四端一致性 golden vectors）。
- **变更同步**：调整 DSL 语义时需同步实现、测试、编辑器适配、文档站与 ADR；版本常量按契约 §14.1 递增判据升位。
- **契约优先**：语义以设计方案为准；文档未定义的组合按留白规则报 `UNSPECIFIED_SEMANTICS`，不自行补语义。
