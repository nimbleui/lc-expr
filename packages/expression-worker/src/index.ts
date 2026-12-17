/**
 * @lowcode-expr/worker 公共导出面（§15：隔离计算，不依赖 Vue/DOM）。
 * 协议判定与传输载体分离：WorkerChannel 是薄适配点（测试内存对 / worker_threads / 浏览器 Worker）。
 */
export { PROTOCOL_VERSION, createChannelPair } from './protocol';
export type { WorkerMessage, WorkerChannel } from './protocol';
export { checkInboundValue, checkInboundStats, checkInboundError } from './inbound';
export type { InboundViolation, InboundErrorVerdict } from './inbound';
export { createExpressionWorker } from './worker';
export type { ExpressionWorkerOptions } from './worker';
export { createWorkerHost } from './host';
export type { WorkerHost, WorkerHostOptions, WorkerEvalRequest } from './host';