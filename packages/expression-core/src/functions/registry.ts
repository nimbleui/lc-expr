/**
 * Function Registry（§6.4）：Builder + 不可变 Snapshot + fingerprint。
 * Core 不持有全局可变 Registry；Engine 只接受快照注入，创建时不隐式注册任何函数。
 * 注册校验逐字段强制（§6.2 职责表 / §6.5 规则 0 / §7.3.1 / §6.3.2 / 附录 F AC-03）。
 */
import { RESERVED_WORDS } from '../lexer/lexer';
import { ALL_PROFILES, hasSignatureOnlyLeg } from '../types';
import type { ExpressionProfile, Result } from '../types';
import { err, ok } from '../types';
import { makeError } from '../errors/diagnostic';
import type { ExpressionError } from '../errors/diagnostic';
import { canonicalSerialize } from '../runtime/values';
import { sha256Hex } from '../security/sha256';
import type {
  FunctionDefinition, FunctionRegistryBuilder, FunctionRegistrySnapshot,
} from './types';

/** §5.4 规则 7 冻结的保留命名空间清单（§3.3 全部 11 个）。 */
export const RESERVED_NAMESPACES: readonly string[] = [
  'env', 'page', 'global', 'form', 'component', 'props', 'state', 'api', 'event', 'route', 'constants',
];

/** 扁平函数名的形状（§3.3：函数是扁平名，`utils.f` 一类带前缀的名字在此就被拒）。 */
const NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
/**
 * §6.3.2 的「业务动作域」三标签集合：`write:state` 归事件链/状态管理器、`network` 归 API Runtime、
 * `storage` 归平台服务，都不许出现在表达式函数的 `requiredCapabilities` 里——
 * 表达式只做求值，动作能力一旦可从函数元数据索取，§7.5 的授权面就被绕过（注册期直接拒绝）。
 */
const ACTION_CAPS = new Set(['write:state', 'network', 'storage']);

/**
 * 构造注册校验失败的统一错误：附录 E 的 `REGISTRY_INVALID`（`phase: 'semantic'`，`retryable=false`，
 * span 归属 node/none），走 `Result.error`/抛出通道，**不产出 Diagnostic**（§7.3.1 分工表第一行）。
 * 装配期专用——函数根本不入库，因此错误里没有源码位置可指。
 *
 * @param reason 机器可对账的拒绝原因短码（如 `name-invalid`、`entry-mismatch`、`ac-03-pending`），
 *        同时作为文案主体与 `details.reason` 落盘，用例与 §11.5 管理面按它分诊，不得随意改名
 * @param extra 追加的定位字段（`name`/`param`/`capability` 等），与 reason 合并进 `details`；
 *        缺省时 details 只有 reason，调用方应尽量补上定位信息以便配置界面指到具体字段
 * @returns 填好 code/phase/message/details 的 ExpressionError（retryable 按附录 E 的逐码口径由码表注入），
 *          供 `err(...)` 包装或直接 throw；`span` 刻意缺省，注册期没有可指向的源码位置
 */
function invalid(reason: string, extra?: Record<string, string | number | boolean>): ExpressionError {
  return makeError('REGISTRY_INVALID', 'semantic', `registry validation failed: ${reason}`, {
    details: { reason, ...extra },
  });
}

/**
 * 点分版本串的逐段数值比较，只服务于注册时的「同 name 版本必须严格递增」判据（附录 D.4 末段 / §14.2 版本治理）。
 *
 * 刻意不是完整 semver：不解析预发布与构建元数据，缺段按 0 补位（`1.2` 与 `1.2.0` 相等），
 * 这样 `1.9.0 → 1.10.0` 才不会被字典序误判为倒退——版本治理是缓存与产物失效的唯一信号，
 * 判错方向会让旧实现顶掉新实现。文档未冻结版本号语法，本函数只保证「可比较、单调可比」。
 *
 * @param a 待入库的新版本串；非数字段（如 `1.0.0-rc1` 的尾段）经 Number 变 NaN，
 *        NaN 与任何值都不相等，于是该位置被判为「不相等且不小于」，等价于放行递增判定——
 *        因此带后缀的版本号只能靠 `version-conflict` 的字符串全等挡住，不靠本函数
 * @param b 已入库的旧版本串，取值域同上
 * @returns -1 表示 a 小于 b（注册应拒绝为 version-not-increasing）；1 表示 a 大于 b；0 表示逐段相等
 */
