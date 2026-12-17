/**
 * Monaco 接入（§12 / §15）：Monaco 侧的结构化薄适配层。
 *
 * 设计取舍（ADR-0005）：本仓不安装 monaco-editor 运行时依赖，也不在核心逻辑里 import 它——
 * 这里只声明所需 Monaco API 的最小子集（MonacoLike），由宿主把真实的 `monaco` 命名空间对象
 * 传入 registerMonacoExpressionLanguage。这样编辑器服务层可在 Node / Worker 直接测试，
 * Monaco 版本升级不会波及补全、诊断、hover、格式化的判定逻辑。
 *
 * 注册面：语言定义、Monarch 高亮、补全、hover、格式化、诊断 markers（由宿主在内容变化时调
 * refreshDiagnostics 主动刷新）。坐标换算统一走 source.ts（UTF-16 偏移 ↔ 1 起算行列）。
 */
import { RESERVED_WORDS } from '@lowcode-expr/core';
import type { CompletionKind, ExpressionEditor, HighlightKind } from '../types';
import { offsetToPosition, positionToOffset, clampOffset } from './source';

/** Monaco IDisposable 的最小结构。 */
export interface MonacoDisposable {
  dispose(): void;
}

export interface MonacoPositionLike {
  lineNumber: number;
  column: number;
}

