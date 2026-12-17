/**
 * 源码坐标、注释扫描与词边界工具（编辑器服务层共用）。
 *
 * 坐标口径与 Core 完全一致（§4.2）：UTF-16 code unit 偏移 0 起算；行号、列号 1 起算；
 * 仅 LF 计换行（CRLF 只按其中的 LF 计一次，孤立 CR 按普通码元计列）；end 排他。
 * 编辑器侧不引入第二套换行/列宽规则，保证诊断 Span、补全替换区间与 Monaco 定位逐字对齐。
 */
import type { SourceSpan, Token } from '@lowcode-expr/core';
import type { EditorPosition, EditorRange } from '../types';

/** 注释扫描结果：行注释不含换行符；块注释含两侧定界符。 */
export interface CommentToken {
  kind: 'line' | 'block';
  text: string;
  start: number;
  end: number;
}

/** 把任意偏移收拢到 [0, source.length] 的整数；非有限值按 0 处理。 */
export function clampOffset(source: string, offset: number): number {
  if (!Number.isFinite(offset)) return 0;
  const i = Math.trunc(offset);
  if (i < 0) return 0;
  if (i > source.length) return source.length;
  return i;
}

/**
 * 偏移 → 行列（1 起算）。扫描 [0, offset) 内的 LF：行号 = 1 + LF 数，列号 = offset - 最后一个 LF 之后的位置 + 1。
 * 与 Core 的 Lexer 计位一致（不做 tab 展开、不合并代理对）。
 */
export function offsetToPosition(source: string, offset: number): EditorPosition {
  const end = clampOffset(source, offset);
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < end; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: end - lineStart + 1 };
}

/**
 * 行列 → 偏移（1 起算）。行号小于 1 按第 1 行；超出末行按末行；列号钳到该行行尾（不含换行符）。
 * 该函数是 Monaco position → Core offset 的桥，与 offsetToPosition 在合法输入上互逆。
 */
export function positionToOffset(source: string, line: number, column: number): number {
  const targetLine = Number.isFinite(line) ? Math.max(1, Math.trunc(line)) : 1;
  const targetColumn = Number.isFinite(column) ? Math.max(1, Math.trunc(column)) : 1;
  let currentLine = 1;
  let lineStart = 0;
  while (currentLine < targetLine && lineStart <= source.length) {
    const nl = source.indexOf('\n', lineStart);
    if (nl === -1) {
      // 目标行超过末行：停在末行行尾
      const lastNl = source.lastIndexOf('\n');
      lineStart = lastNl === -1 ? 0 : lastNl + 1;
      break;
    }
    lineStart = nl + 1;
    currentLine++;
  }
  const nextNl = source.indexOf('\n', lineStart);
  const lineEnd = nextNl === -1 ? source.length : nextNl;
  return Math.min(lineStart + targetColumn - 1, lineEnd);
}

/** 由起止偏移构造完整区间（自动夹取、纠正反向输入）。 */
export function rangeFromOffsets(source: string, start: number, end: number): EditorRange {
  const rawA = clampOffset(source, start);
  const rawB = clampOffset(source, end);
  const a = Math.min(rawA, rawB);
  const b = Math.max(rawA, rawB);
  const s = offsetToPosition(source, a);
  const e = offsetToPosition(source, b);
  return {
    startOffset: a, endOffset: b,
    startLine: s.line, startColumn: s.column,
    endLine: e.line, endColumn: e.column,
  };
}

/** Core SourceSpan → EditorRange：直接采用 Core 算好的行列与偏移，不二次计算（防止口径漂移）。 */
export function rangeFromSpan(span: SourceSpan): EditorRange {
  return {
    startOffset: span.start.offset, endOffset: span.end.offset,
    startLine: span.start.line, startColumn: span.start.column,
    endLine: span.end.line, endColumn: span.end.column,
  };
}

/** 全文区间（格式化编辑、整文档替换用）。 */
export function fullRange(source: string): EditorRange {
  return rangeFromOffsets(source, 0, source.length);
}

/** 在 [from, to) 间隙里扫描注释；间隙内按词法约定只可能有空白与注释。 */
export function scanGapComments(source: string, from: number, to: number): CommentToken[] {
  const out: CommentToken[] = [];
  let i = Math.max(0, from);
  const end = Math.min(source.length, to);
  while (i < end) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      let j = i + 2;
      while (j < end && source[j] !== '\n') j++;
      out.push({ kind: 'line', text: source.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      const j = close === -1 || close + 2 > end ? end : close + 2;
      out.push({ kind: 'block', text: source.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    i++;
  }
  return out;
}

/**
 * 由词法 Token 流切出全部注释：Token 覆盖不到的间隙才是注释与空白（字符串/模板里的 `//` 已在 Token 内部，
 * 不会被误判）。Token 应已按起点升序排列且不含 eof 之外的未知项；eof 的零宽区间不影响间隙。
 */
export function collectComments(source: string, tokens: readonly Token[]): CommentToken[] {
  const out: CommentToken[] = [];
  let prevEnd = 0;
  for (const tok of tokens) {
    if (tok.kind === 'eof') continue;
    const start = tok.span.start.offset;
    if (start > prevEnd) out.push(...scanGapComments(source, prevEnd, start));
    prevEnd = Math.max(prevEnd, tok.span.end.offset);
  }
  if (prevEnd < source.length) out.push(...scanGapComments(source, prevEnd, source.length));
  return out;
}

/** 偏移是否落在注释区间内（注释起点含、终点排他）。 */
export function isInComment(comments: readonly CommentToken[], offset: number): boolean {
  for (const c of comments) {
    if (offset >= c.start && offset < c.end) return true;
  }
  return false;
}

/**
 * 取光标前的标识符前缀：返回 { start, prefix }；光标紧跟在数字等非法标识符起始字符后时返回 null
 * （调用方据此不提供标识符补全）。空前缀合法（start === offset）。
 */
export function wordPrefixAt(source: string, offset: number): { start: number; prefix: string } | null {
  const end = clampOffset(source, offset);
  const before = source.slice(0, end);
  const m = /[A-Za-z_$][A-Za-z0-9_$]*$/.exec(before);
  if (m) return { start: end - m[0].length, prefix: m[0] };
  const prev = end > 0 ? source[end - 1] : '';
  if (prev && /[0-9]/.test(prev)) return null;
  return { start: end, prefix: '' };
}

/** 依赖路径的可读文本：`page.user.age`、`page.rows[0].name`。 */
export function dependencyPathText(namespace: string, path: readonly (string | number)[]): string {
  let out = namespace;
  for (const seg of path) {
    if (typeof seg === 'number') {
      out += `[${seg}]`;
    } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(seg)) {
      out += `.${seg}`;
    } else {
      out += `[${JSON.stringify(seg)}]`;
    }
  }
  return out;
}

/** 区间是否包含偏移（起含终排他）；用于判断光标是否落在字符串/数字 Token 内。 */
export function rangeContains(span: SourceSpan, offset: number): boolean {
  return offset >= span.start.offset && offset < span.end.offset;
}
