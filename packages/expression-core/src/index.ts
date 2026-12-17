/**
 * expression-core 公共 API（§5.3 / §15）。
 * 只暴露稳定类型，不暴露 Lexer/Parser 内部实现类；
 * 编译/校验错误用结构化结果，执行错误统一 Result。
 */
import './globals';
export { newAbortController } from './globals';

export type {
  ExpressionProfile, ExpressionValue, PlainObject, TypeRef, PropertyType,
  SourcePosition, SourceSpan, NodeId, Result, ValidationResult,
} from './types';
export { ALL_PROFILES, ok, err } from './types';

export type { ExpressionErrorCode, PipelinePhase, DiagnosticPhase, DiagSpanOwner, ErrorMeta } from './errors/codes';
export { ERROR_META, ALL_ERROR_CODES } from './errors/codes';
export type { Diagnostic, ExpressionError, UnspecifiedSemanticsDetails } from './errors/diagnostic';
export { makeDiagnostic, makeError, EngineConfigError } from './errors/diagnostic';

export type {
  ExpressionNode, BaseNode, NodeKind, LiteralNode, IdentifierNode, ArrayNode, ObjectNode,
  ObjectPropertyNode, MemberNode, CallNode, UnaryNode, BinaryNode, ConditionalNode,
  ArrowFunctionNode, LetNode, VarNode, AssignNode, SeqNode, WhileNode, TryNode, ThrowNode,
  TemplateNode, PipeNode, PipeStage, AwaitNode, StaticKeyRecord, NodePath,
} from './ast/nodes';
export { ALL_NODE_KINDS } from './ast/nodes';
export { childrenOf, countNodes, astDepth, preorder, nodePathOf } from './ast/children';
export { serializeAst, encodeLiteral, decodeLiteral } from './ast/serialize';
export { parseNode } from './ast/parseNode';

export type { Token, TokenKind } from './lexer/lexer';
export { lex, RESERVED_WORDS } from './lexer/lexer';
export { parse } from './parser/parser';

export type {
  CompiledExpression, CompileResult, CompileOptions, ParseResult, ValidateOptions,
  ExpressionAnalysis, PurityReason, PurityReasonCode,
} from './compiler/artifact';
export { COMPILER_VERSION, RUNTIME_VERSION, CORE_API_VERSION, CORE_VERSION } from './compiler/artifact';
export { analyze } from './compiler/analyzer';

export type { ExecutionLimits } from './runtime/limits';
export { PROFILE_BASELINES, ENGINE_BASELINE, effectiveLimits } from './runtime/limits';
export type { BudgetConsumer, ExecutionStats } from './runtime/budget';
export { createBudget } from './runtime/budget';
export type { ExecutionContext } from './runtime/context';
export type { ExecutionTrace, TraceEvent } from './runtime/trace';
export type { AsyncRuntime } from './runtime/asyncRuntime';
export { createInterpreter } from './runtime/interpreter';
export { numberToString } from './runtime/numberFormat';
export {
  validateValue, toTruth, strictEquals, looseEquals, valueTag,
  canonicalSerialize, canonicalBytes, createSafeValueFactory,
} from './runtime/values';
export type { SafeValueFactory } from './runtime/values';

export type { ScopeProvider, ProviderRead, ScopeSnapshot, LazyProviderOptions, RemoteScopeProvider } from './scope/provider';
export { snapshotProvider, lazyProvider, snapshotBytes, normalizeContextValue } from './scope/provider';
export type { ReadMemo } from './scope/memo';
export { createReadMemo } from './scope/memo';

export type { DependencyDescriptor, DependencyTracker } from './dependency/tracker';
export { createDependencyTracker } from './dependency/tracker';

// 三类缓存键构造与 LRU 载体（§8.4，第三阶段批 2）：键构造器导出供 T2-CACHE-05 对键构成做机器判
// （编译键逐项覆盖绑定八项、Parse 键刻意不含 runtimeVersion）；LRU 供平台侧调度器复用同形淘汰。
export type { CompileKeyParts, DepVersion } from './cache/keys';
export {
  parseCacheKey, compileCacheKey, resultCacheKey, collectDepVersions, recheckDepVersions, grantAuthFingerprint,
} from './cache/keys';
export type { LruCache } from './cache/lru';
export { createLruCache } from './cache/lru';

export type {
  FunctionDefinition, FunctionParameter, FunctionTrust, FunctionContext, HigherOrderContext,
  FunctionRegistryBuilder, FunctionRegistrySnapshot, LambdaSpec, LambdaHandle, LambdaInvoker,
} from './functions/types';
export { brandHandle } from './functions/types';
export { createRegistryBuilder, resolveFunction, isRegistrySnapshot, RESERVED_NAMESPACES } from './functions/registry';

export { assertSafeKey, isDangerousKey, normalizeKeyName, SafeKeyViolation } from './security/safeKey';
export type { AssertSafeKeyOpts } from './security/safeKey';
export { accessorGet, accessorHas } from './runtime/accessor';
export type {
  SecurityPolicy, SecurityPolicySnapshot, CapabilityGrant, CapabilityView, PropertyRule,
} from './security/policy';
export {
  freezePolicySnapshot, createCapabilityView, policyFingerprint, policySnapshotFingerprint,
  parsePathPattern, matchPathPattern, ruleMatches, validatePropertyRules,
} from './security/policy';
export { sha256Hex, utf8ByteLength } from './security/sha256';

export type { EngineOptions, ExpressionEngine, EngineStats } from './engine';
export { createExpressionEngine, unwrapResult, contextFingerprintOf } from './engine';