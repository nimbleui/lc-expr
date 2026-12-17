import type { ExpressionProfile, TypeRef } from '@lowcode-expr/core';

/** 实验台默认上下文：命名空间 page / form / env 对应策略允许的三个命名空间 */
export const DEFAULT_CONTEXT = {
  page: {
    user: { name: '张三', age: 20, enabled: true },
    rows: [
      { name: '苹果', age: 17, price: 3.5 },
      { name: '香蕉', age: 20, price: 2.0 },
      { name: '橙子', age: 30, price: 4.2 },
    ],
    price: 10,
    quantity: 3,
  },
  form: { status: 'active' },
  env: { locale: 'zh-CN' },
};

export const CONTEXT_JSON = JSON.stringify(DEFAULT_CONTEXT, null, 2);

export const NAMESPACES = ['page', 'form', 'env'] as const;

export interface ProfileOption {
  value: ExpressionProfile;
  label: string;
  desc: string;
}

export const PROFILE_OPTIONS: ProfileOption[] = [
  { value: 'pure-sync', label: 'pure-sync', desc: '纯同步取值 / 布尔判断' },
  { value: 'condition', label: 'condition', desc: '条件判断（结果须为布尔）' },
  { value: 'template', label: 'template', desc: '模板字符串插值' },
  { value: 'transform', label: 'transform', desc: '数据变换（数组 / 对象 / 管道）' },
  { value: 'validator', label: 'validator', desc: '表单校验规则' },
];

export interface ExpectedTypeOption {
  key: string;
  label: string;
  ref?: TypeRef;
}

const primitive = (name: 'boolean' | 'number' | 'string'): TypeRef => ({ kind: 'primitive', name });

export const EXPECTED_TYPE_OPTIONS: ExpectedTypeOption[] = [
  { key: 'none', label: '不限制' },
  { key: 'boolean', label: 'boolean', ref: primitive('boolean') },
  { key: 'number', label: 'number', ref: primitive('number') },
  { key: 'string', label: 'string', ref: primitive('string') },
  { key: 'string[]', label: 'string[]', ref: { kind: 'array', element: primitive('string') } },
  { key: 'number[]', label: 'number[]', ref: { kind: 'array', element: primitive('number') } },
  { key: 'object', label: 'object', ref: { kind: 'object', properties: {} } },
];

export function expectedTypeOf(key: string): TypeRef | undefined {
  return EXPECTED_TYPE_OPTIONS.find((o) => o.key === key)?.ref;
}

export interface ExampleItem {
  id: string;
  title: string;
  hint: string;
  profile: ExpressionProfile;
  expectedTypeKey: string;
  source: string;
}

