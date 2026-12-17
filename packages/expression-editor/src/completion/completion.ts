/**
 * 智能补全（§12.1「智能补全：命名空间、变量和函数」「类型提示」）。
 *
 * 上下文判定只看光标之前的源码文本与词法 Token：
 *  - member：`.` / `?.` 之后 → 沿 Schema 路径展开对象属性；
 *  - pipe：`|>` 之后 → 仅函数（管道阶段右值只能是裸标识符，§4.3）；
 *  - general：一般标识符位 → 命名空间 + 当前 Profile 可用函数 + 字面量/关键字；
 *  - none：字符串、数字、模板、注释或词法错误片段内 → 不补全。
 * 每个条目带精确替换区间（当前标识符前缀），宿主编辑器直接按区间替换即可。
 */
import { lex, PROFILE_BASELINES } from '@lowcode-expr/core';
import type { FunctionDefinition, TypeRef } from '@lowcode-expr/core';
import type {
  CompletionContextKind, CompletionItem, CompletionKind, CompletionList, EditorModel,
} from '../types';
import {
  collectComments, isInComment, rangeContains, rangeFromOffsets, wordPrefixAt, clampOffset,
} from '../editor/source';
import { formatTypeRef, functionSignature, propertiesOfType, schemaTypeAtPath } from '../editor/typeText';

const KIND_PRIORITY: Record<CompletionKind, number> = {
  namespace: 0, property: 1, function: 2, variable: 3, keyword: 4, literal: 5,
};

/** 成员链末尾匹配：`page` / `page.user` / `page?.user.info`。 */
const MEMBER_CHAIN_RE = /([A-Za-z_$][A-Za-z0-9_$]*(?:\s*(?:\?\.|\.)\s*[A-Za-z_$][A-Za-z0-9_$]*)*)$/;

function shorten(text: string, max = 72): string {
  return text.length <= max ? text : text.slice(0, max - 1) + '…';
}

function makeItem(
  label: string, kind: CompletionKind, detail: string, documentation: string | undefined,
  range: CompletionList['range'],
): CompletionItem {
  const item: CompletionItem = {
    label, kind, detail, insertText: label,
    sortText: `${KIND_PRIORITY[kind]}:${label}`, range,
  };
  if (documentation !== undefined && documentation.length > 0) item.documentation = documentation;
  return item;
}

function functionItem(def: FunctionDefinition, range: CompletionList['range']): CompletionItem {
  return makeItem(def.name, 'function', functionSignature(def), def.description, range);
}

function namespaceDocumentation(schema: TypeRef | undefined): string {
  const props = propertiesOfType(schema);
  if (!schema) return '未声明 Schema（unknown）：仅可读取，不做结构补全';
  if (props.length === 0) return `Schema：${shorten(formatTypeRef(schema))}`;
  return `可用变量：${props.map((p) => p.key).join(', ')}`;
}

function resolveMemberItems(
  segments: readonly string[], prefix: string, range: CompletionList['range'], model: EditorModel,
): CompletionItem[] {
  const root = segments[0];
  if (!model.namespaces.includes(root)) return [];
  const schema = model.schemaOf(root);
  if (!schema) return [];
  const target = schemaTypeAtPath(schema, segments.slice(1));
  if (!target) return [];
  const items: CompletionItem[] = [];
  for (const prop of propertiesOfType(target)) {
    if (!prop.key.startsWith(prefix)) continue;
    const fullPath = [...segments, prop.key].join('.');
    const flags = `${prop.optional ? '（可选）' : ''}${prop.readonly ? '（只读）' : ''}`;
    items.push(makeItem(
      prop.key, 'property',
      `${formatTypeRef(prop.type)}${flags}`,
      `${fullPath}: ${formatTypeRef(prop.type)}`,
      range,
    ));
  }
  return items;
}

function finalize(items: CompletionItem[], model: EditorModel): CompletionItem[] {
  items.sort((a, b) => a.sortText < b.sortText ? -1 : a.sortText > b.sortText ? 1 : 0);
  return items.slice(0, model.maxCompletionItems);
}

/**
 * 计算指定偏移处的补全列表。
 * @param source 当前源码
 * @param offset 光标偏移（UTF-16 code unit，0 起算）
 * @param model 编辑器模型（profile / registry / namespaces / schemaOf）
 */
