/**
 * Web Worker 腿（§7.6.1）：主线程引擎编译产物 → 握手 → eval 信封 → Worker 侧 loadArtifact 重校验与求值。
 *
 * 架构口径：Worker 不编译（规则 1 禁止静默重编译），所以"Worker 腿"= 主线程编译 + Worker 执行；
 * 编译失败向量在宿主侧即收口为 compile-error（与真实页面行为一致）。
 * 分片装配：三个命名空间全部经 chunks 下发（规范化后过值模型复校），Worker 本地零未命中、不触发 read RPC。
 * stats.steps 经宿主 onRemoteStats 只读钩子取得（只作对账面，不进本端账本）。
 *
 * 隔离口径：每个向量新建一对宿主/Worker（一次握手）。Worker 内 Provider 的 version() 恒 0，
 * 复用实例会让同源码不同 data 的向量命中结果缓存（§4.5.2 结果缓存键含依赖版本）。
 */
import {
  createExpressionEngine, effectiveLimits, normalizeContextValue, snapshotProvider,
} from '@lowcode-expr/core';
import type {
  ExecutionLimits, ExecutionStats, ExpressionEngine, ExpressionProfile, ExpressionValue,
  FunctionRegistrySnapshot, SecurityPolicy, TypeRef,
} from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import {
  createChannelPair, createExpressionWorker, createWorkerHost,
} from '@lowcode-expr/worker';
import type { WorkerHost } from '@lowcode-expr/worker';
import { projectDiagnostics, projectError } from '../normalize';
import type { DifferentialLeg, DifferentialVector, NormalizedOutcome } from '../types';
import {
  VECTOR_LANGUAGE_VERSION, VECTOR_TENANT_ID, buildVectorGrant, buildVectorPolicy,
} from './shared';

export interface WorkerLegOptions {
  readonly name?: string;
  readonly tenantId?: string;
  readonly languageVersion?: string;
  readonly registry?: FunctionRegistrySnapshot;
  readonly policy?: SecurityPolicy;
  /** 编译面 Schema 镜像（与主线程同源；缺省 page/form/env 三个未声明 Schema 命名空间）。 */
  readonly schemas?: Record<string, TypeRef | null>;
}

/** 带一次性握手自检的 Worker 腿（prepare 幂等）。 */
export interface WorkerLeg extends DifferentialLeg {
  evaluate(vector: DifferentialVector): Promise<NormalizedOutcome>;
  prepare(): Promise<void>;
  dispose(): void;
}

interface WorkerSession {
  readonly engine: ExpressionEngine;
  readonly host: WorkerHost;
  readonly worker: { dispose(): void };
  readonly remoteHolder: { stats: Readonly<ExecutionStats> | null };
}

/** 构造 Worker 腿：真实内存通道对（createChannelPair）承载宿主与 Worker 双侧。 */
export function createWorkerLeg(options: WorkerLegOptions = {}): WorkerLeg {
  const name = options.name ?? 'worker';
  const tenantId = options.tenantId ?? VECTOR_TENANT_ID;
  const languageVersion = options.languageVersion ?? VECTOR_LANGUAGE_VERSION;
  const registry = options.registry ?? registerStandardFunctions().buildSnapshot();
  const policy = options.policy ?? buildVectorPolicy(registry, tenantId);
  const schemas: Record<string, TypeRef | null> = options.schemas ?? { page: null, form: null, env: null };

  const createSession = (): WorkerSession => {
    const engine = createExpressionEngine({
      languageVersion,
      registry,
      policy,
      scope: snapshotProvider({ values: { page: {}, form: {}, env: {} }, versions: {} }),
    });
    const pair = createChannelPair();
    const worker = createExpressionWorker(pair.worker, { tenantId, languageVersion });
    const remoteHolder: { stats: Readonly<ExecutionStats> | null } = { stats: null };
    const host = createWorkerHost(pair.host, {
      engine,
      tenantId,
      schemas,
      dataScope: snapshotProvider({ values: { page: {}, form: {}, env: {} }, versions: {} }),
      onRemoteStats: (stats) => { remoteHolder.stats = stats; },
    });
    return { engine, host, worker, remoteHolder };
  };

  const disposeSession = (session: WorkerSession): void => {
    session.host.dispose();
    session.worker.dispose();
    session.engine.dispose();
  };

  return {
    name,
    async prepare(): Promise<void> {
      // 自检：真实通道对能完成握手（版本/指纹/策略本体校验全过）后才进入矩阵
      const session = createSession();
      try {
        const hs = await session.host.handshake();
        if (!hs.ok) {
          throw new Error(`worker handshake failed: ${hs.error.code} ${hs.error.message}`);
        }
      } finally {
        disposeSession(session);
      }
    },
    async evaluate(vector: DifferentialVector): Promise<NormalizedOutcome> {
      const profile: ExpressionProfile = vector.profile ?? 'transform';
      const grant = buildVectorGrant(profile, policy);
      const session = createSession();
      try {
        const hs = await session.host.handshake();
        if (!hs.ok) {
          throw new Error(`worker handshake failed: ${hs.error.code} ${hs.error.message}`);
        }
        const compiled = session.engine.compile(vector.source, { profile });
        const diagnostics = projectDiagnostics(compiled.diagnostics);
        if (!compiled.success || compiled.artifact === null) {
          return { kind: 'compile-error', diagnostics };
        }
        const limits: ExecutionLimits = effectiveLimits(
          profile, session.engine.options.limits, policy.maxExecutionTime, undefined,
        );
        const chunks: Record<string, ExpressionValue> = {
          page: normalizeContextValue(vector.data ?? {}, limits),
          form: normalizeContextValue({}, limits),
          env: normalizeContextValue({}, limits),
        };
        const { result } = session.host.evaluate(compiled.artifact, {
          grant,
          chunks,
          traceId: `diff-${vector.id}`,
        });
        const outcome = await result;
        const stats = session.remoteHolder.stats !== null
          ? { steps: (session.remoteHolder.stats as Readonly<ExecutionStats>).steps }
          : undefined;
        if (outcome.ok) {
          return {
            kind: 'ok',
            value: outcome.value,
            valueUndefined: outcome.value === undefined,
            diagnostics,
            ...(stats ? { stats } : {}),
          };
        }
        return {
          kind: 'runtime-error',
          error: projectError(outcome.error),
          diagnostics,
          ...(stats ? { stats } : {}),
        };
      } finally {
        disposeSession(session);
      }
    },
    dispose(): void {
      // 会话按向量装配与释放，本腿无跨向量资源
    },
  };
}
