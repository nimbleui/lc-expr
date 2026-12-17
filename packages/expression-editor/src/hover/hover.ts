/**
 * 悬浮提示与类型提示（§12.1「悬浮提示：函数说明和参数文档」「类型提示：返回类型、参数类型」）。
 *
 * 命中判定：光标所在 Token（含紧贴 Token 末尾的光标位置）。函数说明取自 Registry 的
 * FunctionDefinition（description / params / returns / category / version），变量说明取自
 * ScopeProvider.schema 沿成员链逐层解析的 TypeRef；不复制任何第二套类型或文档数据。
 */
import { lex, PROFILE_BASELINES } from '@lowcode-expr/core';
import type { FunctionDefinition, Token } from '@lowcode-expr/core';
import type { EditorModel, HoverInfo } from '../types';
import {
  clampOffset, collectComments, isInComment, rangeFromSpan,
} from '../editor/source';
import { formatTypeRef, functionSignature, propertiesOfType, schemaTypeAtPath } from '../editor/typeText';

const LITERAL_KEYWORDS = new Set(['true', 'false', 'null', 'undefined']);

const OPERATOR_DOCS: Readonly<Record<string, string>> = {
  '|>': '管道：`a |> f` 等价于 `f(a)`，左侧结果注入阶段函数第 0 个实参位；阶段右值只允许裸函数名。',
  '??': '空值合并：左侧为 null 或 undefined 时取右侧，否则取左侧。',
  '&&': '逻辑与：左侧为假值即短路返回左侧，否则返回右侧（结果类型为两侧的并集）。',
  '||': '逻辑或：左侧为真值即短路返回左侧，否则返回右侧（结果类型为两侧的并集）。',
  '===': '严格相等：类型与值都相同才为 true。',
  '!==': '严格不等：`===` 的否定。',
  '==': '宽松相等：标量严格相等，且 null ≈ undefined。',
  '!=': '宽松不等：`==` 的否定。',
  '?.': '可选链：左侧为 null/undefined 时整条链折叠为 undefined。',
  '=>': 'lambda 箭头：`x => x + 1`；既可作为高阶函数 lambda 形参位的回调，也可作为值绑定（如 `const f = x => x + 1; f(2)`）。',
  '=': '赋值号：`const|let name = value` 的声明赋值，或对 `let` 绑定的重赋值（`x = x + 1`，目标只允许简单标识符）。',
  ';': '语句分隔标点：分隔声明与续体（`const name = value; body`）、块内语句（`{ let x = 1; x = x + 1; return x }`）或顶层语句序列。',
  '!': '逻辑非：按真值规则（A.1）取反。',
  '?': '条件运算符：`条件 ? 真值分支 : 假值分支`。',
};

function findTokenIndex(tokens: readonly Token[], offset: number): number {
  for (let i = 0; i < tokens.length; i++) {
    const s = tokens[i].span.start.offset;
    const e = tokens[i].span.end.offset;
    if (offset >= s && offset < e) {
      // 光标恰好落在两 Token 交界处（offset === 当前 Token 起点）：左偏取前一枚（与编辑器"贴词尾"直觉一致）
      if (offset === s && i > 0 && tokens[i - 1].span.end.offset === offset) return i - 1;
      return i;
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].span.end.offset === offset) return i;
  }
  return -1;
}

function markdownForFunction(def: FunctionDefinition): string {
  const lines: string[] = [];
  lines.push('```ts');
  lines.push(functionSignature(def));
  lines.push('```');
  if (def.description.length > 0) lines.push('', def.description);
  const flags = `${def.pure ? '纯函数' : '非纯'} · 版本 ${def.version}${def.async ? ' · 异步' : ''}`;
  lines.push('', `分类：\`${def.category}\` · ${flags}`);
  if (def.params.length > 0) {
    lines.push('', '**形参**');
    for (const p of def.params) {
      const opt = p.required ? '必填' : '可选';
      const nullable = p.nullable === true ? ' · 可空' : '';
      const policy = p.patternPolicy !== undefined ? ` · 模式策略 ${p.patternPolicy}` : '';
      lines.push(`- \`${p.name}: ${formatTypeRef(p.type)}\`（${opt}${nullable}${policy}）`);
    }
  }
  lines.push('', `**返回**：\`${formatTypeRef(def.returns)}\``);
  return lines.join('\n');
}

function functionHover(def: FunctionDefinition, range: HoverInfo['range']): HoverInfo {
  return {
    range, kind: 'function',
    title: def.name,
    signature: functionSignature(def),
    type: formatTypeRef(def.returns),
    description: def.description,
    markdown: markdownForFunction(def),
  };
}