export function completeAt(source: string, offset: number, model: EditorModel): CompletionList {
  const cursor = clampOffset(source, offset);
  const zeroRange = rangeFromOffsets(source, cursor, cursor);
  const empty = (context: CompletionContextKind): CompletionList => ({ items: [], range: zeroRange, context });

  const lexed = lex(source, PROFILE_BASELINES[model.profile]);
  const tokens = lexed.tokens.filter((t) => t.kind !== 'eof');
  const comments = collectComments(source, lexed.tokens);

  // 字符串 / 模板 / 数字 Token 内部：不补全（避免把标识符建议塞进字面量）
  for (const tok of tokens) {
    if ((tok.kind === 'string' || tok.kind === 'template' || tok.kind === 'number') && rangeContains(tok.span, cursor)) {
      return empty('none');
    }
  }
  if (isInComment(comments, cursor)) return empty('none');
  for (const d of lexed.diagnostics) {
    if (d.span && cursor >= d.span.start.offset && cursor <= d.span.end.offset) return empty('none');
  }

  const word = wordPrefixAt(source, cursor);
  if (!word) return empty('none');
  const range = rangeFromOffsets(source, word.start, cursor);
  const beforeWord = source.slice(0, word.start).replace(/\s+$/, '');

  // 1) 成员访问：`... .` 或 `... ?.`
  let memberBase: string | null = null;
  if (beforeWord.endsWith('?.')) memberBase = beforeWord.slice(0, -2).replace(/\s+$/, '');
  else if (beforeWord.endsWith('.')) memberBase = beforeWord.slice(0, -1).replace(/\s+$/, '');
  if (memberBase !== null) {
    const m = MEMBER_CHAIN_RE.exec(memberBase);
    if (!m) return { items: [], range, context: 'member' };
    const segments = m[1].split(/\s*(?:\?\.|\.)\s*/);
    const items = resolveMemberItems(segments, word.prefix, range, model);
    return { items: finalize(items, model), range, context: 'member' };
  }

  // 2) 管道阶段：`|>` 之后只允许裸函数名
  if (beforeWord.endsWith('|>')) {
    const items = model.registry.definitions
      .filter((d) => d.allowedProfiles.includes(model.profile) && d.name.startsWith(word.prefix))
      .map((d) => functionItem(d, range));
    return { items: finalize(items, model), range, context: 'pipe' };
  }

  // 3) 一般标识符位
  const items: CompletionItem[] = [];
  for (const ns of model.namespaces) {
    if (!ns.startsWith(word.prefix)) continue;
    const schema = model.schemaOf(ns);
    items.push(makeItem(
      ns, 'namespace',
      `命名空间 · ${schema ? shorten(formatTypeRef(schema), 48) : '未声明 Schema'}`,
      namespaceDocumentation(schema),
      range,
    ));
  }
  for (const def of model.registry.definitions) {
    if (!def.allowedProfiles.includes(model.profile) || !def.name.startsWith(word.prefix)) continue;
    items.push(functionItem(def, range));
  }
  const literals: ReadonlyArray<[string, string, string]> = [
    ['true', 'boolean', '布尔字面量 true'],
    ['false', 'boolean', '布尔字面量 false'],
    ['null', 'null', '空值字面量 null'],
    ['undefined', 'undefined', '未定义字面量 undefined'],
  ];
  for (const [label, type, doc] of literals) {
    if (label.startsWith(word.prefix)) items.push(makeItem(label, 'literal', type, doc, range));
  }
  if (model.profile === 'async-read' && 'await'.startsWith(word.prefix)) {
    items.push(makeItem('await', 'keyword', 'await', '受控异步读取前缀（仅 async-read 档可用）', range));
  }
  if ('const'.startsWith(word.prefix)) {
    items.push(makeItem('const', 'keyword', 'const', '局部常量声明：const name = value; body', range));
  }
  const contextualKeywords: ReadonlyArray<[string, string]> = [
    ['let', '可变绑定声明：let name = value; body'],
    ['while', '循环：while (condition) { ... }'],
    ['try', '异常捕获：try { ... } catch (e) { ... }'],
    ['return', '块返回值：return expr（必须是块的最后一条语句）'],
    ['throw', '抛出异常：throw expr'],
  ];
  for (const [label, doc] of contextualKeywords) {
    if (label.startsWith(word.prefix)) items.push(makeItem(label, 'keyword', label, doc, range));
  }
  return { items: finalize(items, model), range, context: 'general' };
}
