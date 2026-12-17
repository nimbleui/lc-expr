/**
 * 面板数据源（§12.1「变量面板：当前作用域变量」「函数面板：当前 Profile 可用函数」「依赖分析：展示依赖路径」）。
 *
 * 三类数据都直接来自 Core 的公开结论：变量来自 ScopeProvider.schema、函数来自 Registry 快照、
 * 依赖来自 engine.analyze（与 compile 同一条分析链）；本模块只做展开与展示文本化。
 */
import type { ExpressionEngine, ExpressionProfile, FunctionRegistrySnapshot, TypeRef } from '@lowcode-expr/core';
import type {
  DependencyAnalysis, DependencyItem, EditorDiagnostic, FunctionItem, VariableItem,
} from '../types';
import { formatTypeRef, propertiesOfType, toFunctionItem } from '../editor/typeText';
import { dependencyPathText } from '../editor/source';
import { hasErrorDiagnostic, mapDiagnostics } from '../diagnostics/diagnostics';

/** 变量面板展开上限：防病态 Schema 展开成海量条目拖垮编辑器（depth 与总量双闸）。 */
const MAX_VARIABLE_DEPTH = 8;
const MAX_VARIABLE_ITEMS = 2000;

function keyPath(base: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
}

/**
 * 变量面板：把命名空间清单 + Schema 展开为扁平路径列表（深度优先，保留 Schema 声明顺序）。
 * 未声明 Schema 的命名空间产出单个根条目（type=unknown，hasChildren=false），不猜测结构。
 */
export function buildVariableItems(
  namespaces: readonly string[],
  schemaOf: (namespace: string) => TypeRef | undefined,
): VariableItem[] {
  const out: VariableItem[] = [];
  const visit = (
    namespace: string, path: string, name: string, typeRef: TypeRef,
    depth: number, optional: boolean, readonly: boolean,
  ): void => {
    if (out.length >= MAX_VARIABLE_ITEMS) return;
    const props = propertiesOfType(typeRef);
    out.push({
      path, namespace, name, type: formatTypeRef(typeRef), typeRef,
      optional, readonly, depth, hasChildren: props.length > 0,
    });
    if (props.length === 0 || depth >= MAX_VARIABLE_DEPTH) return;
    for (const p of props) {
      visit(namespace, keyPath(path, p.key), p.key, p.type, depth + 1, p.optional, p.readonly);
    }
  };
  for (const ns of namespaces) {
    const schema: TypeRef = schemaOf(ns) ?? { kind: 'unknown' };
    visit(ns, ns, ns, schema, 0, false, false);
  }
  return out;
}

/** 函数面板：过滤出当前 Profile 可用的函数（allowedProfiles 含该档位），保留注册顺序。 */
export function buildFunctionItems(registry: FunctionRegistrySnapshot, profile: ExpressionProfile): FunctionItem[] {
  return registry.definitions
    .filter((d) => d.allowedProfiles.includes(profile))
    .map(toFunctionItem);
}

/** 按 category 分组（保持分组首次出现顺序，组内保持输入顺序）。 */
export function groupFunctionsByCategory(items: readonly FunctionItem[]): { category: string; items: FunctionItem[] }[] {
  const groups = new Map<string, FunctionItem[]>();
  for (const item of items) {
    const list = groups.get(item.category);
    if (list) list.push(item);
    else groups.set(item.category, [item]);
  }
  return [...groups.entries()].map(([category, groupItems]) => ({ category, items: groupItems }));
}

/**
 * 依赖分析：调用 engine.analyze 并把依赖描述符、命名空间、能力标签、推断类型与成本投影为面板模型。
 * 解析/分析失败时 engine.analyze 返回保守空结论 + 诊断，本函数按诊断判 ok，不把空依赖误报为"无依赖"。
 */
export function analyzeDependencies(
  engine: ExpressionEngine,
  source: string,
  opts: { profile: ExpressionProfile; expectedType?: TypeRef; expressionId?: string },
): DependencyAnalysis {
  const analysis = engine.analyze(source, {
    profile: opts.profile,
    ...(opts.expectedType !== undefined ? { expectedType: opts.expectedType } : {}),
    ...(opts.expressionId !== undefined ? { expressionId: opts.expressionId } : {}),
  });
  const diagnostics: EditorDiagnostic[] = mapDiagnostics(analysis.diagnostics);
  const items: DependencyItem[] = analysis.dependencies.map((d) => ({
    namespace: d.namespace,
    path: [...d.path],
    pathText: dependencyPathText(d.namespace, d.path),
    dynamic: d.dynamic,
  }));
  return {
    ok: !hasErrorDiagnostic(diagnostics),
    items,
    namespaces: [...analysis.namespaces],
    requiredCapabilities: [...analysis.requiredCapabilities],
    inferredType: formatTypeRef(analysis.inferredType),
    inferredTypeRef: analysis.inferredType,
    pure: analysis.pure,
    estimatedCost: {
      steps: analysis.estimatedCost.steps,
      functionCost: analysis.estimatedCost.functionCost,
      callbacks: analysis.estimatedCost.callbacks,
    },
    diagnostics,
  };
}
