/**
 * 编辑器服务装配（§12.1 十二项能力的统一入口）。
 *
 * 装配期校验 fail-closed：engine 必须提供 parse / compile / validate / analyze；profile 必须在
 * §3.4 六档内；maxCompletionItems 必须为正整数。编辑器不创建也不销毁 engine——它复用宿主同一套
 * policy / registry / scope / languageVersion，保证"编辑器里看到的诊断"与"保存后编译的结果"同源。
 */
import { ALL_PROFILES } from '@lowcode-expr/core';
import type { ExpressionProfile } from '@lowcode-expr/core';
import type { EditorModel, ExpressionEditor, ExpressionEditorOptions } from './types';
import { highlightSource } from './editor/highlight';
import { completeAt } from './completion/completion';
import { hoverAt } from './hover/hover';
import { formatSource } from './formatter/formatter';
import { analyzeDependencies, buildFunctionItems, buildVariableItems } from './editor/panels';
import { runPreview } from './editor/preview';
import { buildDebugView } from './editor/debug';
import { buildConditionExpression } from './editor/conditionBuilder';
import { diagnoseSource } from './diagnostics/diagnostics';

function assertProfile(profile: unknown, label: string): asserts profile is ExpressionProfile {
  if (typeof profile !== 'string' || !ALL_PROFILES.includes(profile as ExpressionProfile)) {
    throw new RangeError(`${label} must be one of: ${ALL_PROFILES.join(', ')}`);
  }
}

/**
 * 创建编辑器服务。
 * @param options engine 必填；profile 缺省 pure-sync；expectedType / expressionId 透传给编译与诊断
 */
export function createExpressionEditor(options: ExpressionEditorOptions): ExpressionEditor {
  if (options === null || typeof options !== 'object') throw new TypeError('ExpressionEditorOptions required');
  const engine = options.engine;
  if (
    engine === null || typeof engine !== 'object'
    || typeof engine.parse !== 'function' || typeof engine.compile !== 'function'
    || typeof engine.validate !== 'function' || typeof engine.analyze !== 'function'
    || engine.options === null || typeof engine.options !== 'object'
  ) {
    throw new TypeError('engine with parse/compile/validate/analyze and options is required');
  }
  const profile: ExpressionProfile = options.profile ?? 'pure-sync';
  assertProfile(profile, 'profile');
  const maxCompletionItems = options.maxCompletionItems ?? 200;
  if (!Number.isInteger(maxCompletionItems) || maxCompletionItems < 1) {
    throw new RangeError('maxCompletionItems must be a positive integer');
  }

  const engineOptions = engine.options;
  const registry = engineOptions.registry;
  const scope = engineOptions.scope;
  const namespaces: readonly string[] = Object.freeze(
    scope ? [...scope.namespaces()] : [...engineOptions.policy.allowedNamespaces],
  );
  const functionMap = new Map(registry.definitions.map((d) => [d.name, d] as const));

  const model: EditorModel = {
    engine,
    profile,
    ...(options.expectedType !== undefined ? { expectedType: options.expectedType } : {}),
    ...(options.expressionId !== undefined ? { expressionId: options.expressionId } : {}),
    registry,
    namespaces,
    languageVersion: engineOptions.languageVersion,
    maxCompletionItems,
    schemaOf: (namespace: string) => (scope ? scope.schema(namespace) : undefined),
    functionOf: (name: string) => functionMap.get(name),
  };

  const compileOpts = () => ({
    profile,
    ...(model.expectedType !== undefined ? { expectedType: model.expectedType } : {}),
    ...(model.expressionId !== undefined ? { expressionId: model.expressionId } : {}),
  });

  return {
    profile,
    languageVersion: model.languageVersion,
    namespaces,
    registry,
    highlight: (source) => highlightSource(source, profile, registry, namespaces),
    diagnose: (source) => diagnoseSource(engine, source, compileOpts()),
    complete: (source, offset) => completeAt(source, offset, model),
    hover: (source, offset) => hoverAt(source, offset, model),
    format: (source) => formatSource(source, engine, profile),
    variables: () => buildVariableItems(namespaces, model.schemaOf),
    functions: (target?: ExpressionProfile) => {
      const p = target ?? profile;
      assertProfile(p, 'profile');
      return buildFunctionItems(registry, p);
    },
    analyzeDependencies: (source) => analyzeDependencies(engine, source, compileOpts()),
    preview: (source, input) => runPreview(engine, source, compileOpts(), input),
    debug: (source, input) => buildDebugView(engine, source, compileOpts(), input),
    buildCondition: (spec) => buildConditionExpression(engine, spec, compileOpts()),
  };
}
