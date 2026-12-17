/**
 * Adapter 执行期输入的公共载体（§16.3 createContext 必填面的透传）。
 * 与 component/binding.ts 的 BindingExecutionInput 同形——绑定批先落地，本文件是后续
 * event/api/form 三域的共用面；两者刻意不合并成一个导出名，避免批 1 已审接口返工。
 */
import type { CapabilityGrant, ExecutionLimits, ScopeProvider, ScopeSnapshot } from '@lowcode-expr/core';

/** 一次 Adapter 侧执行的授权与上下文输入；全部必填项由 createContext 复校（fail-closed）。 */
export interface AdapterExecutionInput {
  /** 主体级授权快照；tenantId 必须与引擎策略一致。 */
  readonly grant: CapabilityGrant;
  /** 上下文 Provider 或快照（§5.4）。 */
  readonly scope: ScopeProvider | ScopeSnapshot;
  /** 租户 ID：由可信平台上下文提供（§7.5.1）。 */
  readonly tenantId: string;
  /** 本次执行追踪 ID。 */
  readonly traceId: string;
  /** 运行期收紧来源：更宽时按最小值生效（§7.5.1）。 */
  readonly limitsOverride?: Partial<ExecutionLimits>;
  /** 取消信号（§5.2）。 */
  readonly signal?: AbortSignal;
}