/**
 * 自动格式化（§12.1「格式化：自动格式化」）。
 *
 * 采用「Token 流 + 注释间隙」的规范化空白重排，而不是从 AST 重打印：
 *  - 字面量原文（字符串转义、数值写法、模板）与注释逐字保留，不做任何语义层改写；
 *  - 先走 engine.parse：存在 error 级诊断时原样返回（半成品输入不格式化，避免破坏用户正在编辑的内容）；
 *  - 输出是确定的单行规范形式；行注释保留并强制换行，块注释按原子 Token 两侧留空格；
 *  - 幂等：format(format(x)) === format(x)；格式化后 Token 序列与原文逐字一致。
 */
import { lex, PROFILE_BASELINES } from '@lowcode-expr/core';
import type { Diagnostic, ExpressionEngine, ExpressionProfile } from '@lowcode-expr/core';
import type { FormatResult } from '../types';
import { collectComments } from '../editor/source';

type FmtItem =
  | { type: 'token'; raw: string; kind: string }
  | { type: 'line-comment'; raw: string }
  | { type: 'block-comment'; raw: string };

/** 两侧需要留空格的二元运算符（含管道、箭头与赋值号 `=`）。 */
const BINARY_OPERATORS = new Set([
  '+', '-', '*', '/', '%', '===', '!==', '==', '!=', '<', '<=', '>', '>=', '&&', '||', '??', '=>', '|>', '=',
]);

/** 出现在这些 Token 之后的 `+`/`-` 是一元符号（期待操作数的位置）。 */
const UNARY_TRIGGER = new Set([
  '(', '[', '{', ',', ':', '?', '=>', '|>', '!', '+', '-', '*', '/', '%',
  '===', '!==', '==', '!=', '<', '<=', '>', '>=', '&&', '||', '??', '=', ';',
]);

function isUnaryPosition(lastTok: FmtItem | null): boolean {
  if (lastTok === null) return true;
  if (lastTok.type !== 'token') return false;
  if (lastTok.kind === 'keyword' && lastTok.raw === 'await') return true;
  return UNARY_TRIGGER.has(lastTok.raw);
}

function buildItems(source: string, profile: ExpressionProfile): FmtItem[] | null {
  const lexed = lex(source, PROFILE_BASELINES[profile]);
  if (lexed.diagnostics.some((d) => d.severity === 'error')) return null;
  const comments = collectComments(source, lexed.tokens);
  const tokens = lexed.tokens.filter((t) => t.kind !== 'eof');
  const items: FmtItem[] = [];
  let ci = 0;
  for (const tok of tokens) {
    while (ci < comments.length && comments[ci].start < tok.span.start.offset) {
      const c = comments[ci++];
      items.push(c.kind === 'line' ? { type: 'line-comment', raw: c.text } : { type: 'block-comment', raw: c.text });
    }
    items.push({ type: 'token', raw: tok.raw, kind: tok.kind });
  }
  while (ci < comments.length) {
    const c = comments[ci++];
    items.push(c.kind === 'line' ? { type: 'line-comment', raw: c.text } : { type: 'block-comment', raw: c.text });
  }
  return items;
}

