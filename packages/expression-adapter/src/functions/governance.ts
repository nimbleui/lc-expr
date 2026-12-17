/**
 * 自定义函数管理（§11.5 三类扩展分域 + 八状态发布流程，§19 第二阶段「自定义函数注册」项）。
 *
 * 三类分域的落点：
 * ① 表达式函数——经 Core 的 FunctionRegistryBuilder 注册（§6.2 元数据全集校验已在第一阶段实现），
 *    本模块在其上叠加**发布治理**：未发布版本不可被任何 Profile 调用、冻结后不可修改、
 *    下线/回滚保留审计并使相关缓存失效（§11.5 L2614–2616，缓存失效经 onStateChange 事件交给宿主，
 *    第一阶段无缓存本体，ADR-0001 §3）；
 * ② 业务动作——由事件链调用，**不得注册为普通表达式函数**：独立注册面（BusinessActionRegistry），
 *    能力标签限业务动作域（write:state/network/storage）；表达式域标签（pure、read 前缀、async）禁入。
 *    反向的「动作标签禁入表达式函数元数据」由 Core 注册校验强制（registry.ts ACTION_CAPS，第一阶段）；
 * ③ 隔离扩展——AC-03 收敛前不开放注册（Core 拒绝腿 details.reason='ac-03-pending'，附录 F 末段），
 *    本模块不另设通道，submit 经 Core 校验自然继承该拒绝。
 *
 * 「回滚」是动作而不是状态（L2610）：把历史版本重新置为 published 并产生新审计记录，不新增状态值。
 * 七态与 ExpressionDefinition.status 五值的投影冻结在 DEFINITION_STATUS_PROJECTION，
 * 两套枚举不得各自扩展（新增状态必须同时改两处）。
 */
import type { ExpressionError, ExpressionValue, FunctionDefinition, Result } from '@lowcode-expr/core';
import { createRegistryBuilder, err, makeError, ok } from '@lowcode-expr/core';
import type { ExpressionDefinitionStatus } from '../config/definition';
import type { ExpressionStore } from '../config/store';

/** §6.3.2 业务动作域能力标签（禁止出现在表达式函数元数据；仅事件链业务动作可用）。 */
export type ActionCapability =
  /**
   * 含义：修改平台状态。
   * 触发位置：事件链动作 / 状态管理器（§6.3.2 归属列）。
   * 作用：声明该动作会写平台状态，授予面在事件链的动作授权，不在 CapabilityGrant.capabilities。
   */
  | 'write:state'
  /**
   * 含义：受控网络能力。
   * 触发位置：API Runtime / 事件链动作。
   * 作用：声明该动作发起受控网络请求；表达式函数不得携带本标签。
   */
  | 'network'
  /**
   * 含义：受控存储能力。
   * 触发位置：平台服务 / 事件链动作。
   * 作用：声明该动作读写受控存储；表达式函数不得携带本标签。
   */
  | 'storage';

const ACTION_CAPS: readonly ActionCapability[] = ['write:state', 'network', 'storage'];

/** 业务动作定义：宿主可信代码，不经 DSL 调用（与 FunctionDefinition 的 execute 面刻意分离）。 */
export interface BusinessActionDefinition {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  /** 所有者（§11.5 登记义务）。 */
  readonly owner: string;
  /** 动作域能力标签；缺省视为空集。 */
  readonly requiredCapabilities: readonly ActionCapability[];
  /** 动作执行体：平台受控运行时调用，返回值是宿主数据（不经 §9.1 值模型）。 */
  execute(args: readonly ExpressionValue[], ctx: BusinessActionContext): unknown | Promise<unknown>;
}

/** 动作执行上下文：租户/执行标识由事件链可信注入（§7.7）。 */
export interface BusinessActionContext {
  readonly tenantId: string;
  readonly executionId: string;
  readonly traceId: string;
  readonly signal?: AbortSignal;
}