export interface MonacoRangeLike {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

/** Monaco 文本模型的最小结构：getValue 必需，getOffsetAt 优先（真实 Monaco 模型具备）。 */
export interface MonacoModelLike {
  getValue(): string;
  getOffsetAt?(position: MonacoPositionLike): number;
  getPositionAt?(offset: number): MonacoPositionLike;
}

export interface MonacoCompletionItemLike {
  label: string;
  kind?: number;
  detail?: string;
  documentation?: string;
  insertText?: string;
  sortText?: string;
  range?: MonacoRangeLike;
}

export interface MonacoCompletionProviderLike {
  triggerCharacters?: string[];
  provideCompletionItems(model: MonacoModelLike, position: MonacoPositionLike): { suggestions: MonacoCompletionItemLike[] };
}

export interface MonacoHoverLike {
  contents: { value: string }[];
  range?: MonacoRangeLike;
}

export interface MonacoHoverProviderLike {
  provideHover(model: MonacoModelLike, position: MonacoPositionLike): MonacoHoverLike | null;
}

export interface MonacoFormattingProviderLike {
  provideDocumentFormattingEdits(model: MonacoModelLike): { range: MonacoRangeLike; text: string }[];
}

export interface MonacoMarkerLike {
  severity: number;
  code: string;
  message: string;
  source: string;
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export type MonarchAction = string | { cases: Record<string, string> };
export type MonarchRule = [RegExp, MonarchAction] | [RegExp, MonarchAction, string];

/** Monarch 语法定义（字段名与 Monaco 的 languages.IMonarchLanguage 对齐）。 */
export interface MonarchGrammar {
  defaultToken: string;
  tokenPostfix: string;
  keywords: string[];
  literals: string[];
  operators: string[];
  tokenizer: Record<string, MonarchRule[]>;
}

/** 所需 Monaco API 的最小子集；宿主可把真实 monaco 对象断言传入。 */
export interface MonacoLike {
  languages: {
    register(selector: { id: string; extensions?: string[]; aliases?: string[] }): MonacoDisposable;
    setLanguageConfiguration(languageId: string, configuration: unknown): MonacoDisposable;
    setMonarchTokensProvider(languageId: string, languageDef: MonarchGrammar): MonacoDisposable;
    registerCompletionItemProvider(languageId: string, provider: MonacoCompletionProviderLike): MonacoDisposable;
    registerHoverProvider(languageId: string, provider: MonacoHoverProviderLike): MonacoDisposable;
    registerDocumentFormattingEditProvider(languageId: string, provider: MonacoFormattingProviderLike): MonacoDisposable;
    CompletionItemKind?: Record<string, number>;
  };
  editor: {
    setModelMarkers(model: MonacoModelLike, owner: string, markers: readonly MonacoMarkerLike[]): void;
  };
  MarkerSeverity?: Record<string, number>;
}

export interface MonacoBindingOptions {
  /** 语言 ID，缺省 `expression-dsl`。 */
  languageId?: string;
  /** markers 所有者，缺省与 languageId 相同。 */
  owner?: string;
}

export interface MonacoEditorBinding {
  readonly languageId: string;
  readonly owner: string;
  /** 重新校验模型并把诊断推给 Monaco markers；返回本次写入的 markers。 */
  refreshDiagnostics(model: MonacoModelLike): readonly MonacoMarkerLike[];
  /** 释放全部注册（语言、provider）。 */
  dispose(): void;
}

const COMPLETION_KIND_KEY: Record<CompletionKind, string> = {
  namespace: 'Module', property: 'Property', function: 'Function',
  keyword: 'Keyword', literal: 'Value', variable: 'Variable',
};
const DEFAULT_COMPLETION_KIND: Record<CompletionKind, number> = {
  namespace: 7, property: 8, function: 1, keyword: 16, literal: 12, variable: 4,
};
const MARKER_SEVERITY_KEY: Record<'error' | 'warning' | 'hint', string> = {
  error: 'Error', warning: 'Warning', hint: 'Hint',
};
const DEFAULT_MARKER_SEVERITY: Record<'error' | 'warning' | 'hint', number> = {
  error: 8, warning: 4, hint: 1,
};

/** 语义高亮类别 → Monarch token 名的映射（供宿主需要把 highlight() 接到自定义着色时复用）。 */
export const HIGHLIGHT_TOKEN_NAME: Readonly<Record<HighlightKind, string>> = {
  namespace: 'namespace', function: 'entity.name.function', property: 'variable.property',
  variable: 'variable', keyword: 'keyword', literal: 'keyword.literal',
  number: 'number', string: 'string', template: 'string.template',
  operator: 'operator', punctuation: 'delimiter', comment: 'comment', invalid: 'invalid',
};

/**
 * 构造 Monarch 语法：关键字/字面量来自 Core 的 RESERVED_WORDS，数字/字符串/模板/注释/运算符
 * 与 §4.2 词法约定一致（注释不嵌套；模板整体按字符串着色）。
 */
export function createMonarchGrammar(): MonarchGrammar {
  const literals = ['true', 'false', 'null', 'undefined'];
  // 1.3.0：上下文关键字 let/while/try/catch 不在 Core 保留字表内（标识符位仍合法），
  // 但 Monarch 无上下文分析能力，统一按 keyword 着色以覆盖常见写法
  const contextual = ['let', 'while', 'try', 'catch'];
  const keywords = [...RESERVED_WORDS, ...contextual].filter((w) => !literals.includes(w));
  return {
    defaultToken: '',
    tokenPostfix: '.expr',
    keywords,
    literals,
    operators: ['|>', '?.', '=>', '===', '!==', '==', '!=', '<=', '>=', '&&', '||', '??', '+', '-', '*', '/', '%', '<', '>', '!', '?', ':', '.'],
    tokenizer: {
      root: [
        [/\/\/.*$/, 'comment'],
        [/\/\*/, 'comment', '@blockComment'],
        [/\s+/, 'white'],
        [/`/, 'string.template', '@template'],
        [/"/, 'string', '@doubleString'],
        [/'/, 'string', '@singleString'],
        [/\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/, 'number'],
        [/[A-Za-z_$][A-Za-z0-9_$]*/, { cases: { '@literals': 'keyword.literal', '@keywords': 'keyword', '@default': 'identifier' } }],
        [/[{}()\[\]]/, '@brackets'],
        [/[;,.]/, 'delimiter'],
        [/===|!==|\|>|\?\.|=>|==|!=|<=|>=|&&|\|\||\?\?|[+\-*/%<>!?:]/, 'operator'],
      ],
      blockComment: [
        [/[^*/]+/, 'comment'],
        [/\*\//, 'comment', '@pop'],
        [/[*/]/, 'comment'],
      ],
      doubleString: [
        [/[^"\\]+/, 'string'],
        [/\\./, 'string.escape'],
        [/"/, 'string', '@pop'],
      ],
      singleString: [
        [/[^'\\]+/, 'string'],
        [/\\./, 'string.escape'],
        [/'/, 'string', '@pop'],
      ],
      template: [
        [/[^`\\]+/, 'string.template'],
        [/\\./, 'string.escape'],
        [/`/, 'string.template', '@pop'],
      ],
    },
  };
}

function toMonacoRange(range: { startLine: number; startColumn: number; endLine: number; endColumn: number }): MonacoRangeLike {
  return {
    startLineNumber: range.startLine, startColumn: range.startColumn,
    endLineNumber: range.endLine, endColumn: range.endColumn,
  };
}

function offsetOf(model: MonacoModelLike, position: MonacoPositionLike): number {
  const source = model.getValue();
  if (typeof model.getOffsetAt === 'function') return clampOffset(source, model.getOffsetAt(position));
  return positionToOffset(source, position.lineNumber, position.column);
}

function completionKindValue(monaco: MonacoLike, kind: CompletionKind): number {
  const table = monaco.languages.CompletionItemKind;
  const key = COMPLETION_KIND_KEY[kind];
  const v = table ? table[key] : undefined;
  return typeof v === 'number' ? v : DEFAULT_COMPLETION_KIND[kind];
}

function markerSeverityValue(monaco: MonacoLike, severity: 'error' | 'warning' | 'hint'): number {
  const table = monaco.MarkerSeverity;
  const key = MARKER_SEVERITY_KEY[severity];
  const v = table ? table[key] : undefined;
  return typeof v === 'number' ? v : DEFAULT_MARKER_SEVERITY[severity];
}

/**
 * 把编辑器服务接入 Monaco：注册语言、Monarch 高亮、补全、hover、格式化 provider，
 * 并返回 refreshDiagnostics / dispose 句柄。可重复调用（每次独立注册，dispose 互不影响）。
 */
export function registerMonacoExpressionLanguage(
  monaco: MonacoLike,
  editor: ExpressionEditor,
  options: MonacoBindingOptions = {},
): MonacoEditorBinding {
  if (monaco === null || typeof monaco !== 'object' || !monaco.languages || !monaco.editor) {
    throw new TypeError('monaco namespace with languages/editor is required');
  }
  const languageId = options.languageId ?? 'expression-dsl';
  const owner = options.owner ?? languageId;
  const disposables: MonacoDisposable[] = [];

  disposables.push(monaco.languages.register({ id: languageId, extensions: ['.expr'], aliases: ['Expression DSL'] }));
  disposables.push(monaco.languages.setLanguageConfiguration(languageId, {
    comments: { lineComment: '//', blockComment: ['/*', '*/'] },
    brackets: [
      { open: '(', close: ')' },
      { open: '[', close: ']' },
      { open: '{', close: '}' },
    ],
    autoClosingPairs: [
      { open: '(', close: ')' }, { open: '[', close: ']' }, { open: '{', close: '}' },
      { open: '"', close: '"' }, { open: "'", close: "'" }, { open: '`', close: '`' },
    ],
    surroundingPairs: [
      { open: '(', close: ')' }, { open: '[', close: ']' }, { open: '{', close: '}' },
      { open: '"', close: '"' }, { open: "'", close: "'" }, { open: '`', close: '`' },
    ],
  }));
  disposables.push(monaco.languages.setMonarchTokensProvider(languageId, createMonarchGrammar()));

  disposables.push(monaco.languages.registerCompletionItemProvider(languageId, {
    triggerCharacters: ['.', ' ', '(', '[', ',', '|'],
    provideCompletionItems(model, position) {
      const source = model.getValue();
      const list = editor.complete(source, offsetOf(model, position));
      const suggestions: MonacoCompletionItemLike[] = list.items.map((item) => {
        const suggestion: MonacoCompletionItemLike = {
          label: item.label,
          kind: completionKindValue(monaco, item.kind),
          detail: item.detail,
          insertText: item.insertText,
          sortText: item.sortText,
          range: toMonacoRange(item.range),
        };
        if (item.documentation !== undefined) suggestion.documentation = item.documentation;
        return suggestion;
      });
      return { suggestions };
    },
  }));

  disposables.push(monaco.languages.registerHoverProvider(languageId, {
    provideHover(model, position) {
      const source = model.getValue();
      const info = editor.hover(source, offsetOf(model, position));
      if (info === null) return null;
      return { contents: [{ value: info.markdown }], range: toMonacoRange(info.range) };
    },
  }));

  disposables.push(monaco.languages.registerDocumentFormattingEditProvider(languageId, {
    provideDocumentFormattingEdits(model) {
      const source = model.getValue();
      const result = editor.format(source);
      if (!result.changed) return [];
      const end = offsetToPosition(source, source.length);
      return [{
        range: { startLineNumber: 1, startColumn: 1, endLineNumber: end.line, endColumn: end.column },
        text: result.formatted,
      }];
    },
  }));

  return {
    languageId,
    owner,
    refreshDiagnostics(model) {
      const source = model.getValue();
      const markers: MonacoMarkerLike[] = editor.diagnose(source).map((d) => {
        const r = d.range ?? { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 };
        return {
          severity: markerSeverityValue(monaco, d.severity),
          code: d.code,
          message: d.message,
          source: owner,
          startLineNumber: r.startLine, startColumn: r.startColumn,
          endLineNumber: r.endLine, endColumn: r.endColumn,
        };
      });
      monaco.editor.setModelMarkers(model, owner, markers);
      return markers;
    },
    dispose() {
      for (const d of disposables) d.dispose();
      disposables.length = 0;
    },
  };
}