function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * §6.2「元数据字段职责（注册校验器逐字段强制）」的机器化实现，位于装配期：
 * `register()` 用它把失败包进 `Result`，`extend()` 用它把失败抛出（ADR-0002 第 8 条）。
 *
 * 判据即 §6.4 规则 1、3 与 §7.3 项 1~9 的前置条件——凡能在此静态判出的问题一律不拖到调用期：
 * 名字形状与保留字（§3.3、§4.2.2）；version 非空；params 形状 + 参数名唯一 + `patternPolicy` 取值域封闭
 * 为 literal/glob（§7.3.1，JS 侧或反序列化绕过类型层时仍须运行时拒绝）；`async: true` 的 Profile 隔离
 * 收紧到只剩 async-read（§10.1）；信任等级只放 builtin/platform，isolated-extension 在 AC-03 收敛前
 * 整条拒绝（附录 F 末段）；能力标签按 §6.3.2 分域——动作域三标签禁入、`pure` 不作为能力项、
 * 声明 `async` 标签时 `def.async` 必须为 true（反向不强制，即 async 函数未列该标签也能入库）、
 * `read:<ns>` 的 ns 必须是 §5.4 规则 7 冻结的 11 个保留命名空间之一、其余标签一律视为未知；入口互斥（§6.5 规则 0）与 LambdaSpec 的 paramIndexes 命中必填参数位、
 * arity ∈ 1|2|3、nested 恒 false、maxInvocations 有限、evaluationOrder 二值（§6.5 规则 1/4/5）；
 * 以及 §9.1 规则 6 的签名腿拦截——promise 腿任何位置都拒、function 腿只允许 higherOrder.paramIndexes
 * 指到的参数位顶层（reason='signature-leg-invalid'，实施决策见 ADR-0002 第 12 条）。
 *
 * 无副作用：只读 def，不补默认值、不规范化、不改写入参对象（入库的仍是调用方那个引用）。
 * 首个命中即返回，`details.reason` 短码是与用例/管理面对账的稳定标识。
 * 不做的事（文档未在此处强制，登记为实现现状）：不校验 `higherOrder.argumentTypes`/`returns` 的**完整形状**
 * （只按规则 6 拦其中的 function/promise 腿，键缺失与类型不符仍不判），
 * 不比对 Registry 名集与 `ScopeProvider.namespaces()` 的互斥性（§5.4 规则 7 要求，Builder 拿不到命名空间）。
 *
 * @param def 待入库的函数定义；类型标注只是编译期约束，JS 侧传入的缺字段/错类型对象由本函数逐字段兜住
 * @returns 通过返回 null；否则返回对应的 `REGISTRY_INVALID`（`phase: 'semantic'`）错误，
 *          `details.reason` 取值见上文各判据（如 `entry-mismatch`、`ac-03-pending`、`lambda-nested-forbidden`）
 */
