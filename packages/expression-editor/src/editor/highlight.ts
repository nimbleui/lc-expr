/**
 * 语法高亮（§12.1「语法高亮：变量、函数、运算符和字符串」）。
 *
 * 词法切分完全复用 Core 的 lex（不复制一套扫描器）：Token 类别来自词法层，语义类别
 * （命名空间 / 函数 / 属性 / 变量）由相邻 Token 与 Registry、命名空间清单判定；注释从
 * Token 间隙扫描（字符串/模板内的 `//` 不会被误判）。词法失败的出错片段标为 invalid，
 * 已识别前缀照常高亮——编辑器需要在半成品输入上给出稳定着色。
 */
import { lex, PROFILE_BASELINES } from '@lowcode-expr/core';
import type { ExpressionProfile, FunctionRegistrySnapshot, Token } from '@lowcode-expr/core';
import type { HighlightKind, HighlightToken } from '../types';
import { collectComments, rangeFromOffsets, rangeFromSpan } from './source';

/** 标点集合（运算符之外的分隔符）；其余 punct Token 一律归 operator。 */
const PUNCTUATION = new Set(['.', '?.', '(', ')', '[', ']', '{', '}', ',', ':', ';']);

/** 字面量关键字（与 Core 的 LITERAL_KEYWORDS 同集；这里只做展示分类，不参与语法判定）。 */
const LITERAL_KEYWORDS = new Set(['true', 'false', 'null', 'undefined']);

/**
 * 计算高亮 Token 序列。
 * @param source 表达式源码
 * @param profile 档位（决定词法预算，与 engine.validate 同源）
 * @param registry 函数注册快照（识别函数名）
 * @param namespaces 已注册命名空间清单（识别命名空间根）
 * @returns 按起点升序的高亮 Token（含注释与 invalid 片段）
 */
export function highlightSource(
  source: string,
  profile: ExpressionProfile,
  registry: FunctionRegistrySnapshot,
  namespaces: readonly string[],
): HighlightToken[] {
  const nsSet = new Set(namespaces);
  const fnSet = new Set(registry.definitions.map((d) => d.name));
  const lexed = lex(source, PROFILE_BASELINES[profile]);
  const tokens = lexed.tokens.filter((t) => t.kind !== 'eof');
  const out: HighlightToken[] = [];

  const classifyIdent = (i: number): HighlightKind => {
    const raw = tokens[i].raw;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;
    if (prev && prev.kind === 'punct' && (prev.raw === '.' || prev.raw === '?.')) return 'property';
    // 上下文关键字（1.3.0）：let/while/try/catch 仅在对应语法位置显示为 keyword
    if (raw === 'let' && next && next.kind === 'ident') return 'keyword';
    if ((raw === 'while' || raw === 'catch') && next && next.kind === 'punct' && next.raw === '(') return 'keyword';
    if (raw === 'try' && next && next.kind === 'punct' && next.raw === '{') return 'keyword';
    if (next && next.kind === 'punct' && next.raw === '(') return 'function';
    if (prev && prev.kind === 'punct' && prev.raw === '|>') return 'function';
    if (nsSet.has(raw)) return 'namespace';
    if (fnSet.has(raw)) return 'function';
    return 'variable';
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok: Token = tokens[i];
    let kind: HighlightKind;
    switch (tok.kind) {
      case 'keyword': kind = LITERAL_KEYWORDS.has(tok.raw) ? 'literal' : 'keyword'; break;
      case 'number': kind = 'number'; break;
      case 'string': kind = 'string'; break;
      case 'template': kind = 'template'; break;
      case 'ident': kind = classifyIdent(i); break;
      case 'punct': kind = PUNCTUATION.has(tok.raw) ? 'punctuation' : 'operator'; break;
      default: kind = 'invalid';
    }
    out.push({ kind, text: tok.raw, range: rangeFromSpan(tok.span) });
  }

  for (const c of collectComments(source, lexed.tokens)) {
    out.push({ kind: 'comment', text: c.text, range: rangeFromOffsets(source, c.start, c.end) });
  }
  for (const d of lexed.diagnostics) {
    if (d.span && d.span.end.offset > d.span.start.offset) {
      out.push({
        kind: 'invalid',
        text: source.slice(d.span.start.offset, d.span.end.offset),
        range: rangeFromSpan(d.span),
      });
    }
  }
  out.sort((a, b) => a.range.startOffset - b.range.startOffset || a.range.endOffset - b.range.endOffset);
  return out;
}
