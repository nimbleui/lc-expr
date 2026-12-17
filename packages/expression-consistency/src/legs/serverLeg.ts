/**
 * 服务端腿（§7.6.1 规则 7 / @lowcode-expr/server）：每向量按租户装配一台服务端运行时并走
 * `evaluate` 的结构化响应面，把五态响应归一化成与其它腿同形的 NormalizedOutcome。
 */
import { createServerRuntime } from '@lowcode-expr/server';
import type {
  ExpressionProfile, FunctionRegistrySnapshot, SecurityPolicy,
} from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import { projectDiagnostics, projectError } from '../normalize';
import type { DifferentialLeg, DifferentialVector, NormalizedOutcome } from '../types';
import {
  VECTOR_LANGUAGE_VERSION, VECTOR_TENANT_ID, buildVectorGrant, buildVectorPolicy, buildVectorScope,
} from './shared';

export interface ServerLegOptions {
  readonly name?: string;
  readonly tenantId?: string;
  readonly languageVersion?: string;
  readonly registry?: FunctionRegistrySnapshot;
  readonly policy?: SecurityPolicy;
}

/** 服务端腿句柄。 */
export interface ServerLeg extends DifferentialLeg {
  evaluate(vector: DifferentialVector): NormalizedOutcome;
  dispose(): void;
}

/** 构造服务端腿：复用 @lowcode-expr/server 的完整求值链路（编译 → 上下文 → 执行 → 响应归一化）。 */
export function createServerLeg(options: ServerLegOptions = {}): ServerLeg {
  const name = options.name ?? 'server';
  const tenantId = options.tenantId ?? VECTOR_TENANT_ID;
  const languageVersion = options.languageVersion ?? VECTOR_LANGUAGE_VERSION;
  const registry = options.registry ?? registerStandardFunctions().buildSnapshot();
  const policy = options.policy ?? buildVectorPolicy(registry, tenantId);

  return {
    name,
    evaluate(vector: DifferentialVector): NormalizedOutcome {
      const profile: ExpressionProfile = vector.profile ?? 'transform';
      const grant = buildVectorGrant(profile, policy);
      const scope = buildVectorScope(vector.data);
      const runtime = createServerRuntime({
        tenants: [{ tenantId, languageVersion, policy, registry, scope }],
      });
      try {
        const res = runtime.evaluate({
          tenantId,
          source: vector.source,
          profile,
          grant,
          traceId: `diff-${vector.id}`,
        });
        const diagnostics = projectDiagnostics(res.diagnostics);
        const stats = res.stats ? { steps: res.stats.steps } : undefined;
        if (res.status === 'ok') {
          return {
            kind: 'ok',
            value: res.value,
            valueUndefined: res.value === undefined,
            diagnostics,
            ...(stats ? { stats } : {}),
          };
        }
        if (res.status === 'compile-error') {
          return { kind: 'compile-error', diagnostics };
        }
        if (!res.error) {
          return { kind: 'leg-error', legError: `server ${res.status} without error object` };
        }
        if (res.status === 'runtime-error') {
          return { kind: 'runtime-error', error: projectError(res.error), diagnostics, ...(stats ? { stats } : {}) };
        }
        if (res.status === 'context-error') {
          return { kind: 'context-error', error: projectError(res.error), diagnostics };
        }
        return { kind: 'rejected', error: projectError(res.error), diagnostics };
      } finally {
        runtime.dispose();
      }
    },
    dispose(): void {
      // 运行时按向量装配与释放，本腿无跨向量资源
    },
  };
}