/** 业务动作注册面（事件链消费；与表达式函数 Registry 物理分离）。 */
export interface BusinessActionRegistry {
  /** 注册校验：动作域标签之外一律拒绝（表达式域标签禁入，§6.3.2）。 */
  register(action: BusinessActionDefinition): Result<void>;
  /** 按名解析（同名取最新注册版本；版本治理归事件链配置）。 */
  resolve(name: string): BusinessActionDefinition | undefined;
  /**
   * 事件链调用入口：requiredCapabilities ⊆ grantedCapabilities 逐项判定（缺一即 ACCESS_DENIED），
   * 宿主执行体抛出归一为 RUNTIME_ERROR（不透出原始异常文本，§13.2 规则 1）。
   */
  invoke(name: string, args: readonly ExpressionValue[], ctx: BusinessActionContext, grantedCapabilities: readonly string[]): Promise<Result<unknown>>;
}

/** 构造业务动作注册表。 */
export function createBusinessActionRegistry(): BusinessActionRegistry {
  const actions = new Map<string, BusinessActionDefinition>();
  return {
    register(action): Result<void> {
      if (action === null || typeof action !== 'object'
        || typeof action.name !== 'string' || action.name.length === 0
        || typeof action.version !== 'string' || action.version.length === 0
        || typeof action.owner !== 'string' || action.owner.length === 0
        || typeof action.execute !== 'function') {
        return err(makeError('REGISTRY_INVALID', 'semantic', 'business action requires name/version/owner/execute',
          { details: { reason: 'action-shape-invalid' } }));
      }
      for (const cap of action.requiredCapabilities) {
        if (!ACTION_CAPS.includes(cap)) {
          // 表达式域标签（pure、read 前缀、async）或未知标签出现在动作元数据 → 拒绝（分域互斥）
          return err(makeError('REGISTRY_INVALID', 'semantic', 'action capability outside business-action domain',
            { details: { reason: 'action-capability-domain', name: action.name } }));
        }
      }
      actions.set(action.name, action);
      return ok(undefined);
    },
    resolve(name) {
      return actions.get(name);
    },
    async invoke(name, args, ctx, grantedCapabilities): Promise<Result<unknown>> {
      const action = actions.get(name);
      if (!action) {
        return err(makeError('UNKNOWN_FUNCTION', 'semantic', 'business action not registered', { details: { name } }));
      }
      const granted = new Set(grantedCapabilities);
      for (const cap of action.requiredCapabilities) {
        if (!granted.has(cap)) {
          return err(makeError('ACCESS_DENIED', 'security', 'action capability not granted',
            { details: { name, capability: cap } }));
        }
      }
      try {
        return ok(await action.execute(args, ctx));
      } catch {
        return err(makeError('RUNTIME_ERROR', 'execute', 'business action threw'));
      }
    },
  };
}

/**
 * §11.5 发布流程七态（第八步「回滚」是动作不是状态，L2610）。
 * 线性主链 draft → static-check → permission-review → testing → published；
 * published → frozen（锁定）；published/frozen → retired（下线）；retired → published 仅经 rollback 动作。
 */
export type PublishState =
  /** 含义：草稿。触发位置：submit 落库。作用：可编辑，不可调用。 */
  | 'draft'
  /** 含义：静态校验中。触发位置：advance。作用：Core 注册校验已在 submit 跑过，本态供人工复核流水线。 */
  | 'static-check'
  /** 含义：权限审核中。触发位置：advance。作用：能力标签/Profile 白名单的人工审批位。 */
  | 'permission-review'
  /** 含义：测试中。触发位置：advance。作用：发布前回归位。 */
  | 'testing'
  /** 含义：已发布。触发位置：advance/rollback。作用：可被 allowedProfiles 调用。 */
  | 'published'
  /** 含义：版本冻结。触发位置：freeze。作用：内容不可改（变更产生新版本），仍可调用。 */
  | 'frozen'
  /** 含义：已下线。触发位置：retire。作用：不可调用；审计保留，缓存失效事件发出。 */
  | 'retired';

/** 七态 → 定义层五值投影（L2610 冻结映射，唯一出处）。 */
export const DEFINITION_STATUS_PROJECTION: Readonly<Record<PublishState, ExpressionDefinitionStatus>> = Object.freeze({
  'draft': 'draft',
  'static-check': 'validating',
  'permission-review': 'validating',
  'testing': 'validating',
  'published': 'published',
  'frozen': 'frozen',
  'retired': 'retired',
});

