/**
 * 可视化条件构建器（§12.2）：无代码条件（变量路径 + 比较运算符 + 标量常量，and/or 组合）→ DSL 源码 → AST。
 *
 * 与代码编辑器共用同一解析/编译链路：本模块只负责把结构化条件序列化为规范源码，随后交给
 * engine.parse（取 AST）与 engine.validate（取完整诊断），不另造一套条件 AST 或求值语义。
 * 非法 spec 在装配边界 fail-closed：缺字段/类型错抛 TypeError，取值越界（非法路径、未知运算符、
 * 空组合、非有限数字）抛 RangeError。
 */
import type { ExpressionEngine, ExpressionProfile, TypeRef } from '@lowcode-expr/core';
import type {
  ConditionBuildResult, ConditionComparison, ConditionSpec,
} from '../types';
import { diagnoseSource, hasErrorDiagnostic } from '../diagnostics/diagnostics';

const PATH_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;
const OPERATORS = new Set(['==', '!=', '===', '!==', '<', '<=', '>', '>=']);

function literalText(value: ConditionComparison['value']): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('condition comparison value must be a finite number');
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === null) return 'null';
  throw new TypeError('condition comparison value must be string | number | boolean | null');
}

/** 把结构化条件序列化为 DSL 源码（纯函数，不依赖引擎）。 */
export function conditionSpecToSource(spec: ConditionSpec): string {
  if (spec === null || typeof spec !== 'object') throw new TypeError('condition spec must be an object');
  if (spec.kind === 'comparison') {
    if (typeof spec.path !== 'string' || !PATH_RE.test(spec.path)) {
      throw new RangeError(`invalid condition variable path: ${String(spec.path)}`);
    }
    if (!OPERATORS.has(spec.operator)) {
      throw new RangeError(`unsupported condition operator: ${String(spec.operator)}`);
    }
    return `${spec.path} ${spec.operator} ${literalText(spec.value)}`;
  }
  if (spec.kind === 'group') {
    if (spec.combinator !== 'and' && spec.combinator !== 'or') {
      throw new RangeError(`invalid condition combinator: ${String(spec.combinator)}`);
    }
    if (!Array.isArray(spec.items) || spec.items.length === 0) {
      throw new RangeError('condition group items must be a non-empty array');
    }
    const joiner = spec.combinator === 'and' ? ' && ' : ' || ';
    const parts = spec.items.map((item) => {
      const text = conditionSpecToSource(item);
      const needsParens = item.kind === 'group' && item.items.length > 1 && item.combinator !== spec.combinator;
      return needsParens ? `(${text})` : text;
    });
    return parts.join(joiner);
  }
  throw new TypeError(`unknown condition spec kind: ${String((spec as { kind?: unknown }).kind)}`);
}

/** spec → 源码 → engine.parse（AST）+ engine.validate（完整诊断）。 */
export function buildConditionExpression(
  engine: ExpressionEngine,
  spec: ConditionSpec,
  opts: { profile: ExpressionProfile; expectedType?: TypeRef; expressionId?: string },
): ConditionBuildResult {
  const source = conditionSpecToSource(spec);
  const parsed = engine.parse(source);
  const diagnostics = diagnoseSource(engine, source, opts);
  return {
    source,
    ast: parsed.ast,
    diagnostics,
    success: !hasErrorDiagnostic(diagnostics),
  };
}