function namespaceHover(name: string, model: EditorModel, range: HoverInfo['range']): HoverInfo {
  const schema = model.schemaOf(name);
  const type = schema ? formatTypeRef(schema) : 'unknown';
  const props = propertiesOfType(schema);
  const lines: string[] = [`**${name}** · 命名空间`, '', `类型：\`${type}\``];
  if (schema) {
    lines.push('', props.length > 0 ? `可用变量：${props.map((p) => `\`${p.key}\``).join('、')}` : 'Schema 未声明对象属性');
  } else {
    lines.push('', '未声明 Schema（unknown）：读取按运行期值判定，编译期不做封闭检查。');
  }
  return {
    range, kind: 'namespace', title: name, signature: `${name}: ${type}`, type,
    description: schema ? '上下文命名空间（Schema 已声明）' : '上下文命名空间（未声明 Schema）',
    markdown: lines.join('\n'),
  };
}

function genericVariableHover(name: string, range: HoverInfo['range'], description: string): HoverInfo {
  return {
    range, kind: 'variable', title: name, signature: `${name}: unknown`, type: 'unknown', description,
    markdown: `**${name}**\n\n类型：\`unknown\`\n\n${description}`,
  };
}

/**
 * 计算指定偏移处的悬浮提示；无命中返回 null。
 */
