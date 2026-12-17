/**
 * §7.6.1 冻结 v1 消息信封（L2127–2153 逐字）+ 传输通道抽象。
 *
 * 两条结构版本轴互不推导（F-72）：protocolVersion 冻结信封结构（本文件），
 * artifactVersion 冻结产物结构（§4.5，产物自带字段）；V1.0 同为 '1' 纯属都还没升过位。
 * v1 发布后任何 init 必填字段增删必须升 protocolVersion 并按 §14.2 Major 处理（L2157）。
 *
 * 传输抽象（ADR-0003 登记）：文档冻结的是信封与判定义务，未冻结传输载体（postMessage 只是
 * 结构化克隆的一个例子）。本包以 WorkerChannel 接口承载「发/收/崩溃/终止」四件事，
 * 测试与 Node worker_threads / 浏览器 Worker 的绑定都是它的薄适配——协议判定不依赖具体传输。
 */
import type {
  CapabilityGrant, CompiledExpression, ExecutionLimits, ExecutionStats, ExpressionError,
  ExpressionErrorCode, ExpressionValue, SecurityPolicySnapshot, TypeRef,
} from '@lowcode-expr/core';

/** 信封结构版本（§14.1 L3003：字面量 '1'，不是 string）。 */
export const PROTOCOL_VERSION = '1';

/**
 * §7.6.1 消息协议（expression-worker 包冻结 v1 信封）。
 * 注释口径逐字保留文档要点：schemas 的 null ↔ D.6 '__none__'；policy 是快照本体（F-59）；
 * ready 回显 Worker 自身 bundle 常量而非 init 镜像（F-67 两侧都比、各以本地常量为权威）。
 */
export type WorkerMessage =
  | {
      type: 'init'; protocolVersion: '1'; coreVersion: string; languageVersion: string;
      compilerVersion: string; runtimeVersion: string; registryFingerprint: string; policyFingerprint: string;
      contextFingerprint: string; policy: SecurityPolicySnapshot;
      schemas: Record<string, TypeRef | null>;
    }
  | { type: 'ready'; ok: true; protocolVersion: '1'; coreVersion: string; runtimeVersion: string; registryFingerprint: string }
  | { type: 'ready'; ok: false; code: ExpressionErrorCode; detail?: string }
  | {
      type: 'eval'; id: number; artifact: CompiledExpression; grant: CapabilityGrant;
      limits: ExecutionLimits; chunks: Record<string, ExpressionValue>; deadlineAt: number;
      traceId: string;
    }
  | { type: 'read'; id: number; executionId: string; namespace: string; path: (string | number)[] }
  | { type: 'result'; id: number; ok: true; value: ExpressionValue; stats: ExecutionStats }
  | { type: 'result'; id: number; ok: false; error: ExpressionError }
  | { type: 'cancel'; id: number };

/**
 * 传输通道：协议层只依赖这四件事。terminate 语义 = 不可逆关闭（规则 3 超时处置、规则 5 崩溃面）；
 * onCrash 在对端异常终止时触发一次（宿主据此把其上所有执行按 WORKER_UNAVAILABLE 失败）。
 */
export interface WorkerChannel {
  /** 发送一条信封（结构化克隆语义：接收侧拿到的是数据副本，类型断言在接收侧不存在）。 */
  post(msg: WorkerMessage): void;
  /** 订阅入站信封。 */
  onMessage(handler: (msg: WorkerMessage) => void): void;
  /** 订阅对端崩溃（仅一次）。 */
  onCrash(handler: () => void): void;
  /** 不可逆终止本通道。 */
  terminate(): void;
}

/**
 * 内存通道对（测试与同进程部署用）：同步投递，crash() 模拟对端异常终止。
 * 同步投递是刻意的——协议判定全是纯数据判据，异步投递只会给测试增加不确定性；
 * 真实 worker_threads 绑定自带异步，协议层不假设投递时序。
 */
export function createChannelPair(): {
  host: WorkerChannel; worker: WorkerChannel;
  /** 测试钩子：模拟 Worker 进程崩溃（双向 onCrash 触发）。 */
  crash(): void;
  /** 测试钩子：任一侧是否已 terminate。 */
  terminated(): boolean;
} {
  let hostHandler: ((msg: WorkerMessage) => void) | null = null;
  let workerHandler: ((msg: WorkerMessage) => void) | null = null;
  const crashHandlers: Array<() => void> = [];
  let dead = false;

  const make = (send: (msg: WorkerMessage) => void, subscribe: (h: (msg: WorkerMessage) => void) => void): WorkerChannel => ({
    post(msg) {
      if (dead) return;
      send(msg);
    },
    onMessage(h) { subscribe(h); },
    onCrash(h) { crashHandlers.push(h); },
    terminate() { dead = true; },
  });

  return {
    host: make(
      (msg) => { if (workerHandler) workerHandler(msg); },
      (h) => { hostHandler = h; },
    ),
    worker: make(
      (msg) => { if (hostHandler) hostHandler(msg); },
      (h) => { workerHandler = h; },
    ),
    crash() {
      dead = true;
      for (const h of crashHandlers) h();
    },
    terminated() { return dead; },
  };
}