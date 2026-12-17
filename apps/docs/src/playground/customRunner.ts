import type {
  ExpressionProfile,
  ExpressionValue,
  FunctionDefinition,
  FunctionRegistrySnapshot,
} from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import type { CustomFunctionDraft } from '../data/customFunctions';
import { customTypeRefOf, draftToDefinitionCode } from '../data/customFunctions';
import { runExpression } from './runner';
import type { RunOutcome } from './runner';
import { validateSafeImplementation } from './safeImpl';

export interface RegisterErrorView {
  code: string;
  phase: string;
  message: string;
  details?: unknown;
}

export interface CustomRunResult {
  buildError: string | null;
  safetyErrors: string[];
  registerOk: boolean;
  registerError: RegisterErrorView | null;
  fingerprint: string | null;
  functionCount: number | null;
  outcome: RunOutcome | null;
  executeError: string | null;
  definitionCode: string;
}

export interface CustomRunInput {
  draft: CustomFunctionDraft;
  expression: string;
  profile: ExpressionProfile;
  contextText: string;
  /** 是否启用安全子集静态校验（默认 true） */
  safeMode?: boolean;
}

/**
 * 把用户填写的草稿装配成 FunctionDefinition 并走完整链路：
 * 新建 Builder → register（校验元数据与版本）→ buildSnapshot → 引擎 compile/analyze/evaluate。
 * 每次运行都重新注册一份新快照，保证与标准库的 36 个函数共存且不污染全局状态。
 */
export function runCustomFunction(input: CustomRunInput): CustomRunResult {
  const { draft } = input;
  const definitionCode = draftToDefinitionCode(draft);
  const base: CustomRunResult = {
    buildError: null,
    safetyErrors: [],
    registerOk: false,
    registerError: null,
    fingerprint: null,
    functionCount: null,
    outcome: null,
    executeError: null,
    definitionCode,
  };

  if (input.safeMode !== false) {
    const checked = validateSafeImplementation(draft.body);
    if (!checked.ok) {
      return { ...base, safetyErrors: checked.errors };
    }
  }

  let impl: (args: readonly unknown[], ctx: unknown) => unknown;
  try {
    // 浏览器内演示用：把实现体编译成宿主函数（与引擎 DSL 的 AST 解释执行无关，这里是宿主侧实现体）
    impl = new Function('args', 'ctx', draft.body) as (args: readonly unknown[], ctx: unknown) => unknown;
  } catch (err) {
    return { ...base, buildError: `实现体编译失败：${(err as Error).message}` };
  }

  let executeError: string | null = null;
  const definition: FunctionDefinition = {
    name: draft.name.trim(),
    version: draft.version.trim(),
    description: draft.description,
    category: draft.category.trim() || 'custom',
    params: draft.params.map((p) => ({
      name: p.name.trim(),
      type: customTypeRefOf(p.typeKey),
      required: p.required,
    })),
    returns: customTypeRefOf(draft.returnsKey),
    pure: draft.pure,
    async: false,
    trust: 'platform',
    allowedProfiles: [...draft.allowedProfiles],
    requiredCapabilities: [],
    cost: 1,
    execute: (args) => {
      try {
        return impl(args, null) as ExpressionValue;
      } catch (err) {
        executeError = err instanceof Error ? err.message : String(err);
        return undefined;
      }
    },
  };

  const builder = registerStandardFunctions();
  const registered = builder.register(definition);
  if (!registered.ok) {
    const e = registered.error;
    return {
      ...base,
      registerError: {
        code: e.code,
        phase: e.phase,
        message: e.message,
        details: (e as { details?: unknown }).details,
      },
    };
  }

  const snapshot: FunctionRegistrySnapshot = builder.buildSnapshot();
  let outcome: RunOutcome | null = null;
  let thrown: string | null = null;
  try {
    outcome = runExpression(
      {
        source: input.expression,
        profile: input.profile,
        expectedType: undefined,
        expectedTypeLabel: '不限制',
        contextText: input.contextText,
      },
      snapshot,
    );
  } catch (err) {
    thrown = err instanceof Error ? err.message : String(err);
  }

  return {
    ...base,
    registerOk: true,
    fingerprint: snapshot.fingerprint,
    functionCount: snapshot.definitions.length,
    outcome,
    executeError: thrown ?? executeError,
  };
}