/** 合法状态迁移表（advance 的判据；freeze/retire/rollback 是专用动作，不走 advance）。 */
const TRANSITIONS: Readonly<Record<PublishState, readonly PublishState[]>> = Object.freeze({
  'draft': ['static-check'],
  'static-check': ['permission-review'],
  'permission-review': ['testing'],
  'testing': ['published'],
  'published': [],
  'frozen': [],
  'retired': [],
});

/** 治理审计记录（每次状态变更一条，§11.5 审计义务）。 */
export interface PublishAuditEntry {
  readonly at: number;
  readonly name: string;
  readonly version: string;
  readonly action: 'submit' | 'advance' | 'freeze' | 'retire' | 'rollback';
  readonly from: PublishState | null;
  readonly to: PublishState;
}

/** 状态变更事件（宿主据此失效相关编译/执行缓存，§11.5 L2616）。 */
export interface PublishStateChangeEvent {
  readonly name: string;
  readonly version: string;
  readonly from: PublishState | null;
  readonly to: PublishState;
}

/** 一个函数版本的治理记录。 */
export interface FunctionPublishRecord {
  readonly definition: FunctionDefinition;
  readonly owner: string;
  /** 首次提交时刻（毫秒 epoch；与审计条目 at 同源时钟）。 */
  readonly createdAt: number;
  state: PublishState;
}

