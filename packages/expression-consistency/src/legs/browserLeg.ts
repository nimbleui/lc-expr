/**
 * 浏览器主线程腿（§18.5 四端之一）：用 `node:vm` 建立**仅含浏览器标准全局**的隔离 realm，
 * 把 `@lowcode-expr/core` 与 `@lowcode-expr/functions` 的已构建产物（dist，CommonJS）装进该 realm 内执行。
 *
 * 为什么不是"再跑一遍 Node 腿"：`@lowcode-expr/core` 与 `@lowcode-expr/functions` 是纯 TS 同构产物
 * （§15：不依赖 Vue/DOM/@types/node），浏览器主线程腿要证明的是**同一份 Core 产物在缺少 Node 宿主能力时
 * 仍得出同一结果**。沙箱刻意不注入 `process` / `require` / `Buffer` / `module` / `global` / `exports`，
 * 只给 `console`、`setTimeout`、`clearTimeout`、`AbortController`（浏览器与 Node 共有的标准能力），
 * 模块解析由测试侧的最小 CommonJS 加载器在沙箱内完成；任何对宿主 Node 模块的 require 都会抛错。
 *
 * 该文件是 CI/对账 harness 的一部分（依赖 node:vm/fs/path），不是 `@lowcode-expr/core` 的运行时依赖。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import type { ExpressionProfile, FunctionRegistrySnapshot, SecurityPolicy } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import { projectDiagnostics, projectError } from '../normalize';
import type { DifferentialLeg, DifferentialVector, NormalizedOutcome } from '../types';
import {
  VECTOR_LANGUAGE_VERSION, VECTOR_TENANT_ID, buildVectorGrant, buildVectorPolicy,
} from './shared';

export interface BrowserLegOptions {
  readonly name?: string;
  readonly tenantId?: string;
  readonly languageVersion?: string;
  /** 仅用于生成策略函数白名单（与沙箱内 registry 同源清单）。 */
  readonly registry?: FunctionRegistrySnapshot;
  readonly policy?: SecurityPolicy;
  /** 覆盖 Core 产物入口（缺省 `<packages>/expression-core/dist/index.js`）。 */
  readonly coreEntry?: string;
  /** 覆盖 functions 产物入口（缺省 `<packages>/expression-functions/dist/index.js`）。 */
  readonly functionsEntry?: string;
}

/** 沙箱自检信息：模块装载计数与关键宿主全局的 typeof 探针。 */
export interface BrowserSandboxInfo {
  readonly coreModules: number;
  readonly functionModules: number;
  readonly globals: Readonly<Record<string, string>>;
}

export interface BrowserLeg extends DifferentialLeg {
  evaluate(vector: DifferentialVector): NormalizedOutcome;
  dispose(): void;
  sandboxInfo(): BrowserSandboxInfo;
}

interface SandboxRawError {
  readonly code: string;
  readonly phase: string;
  readonly details?: Readonly<Record<string, string | number | boolean>>;
}

interface SandboxRawDiagnostic {
  readonly code: string;
  readonly severity: string;
  readonly phase: string;
  readonly params?: Readonly<Record<string, string | number | boolean>>;
}

interface SandboxRawOutcome {
  readonly kind: string;
  readonly value?: unknown;
  readonly valueUndefined?: boolean;
  readonly error?: SandboxRawError;
  readonly diagnostics?: readonly SandboxRawDiagnostic[];
  readonly stats?: { readonly steps: number };
}

interface SandboxEngineAPI {
  run(
    grantJson: string, dataJson: string, source: string, profile: string, traceId: string,
  ): SandboxRawOutcome;
  dispose(): void;
}

interface SandboxModule {
  exports: unknown;
}

/** 默认 Core 产物入口：从本文件所在 `packages/expression-consistency/dist/legs` 回推到 `packages/`。 */
export function defaultCoreEntry(): string {
  return path.resolve(__dirname, '../../..', 'expression-core', 'dist', 'index.js');
}