function validateDefinition(def: FunctionDefinition): ExpressionError | null {
  if (typeof def.name !== 'string' || !NAME_RE.test(def.name) || RESERVED_WORDS.has(def.name)) {
    return invalid('name-invalid', { name: String(def.name) });
  }
  if (typeof def.version !== 'string' || def.version.length === 0) return invalid('version-missing');
  if (typeof def.description !== 'string' || typeof def.category !== 'string') return invalid('metadata-missing');
  if (!Array.isArray(def.params) || !def.returns || typeof def.returns !== 'object') return invalid('params-invalid');
  const paramNames = new Set<string>();
  for (const p of def.params) {
    if (!p || typeof p.name !== 'string' || paramNames.has(p.name)) return invalid('param-duplicate');
    paramNames.add(p.name);
    if (typeof p.required !== 'boolean' || !p.type || typeof p.type !== 'object') return invalid('param-invalid');
    // §7.3.1：patternPolicy 取值域封闭（JS 侧/反序列化绕过类型时仍须运行时拒绝）
    if (p.patternPolicy !== undefined && p.patternPolicy !== 'literal' && p.patternPolicy !== 'glob') {
      return invalid('pattern-policy-invalid', { param: p.name });
    }
  }
  if (typeof def.pure !== 'boolean' || typeof def.async !== 'boolean') return invalid('flags-invalid');
  if (!Number.isFinite(def.cost) || def.cost < 0) return invalid('cost-invalid');
  if (!Array.isArray(def.allowedProfiles) || def.allowedProfiles.length === 0
    || def.allowedProfiles.some(p => !ALL_PROFILES.includes(p))) {
    return invalid('profiles-invalid');
  }
  if (def.async && (def.allowedProfiles.length !== 1 || def.allowedProfiles[0] !== 'async-read')) {
    return invalid('async-profile-isolation'); // §10.1：async 函数仅 async-read
  }
  if (def.trust === 'isolated-extension') {
    return invalid('ac-03-pending'); // 附录 F：AC-03 收敛前不开放注册
  }
  if (def.trust !== 'builtin' && def.trust !== 'platform') return invalid('trust-invalid');
  if (!Array.isArray(def.requiredCapabilities)) return invalid('capabilities-invalid');
  for (const c of def.requiredCapabilities) {
    if (ACTION_CAPS.has(c)) return invalid('action-capability-forbidden', { capability: c });
    if (c === 'pure') return invalid('pure-not-a-capability'); // §6.3.2：pure 是声明属性
    if (c === 'async') {
      if (!def.async) return invalid('async-capability-mismatch');
      continue;
    }
    if (c.startsWith('read:')) {
      const ns = c.slice(5);
      if (!RESERVED_NAMESPACES.includes(ns)) return invalid('read-capability-unregistered', { capability: c });
      continue;
    }
    return invalid('capability-unknown', { capability: c });
  }
  // §6.5 规则 0：入口互斥
  const hasExec = typeof def.execute === 'function';
  const hasHO = typeof def.executeHigherOrder === 'function';
  if (hasExec === hasHO) return invalid('entry-mismatch');
  if (def.higherOrder) {
    if (def.trust !== 'builtin') return invalid('higher-order-trust'); // §6.5：仅 Core 内置原语
    if (!hasHO) return invalid('entry-mismatch');
    const spec = def.higherOrder;
    if (!Array.isArray(spec.paramIndexes) || spec.paramIndexes.length === 0
      || spec.paramIndexes.some(i => !Number.isInteger(i) || i < 0 || i >= def.params.length)) {
      return invalid('lambda-spec-invalid');
    }
    if (spec.arity !== 1 && spec.arity !== 2 && spec.arity !== 3) return invalid('lambda-spec-invalid');
    if (spec.nested !== false) return invalid('lambda-nested-forbidden'); // V1.0 禁嵌套
    if (!Number.isFinite(spec.maxInvocations) || spec.maxInvocations < 0) return invalid('lambda-spec-invalid');
    if (spec.evaluationOrder !== 'sequential' && spec.evaluationOrder !== 'stable-parallel') return invalid('lambda-spec-invalid');
    for (const i of spec.paramIndexes) {
      if (def.params[i].required !== true) return invalid('lambda-param-optional');
    }
  } else if (hasHO) {
    return invalid('entry-mismatch');
  }
  /**
   * §9.1 规则 6 的注册期拦截（"注册校验与编译检查各拦一次"的前一半）。
   *
   * 判据按位置分三档，不是一刀切"含 function/promise 即拒"：
   *   ① lambda 位（higherOrder.paramIndexes 指到的参数位）的**顶层** function 腿合法——
   *      它就是该 lambda 的签名（标准库 map/filter/reduce 都这么声明）；但其 params/returns
   *      是 lambda 的实参与产出，属值位，不得再含这两腿；
   *   ② 其余参数位与 returns 一律不得含这两腿：argumentTypeOk 对它们恒假，
   *      接受下来等于注册一个"每次调用必败"的定义，失败还推迟到运行期才暴露；
   *   ③ higherOrder.argumentTypes / returns 是 lambda 体的值位，同样不得含。
   * promise 腿在**任何**位置都拒：§9.1 规则 5 规定解包在 Core 内部完成，
   * 所以异步函数的 returns 写的是解包后的类型（§6.2 字段注释），套一层 promise 会让项 6 恒判不符。
   * 这一档比规则 6 的字面（"只用于函数签名"）更严，属实施决策，已记入 ADR-0002 第 12 条。
   * 位置放在 higherOrder 校验之后：paramIndexes 的合法性先确立，本判据才能安全地按它取 lambda 位。
   */
  const lambdaPos = new Set(def.higherOrder?.paramIndexes ?? []);
  for (let i = 0; i < def.params.length; i++) {
    const t = def.params[i].type;
    if (lambdaPos.has(i) && t.kind === 'function') {
      if (t.params.some(hasSignatureOnlyLeg) || hasSignatureOnlyLeg(t.returns)) {
        return invalid('signature-leg-invalid', { param: def.params[i].name });
      }
      continue;
    }
    if (hasSignatureOnlyLeg(t)) return invalid('signature-leg-invalid', { param: def.params[i].name });
  }
  if (hasSignatureOnlyLeg(def.returns)) return invalid('signature-leg-invalid', { field: 'returns' });
  if (def.higherOrder) {
    if (def.higherOrder.argumentTypes.some(hasSignatureOnlyLeg) || hasSignatureOnlyLeg(def.higherOrder.returns)) {
      return invalid('signature-leg-invalid', { field: 'higherOrder' });
    }
  }
  return null;
}