function spaceBefore(
  prev: FmtItem | null,
  prevUnary: boolean,
  curr: FmtItem,
  currUnary: boolean,
  ternaryColon: boolean,
): boolean {
  if (prev === null) return false;
  if (prev.type !== 'token') return true; // 块注释按原子操作数处理
  const p = prev.raw;
  const c = curr.type === 'token' ? curr.raw : '';
  if (c === ')' || c === ']' || c === ',' || c === ';') return false;
  if (c === '}') return p !== '{';
  if (c === '(') {
    // 上下文关键字 while / catch 与条件之间留空格（`while (i < 5)`、`catch (e)`）
    if (p === 'while' || p === 'catch') return true;
    if (prev.kind === 'ident' || p === ')' || p === ']' || p === '(' || p === '[' || p === '!' || prevUnary) return false;
    return true;
  }
  if (c === '[') {
    if (prev.kind === 'ident' || p === ')' || p === ']' || p === '(' || p === '[' || prevUnary) return false;
    return true;
  }
  if (c === '.' || c === '?.') return false;
  if (c === ':') return ternaryColon;
  if (c === '?') return true;
  if (c === '!') return !(p === '(' || p === '[' || p === '{' || prevUnary);
  if (currUnary) return !(p === '(' || p === '[' || p === '{' || p === '!' || (prevUnary && p === '!'));
  if (prevUnary) return false;
  if (p === '(' || p === '[') return false;
  if (p === '.' || p === '?.') return false;
  if (p === '{') return true;
  if (p === ',' || p === ':' || p === '?') return true;
  if (BINARY_OPERATORS.has(p) || BINARY_OPERATORS.has(c)) return true;
  if (prev.kind === 'keyword' && p === 'await') return true;
  return true;
}

function render(items: readonly FmtItem[]): string {
  let out = '';
  let prev: FmtItem | null = null;
  let lastTok: FmtItem | null = null;
  let prevUnary = false;
  let atLineStart = true;
  const ternaryStack: number[] = [];
  let depth = 0;

  for (const item of items) {
    if (item.type === 'line-comment') {
      if (!atLineStart && out.length > 0 && !out.endsWith(' ') && !out.endsWith('\n')) out += ' ';
      out += item.raw + '\n';
      atLineStart = true;
      prev = null;
      prevUnary = false;
      continue;
    }
    if (item.type === 'block-comment') {
      if (!atLineStart && spaceBefore(prev, prevUnary, item, false, false)) out += ' ';
      out += item.raw;
      atLineStart = false;
      prev = item;
      prevUnary = false;
      continue;
    }

    const raw = item.raw;
    const currUnary = (raw === '!' || raw === '+' || raw === '-') && isUnaryPosition(lastTok);
    let ternaryColon = false;
    if (raw === ':' && ternaryStack.length > 0 && ternaryStack[ternaryStack.length - 1] === depth) {
      ternaryStack.pop();
      ternaryColon = true;
    }
    if (!atLineStart && spaceBefore(prev, prevUnary, item, currUnary, ternaryColon)) out += ' ';
    out += raw;
    atLineStart = false;

    if (raw === '?' && item.kind === 'punct') ternaryStack.push(depth);
    if (raw === '(' || raw === '[' || raw === '{') depth++;
    else if (raw === ')' || raw === ']' || raw === '}') {
      depth = Math.max(0, depth - 1);
      while (ternaryStack.length > 0 && ternaryStack[ternaryStack.length - 1] > depth) ternaryStack.pop();
    }
    prev = item;
    lastTok = item;
    prevUnary = currUnary;
  }
  return out.replace(/[ \t\n]+$/, '');
}

/**
 * 格式化源码。
 * @returns formatted（规范化文本）+ changed + diagnostics（parse 阶段的全部诊断，含 warning/hint）
 */
export function formatSource(source: string, engine: ExpressionEngine, profile: ExpressionProfile): FormatResult {
  const parsed = engine.parse(source);
  const hasError = parsed.diagnostics.some((d) => d.severity === 'error');
  if (hasError) return { formatted: source, changed: false, diagnostics: parsed.diagnostics };
  const items = buildItems(source, profile);
  if (items === null) {
    // parse 干净但词法报错理论上不可达（两者共用同一 Lexer）；保守回退原样返回，不丢诊断
    const lexed = lex(source, PROFILE_BASELINES[profile]);
    const diagnostics: Diagnostic[] = [...parsed.diagnostics, ...lexed.diagnostics];
    return { formatted: source, changed: false, diagnostics };
  }
  const formatted = render(items);
  return { formatted, changed: formatted !== source, diagnostics: parsed.diagnostics };
}
