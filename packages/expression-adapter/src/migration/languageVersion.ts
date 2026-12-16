/**
 * DSL 语言版本号解析与升级分类（§14.1 七类版本之一 `languageVersion` / §14.2 变更治理）。
 *
 * 契约口径：
 *  - §14.1 表：`languageVersion` 表示 DSL 语法和语义；「语法/类型规则变化 = Major，新增兼容写法 = Minor」；
 *  - Core 刻意不校验该字符串格式（EngineOptions.languageVersion 注释：按不透明串 + 严格相等处理），
 *    但迁移工具必须能判定"从 from 升到 to 是哪一级变更"，才能按 §14.2 决定是否需要迁移方案；
 *  - 本模块只接受数字点分版本（`major.minor` 或 `major.minor.patch`，各段为非负整数、无前导零），
 *    解析不了即判 `invalid`（fail-closed：不猜格式、不做字符串字典序比较，避免 '1.10' < '1.9' 类误判）。
 *
 * 版本段缺省口径：`'1.0'` 与 `'1.0.0'` 归一为同一版本（patch 缺省 0）。
 */
export interface LanguageVersionParts {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

/** 升级分类：同版 / 补丁 / 次版本（兼容新增）/ 主版本（不兼容）/ 降级 / 非法。 */
export type LanguageUpgradeKind = 'same' | 'patch' | 'minor' | 'major' | 'downgrade' | 'invalid';

const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$/;

/** 解析数字点分版本；非法（非字符串、空串、带空格、负号、前导零、超过三段）返回 null。 */
export function parseLanguageVersion(version: string): LanguageVersionParts | null {
  if (typeof version !== 'string') return null;
  const m = VERSION_PATTERN.exec(version);
  if (m === null) return null;
  return Object.freeze({
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: m[3] === undefined ? 0 : Number(m[3]),
  });
}

/** 比较两个已解析版本：a < b → -1，相等 → 0，a > b → 1。 */
export function compareLanguageVersions(a: LanguageVersionParts, b: LanguageVersionParts): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return 0;
}

/**
 * 判定 `from → to` 的变更级别（§14.2）：
 *  - `same`：归一后相等（含 '1.0' vs '1.0.0'）；
 *  - `patch`：major/minor 不变、patch 递增（§14.2 Patch：不改变公开语义）；
 *  - `minor`：major 不变、minor 递增（§14.2 Minor：新增兼容能力）；
 *  - `major`：major 递增（§14.2 Major：不兼容变更，必须提供迁移方案）；
 *  - `downgrade`：to 低于 from（不支持回退，调用方必须阻断）；
 *  - `invalid`：任一侧无法解析。
 */
export function classifyLanguageUpgrade(from: string, to: string): LanguageUpgradeKind {
  const a = parseLanguageVersion(from);
  const b = parseLanguageVersion(to);
  if (a === null || b === null) return 'invalid';
  const cmp = compareLanguageVersions(a, b);
  if (cmp === 0) return 'same';
  if (cmp > 0) return 'downgrade';
  if (b.major > a.major) return 'major';
  if (b.minor > a.minor) return 'minor';
  return 'patch';
}