/**
 * 计算快照的 `registryFingerprint`：附录 D.4 冻结的算法（SHA-256 + 小写 hex）与输入集合口径，
 * 处在装配期最后一步（`buildSnapshot` 内、快照冻结之前），是 §4.5.1 产物绑定八项之一。
 *
 * 口径三要点，缺一即构成产物绑定/缓存失效门禁失效：
 * ① 行按 name 字典序排列后整体规范化序列化（`canonicalSerialize` 对象键按字段名字典序，四端可复现），
 *    与插入顺序无关；`allowedProfiles`/`requiredCapabilities` 也各自排序——它们是集合语义，
 *    书写顺序不应改变指纹（D.4 未明说，取"内容等值即指纹等值"的实现口径）；
 * ② `patternPolicy` 与 `rpcProxy` 必须入指纹，D.4 逐条给了理由：前者是 §7.3.1 的安全字段
 *    （literal 与 glob 的成本与拒绝行为不同），后者决定 Worker 内的可用集合（§7.6.1 握手）；
 * ③ **实现体不在指纹内**（闭包无法稳定哈希），所以函数实现变更必须升 `version`——
 *    同版本改实现属契约违规，指纹不变而语义已变，存量产物与结果缓存会继续复用旧结果（附录 G.4 `T2-REG-01`）。
 * 缺省值在此显式归一（`patternPolicy` 取 literal、`nullable` 取 false、`higherOrder`/`rpcProxy` 取 null），
 * 使「不写字段」与「写成缺省值」得到同一指纹；形参名按 D.4 逐字口径不参与计算。
 *
 * 已知偏差（如实记录，未登记 ADR，代码本轮未动）：D.4 的输入集合是**13 元组**
 * （name、version、params 类型串、params[].patternPolicy、returns、pure、async、trust、
 * allowedProfiles、requiredCapabilities、cost、higherOrder、rpcProxy），而本实现往 params 行里
 * 多塞了 `required` 与 `nullable` 两项（实为 15 元组）。D.4 末段明写"本表冻结：新增或删减输入字段
 * 都会改变全部存量指纹，必须按 §14.2 Major 处理"，所以严格按 13 元组实现的另一端（Worker / 服务端）
 * 会在 §7.6.1 握手与 §18.5 一致性比对上算出不同指纹。结论：不得把本函数当作"已符合 D.4"的凭据引用。
 *
 * @param defs 快照里的全部定义（已冻结的数组）；空数组同样返回确定值——"没有任何函数"也是一个可缓存的状态
 * @returns 64 个字符的小写 hex 摘要（D.4：统一 SHA-256 + 小写 hex），写入
 *          `FunctionRegistrySnapshot.fingerprint`，并作为 §4.5.1 产物绑定、§4.5.2 缓存键、
 *          §7.6.1 Worker 握手的同一比对值
 */
function fingerprintOf(defs: readonly FunctionDefinition[]): string {
  const rows = [...defs]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(d => ({
      name: d.name,
      version: d.version,
      params: d.params.map(p => ({
        type: canonicalSerialize(p.type),
        patternPolicy: p.patternPolicy ?? 'literal',
        required: p.required,
        nullable: p.nullable ?? false,
      })),
      returns: d.returns,
      pure: d.pure,
      async: d.async,
      trust: d.trust,
      allowedProfiles: [...d.allowedProfiles].sort(),
      requiredCapabilities: [...d.requiredCapabilities].sort(),
      cost: d.cost,
      higherOrder: d.higherOrder ?? null,
      rpcProxy: d.rpcProxy ?? null,
    }));
  return sha256Hex(canonicalSerialize(rows));
}

