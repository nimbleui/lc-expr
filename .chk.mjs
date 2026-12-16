import fs from 'fs';
// 可选参数：把门禁跑在文档副本上（反向验证用，见 .tscheck/gfm-f68.mjs 的 C 段）。
// 缺省仍是交付文档本身，六门禁的日常口径不因该参数改变。
const doc = process.argv[2] || 'E:/ai-design/expression-v2/低代码平台企业级表达式引擎设计方案.md';
const s = fs.readFileSync(doc, 'utf8');
const lines = s.split(/\r?\n/);
console.log('目标', doc.split('/').pop(), '行数', lines.length, '字节', Buffer.byteLength(s));
// 六门禁必须给出**真实退出码**（此前一律 exit 0，"全绿"只能靠人读输出行，
// 反向验证也就无法用退出码断言"门禁确实拒绝了畸形副本"）。
// defects 只收**判定项**（表格结构 / 错误码三集 / 引用可达 / 围栏奇偶 / A.6 词表），
// 不收只是给人定位用的关键词行号探针——那些是提示，不是通过/失败判据。
const defects = [];
const bad = (label, cond) => { if (cond) defects.push(label); };

// —— 门禁第 5 项：表格结构完整（F-68 重写）
// 旧实现只扫"首尾带 |"的行，于是 Pandoc 简单表（缩进 + 短横分隔行）在任何 GFM 渲染器里
// 渲染成 <p>+<hr>+<p> 却永远不进列数对账——形成"六项全绿但半数表格未对账"的空洞。
// 现在六类形态都主动报错，而不是静默跳过：
//   ① 管道表列数与表头不一致（原有能力，口径不变：转义竖线 \| 不计入分列）；
//   ② 非 GFM 对齐表：短横分隔行且**上一行非空**（孤立的 --- 是水平线，不算表格）；
//   ③ 管道表缺分隔行（GFM 里表头下一行必须是 |---|---|，否则整段退化为段落）；
//   ④ 缩进 ≥4 空格的表格行（会被解析成代码块而不是表格）；
//   ⑤ 表格行 code span 内的裸竖线（分列早于行内解析，直接切单元格）；
//   ⑥ 表格行 code span 内的 HTML 实体 &#124;（code span 不解码实体，实测 markdown-it@14 输出
//      <code>x &amp;#124; y</code>，屏幕留下字面量）——它不改变列数，只靠 ① 抓不住。
let head = 0, headCells = 0, tableBad = [];
const isSepRow = (t) => t.startsWith('|') && /^\|[\s:|-]+\|$/.test(t) && t.includes('-');
const isPipeRow = (t) => t.startsWith('|') && t.endsWith('|') && t.length > 2;
const dashSep = (l) => {
  const t = l.trim();
  if (!t || t.includes('|') || t.includes('`')) return false;
  if (!/^[-: ]{3,}$/.test(t)) return false;
  return (/^ {1,4}[-:]{3,}([-: ]| {2,}[-:]){2,}$/.test(l) || /^ {2,}-[-: ]{5,}$/.test(l));
};
let inFence = false;
let pandocBad = [], noDeli = [], deepIndent = [], spanRaw = [], spanEntity = [];
lines.forEach((l, i) => {
  if (l.startsWith('```')) { inFence = !inFence; return; }
  if (inFence) return;
  const t = l.trim();
  if (dashSep(l) && i > 0 && lines[i - 1].trim() !== '') pandocBad.push(i + 1);
  if (isPipeRow(t)) {
    if (/^ {4,}/.test(l)) deepIndent.push(i + 1);
    // ⑤⑥（F-68 收口补）：表格行的 code span 内只允许 `\|`。
    //   裸竖线在分列阶段就被吃掉（分列早于行内解析），实体在 code span 内不解码（渲染成字面量）。
    //   两种形态都不会改变"朴素分列 vs 转义分列"的列数差，所以只靠 ① 抓不住 ⑥——必须单列判定。
    for (const sp of t.match(/`[^`]*`/g) || []) {
      if (/(^|[^\\])\|/.test(sp)) spanRaw.push(`L${i + 1} ${sp.slice(0, 40)}`);
      if (sp.includes('&#124;')) spanEntity.push(`L${i + 1} ${sp.slice(0, 40)}`);
    }
    if (head === 0) {
      head = i + 1; headCells = t.replace(/\\\|/g, '@').split('|').length - 2;
      // 表头之后必须紧跟分隔行；空行结束一块表格，所以只在"下一行仍是管道行"时判缺分隔行
      const nx = (lines[i + 1] || '').trim();
      if (isPipeRow(nx) && !isSepRow(nx)) noDeli.push(i + 1);
      return;
    }
    if (isSepRow(t)) return;
    const n = t.replace(/\\\|/g, '@').split('|').length - 2;
    if (n !== headCells) tableBad.push(`行 ${i + 1}: ${n} 列 vs 表头行 ${head} ${headCells} 列`);
    return;
  }
  head = 0;
});
console.log('表格列数不一致:', tableBad.length ? tableBad : 'none');
console.log('非 GFM 对齐表分隔行:', pandocBad.length ? pandocBad : 'none');
console.log('管道表缺分隔行:', noDeli.length ? noDeli : 'none');
console.log('表格行缩进≥4:', deepIndent.length ? deepIndent : 'none');
console.log('表行 code span 内裸竖线:', spanRaw.length ? spanRaw : 'none');
console.log('表行 code span 内实体写法:', spanEntity.length ? spanEntity : 'none');
bad('门禁5-列数不一致', tableBad.length > 0);
bad('门禁5-非GFM对齐表', pandocBad.length > 0);
bad('门禁5-缺分隔行', noDeli.length > 0);
bad('门禁5-表格行缩进', deepIndent.length > 0);
bad('门禁5-code span 裸竖线', spanRaw.length > 0);
bad('门禁5-code span 实体写法', spanEntity.length > 0);

const uStart = s.indexOf('type ExpressionErrorCode =');
const uBlock = s.slice(uStart, s.indexOf('interface ExpressionError {'));
const union = [...uBlock.matchAll(/'([A-Z][A-Z0-9_]+)'/g)].map(m => m[1]);
// 门禁第 1 项（错误码三集相等）的"E 行"必须只取**附录 E 那张表**。
// 旧实现全文扫描 `^| \`CODE\` |` 形态的行，于是 F-75 在 §7.3.1 新增的"模式类三个码的分工"表
// 被当成 E 行的重复项：union 53 对 E 行 56、三个码报"阶段非法"（该表第二列是判据文字而非阶段名）。
// 这是门禁自身的口径缺陷而非文档缺陷——把别处的表混进对账，等于让第 1 项无法区分
// "E 缺行"与"别处提到了这个码"。现在按 `## 附录 E` 到下一个 `## ` 标题切区间，区间外的行不参与对账。
const eStart = lines.findIndex(l => /^##\s+附录\s+E\b/.test(l));
const eEnd = lines.findIndex((l, i) => i > eStart && /^##\s/.test(l));
if (eStart < 0) throw new Error('未找到附录 E 标题，第 1 项无法对账');
const inE = lines.slice(eStart, eEnd < 0 ? undefined : eEnd)
  .filter(l => /^\| `[A-Z][A-Z0-9_]+` \|/.test(l.trim())).map(l => {
    const c = l.trim().replace(/\\\|/g, '@').split('|').slice(1, -1).map(x => x.trim());
    return { code: c[0].replace(/`/g, ''), phase: c[1] };
  });
console.log('附录 E 区间: L' + (eStart + 1) + ' ~ L' + (eEnd < 0 ? lines.length : eEnd));
const dup = a => a.filter((x, i) => a.indexOf(x) !== i);
console.log('union', union.length, '重复', dup(union), '| E 行', inE.length, '重复', dup(inE.map(r => r.code)));
console.log('差集', union.filter(c => !inE.some(r => r.code === c)).concat(inE.filter(r => !union.includes(r.code)).map(r => r.code)));
const PHASES = ['lex', 'parse', 'semantic', 'type', 'security', 'artifact', 'execute', 'function'];
const badPhase = inE.filter(r => r.phase.split(' @ ').some(x => !PHASES.includes(x))).map(r => r.code);
console.log('E 阶段非法', badPhase);
bad('门禁1-union 重复码', dup(union).length > 0);
bad('门禁1-E 行重复码', dup(inE.map(r => r.code)).length > 0);
bad('门禁1-union 与 E 行差集非空', union.filter(c => !inE.some(r => r.code === c)).length + inE.filter(r => !union.includes(r.code)).length > 0);
bad('门禁1-E 阶段取值非法', badPhase.length > 0);

const heads = new Set();
lines.forEach(l => {
  const m = l.match(/^#{2,4}\s+(\d+(?:\.\d+)*)[.、\s]/); if (m) heads.add('§' + m[1]);
  const a = l.match(/^##\s+附录\s+([A-G])\b/); if (a) heads.add('附录 ' + a[1]);
  const b = l.match(/^###\s+([A-G]\.\d+)\s/); if (b) heads.add('附录 ' + b[1]);
});
const badRef = [...new Set([...s.matchAll(/§(\d+(?:\.\d+)*)/g)].map(m => '§' + m[1]))].filter(r => !heads.has(r));
console.log('悬空 §引用', badRef);
const badApp = [...new Set([...s.matchAll(/附录 ([A-G](?:\.\d+)?)/g)].map(m => '附录 ' + m[1]))].filter(r => !heads.has(r));
console.log('悬空 附录 引用', badApp);
const fenceN = (s.match(/^```/gm) || []).length;
console.log('围栏', fenceN);
bad('门禁2-悬空 § 引用', badRef.length > 0);
bad('门禁2-悬空 附录 引用', badApp.length > 0);
bad('门禁4-围栏数量为奇数（有块未闭合）', fenceN % 2 !== 0);

for (const k of ['51 项', '52 项', '53 项', '51 码', '53 码', 'UNSPECIFIED_SEMANTICS',
  'capabilities: readonly string[]', 'hasCapability', 'executeHigherOrder', 'HigherOrderContext',
  'DependencyGraph', 'AsyncRuntime', 'canCommit', 'pathPattern 语法', 'protocolVersion', 'schemas:']) {
  const hit = lines.map((l, i) => [i + 1, l]).filter(([, l]) => l.includes(k)).map(([i]) => i);
  console.log('[' + k + ']', hit.join(','));
}

const a6 = s.slice(s.indexOf('### A.6'), s.indexOf('### A.7'));
const rows6 = a6.split(/\r?\n/).filter(l => l.trim().startsWith('|') && !l.includes('---'));
const km = s.match(/type NodeKind =([\s\S]*?);/);
const kinds = [...km[1].matchAll(/'(\w+)'/g)].map(x => x[1]);
const vocab = new Set([...kinds, 'StaticKey', 'Text', 'Expression']);
const badA6 = [];
for (const r of rows6.slice(1)) {
  const c = r.trim().replace(/\\\|/g, '@').split('|').slice(1, -1);
  if (c.length < 2) continue;
  for (const mm of c[1].replace(/`/g, '').matchAll(/([A-Z][A-Za-z]+)\s*\(/g)) {
    if (!vocab.has(mm[1])) badA6.push(mm[1] + ' @ ' + c[0].trim());
  }
}
console.log('A.6 词表: NodeKind', kinds.length, '非法构造名', badA6.length ? badA6 : 'none');
bad('门禁6-A.6 出现词表外构造名', badA6.length > 0);
console.log('注: 第 3 项（tsc 编译）需按 §16 口径另跑 npx tsc --noEmit --strict');
// 第 3 项不在本脚本内跑（tsc 由 .tscheck/gen-records.mjs 出记录，各 harness 校验新鲜度），
// 所以这里的退出码只代表第 1/2/4/5/6 项；报告里必须分开写，不得把本脚本 exit 0 说成"六门禁全绿"。
console.log(defects.length ? '判定项失败: ' + defects.join(' | ') : '判定项全绿（第 1/2/4/5/6 项，第 3 项见 tsc 记录）');
process.exit(defects.length ? 1 : 0);
