/**
 * 类型与函数签名的展示层文本化（补全 detail、hover、变量/函数面板共用唯一实现）。
 *
 * 只做 TypeRef → 可读字符串的投影，不改写任何类型判定：同一份 TypeRef 在补全、hover、面板里
 * 必然显示同一串文本，避免三个消费点各写一套拼法导致"同一变量三处类型不一致"。
 */
import type { FunctionDefinition, TypeRef } from '@lowcode-expr/core';
import type { FunctionItem, FunctionParamItem } from '../types';

/** TypeRef → 展示文本（§9.2 八条腿逐条覆盖）。depth 防宿主传入自引用对象造成无限递归。 */
export function formatTypeRef(t: TypeRef, depth = 0): string {
  if (depth > 12) return '…';
  switch (t.kind) {
    case 'any': return 'any';
    case 'unknown': return 'unknown';
    case 'primitive': return t.name;
    case 'array': {
      const inner = formatTypeRef(t.element, depth + 1);
      return t.element.kind === 'union' || t.element.kind === 'function' ? `(${inner})[]` : `${inner}[]`;
    }
    case 'object': {
      const keys = Object.keys(t.properties);
      if (keys.length === 0) return '{}';
      const parts = keys.map((k) => {
        const p = t.properties[k];
        const opt = p.optional === true ? '?' : '';
        const ro = p.readonly === true ? ' (readonly)' : '';
        return `${k}${opt}: ${formatTypeRef(p.type, depth + 1)}${ro}`;
      });
      return `{ ${parts.join('; ')} }`;
    }
    case 'union': return t.members.map((m) => formatTypeRef(m, depth + 1)).join(' | ');
    case 'function':
      return `(${t.params.map((p) => formatTypeRef(p, depth + 1)).join(', ')}) => ${formatTypeRef(t.returns, depth + 1)}`;
    case 'promise': return `Promise<${formatTypeRef(t.value, depth + 1)}>`;
  }
}

/** 属性条目（保留 Schema 声明顺序）。 */
export interface PropertyEntry {
  key: string;
  optional: boolean;
  readonly: boolean;
  type: TypeRef;
}

/**
 * 取一个类型可展开的对象属性：object 腿直接返回；union 腿合并各 object 成员的键（同名键保留先出现者）。
 * 其余腿（any/unknown/primitive/array/function/promise）返回空数组——不猜测结构。
 */
export function propertiesOfType(t: TypeRef | undefined): readonly PropertyEntry[] {
  if (!t) return [];
  if (t.kind === 'object') {
    return Object.keys(t.properties).map((key) => {
      const p = t.properties[key];
      return { key, optional: p.optional === true, readonly: p.readonly === true, type: p.type };
    });
  }
  if (t.kind === 'union') {
    const seen = new Set<string>();
    const out: PropertyEntry[] = [];
    for (const m of t.members) {
      for (const p of propertiesOfType(m)) {
        if (seen.has(p.key)) continue;
        seen.add(p.key);
        out.push(p);
      }
    }
    return out;
  }
  return [];
}

/** 在类型上按静态键查属性（object 直接查；union 逐个 object 成员查，命中即返回）。 */
export function propertyOfType(t: TypeRef | undefined, key: string): PropertyEntry | undefined {
  if (!t) return undefined;
  if (t.kind === 'object') {
    const p = t.properties[key];
    if (!p) return undefined;
    return { key, optional: p.optional === true, readonly: p.readonly === true, type: p.type };
  }
  if (t.kind === 'union') {
    for (const m of t.members) {
      const hit = propertyOfType(m, key);
      if (hit) return hit;
    }
  }
  return undefined;
}

/** 沿点分路径逐层解析 Schema 类型；任一层缺失返回 undefined。 */
export function schemaTypeAtPath(root: TypeRef | undefined, segments: readonly string[]): TypeRef | undefined {
  let cur: TypeRef | undefined = root;
  for (const seg of segments) {
    const prop = propertyOfType(cur, seg);
    if (!prop) return undefined;
    cur = prop.type;
  }
  return cur;
}

/** 函数形参的展示项。 */
export function functionParamItems(def: FunctionDefinition): readonly FunctionParamItem[] {
  return def.params.map((p) => {
    const item: FunctionParamItem = {
      name: p.name,
      type: formatTypeRef(p.type),
      required: p.required,
      nullable: p.nullable === true,
    };
    if (p.patternPolicy !== undefined) item.patternPolicy = p.patternPolicy;
    return item;
  });
}

/** 函数签名文本：`trim(value: string): string`；可选参数带 `?`。 */
export function functionSignature(def: FunctionDefinition): string {
  const params = def.params
    .map((p) => `${p.name}${p.required ? '' : '?'}: ${formatTypeRef(p.type)}`)
    .join(', ');
  return `${def.name}(${params}): ${formatTypeRef(def.returns)}`;
}

/** FunctionDefinition → 函数面板条目（字段逐项投影，不裁剪元数据）。 */
export function toFunctionItem(def: FunctionDefinition): FunctionItem {
  return {
    name: def.name,
    version: def.version,
    signature: functionSignature(def),
    description: def.description,
    category: def.category,
    pure: def.pure,
    async: def.async,
    trust: def.trust,
    params: functionParamItems(def),
    returns: formatTypeRef(def.returns),
    allowedProfiles: [...def.allowedProfiles],
    requiredCapabilities: [...def.requiredCapabilities],
  };
}