/** 模块级快照计数：跨 Builder 共享，只用于产出 `reg-<n>` 这样的日志标识；不参与指纹，也不承载版本语义。 */
let snapshotCounter = 0;

/**
 * 创建一个全新的函数 Registry Builder（§6.4 规则 2、3 的唯一入口，§16.4 的注册示例从它开始）。
 *
 * Core 不持有全局可变 Registry，也没有模块级单例可被偷偷改动：可变性只存在于本次返回的闭包里，
 * 且止步于装配期——Engine 只接受 `buildSnapshot()` 的产物（§5.3 `EngineOptions.registry`），
 * 创建引擎时不隐式注册任何函数，官方纯函数须显式走 `registerStandardFunctions()`（§6.4 规则 4）。
 * 返回的 Builder 之间彼此隔离，可并发装配多个租户/场景的定义集，再用 `extend` 显式叠加（§16.1）。
 *
 * @returns 新的空 Builder（内部一张 name→definition 的 Map，同名仅保留最新通过校验的一条）；
 *          反复调用得到互相独立的实例，不存在共享的可变状态（快照序号除外，它只是标识）
 */
export function createRegistryBuilder(): FunctionRegistryBuilder {
  const defs = new Map<string, FunctionDefinition>();

  const builder: FunctionRegistryBuilder = {
    /**
     * 校验并入库一个函数定义（§6.4 唯一的可变入口；§11.5 的自定义函数管理面也走这一步）。
     *
     * 两道关卡按序执行：先 `validateDefinition` 做 §6.2 元数据的逐字段强制，再过版本治理——
     * 同 name 同 version 直接判冲突，同 name 新版本不比已入库版本大则判非递增（附录 D.4 末段要求
     * 实现变更必须体现为 version 递增，否则指纹不变而语义已变）。通过才写 Map，任何拒绝都不动现有定义。
     * 注意入库的是调用方传入的对象引用本身（不拷贝），快照构建时才逐项冻结——调用方在 `buildSnapshot()`
     * 之前改动该对象仍会生效，之后则同时改变语义与指纹的比对基线，属装配期违约。
     *
     * @param definition 完整定义；非法形状、isolated-extension、非法能力标签、入口并存或缺失等都在此拒绝
     * @returns `ok(undefined)` 表示该 name 的定义已就位（覆盖同名旧版本）；
     *          `err(REGISTRY_INVALID)` 且 `details.reason` 为 `name-invalid`/`version-conflict`/
     *          `version-not-increasing`/`entry-mismatch`/`ac-03-pending` 之一等，错误经 Result 返回、不抛出
     */
    register(definition): Result<void, ExpressionError> {
      const v = validateDefinition(definition);
      if (v) return err(v);
      const prev = defs.get(definition.name);
      if (prev) {
        if (prev.version === definition.version) return err(invalid('version-conflict', { name: definition.name }));
        if (compareVersions(definition.version, prev.version) <= 0) {
          return err(invalid('version-not-increasing', { name: definition.name }));
        }
      }
      defs.set(definition.name, definition);
      return ok(undefined);
    },
    /**
     * 按「名字 + 版本」摘下一个定义（§6.4 规则 1：注销只影响后续快照，已注入快照的执行不受影响）。
     *
     * version 在这里是乐观锁而非筛选条件：调用方必须报出自己认为当前生效的版本，只有全等才删。
     * 目的是防止配置侧在他人升版后按旧清单误摘新实现（§14.2 变更治理），所以版本不符属**拒绝**，
     * 不是"什么都没删"的静默成功。摘除后同名函数可以重新 register（包括更低版本，因 Map 已无该 name）。
     *
     * @param name 扁平函数名，大小写敏感、不做模式匹配；Builder 里没有这个名字 → `UNKNOWN_FUNCTION`
     *        （`phase: 'semantic'`，与 §5.4.1 步骤 2 的同名判定共用一码；装配期没有源码位置，
     *        故不带 span，而附录 E 该行的归属列只登记了 `callee` —— 见本轮登记的偏差）
     * @param version 期望被删的版本串；与入库版本不一致 → `FUNCTION_VERSION_MISMATCH`（`phase: 'function'`，
     *        `details` 带 name/expected/actual）。本方法是附录 E 该码的两个可达产出点之一，
     *        另一个是 `resolveFunction`（ADR-0002 第 3 条：调用期版本匹配经显式通道暴露并由用例覆盖）
     * @returns `ok(undefined)` 表示已删除；`err(...)` 表示 Builder 状态未被触碰，调用方可重读快照后重试
     */
    unregister(name, version): Result<void, ExpressionError> {
      const prev = defs.get(name);
      if (!prev) return err(makeError('UNKNOWN_FUNCTION', 'semantic', 'function not registered', { details: { name } }));
      if (prev.version !== version) {
        return err(makeError('FUNCTION_VERSION_MISMATCH', 'function', 'registered version does not match', {
          details: { name, expected: version, actual: prev.version },
        }));
      }
      defs.delete(name);
      return ok(undefined);
    },
    /**
     * 整批并入另一组定义（§6.4 的租户函数叠加场景，§16.1「标准库快照 + 租户 Builder」组合形态）。
     *
     * 冲突口径与普通 register 不同：**同名同版本或版本未递增一律整批拒绝，不做后写覆盖**。
     * 实现先在 `defs` 的副本 trial 上逐条试装（含 §6.2 全量校验，批内自相冲突同样会被 trial 挡下），
     * 全部成功后才 clear+回填，因此抛错时 Builder 保持原状、不会留下半装状态（ADR-0002 第 8 条）。
     * 冻结签名返回 Builder 而没有 Result 通道，故失败**以抛出 ExpressionError 对象表达**——
     * 这是四个 Builder 方法里唯一抛错的路径，调用方（装配期代码）必须 try/catch 并按 `details.reason` 分诊。
     *
     * @param other 定义来源，二选一：带 `Symbol.iterator` 的对象（自定义清单/反序列化数组，逐条仍走完整
     *        注册校验，绕过类型层的脏数据同样被拒）或另一个 Builder（取其 `buildSnapshot().definitions`；
     *        该副作用会推进对方的快照序号，但不影响内容）。非此两者会在取 definitions/迭代器时抛宿主
     *        TypeError，属调用方违约，本方法不包装成 ExpressionError
     * @returns 同一个 Builder 实例（链式调用），已原子并入整批定义；失败路径不返回错误值而是抛出
     *          `REGISTRY_INVALID`（`details.reason='version-conflict'`/`'version-not-increasing'`）
     *          或该条定义自身的校验错误
     */
    extend(other): FunctionRegistryBuilder {
      const incoming: Iterable<FunctionDefinition> =
        Symbol.iterator in Object(other)
          ? (other as Iterable<FunctionDefinition>)
          : (other as FunctionRegistryBuilder).buildSnapshot().definitions;
      const trial = new Map(defs);
      for (const d of incoming) {
        const v = validateDefinition(d);
        if (v) throw v;
        const prev = trial.get(d.name);
        if (prev && prev.version === d.version) throw invalid('version-conflict', { name: d.name });
        if (prev && compareVersions(d.version, prev.version) <= 0) throw invalid('version-not-increasing', { name: d.name });
        trial.set(d.name, d);
      }
      defs.clear();
      for (const [k, v] of trial) defs.set(k, v);
      return builder;
    },
    /**
     * 把当前定义集冻结成一个新快照（§6.4 规则 1、5、6），这是可变世界与执行世界的唯一分界线。
     *
     * `definitions` 逐项 `Object.freeze` 后整体冻结（浅冻结：内层 params 数组不递归处理），
     * 数组顺序是插入序——`fingerprintOf` 内部按 name 排序，故顺序不影响比对，消费方（analyzer/engine）
     * 一律按 name 建索引而非依赖下标。每次调用重算指纹并推进快照序号，因此内容相同的两次调用
     * 得到不同 `version` 但相同 `fingerprint`：缓存与产物绑定看的是后者（§4.5.2），不会白白失效。
     * 快照一旦交给 Engine 就不可回改（§6.4 规则 2），继续注册只会产出新快照（§14.2 的版本不可变要求）。
     *
     * @returns 冻结的 `FunctionRegistrySnapshot`：`version` 为 `reg-<全局快照计数>`（仅标识用），
     *          `fingerprint` 为附录 D.4 口径的 SHA-256 小写 hex，`definitions` 为冻结的定义数组；
     *          空 Registry 也产出合法快照（引擎据它得到"任何调用都是 UNKNOWN_FUNCTION"的语义）
     */
    buildSnapshot(): FunctionRegistrySnapshot {
      const definitions = Object.freeze([...defs.values()].map(d => Object.freeze(d)));
      snapshotCounter += 1;
      return Object.freeze({
        version: `reg-${snapshotCounter}`,
        fingerprint: fingerprintOf(definitions),
        definitions,
      });
    },
  };
  return builder;
}

