/**
 * 表达式历史版本（§14.1 `expression_revision` 表 / §19 第四阶段「表达式历史版本」）。
 *
 * 纯函数层：行级源码 diff、修订间字段差异、由历史修订重建定义。存储读写（追加 / 恢复 / 查询）
 * 在 config/store.ts；本模块不持有状态，便于独立测试与复用。
 *
 * 修订快照口径：`ExpressionRevisionRow.definition` 为可选全量定义快照（新写入的修订都带）；
 * 旧数据只有 source 时，恢复只还原源码，其余字段（profile / expectedType / owner 等）沿用当前定义——
 * 不猜测历史元数据，也不静默改写。
 */
import type { ExpressionDefinition } from './definition';

/** 一行源码差异：same 两侧相同；add 仅新版本有；remove 仅旧版本有（按旧→新顺序输出）。 */
export interface RevisionDiffLine {
  kind: 'same' | 'add' | 'remove';
  text: string;
}

/** 修订间字段差异（只列发生变化的字段；from/to 为展示文本，缺失编码为 '(none)'）。 */
export interface RevisionFieldChange {
  field: string;
  from: string;
  to: string;
}

/** 两个修订的差异报告。 */
export interface RevisionDiff {
  from: number;
  to: number;
  fromAuthor: string;
  toAuthor: string;
  sourceChanged: boolean;
  lines: readonly RevisionDiffLine[];
  fieldChanges: readonly RevisionFieldChange[];
}

/** diff 输入的最小修订形状（store 的 ExpressionRevisionRow 结构兼容）。 */
export interface RevisionLike {
  readonly revision: number;
  readonly author: string;
  readonly source: string;
  readonly definition?: ExpressionDefinition;
}

/**
 * 源码行级 diff（LCS）：按 LF 切行，输出从旧到新的编辑序列。
 * 输入长度上限按源码预算（maxSourceLength 2000/4000 字符）远小于 DP 风险；仍设单元格上限防滥用。
 */
export function diffSourceLines(fromSource: string, toSource: string): RevisionDiffLine[] {
  const a = fromSource.split('\n');
  const b = toSource.split('\n');
  if (a.length * b.length > 4_000_000) {
    // 超大输入退化为整段替换（不做二次方 DP），保持确定性
    const out: RevisionDiffLine[] = a.map((text) => ({ kind: 'remove', text }));
    for (const text of b) out.push({ kind: 'add', text });
    return out;
  }
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: RevisionDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ kind: 'remove', text: a[i] });
      i++;
    } else {
      out.push({ kind: 'add', text: b[j] });
      j++;
    }
  }
  while (i < n) out.push({ kind: 'remove', text: a[i++] });
  while (j < m) out.push({ kind: 'add', text: b[j++] });
  return out;
}

const DIFF_FIELDS = [
  'profile', 'expectedType', 'languageVersion', 'schemaVersion',
  'status', 'enabled', 'owner', 'name', 'namespacePath',
] as const;

function fieldText(def: ExpressionDefinition, field: typeof DIFF_FIELDS[number]): string {
  const v = (def as unknown as Record<string, unknown>)[field];
  if (v === undefined) return '(none)';
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

/** 两个完整定义快照的字段差异（仅当两侧都有快照时产出；无快照的历史修订不做字段猜测）。 */
export function diffDefinitionFields(
  from: ExpressionDefinition | undefined,
  to: ExpressionDefinition | undefined,
): RevisionFieldChange[] {
  if (!from || !to) return [];
  const out: RevisionFieldChange[] = [];
  for (const field of DIFF_FIELDS) {
    const a = fieldText(from, field);
    const b = fieldText(to, field);
    if (a !== b) out.push({ field, from: a, to: b });
  }
  return out;
}

/** 两个修订的完整差异报告（源码行 diff + 字段变化）。 */
export function diffRevisionRows(from: RevisionLike, to: RevisionLike): RevisionDiff {
  const lines = diffSourceLines(from.source, to.source);
  return {
    from: from.revision,
    to: to.revision,
    fromAuthor: from.author,
    toAuthor: to.author,
    sourceChanged: from.source !== to.source,
    lines: Object.freeze(lines),
    fieldChanges: Object.freeze(diffDefinitionFields(from.definition, to.definition)),
  };
}

/**
 * 由历史修订重建定义（恢复动作的纯函数半边）：
 * - 有全量快照：以快照内容为准，仅强制 `id/tenantId` 归属不变、`status` 重置为 `draft`、`metadata.updatedAt = now`；
 * - 仅源码（旧修订）：只替换 `source`，其余字段沿用当前定义，同样重置 `draft` 与 `updatedAt`。
 * 恢复后必须重新走发布流程（draft → validating → published），不直接把历史内容置回 published。
 */
export function restoreDefinitionFromRevision(
  current: ExpressionDefinition,
  revision: RevisionLike,
  now: number,
): ExpressionDefinition {
  const base = revision.definition ?? current;
  return {
    ...base,
    id: current.id,
    tenantId: current.tenantId,
    source: revision.source,
    status: 'draft',
    metadata: { ...base.metadata, updatedAt: now },
  };
}
