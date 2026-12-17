/**
 * 调试模式视图（§12.1「调试模式：AST 和执行轨迹」，§13.1 执行轨迹）。
 *
 * 两类数据：AST 视图来自 engine.parse（沿 childrenOf 先序遍历，与 §4.4.3 的节点计数同一棵树）；
 * 执行轨迹来自 preview 求值后的 ExecutionTrace（§13.1 的 read/eval/call/callback/deny/exit 六类事件），
 * 逐条渲染为可读行。本模块只做投影，不重新解释节点或事件。
 */
import { childrenOf } from '@lowcode-expr/core';
import type { ExpressionEngine, ExpressionNode, ExpressionProfile, TraceEvent, TypeRef } from '@lowcode-expr/core';
import type { AstViewNode, DebugView, PreviewInput, TraceViewLine } from '../types';
import { diagnoseSource } from '../diagnostics/diagnostics';
import { dependencyPathText } from './source';
import { formatTypeRef } from './typeText';
import { runPreview } from './preview';

function formatLiteral(value: string | number | boolean | null | undefined): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Object.is(value, -0)) return '-0';
  return String(value);
}

/** 单节点摘要（展示用，不参与任何判定）。 */
export function summarizeNode(node: ExpressionNode): string {
  switch (node.kind) {
    case 'Literal': return `Literal ${formatLiteral(node.value)}`;
    case 'Identifier': return `Identifier ${node.name}`;
    case 'Array': return `Array [${node.elements.length}]`;
    case 'Object': return `Object {${node.properties.length}}`;
    case 'Member': {
      if (node.computed) return `Member ${node.optional ? '?.' : ''}[…]`;
      const key = node.property as { kind?: string; value?: string };
      return `Member ${node.optional ? '?.' : '.'}${key.kind === 'StaticKey' && typeof key.value === 'string' ? key.value : '…'}`;
    }
    case 'Call': return `Call ${node.callee.kind === 'Identifier' ? node.callee.name : '…'}`;
    case 'Unary': return `Unary ${node.operator}`;
    case 'Binary': return `Binary ${node.operator}`;
    case 'Conditional': return 'Conditional ?:';
    case 'ArrowFunction': return `Arrow (${node.params.join(', ')}) =>`;
    case 'Let': return `Let ${node.name} = …; …`;
    case 'Var': return `Var ${node.name} = …; …`;
    case 'Assign': return `Assign ${node.name} = …`;
    case 'Seq': return 'Seq ;';
    case 'While': return 'While (…) {…}';
    case 'Try': return `Try {…} Catch ${node.catchName}`;
    case 'Throw': return 'Throw …';
    case 'Template': return `Template (${node.parts.length} 段)`;
    case 'Pipe': return `Pipe (${node.stages.length} 阶段)`;
    case 'Await': return 'Await';
  }
}

function snippet(source: string, node: ExpressionNode, max = 40): string {
  const raw = source.slice(node.span.start.offset, node.span.end.offset).replace(/\s+/g, ' ').trim();
  return raw.length <= max ? raw : raw.slice(0, max - 1) + '…';
}

/** 把 AST 展平为带深度与路径的先序视图，并生成缩进文本。 */
export function buildAstView(source: string, ast: ExpressionNode): { nodes: AstViewNode[]; text: string } {
  const nodes: AstViewNode[] = [];
  const lines: string[] = [];
  const visit = (node: ExpressionNode, depth: number, path: string): void => {
    const spanText = snippet(source, node);
    const summary = summarizeNode(node);
    nodes.push({ id: node.id, kind: node.kind, depth, path, spanText, summary });
    lines.push(`${'  '.repeat(depth)}${summary}${spanText.length > 0 ? ` «${spanText}»` : ''}`);
    childrenOf(node).forEach((child, i) => visit(child, depth + 1, `${path}.${i}`));
  };
  visit(ast, 0, '0');
  return { nodes, text: lines.join('\n') };
}

/** 单条 TraceEvent → 可读行。 */
export function traceEventLine(event: TraceEvent, index: number): TraceViewLine {
  let text: string;
  switch (event.kind) {
    case 'read':
      text = `read ${dependencyPathText(event.namespace, event.path)} -> ${formatTypeRef(event.type)}${event.dynamic ? ' [dynamic]' : ''}`;
      break;
    case 'eval':
      text = `eval ${event.node} -> ${formatTypeRef(event.type)} (${event.elapsedMs}ms)`;
      break;
    case 'call':
      text = `call ${event.name}@${event.version} (${event.argTypes.map((t: TypeRef) => formatTypeRef(t)).join(', ')}) -> ${formatTypeRef(event.returnType)} cost=${event.cost} (${event.elapsedMs}ms)`;
      break;
    case 'callback':
      text = `callback lambdaOf=${event.lambdaOf} index=${event.index}`;
      break;
    case 'deny':
      text = `deny ${event.code} rule=${event.rule}`;
      break;
    case 'exit':
      text = `exit ${event.result}${event.code !== undefined ? ` ${event.code}` : ''}`;
      break;
  }
  return { index, kind: event.kind, text: `[${index}] ${text}` };
}

/** 调试视图：AST + 诊断 +（给了模拟上下文时）执行轨迹。 */
export function buildDebugView(
  engine: ExpressionEngine,
  source: string,
  opts: { profile: ExpressionProfile; expectedType?: TypeRef; expressionId?: string },
  input?: PreviewInput,
): DebugView {
  const diagnostics = diagnoseSource(engine, source, opts);
  const parsed = engine.parse(source);
  const view: DebugView = parsed.ast
    ? (() => {
        const astView = buildAstView(source, parsed.ast);
        return { ast: astView.nodes, astText: astView.text, diagnostics };
      })()
    : { ast: [], astText: '', diagnostics };
  if (input) {
    const preview = runPreview(engine, source, opts, input);
    if (preview.trace) {
      const lines = preview.trace.events.map((e, i) => traceEventLine(e, i));
      view.trace = lines;
      view.traceText = lines.map((l) => l.text).join('\n');
    }
  }
  return view;
}