export function hoverAt(source: string, offset: number, model: EditorModel): HoverInfo | null {
  const cursor = clampOffset(source, offset);
  const lexed = lex(source, PROFILE_BASELINES[model.profile]);
  const tokens = lexed.tokens.filter((t) => t.kind !== 'eof');
  const comments = collectComments(source, lexed.tokens);
  if (isInComment(comments, cursor)) return null;
  const idx = findTokenIndex(tokens, cursor);
  if (idx < 0) return null;
  const tok = tokens[idx];
  const range = rangeFromSpan(tok.span);

  if (tok.kind === 'string') {
    return { range, kind: 'type', title: 'string', signature: 'string', type: 'string', description: '字符串字面量', markdown: '**string** · 字符串字面量' };
  }
  if (tok.kind === 'number') {
    return { range, kind: 'type', title: 'number', signature: 'number', type: 'number', description: '数值字面量', markdown: '**number** · 数值字面量' };
  }
  if (tok.kind === 'template') {
    return { range, kind: 'type', title: 'string', signature: 'string', type: 'string', description: '模板字符串', markdown: '**string** · 模板字符串（插值槽按 A.7 字符串化）' };
  }
  if (tok.kind === 'punct') {
    const doc = OPERATOR_DOCS[tok.raw];
    if (!doc) return null;
    return {
      range, kind: 'operator', title: tok.raw, signature: tok.raw, description: doc,
      markdown: `\`${tok.raw}\`\n\n${doc}`,
    };
  }
  if (tok.kind === 'keyword') {
    if (LITERAL_KEYWORDS.has(tok.raw)) {
      const type = tok.raw === 'true' || tok.raw === 'false' ? 'boolean' : tok.raw === 'null' ? 'null' : 'undefined';
      return {
        range, kind: 'literal', title: tok.raw, signature: `${tok.raw}: ${type}`, type,
        description: '字面量', markdown: `\`${tok.raw}\` · ${type} 字面量`,
      };
    }
    if (tok.raw === 'await') {
      const doc = '受控异步读取前缀（仅 async-read 档可用，§10.1）。';
      return { range, kind: 'keyword', title: 'await', signature: 'await', description: doc, markdown: `\`await\`\n\n${doc}` };
    }
    if (tok.raw === 'const') {
      const doc = '局部常量声明：`const name = value; body`，value 只求值一次，body 内以只读绑定引用；值可以是函数值（`const f = x => x + 1; f(2)`）。';
      return { range, kind: 'keyword', title: 'const', signature: 'const', description: doc, markdown: `\`const\`\n\n${doc}` };
    }
    if (tok.raw === 'return') {
      const doc = '块语句的返回值：`{ ...; return expr }`，必须是块的最后一条语句；try/catch 两个块同样要求 return 或 throw 收尾。';
      return { range, kind: 'keyword', title: 'return', signature: 'return', description: doc, markdown: `\`return\`\n\n${doc}` };
    }
    if (tok.raw === 'throw') {
      const doc = '抛出表达式级异常：`throw expr`，由最近的 `try { ... } catch (e) { ... }` 捕获；未捕获时运行期报 RUNTIME_ERROR。';
      return { range, kind: 'keyword', title: 'throw', signature: 'throw', description: doc, markdown: `\`throw\`\n\n${doc}` };
    }
    return null;
  }
  if (tok.kind !== 'ident') return null;
  const nextTok = idx + 1 < tokens.length ? tokens[idx + 1] : undefined;
  const prevTok = idx > 0 ? tokens[idx - 1] : undefined;
  // 上下文关键字（1.3.0）：let/while/try/catch 不在保留字表内，仅在对应语法位置提示关键字说明
  if (tok.raw === 'let' && nextTok && nextTok.kind === 'ident') {
    const doc = '可变绑定声明：`let name = value; body`，绑定可在后续语句中被重赋值（`x = x + 1`）；与 const 一样声明为表达式，body 为续体。';
    return { range, kind: 'keyword', title: 'let', signature: 'let', description: doc, markdown: `\`let\`\n\n${doc}` };
  }
  if (tok.raw === 'while' && nextTok && nextTok.kind === 'punct' && nextTok.raw === '(') {
    const doc = '循环：`while (condition) { ... }`，每轮按真值规则判定条件，循环体不要求 return；受步数/超时预算约束，结果恒为 undefined。';
    return { range, kind: 'keyword', title: 'while', signature: 'while', description: doc, markdown: `\`while\`\n\n${doc}` };
  }
  if (tok.raw === 'try' && nextTok && nextTok.kind === 'punct' && nextTok.raw === '{') {
    const doc = '异常捕获：`try { ... } catch (e) { ... }`，只捕获表达式级 `throw`，引擎自身的拒绝（越权、预算超限等）不可被捕获。';
    return { range, kind: 'keyword', title: 'try', signature: 'try', description: doc, markdown: `\`try\`\n\n${doc}` };
  }
  if (tok.raw === 'catch' && nextTok && nextTok.kind === 'punct' && nextTok.raw === '(') {
    const doc = '异常捕获子句：`catch (e) { ... }`，e 绑定被抛出的值（不可变局部绑定，类型 unknown），块需以 return/throw 收尾。';
    return { range, kind: 'keyword', title: 'catch', signature: 'catch', description: doc, markdown: `\`catch\`\n\n${doc}` };
  }

  // 成员链回溯：ident (.|?.) ident ... 直到当前 Token
  let startIdx = idx;
  while (
    startIdx >= 2
    && tokens[startIdx - 1].kind === 'punct'
    && (tokens[startIdx - 1].raw === '.' || tokens[startIdx - 1].raw === '?.')
    && tokens[startIdx - 2].kind === 'ident'
  ) {
    startIdx -= 2;
  }
  const chain: string[] = [];
  for (let k = startIdx; k <= idx; k += 2) chain.push(tokens[k].raw);

  if (chain.length > 1) {
    const root = chain[0];
    const pathText = chain.join('.');
    if (!model.namespaces.includes(root)) {
      return genericVariableHover(pathText, range, '成员访问路径（根标识符不是已注册命名空间）');
    }
    const schema = model.schemaOf(root);
    const target = schemaTypeAtPath(schema, chain.slice(1));
    if (!target) {
      return {
        range, kind: 'property', title: `${pathText}: unknown`, signature: `${pathText}: unknown`, type: 'unknown',
        description: '该路径未在 Schema 中声明（编译期可能报 SEM_UNKNOWN_VARIABLE）',
        markdown: `**${pathText}**\n\n类型：\`unknown\`\n\n该路径未在命名空间 \`${root}\` 的 Schema 中声明。`,
      };
    }
    const type = formatTypeRef(target);
    return {
      range, kind: 'property', title: `${pathText}: ${type}`, signature: `${pathText}: ${type}`, type,
      description: `变量路径 · 命名空间 ${root}（Schema 声明类型）`,
      markdown: `**${pathText}**\n\n类型：\`${type}\`\n\n来源：命名空间 \`${root}\` 的 Schema`,
    };
  }

  const name = tok.raw;
  const def = model.functionOf(name);
  if (def) return functionHover(def, range);
  if (model.namespaces.includes(name)) return namespaceHover(name, model, range);
  const next = nextTok;
  const prev = prevTok;
  if ((next && next.kind === 'punct' && next.raw === '(') || (prev && prev.kind === 'punct' && prev.raw === '|>')) {
    return {
      range, kind: 'function', title: name, signature: `${name}(…): unknown`, type: 'unknown',
      description: '未在函数注册表中找到（UNKNOWN_FUNCTION）',
      markdown: `**${name}**\n\n未在函数注册表中找到（编译期报 \`UNKNOWN_FUNCTION\`）。`,
    };
  }
  return genericVariableHover(name, range, '未在命名空间 Schema 或函数注册表中找到（可能是 lambda 参数或未声明变量）');
}