/**
 * 调用期函数解析 + 版本匹配（§7.3 项 1，§6.2 元数据表的 `version` 行），只读，不改变快照。
 *
 * 它是附录 E 里 `UNKNOWN_FUNCTION` 与 `FUNCTION_VERSION_MISMATCH` 两码的显式可达通道：
 * 冻结的产物契约不携带逐函数版本绑定、DSL 也没有版本语法，所以引擎自身的调用路径是按 name 建索引取
 * 最新版（analyzer 阶段），版本匹配能力经本函数对外暴露并由用例覆盖可达性——这是 ADR-0002 第 3 条登记的
 * 衔接决策，不是遗漏；要做逐函数版本绑定得先改产物契约（§14.2 Major）。
 * 典型调用方：宿主侧按表达式里出现的函数名做发布/灰度校验，或工具链核对租户快照是否仍含某版本。
 *
 * @param snapshot 必须是 `buildSnapshot()` 产出的冻结快照（引擎持有哪份就查哪份，§6.4 规则 2）；
 *        本函数不复检形状，缺 `definitions` 的对象会在查找处抛宿主 TypeError，故调用前应由
 *        `isRegistrySnapshot`（§6.4 规则 3 的装配期判据）把守
 * @param name 扁平函数名，大小写敏感；快照里没有 → `UNKNOWN_FUNCTION`（`phase: 'semantic'`）
 * @param expectedVersion 可选的版本约束（例如产物里记录的调用时版本）。缺省即跳过版本比对按名解析；
 *        给出且与入库版本不等 → `FUNCTION_VERSION_MISMATCH`（`phase: 'function'`，
 *        `details` 带 name/expected/actual，`retryable=false`：换版本而非重试）
 * @returns `ok(FunctionDefinition)` 为快照里那个冻结的定义（含 execute/executeHigherOrder 实现体，
 *          调用方据此投递实参）；两个错误码都包进 `Result` 返回而不抛出
 */