/** 默认 functions 产物入口。 */
export function defaultFunctionsEntry(): string {
  return path.resolve(__dirname, '../../..', 'expression-functions', 'dist', 'index.js');
}

function resolveSandboxFile(base: string): string {
  for (const candidate of [`${base}.js`, `${base}.json`, base]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`browser sandbox module not found: ${base}`);
}

function normalizeRawOutcome(raw: SandboxRawOutcome): NormalizedOutcome {
  const diagnostics = projectDiagnostics(raw.diagnostics as readonly SandboxRawDiagnostic[] | undefined);
  const stats = raw.stats && typeof raw.stats.steps === 'number' ? { steps: raw.stats.steps } : undefined;
  switch (raw.kind) {
    case 'ok':
      return {
        kind: 'ok',
        value: raw.value,
        valueUndefined: raw.valueUndefined === true,
        diagnostics,
        ...(stats ? { stats } : {}),
      };
    case 'compile-error':
      return { kind: 'compile-error', diagnostics };
    case 'context-error':
      return raw.error
        ? { kind: 'context-error', error: projectError(raw.error), diagnostics }
        : { kind: 'leg-error', legError: 'sandbox context-error without error object' };
    case 'runtime-error':
      return raw.error
        ? { kind: 'runtime-error', error: projectError(raw.error), diagnostics, ...(stats ? { stats } : {}) }
        : { kind: 'leg-error', legError: 'sandbox runtime-error without error object' };
    default:
      return { kind: 'leg-error', legError: `unknown sandbox outcome kind: ${String(raw.kind)}` };
  }
}

