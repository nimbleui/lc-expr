/**
 * expression-functions 入口（§6.1 / §6.4）。
 * 标准库的唯一权威是 functions.manifest.json；registerStandardFunctions() 只从该清单构建，
 * 实现体按 name 装配。清单缺项 / 实现缺项 / 与 §6.1 能力范围不一致 → 构建期抛错（T2-REG-01）。
 * 日期函数（now/formatDate/dateDiff/addDays）AC-04 收敛前不随标准库发布（§6.1）。
 */
import type { FunctionDefinition, FunctionRegistryBuilder } from '@lowcode-expr/core';
import { createRegistryBuilder } from '@lowcode-expr/core';
import manifest from './functions.manifest.json';
import { implementations, higherOrderImplementations } from './implementations';

/**
 * 清单条目的纯元数据视图：§6.2 的 FunctionDefinition 去掉两个执行入口（execute / executeHigherOrder）。
 * 之所以是 Omit 而不是新定义一个接口：清单字段与 §6.2 职责表逐字同源，多定义一份接口就会有两处漂移点；
 * 入口槽改由 registerStandardFunctions() 按 higherOrder 的真假从实现表里装配，保证"声明与实现二选一"
 * （§6.5 规则 0 的 entry-mismatch 由 Core 的注册校验器兜底）。
 */
export interface ManifestEntry extends Omit<FunctionDefinition, 'execute' | 'executeHigherOrder'> {}

/**
 * 读出 functions.manifest.json 的函数条目——§6.1 把该清单定为标准库的唯一权威，本函数是它在代码里的唯一读取口。
 * 处在装配期（§16.1 建引擎之前），不在求值热路径上；调用方包括 registerStandardFunctions()、
 * 平台的函数管理界面（§11.5 列标准函数）与测试侧的对账用例。
 * 不做形状校验：JSON 字面量在类型系统里是宽类型，真正的逐字段把关交给 Core 的注册校验器（§6.4），
 * 本包不自建第二份校验器以免规则分叉；这里只做一次断言式收窄。
 * 返回的是清单对象的同一引用（不拷贝、不排序），因此调用方不得原地改写——改写会污染同进程后续装配。
 *
 * @returns 36 条函数元数据（base 3 / string 6 / array 11 / object 7 / math 7 / compare 2，§6.1 的六类排列即文件内顺序）；
 *          其中 10 条带 higherOrder 声明（§6.5 原语清单）。日期四函数按 AC-04 不在其中，
 *          业务与平台函数（§6.1 后两类）也不在其中——它们由平台侧注册，不属标准库交付物
 */
export function getManifest(): readonly ManifestEntry[] {
  return manifest.functions as unknown as ManifestEntry[];
}

/** §6.1 对账基准：附录 A 引用的函数名必须都在清单里（日期四函数除外，AC-04）。
 *  这里只列"清单必须包含"的下界，共 36 条，与清单等长；清单若多出条目则照常入库，
 *  但实现表多出名字会被 registerStandardFunctions() 末尾的反向对账拦住。 */
const REQUIRED_NAMES = [
  'toString', 'toNumber', 'isEmpty',
  'trim', 'replace', 'substring', 'split', 'concat', 'startsWith',
  'map', 'filter', 'reduce', 'find', 'findIndex', 'every', 'some', 'sortBy', 'groupBy', 'countIf', 'join',
  'get', 'has', 'keys', 'values', 'pick', 'omit', 'jsonStringify',
  'round', 'floor', 'ceil', 'sum', 'avg', 'pow', 'formatNumber',
  'equals', 'deepEquals',
];

/**
 * 标准库入库的唯一入口：把 functions.manifest.json 装配成 §6.4 的 Registry Builder，处在装配期
 * （§16.1 建引擎之前每进程/每租户一次），不做任何求值、也不触碰 ExecutionContext。
 * 三段对账构成附录 G.4 的 T2-REG-01，方向各不相同：
 * 一是 REQUIRED_NAMES ⊆ 清单名集（防 §6.1 与 A 附录引用的函数在清单里缺席，悬空引用会让 golden vectors 无法生成）；
 * 二是逐条装配时 higherOrder 真假必须与实现表的落点一致（声明高阶却无 HoImpl、或反之，都抛错）；
 * 三是反向对账：实现表两个键集的并不得超出清单名集（防"清单外函数"悄悄入库）。
 * 逐条装配按 entry 原序进行，`{ ...entry }` 是浅拷贝后立即补上唯一入口槽——
 * execute 与 executeHigherOrder 互斥（§6.5 规则 0），两者并存或都缺会被 Core 的注册校验判 REGISTRY_INVALID
 * （details.reason='entry-mismatch'）；allowedProfiles / requiredCapabilities / trust / params[].patternPolicy
 * 的逐项校验同样只在 Core 做（§6.2 职责表），本函数不复制规则。
 * 失败通道刻意用宿主 Error 而非 ExpressionError：装配期不受"求值返回 Result"契约约束（§5.3 对
 * EngineConfigError 给出同一理由），且此刻没有 ExecutionContext 可供归属 expressionId / span。
 * 注意 builder.register 自身的失败通道是 Result（§6.4），这里主动把 err 翻成抛错——清单是仓库内交付物，
 * 任何一条不合注册校验都是构建期缺陷，不该推迟到运行期第一条表达式才暴露。
 * 不做的事：不合并平台或扩展函数（平台侧经 extend() 拼装）、不建全局可变 Registry（§6.4）、
 * 不注册日期四函数（AC-04 收敛前不发布，§6.1）、不做版本协商（version 由清单原样携带）。
 *
 * @returns 已装入全部 36 条标准函数的 FunctionRegistryBuilder，尚未 buildSnapshot()；
 *          调用方自行 buildSnapshot() 后注入引擎（§16.1），快照指纹按 D.4 的输入集合对函数名排序生成
 * @throws 三段对账任一失败，或某条定义被注册校验拒绝（消息带函数名与被拒错误码）时抛宿主 Error
 */
export function registerStandardFunctions(): FunctionRegistryBuilder {
  const builder = createRegistryBuilder();
  const entries = getManifest();
  const names = new Set(entries.map(e => e.name));
  for (const required of REQUIRED_NAMES) {
    if (!names.has(required)) throw new Error(`manifest missing required function: ${required}`);
  }
  for (const entry of entries) {
    const def: FunctionDefinition = { ...entry };
    if (entry.higherOrder) {
      const ho = higherOrderImplementations[entry.name];
      if (!ho) throw new Error(`manifest declares higherOrder but no implementation: ${entry.name}`);
      def.executeHigherOrder = ho;
    } else {
      const impl = implementations[entry.name];
      if (!impl) throw new Error(`manifest has no implementation: ${entry.name}`);
      def.execute = impl;
    }
    const r = builder.register(def);
    if (!r.ok) throw new Error(`standard function rejected by registry validation: ${entry.name} (${r.error.code})`);
  }
  // 反向对账：实现集不得超出清单（防止「清单外函数」悄悄入库）
  for (const name of [...Object.keys(implementations), ...Object.keys(higherOrderImplementations)]) {
    if (!names.has(name)) throw new Error(`implementation not in manifest: ${name}`);
  }
  return builder;
}

// 两张实现表原样转出，供 §18.2 的语义用例直接打点（绕开 Registry 单测某条函数的分支）；
// 平台侧不得据此自行注册——入库只走 registerStandardFunctions() 这一条对账路径。
export { implementations, higherOrderImplementations };