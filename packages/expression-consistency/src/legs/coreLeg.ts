/**
 * Node 腿（Core in-process 引擎）：§7.6.1 规则 7 的 Node 运行时路径，
 * 也是"浏览器主线程腿"的同构参照——两者跑同一份 Core 产物，差别只在宿主全局面。
 *
 * 隔离口径：每个向量装配一台独立引擎。原因：Core 的结果缓存键包含上下文依赖版本（§4.5.2），
 * 而向量快照的 versions 固定为 1；跨向量复用引擎会让不同 data 命中同一缓存条目
 * （表现为 steps=0 与陈旧值），与真实宿主"数据变更必须递增版本"的契约不符。
 */
import { createExpressionEngine, snapshotProvider } from '@lowcode-expr/core';
import type {
  ExpressionEngine, ExpressionProfile, FunctionRegistrySnapshot, SecurityPolicy,
} from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import { projectDiagnostics, projectError } from '../normalize';
import type { DifferentialLeg, DifferentialVector, NormalizedOutcome } from '../types';
import {
  VECTOR_LANGUAGE_VERSION, VECTOR_TENANT_ID, buildVectorGrant, buildVectorPolicy, buildVectorScope,
} from './shared';

export interface CoreLegOptions {
  /** 腿名，缺省 `'node'`。 */
  readonly name?: string;
  readonly tenantId?: string;
  readonly languageVersion?: string;
  readonly registry?: FunctionRegistrySnapshot;
  readonly policy?: SecurityPolicy;
}

/** Core in-process 腿句柄。 */
export interface CoreLeg extends DifferentialLeg {
  evaluate(vector: DifferentialVector): NormalizedOutcome;
  dispose(): void;
}

/** 构造 Core in-process 腿：compile → createContext → evaluateSync，全程不复制语义。 */
export function createCoreLeg(options: CoreLegOptions = {}): CoreLeg {
  const name = options.name ?? 'node';
  const tenantId = options.tenantId ?? VECTOR_TENANT_ID;
  const languageVersion = options.languageVersion ?? VECTOR_LANGUAGE_VERSION;
  const registry = options.registry ?? registerStandardFunctions().buildSnapshot();
  const policy = options.policy ?? buildVectorPolicy(registry, tenantId);

  return {
    name,
    evaluate(vector: DifferentialVector): NormalizedOutcome {
      const profile: ExpressionProfile = vector.profile ?? 'transform';
      const grant = buildVectorGrant(profile, policy);
      const engine: ExpressionEngine = createExpressionEngine({
        languageVersion,
        registry,
        policy,
        scope: snapshotProvider({ values: { page: {}, form: {}, env: {} }, versions: {} }),
      });
      try {
        const compiled = engine.compile(vector.source, { profile });
        const diagnostics = projectDiagnostics(compiled.diagnostics);
        if (!compiled.success || compiled.artifact === null) {
          return { kind: 'compile-error', diagnostics };
        }
        const ctxRes = engine.createContext({
          profile,
          grant,
          scope: buildVectorScope(vector.data),
          expression: compiled.artifact,
          traceId: `diff-${vector.id}`,
          tenantId,
        });
        if (!ctxRes.ok) {
          return { kind: 'context-error', error: projectError(ctxRes.error), diagnostics };
        }
        const ctx = ctxRes.value;
        const result = engine.evaluateSync(compiled.artifact, ctx);
        const stats = ctx.trace ? ctx.trace.stats : ctx.budget.snapshot();
        const statsProjection = { steps: stats.steps };
        if (result.ok) {
          return {
            kind: 'ok',
            value: result.value,
            valueUndefined: result.value === undefined,
            diagnostics,
            stats: statsProjection,
          };
        }
        return {
          kind: 'runtime-error',
          error: projectError(result.error),
          diagnostics,
          stats: statsProjection,
        };
      } finally {
        engine.dispose();
      }
    },
    dispose(): void {
      // 引擎按向量装配与释放，本腿无跨向量资源
    },
  };
}