/** 函数版本号比较：按 `.` 分段，纯数字段按数值比较（1.9.0 < 1.10.0），非数字段退回字符串比较。 */
export function compareFunctionVersions(a: string, b: string): number {
  const pa = a.split('.');
  const pb = b.split('.');
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] ?? '0';
    const y = pb[i] ?? '0';
    const nx = /^\d+$/.test(x) ? Number(x) : NaN;
    const ny = /^\d+$/.test(y) ? Number(y) : NaN;
    if (!Number.isNaN(nx) && !Number.isNaN(ny)) {
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** 提交时对定义做浅拷贝快照（params 逐项拷贝、数组复制、顶层冻结）：外部后续改写原对象不影响治理记录。 */
function snapshotDefinition(def: FunctionDefinition): FunctionDefinition {
  const copy: FunctionDefinition = {
    ...def,
    params: def.params.map((p) => ({ ...p })),
    allowedProfiles: [...def.allowedProfiles],
    requiredCapabilities: [...def.requiredCapabilities],
  };
  if (def.higherOrder) {
    copy.higherOrder = {
      ...def.higherOrder,
      paramIndexes: [...def.higherOrder.paramIndexes],
      argumentTypes: [...def.higherOrder.argumentTypes],
    };
  }
  return Object.freeze(copy);
}

/** 函数发布治理面（表达式函数域；业务动作与隔离扩展不经过本面）。 */
export interface FunctionGovernance {
  /** 提交新版本：经 Core Builder 注册校验（§6.2 元数据全集 + AC-03 拒绝腿），落 draft。同名同版本重复提交拒绝。 */
  submit(definition: FunctionDefinition, owner: string): Result<void>;
  /** 沿主链推进（draft→…→published）；越级/回退拒绝。 */
  advance(name: string, version: string, to: PublishState): Result<void>;
  /** 版本冻结（published→frozen）：冻结后内容不可改。 */
  freeze(name: string, version: string): Result<void>;
  /** 下线（published/frozen→retired）：发缓存失效事件。 */
  retire(name: string, version: string): Result<void>;
  /** 回滚动作：retired 的历史版本重新置为 published，产生新审计记录（不新增状态值）。 */
  rollback(name: string, version: string): Result<void>;
  /** 调用闸门：仅 published/frozen 可调用（未发布版本不可被任何 Profile 调用，L2614）。 */
  isCallable(name: string, version: string): boolean;
  /** 当前可注入租户 Builder 的定义集（published/frozen），供 extend() 叠加（§16.1）。 */
  publishedDefinitions(): readonly FunctionDefinition[];
  /** 治理记录查询。 */
  record(name: string, version: string): FunctionPublishRecord | undefined;
  /** 同名函数的全部版本（按版本号升序：1.9.0 < 1.10.0）。 */
  listVersions(name: string): readonly FunctionPublishRecord[];
  /** 当前可调用的最高版本（published/frozen 中版本号最大者；无则 undefined）。 */
  latestPublished(name: string): FunctionPublishRecord | undefined;
  /** 治理审计日志（追加序）；可按函数名与版本过滤。 */
  auditLog(): readonly PublishAuditEntry[];
  /** 按函数名（可选版本）过滤的审计历史。 */
  history(name: string, version?: string): readonly PublishAuditEntry[];
  /** 状态变更订阅（宿主缓存失效钩子；第一阶段无缓存本体，事件即交付面）。 */
  onStateChange(listener: (event: PublishStateChangeEvent) => void): void;
}

/**
 * 构造一个租户的函数发布治理。tenantId 仅作审计归属（与依赖图同口径）。
 * 迁移拒绝通道（ADR-0003 登记）：REGISTRY_INVALID（semantic）+ details.reason='publish-transition-invalid'——
 * 治理属注册面延伸，复用注册码不新增错误码。
 * @param store 可选存储（第四阶段批 2）：提供时 submit/状态迁移/freeze 同步写入函数行与函数版本行
 *              （写失败则整次操作失败且不改内存状态，fail-closed）；缺省仅内存治理。
 */
export function createFunctionGovernance(
  tenantId: string,
  clock: () => number = Date.now,
  store?: ExpressionStore,
): FunctionGovernance {
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    throw new TypeError('tenantId must be a non-empty string');
  }
  if (store !== undefined && (store === null || typeof store !== 'object'
    || typeof store.saveFunction !== 'function' || typeof store.saveFunctionRevision !== 'function')) {
    throw new TypeError('store must provide saveFunction and saveFunctionRevision');
  }
  const records = new Map<string, FunctionPublishRecord>(); // key: name + '\u0000' + version
  const audits: PublishAuditEntry[] = [];
  const listeners: Array<(event: PublishStateChangeEvent) => void> = [];
  const key = (n: string, v: string) => n + '\u0000' + v;

  const transition = (name: string, version: string, to: PublishState, action: PublishAuditEntry['action']): Result<void> => {
    const rec = records.get(key(name, version));
    if (!rec) {
      return err(makeError('REGISTRY_INVALID', 'semantic', 'function version not submitted',
        { details: { reason: 'publish-record-missing', name } }));
    }
    const from = rec.state;
    const now = clock();
    if (store !== undefined) {
      const rowSaved = store.saveFunction({
        tenantId, name, version, trust: rec.definition.trust, publishState: to,
        owner: rec.owner, createdAt: rec.createdAt, updatedAt: now,
      });
      if (!rowSaved.ok) return rowSaved;
      if (to === 'frozen') {
        const revSaved = store.saveFunctionRevision({
          tenantId, functionName: name, version, frozenAt: now, createdAt: rec.createdAt,
        });
        if (!revSaved.ok) return revSaved;
      }
    }
    rec.state = to;
    audits.push({ at: now, name, version, action, from, to });
    const event: PublishStateChangeEvent = { name, version, from, to };
    for (const l of listeners) l(event);
    return ok(undefined);
  };
  const invalidTransition = (name: string, from: PublishState, to: PublishState): Result<void> =>
    err(makeError('REGISTRY_INVALID', 'semantic', 'publish state transition not allowed',
      { details: { reason: 'publish-transition-invalid', name, from, to } }));

  return {
    submit(definition, owner): Result<void> {
      // 静态校验复用 Core 注册判据（试装副本，不入任何生效 Registry）
      const trial = createRegistryBuilder().register(definition);
      if (!trial.ok) return trial;
      if (typeof owner !== 'string' || owner.length === 0) {
        return err(makeError('REGISTRY_INVALID', 'semantic', 'owner required for publish governance',
          { details: { reason: 'owner-missing', name: definition.name } }));
      }
      const k = key(definition.name, definition.version);
      if (records.has(k)) {
        return err(makeError('REGISTRY_INVALID', 'semantic', 'version already submitted; changes require a new version',
          { details: { reason: 'version-immutable', name: definition.name } }));
      }
      const snapshot = snapshotDefinition(definition);
      const now = clock();
      const rec: FunctionPublishRecord = { definition: snapshot, owner, state: 'draft', createdAt: now };
      if (store !== undefined) {
        const rowSaved = store.saveFunction({
          tenantId, name: snapshot.name, version: snapshot.version, trust: snapshot.trust,
          publishState: 'draft', owner, createdAt: now, updatedAt: now,
        });
        if (!rowSaved.ok) return rowSaved;
        const revSaved = store.saveFunctionRevision({
          tenantId, functionName: snapshot.name, version: snapshot.version, frozenAt: null, createdAt: now,
        });
        if (!revSaved.ok) return revSaved;
      }
      records.set(k, rec);
      audits.push({ at: now, name: snapshot.name, version: snapshot.version, action: 'submit', from: null, to: 'draft' });
      return ok(undefined);
    },

    advance(name, version, to): Result<void> {
      const rec = records.get(key(name, version));
      if (!rec) {
        return err(makeError('REGISTRY_INVALID', 'semantic', 'function version not submitted',
          { details: { reason: 'publish-record-missing', name } }));
      }
      if (!TRANSITIONS[rec.state].includes(to)) return invalidTransition(name, rec.state, to);
      return transition(name, version, to, 'advance');
    },

    freeze(name, version): Result<void> {
      const rec = records.get(key(name, version));
      if (!rec) {
        return err(makeError('REGISTRY_INVALID', 'semantic', 'function version not submitted',
          { details: { reason: 'publish-record-missing', name } }));
      }
      if (rec.state !== 'published') return invalidTransition(name, rec.state, 'frozen');
      return transition(name, version, 'frozen', 'freeze');
    },

    retire(name, version): Result<void> {
      const rec = records.get(key(name, version));
      if (!rec) {
        return err(makeError('REGISTRY_INVALID', 'semantic', 'function version not submitted',
          { details: { reason: 'publish-record-missing', name } }));
      }
      if (rec.state !== 'published' && rec.state !== 'frozen') return invalidTransition(name, rec.state, 'retired');
      return transition(name, version, 'retired', 'retire');
    },

    rollback(name, version): Result<void> {
      const rec = records.get(key(name, version));
      if (!rec) {
        return err(makeError('REGISTRY_INVALID', 'semantic', 'function version not submitted',
          { details: { reason: 'publish-record-missing', name } }));
      }
      if (rec.state !== 'retired') return invalidTransition(name, rec.state, 'published');
      return transition(name, version, 'published', 'rollback');
    },

    isCallable(name, version) {
      const rec = records.get(key(name, version));
      return rec !== undefined && (rec.state === 'published' || rec.state === 'frozen');
    },

    publishedDefinitions() {
      const out: FunctionDefinition[] = [];
      for (const rec of records.values()) {
        if (rec.state === 'published' || rec.state === 'frozen') out.push(rec.definition);
      }
      return Object.freeze(out);
    },

    record(name, version) {
      return records.get(key(name, version));
    },

    listVersions(name) {
      const out: FunctionPublishRecord[] = [];
      for (const rec of records.values()) {
        if (rec.definition.name === name) out.push(rec);
      }
      out.sort((a, b) => compareFunctionVersions(a.definition.version, b.definition.version));
      return Object.freeze(out);
    },

    latestPublished(name) {
      const callable = [...records.values()]
        .filter((rec) => rec.definition.name === name && (rec.state === 'published' || rec.state === 'frozen'))
        .sort((a, b) => compareFunctionVersions(a.definition.version, b.definition.version));
      return callable.length > 0 ? callable[callable.length - 1] : undefined;
    },

    auditLog() {
      return Object.freeze([...audits]);
    },

    history(name, version) {
      return Object.freeze(audits.filter((e) => e.name === name && (version === undefined || e.version === version)));
    },

    onStateChange(listener) {
      listeners.push(listener);
    },
  };
}