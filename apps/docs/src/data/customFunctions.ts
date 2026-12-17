import type { ExpressionProfile, TypeRef } from '@lowcode-expr/core';

export interface CustomTypeOption {
  key: string;
  label: string;
  ref: TypeRef;
}

const primitive = (name: 'string' | 'number' | 'boolean'): TypeRef => ({ kind: 'primitive', name });

export const CUSTOM_TYPE_OPTIONS: CustomTypeOption[] = [
  { key: 'string', label: 'string', ref: primitive('string') },
  { key: 'number', label: 'number', ref: primitive('number') },
  { key: 'boolean', label: 'boolean', ref: primitive('boolean') },
  { key: 'string[]', label: 'string[]', ref: { kind: 'array', element: primitive('string') } },
  { key: 'number[]', label: 'number[]', ref: { kind: 'array', element: primitive('number') } },
  { key: 'object', label: 'object', ref: { kind: 'object', properties: {} } },
  { key: 'any', label: 'any', ref: { kind: 'any' } },
  { key: 'unknown', label: 'unknown', ref: { kind: 'unknown' } },
];

export function customTypeRefOf(key: string): TypeRef {
  return CUSTOM_TYPE_OPTIONS.find((o) => o.key === key)?.ref ?? { kind: 'unknown' };
}

export const CUSTOM_PROFILE_OPTIONS: { value: ExpressionProfile; label: string }[] = [
  { value: 'pure-sync', label: 'pure-sync' },
  { value: 'condition', label: 'condition' },
  { value: 'template', label: 'template' },
  { value: 'transform', label: 'transform' },
  { value: 'validator', label: 'validator' },
];

export interface CustomParamDraft {
  name: string;
  typeKey: string;
  required: boolean;
}

export interface CustomFunctionDraft {
  name: string;
  version: string;
  description: string;
  category: string;
  params: CustomParamDraft[];
  returnsKey: string;
  pure: boolean;
  allowedProfiles: ExpressionProfile[];
  body: string;
}

export interface CustomFunctionPreset extends CustomFunctionDraft {
  id: string;
  title: string;
  hint: string;
  /** 在实验台调用该函数的示例表达式（配合默认上下文） */
  expression: string;
  /** 该表达式在默认上下文下的预期结果（用于实例卡片展示） */
  expected: string;
  profile: ExpressionProfile;
}

export const CUSTOM_FUNCTION_PRESETS: CustomFunctionPreset[] = [
  {
    id: 'formatMoney',
    title: 'formatMoney · 金额格式化',
    hint: '数字 + 可选参数 → 带 ¥ 前缀的字符串',
    name: 'formatMoney',
    version: '1.0.0',
    description: '金额格式化：保留指定小数位并加 ¥ 前缀（decimals 缺省 2）',
    category: 'business',
    params: [
      { name: 'amount', typeKey: 'number', required: true },
      { name: 'decimals', typeKey: 'number', required: false },
    ],
    returnsKey: 'string',
    pure: true,
    allowedProfiles: ['pure-sync', 'condition', 'template', 'transform', 'validator'],
    body: [
      'const amount = Number(args[0]);',
      'const decimals = args[1] === undefined ? 2 : Number(args[1]);',
      "return '¥' + amount.toFixed(decimals);",
    ].join('\n'),
    expression: 'formatMoney(page.price * page.quantity)',
    expected: '"¥30.00"',
    profile: 'transform',
  },
  {
    id: 'clamp',
    title: 'clamp · 区间截断',
    hint: '三个数字参数 → 夹在 [min, max] 内的数字',
    name: 'clamp',
    version: '1.0.0',
    description: '把数值夹在 [min, max] 区间内',
    category: 'math',
    params: [
      { name: 'value', typeKey: 'number', required: true },
      { name: 'min', typeKey: 'number', required: true },
      { name: 'max', typeKey: 'number', required: true },
    ],
    returnsKey: 'number',
    pure: true,
    allowedProfiles: ['pure-sync', 'condition', 'template', 'transform', 'validator'],
    body: 'return Math.min(Math.max(Number(args[0]), Number(args[1])), Number(args[2]));',
    expression: 'clamp(page.user.age, 18, 60)',
    expected: '20',
    profile: 'pure-sync',
  },
  {
    id: 'discount',
    title: 'discount · 折扣计算',
    hint: '价格 × 折扣率，保留两位小数',
    name: 'discount',
    version: '1.0.0',
    description: '按折扣率计算折后价，四舍五入到分',
    category: 'business',
    params: [
      { name: 'price', typeKey: 'number', required: true },
      { name: 'rate', typeKey: 'number', required: true },
    ],
    returnsKey: 'number',
    pure: true,
    allowedProfiles: ['pure-sync', 'condition', 'template', 'transform', 'validator'],
    body: 'return Math.round(Number(args[0]) * Number(args[1]) * 100) / 100;',
    expression: 'discount(page.price * page.quantity, 0.8)',
    expected: '24',
    profile: 'transform',
  },
  {
    id: 'maskPhone',
    title: 'maskPhone · 手机号脱敏',
    hint: '保留前 3 后 4，中间替换为 ****',
    name: 'maskPhone',
    version: '1.0.0',
    description: '手机号脱敏：长度不足 7 位原样返回',
    category: 'business',
    params: [{ name: 'phone', typeKey: 'string', required: true }],
    returnsKey: 'string',
    pure: true,
    allowedProfiles: ['pure-sync', 'condition', 'template', 'transform', 'validator'],
    body: [
      'const s = String(args[0]);',
      'if (s.length < 7) return s;',
      "return s.slice(0, 3) + '****' + s.slice(-4);",
    ].join('\n'),
    expression: "maskPhone('13812345678')",
    expected: '"138****5678"',
    profile: 'pure-sync',
  },
  {
    id: 'isAdult',
    title: 'isAdult · 是否成年',
    hint: '返回 boolean，可直接用于 condition 档',
    name: 'isAdult',
    version: '1.0.0',
    description: '年龄大于等于 18 返回 true',
    category: 'business',
    params: [{ name: 'age', typeKey: 'number', required: true }],
    returnsKey: 'boolean',
    pure: true,
    allowedProfiles: ['pure-sync', 'condition', 'template', 'transform', 'validator'],
    body: 'return Number(args[0]) >= 18;',
    expression: 'isAdult(page.user.age)',
    expected: 'true',
    profile: 'condition',
  },
];

/** 用于生成注册代码示例的 TS 类型串 */
export function draftToDefinitionCode(draft: CustomFunctionDraft): string {
  const params = draft.params
    .map(
      (p) =>
        `    { name: '${p.name}', type: ${JSON.stringify(customTypeRefOf(p.typeKey))}, required: ${p.required} },`,
    )
    .join('\n');
  const profiles = draft.allowedProfiles.map((p) => `'${p}'`).join(', ');
  return `const definition: FunctionDefinition = {
  name: '${draft.name}',
  version: '${draft.version}',
  description: ${JSON.stringify(draft.description)},
  category: '${draft.category}',
  params: [
${params}
  ],
  returns: ${JSON.stringify(customTypeRefOf(draft.returnsKey))},
  pure: ${draft.pure},
  async: false,
  trust: 'platform',
  allowedProfiles: [${profiles}],
  requiredCapabilities: [],
  cost: 1,
  execute: (args, ctx) => {
${draft.body
  .split('\n')
  .map((line) => `    ${line}`)
  .join('\n')}
  },
};`;
}