export function resolveFunction(
  snapshot: FunctionRegistrySnapshot,
  name: string,
  expectedVersion?: string,
): Result<FunctionDefinition, ExpressionError> {
  const def = snapshot.definitions.find(d => d.name === name);
  if (!def) {
    return err(makeError('UNKNOWN_FUNCTION', 'semantic', 'function not registered', { details: { name } }));
  }
  if (expectedVersion !== undefined && def.version !== expectedVersion) {
    return err(makeError('FUNCTION_VERSION_MISMATCH', 'function', 'function version mismatch', {
      details: { name, expected: expectedVersion, actual: def.version },
    }));
  }
  return ok(def);
}

/**
 * 判断对象是否为不可变 Registry 快照（§6.4 规则 3：Engine 只接受快照注入，装配期用它把守，
 * 不通过时 `createExpressionEngine` 抛 `EngineConfigError('registry-not-snapshot')`）。
 *
 * 判定只看四件事：三个槽位的类型（version/fingerprint 为字符串、definitions 为数组）加上顶层
 * `Object.isFrozen`。刻意**不复算 fingerprint**——装配期对整表做一次 SHA-256 只为防伪并不划算，
 * 且内容被改动而指纹字段仍在的对象本就骗不过 §4.5.1 产物绑定与 §7.6.1 握手的比对。
 * 由此得到的边界是：它保证"拿到的是快照形状且顶层不可再被替换定义"，不保证内层数组未被改动（浅冻结）。
 *
 * @param x 待判对象，通常是宿主从配置层/Worker 消息里重建出来的 `EngineOptions.registry`；
 *        非对象与 null 直接为 false，不做任何异常抛出（本函数是谓词，不是校验器）
 * @returns 类型谓词 `x is FunctionRegistrySnapshot`：形状齐备且顶层已冻结为 true，否则 false
 */
export function isRegistrySnapshot(x: unknown): x is FunctionRegistrySnapshot {
  if (typeof x !== 'object' || x === null) return false;
  const s = x as FunctionRegistrySnapshot;
  return typeof s.version === 'string' && typeof s.fingerprint === 'string'
    && Array.isArray(s.definitions) && Object.isFrozen(s);
}