/** 构造浏览器主线程腿（vm 隔离 realm + 仅浏览器标准全局 + 沙箱内 CommonJS 加载器）。 */
export function createBrowserLeg(options: BrowserLegOptions = {}): BrowserLeg {
  const name = options.name ?? 'browser';
  const tenantId = options.tenantId ?? VECTOR_TENANT_ID;
  const languageVersion = options.languageVersion ?? VECTOR_LANGUAGE_VERSION;
  const hostRegistry = options.registry ?? registerStandardFunctions().buildSnapshot();
  const policy = options.policy ?? buildVectorPolicy(hostRegistry, tenantId);
  const coreEntry = resolveSandboxFile(options.coreEntry ?? defaultCoreEntry());
  const functionsEntry = resolveSandboxFile(options.functionsEntry ?? defaultFunctionsEntry());
  const coreRoot = path.dirname(coreEntry);
  const fnRoot = path.dirname(functionsEntry);

  // 沙箱全局面：只给浏览器与 Node 共有的标准能力；刻意不含 process/require/Buffer/module/global/exports
  const sandboxGlobals: Record<string, unknown> = {
    console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    setTimeout: (cb: () => void, ms?: number) => setTimeout(cb, ms),
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    AbortController,
  };
  const context = vm.createContext(sandboxGlobals, { name: 'expression-browser-leg' });
  const sandboxJSON = vm.runInContext('JSON', context) as { parse(text: string): unknown };

  const cache = new Map<string, SandboxModule>();
  const coreFiles = new Set<string>();
  const functionFiles = new Set<string>();

  const load = (file: string, bucket: Set<string>): unknown => {
    const resolved = resolveSandboxFile(file);
    const cached = cache.get(resolved);
    if (cached) return cached.exports;
    const mod: SandboxModule = { exports: {} };
    cache.set(resolved, mod);
    bucket.add(resolved);
    if (resolved.endsWith('.json')) {
      mod.exports = sandboxJSON.parse(readFileSync(resolved, 'utf8'));
      return mod.exports;
    }
    const code = readFileSync(resolved, 'utf8');
    const wrapper = vm.runInContext(
      `(function (exports, require, module, __filename, __dirname) {\n${code}\n})`,
      context,
      { filename: resolved },
    ) as (
      exports: unknown, require: (spec: string) => unknown, module: SandboxModule,
      filename: string, dirname: string,
    ) => void;
    const dir = path.dirname(resolved);
    const inCore = resolved.startsWith(coreRoot + path.sep);
    const localRequire = (spec: string): unknown => {
      if (spec === '@lowcode-expr/core') return load(coreEntry, coreFiles);
      if (spec.startsWith('.')) {
        const target = path.resolve(dir, spec);
        const targetInCore = inCore && target.startsWith(coreRoot + path.sep);
        return load(target, targetInCore ? coreFiles : functionFiles);
      }
      throw new Error(`browser sandbox forbids host module: ${spec}`);
    };
    wrapper(mod.exports, localRequire, mod, resolved, dir);
    return mod.exports;
  };

  const sandboxCore = load(coreEntry, coreFiles) as Record<string, unknown>;
  const sandboxFunctions = load(functionsEntry, functionFiles) as Record<string, unknown>;

  const bootstrapSource = `(function (core, functions) {
    var registry = functions.registerStandardFunctions().buildSnapshot();
    return {
      create: function (policyJson) {
        var policy = JSON.parse(policyJson);
        return {
          run: function (grantJson, dataJson, source, profile, traceId) {
            var grant = JSON.parse(grantJson);
            var data = JSON.parse(dataJson);
            // 每向量独立引擎：结果缓存键含依赖版本，跨向量复用会命中陈旧条目（§4.5.2）
            var engine = core.createExpressionEngine({
              languageVersion: ${JSON.stringify(languageVersion)},
              registry: registry,
              policy: policy,
              scope: core.snapshotProvider({ values: { page: {}, form: {}, env: {} }, versions: {} })
            });
            try {
              var compiled = engine.compile(source, { profile: profile });
              var diagnostics = compiled.diagnostics;
              if (!compiled.success || compiled.artifact === null) {
                return { kind: 'compile-error', diagnostics: diagnostics };
              }
              var scope = core.snapshotProvider({
                values: { page: data, form: {}, env: {} },
                versions: { page: 1, form: 1, env: 1 }
              });
              var ctxRes = engine.createContext({
                profile: profile, grant: grant, scope: scope, expression: compiled.artifact,
                traceId: traceId, tenantId: grant.tenantId
              });
              if (!ctxRes.ok) {
                return { kind: 'context-error', error: ctxRes.error, diagnostics: diagnostics };
              }
              var ctx = ctxRes.value;
              var res = engine.evaluateSync(compiled.artifact, ctx);
              var stats = ctx.trace ? ctx.trace.stats : ctx.budget.snapshot();
              if (res.ok) {
                return {
                  kind: 'ok', value: res.value, valueUndefined: res.value === undefined,
                  diagnostics: diagnostics, stats: { steps: stats.steps }
                };
              }
              return {
                kind: 'runtime-error', error: res.error,
                diagnostics: diagnostics, stats: { steps: stats.steps }
              };
            } finally {
              engine.dispose();
            }
          },
          dispose: function () {}
        };
      }
    };
  })`;
  const bootstrap = vm.runInContext(bootstrapSource, context, { filename: 'browser-leg-bootstrap.js' }) as
    (core: unknown, functions: unknown) => { create(policyJson: string): SandboxEngineAPI };
  const api = bootstrap(sandboxCore, sandboxFunctions).create(JSON.stringify(policy));

  return {
    name,
    evaluate(vector: DifferentialVector): NormalizedOutcome {
      const profile: ExpressionProfile = vector.profile ?? 'transform';
      const grant = buildVectorGrant(profile, policy);
      const raw = api.run(
        JSON.stringify(grant),
        JSON.stringify(vector.data ?? {}),
        vector.source,
        profile,
        `diff-${vector.id}`,
      );
      return normalizeRawOutcome(raw);
    },
    sandboxInfo(): BrowserSandboxInfo {
      const probes = vm.runInContext(
        '({ process: typeof process, require: typeof require, Buffer: typeof Buffer, module: typeof module, global: typeof global, exports: typeof exports })',
        context,
      ) as Record<string, string>;
      return {
        coreModules: coreFiles.size,
        functionModules: functionFiles.size,
        globals: probes,
      };
    },
    dispose(): void {
      api.dispose();
    },
  };
}