export const EXAMPLES: ExampleItem[] = [
  {
    id: 'bool',
    title: '布尔判断',
    hint: '比较 + 逻辑与（两侧均为 boolean）',
    profile: 'pure-sync',
    expectedTypeKey: 'boolean',
    source: 'page.user.age >= 18 && page.user.enabled === true',
  },
  {
    id: 'condition',
    title: '条件判断',
    hint: 'condition：结果必须是 boolean',
    profile: 'condition',
    expectedTypeKey: 'boolean',
    source: '(page.rows |> some(r => r.age >= 18)) && page.user.enabled === true',
  },
  {
    id: 'ternary',
    title: '条件分支',
    hint: '三元表达式',
    profile: 'pure-sync',
    expectedTypeKey: 'string',
    source: "page.user.age >= 18 ? '成年' : '未成年'",
  },
  {
    id: 'nullish',
    title: '空值合并与可选链',
    hint: '?? 与 ?.',
    profile: 'pure-sync',
    expectedTypeKey: 'none',
    source: "page.user.nickname ?? page.user?.missing?.deep ?? '匿名用户'",
  },
  {
    id: 'template',
    title: '模板字符串',
    hint: '反引号插值',
    profile: 'template',
    expectedTypeKey: 'string',
    source: '`你好，${page.user.name}，共 ${page.rows.length} 条记录`',
  },
  {
    id: 'validator',
    title: '表单校验',
    hint: 'validator：返回 { valid, message }',
    profile: 'validator',
    expectedTypeKey: 'object',
    source: "{ valid: page.user.age >= 18, message: page.user.age >= 18 ? '' : '未满 18 岁' }",
  },
  {
    id: 'pipe-filter-map',
    title: '管道：过滤 + 映射',
    hint: 'filter / map + 箭头函数',
    profile: 'transform',
    expectedTypeKey: 'string[]',
    source: 'page.rows |> filter(r => r.age >= 18) |> map(r => r.name)',
  },
  {
    id: 'pipe-reduce',
    title: '管道：聚合求和',
    hint: 'reduce 累加',
    profile: 'transform',
    expectedTypeKey: 'number',
    source: 'page.rows |> filter(r => r.age >= 18) |> reduce((acc, r) => acc + r.age, 0)',
  },
  {
    id: 'countif',
    title: '计数',
    hint: 'countIf',
    profile: 'transform',
    expectedTypeKey: 'number',
    source: 'page.rows |> countIf(r => r.age >= 18)',
  },
  {
    id: 'sort-join',
    title: '排序 + 拼接',
    hint: 'sortBy → map → join',
    profile: 'transform',
    expectedTypeKey: 'string',
    source: "page.rows |> sortBy(r => r.age) |> map(r => r.name) |> join('、')",
  },
  {
    id: 'object',
    title: '对象构造',
    hint: '对象字面量',
    profile: 'transform',
    expectedTypeKey: 'object',
    source: '{ name: page.user.name, adult: page.user.age >= 18, count: page.rows.length }',
  },
  {
    id: 'format',
    title: '金额格式化',
    hint: 'formatNumber',
    profile: 'transform',
    expectedTypeKey: 'string',
    source: 'formatNumber(page.price * page.quantity, 2)',
  },
  {
    id: 'groupby',
    title: '分组',
    hint: 'groupBy 返回对象',
    profile: 'transform',
    expectedTypeKey: 'object',
    source: "page.rows |> groupBy(r => r.age >= 18 ? 'adult' : 'minor')",
  },
  {
    id: 'const-read',
    title: 'const 声明',
    hint: 'const name = value; body：绑定后复用中间结果',
    profile: 'transform',
    expectedTypeKey: 'string',
    source: 'const total = page.price * page.quantity; formatNumber(total, 2)',
  },
  {
    id: 'const-fn',
    title: 'const 绑定函数值',
    hint: '箭头函数作为一等值绑定，再传给高阶原语',
    profile: 'transform',
    expectedTypeKey: 'number',
    source: 'const adult = r => r.age >= 18; countIf(page.rows, adult)',
  },
  {
    id: 'let-assign',
    title: 'let 可变绑定与赋值',
    hint: 'let name = value; 后续语句重赋值',
    profile: 'transform',
    expectedTypeKey: 'number',
    source: 'let total = page.price; total = total * page.quantity; total',
  },
  {
    id: 'block-while',
    title: '块语句与 while 循环',
    hint: '{ 语句; ...; return expr } 与 while',
    profile: 'transform',
    expectedTypeKey: 'number',
    source: '{ let s = 0; let i = 0; while (i < 5) { s = s + i; i = i + 1 }; return s }',
  },
  {
    id: 'try-catch',
    title: 'throw / try / catch',
    hint: '捕获表达式级 throw',
    profile: 'transform',
    expectedTypeKey: 'number',
    source: 'try { throw page.user.age } catch (e) { return e + 1 }',
  },
  {
    id: 'recursion',
    title: '递归函数',
    hint: 'const 箭头值自引用（阶乘）',
    profile: 'transform',
    expectedTypeKey: 'number',
    source: 'const fact = x => x <= 1 ? 1 : x * fact(x - 1); fact(5)',
  },
  {
    id: 'fn-props',
    title: '函数值属性协议',
    hint: 'length 形参个数 / name 绑定名',
    profile: 'template',
    expectedTypeKey: 'string',
    source: 'const add = (a, b) => a + b; `${add.name}(${add.length})`',
  },
  {
    id: 'err-immutable-assign',
    title: '错误示例：对 const 赋值',
    hint: '编译期 UNSPECIFIED_SEMANTICS',
    profile: 'transform',
    expectedTypeKey: 'none',
    source: 'const x = 1; x = 2; x',
  },
  {
    id: 'err-unknown-fn',
    title: '错误示例：未知函数',
    hint: '编译期 UNKNOWN_FUNCTION',
    profile: 'pure-sync',
    expectedTypeKey: 'none',
    source: 'formatMoney(page.price)',
  },
  {
    id: 'err-proto',
    title: '错误示例：危险属性',
    hint: '编译期 UNSAFE_PROPERTY',
    profile: 'pure-sync',
    expectedTypeKey: 'none',
    source: 'page.__proto__',
  },
  {
    id: 'err-pipe',
    title: '错误示例：管道阶段非法',
    hint: '编译期 PIPE_STAGE_INVALID',
    profile: 'transform',
    expectedTypeKey: 'none',
    source: 'page.rows |> filter(r => r.age >= 18) + 1',
  },
  {
    id: 'err-runtime',
    title: '错误示例：运行期类型错误',
    hint: 'TYPE_OPERATOR_ERROR',
    profile: 'pure-sync',
    expectedTypeKey: 'none',
    source: 'page.user.name + 1',
  },
  {
    id: 'err-expected',
    title: '错误示例：期望类型不符',
    hint: '编译期 TYPE_MISMATCH',
    profile: 'pure-sync',
    expectedTypeKey: 'number',
    source: 'page.user.age >= 18',
  },
];
