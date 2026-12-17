<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import type { ExpressionProfile } from '@lowcode-expr/core';
import {
  CONTEXT_JSON,
  EXAMPLES,
  EXPECTED_TYPE_OPTIONS,
  PROFILE_OPTIONS,
  expectedTypeOf,
} from '../data/examples';
import { runExpression } from '../playground/runner';
import type { DiagnosticView, RunOutcome } from '../playground/runner';

const source = ref(EXAMPLES[0]!.source);
const profile = ref<ExpressionProfile>(EXAMPLES[0]!.profile);
const expectedKey = ref(EXAMPLES[0]!.expectedTypeKey);
const contextText = ref(CONTEXT_JSON);
const selectedExampleId = ref(EXAMPLES[0]!.id);
const outcome = ref<RunOutcome | null>(null);
const activeTab = ref<'result' | 'diagnostics' | 'analysis' | 'ast'>('result');
const contextHint = ref('');

const currentExample = computed(() => EXAMPLES.find((e) => e.id === selectedExampleId.value));
const profileDesc = computed(() => PROFILE_OPTIONS.find((p) => p.value === profile.value)?.desc ?? '');
const expectedLabel = computed(() => EXPECTED_TYPE_OPTIONS.find((o) => o.key === expectedKey.value)?.label ?? '不限制');

function run() {
  outcome.value = runExpression({
    source: source.value,
    profile: profile.value,
    expectedType: expectedTypeOf(expectedKey.value),
    expectedTypeLabel: expectedLabel.value,
    contextText: contextText.value,
  });
}

function onProfileChange(event: Event) {
  const next = (event.target as HTMLSelectElement).value as ExpressionProfile;
  profile.value = next;
  // 切换 Profile 时载入该档位对应的示例（优先非错误示例），避免用旧表达式在不适配的档位下产生误导结果
  const ex = EXAMPLES.find((e) => e.profile === next && !e.id.startsWith('err-'));
  if (ex) {
    selectedExampleId.value = ex.id;
    source.value = ex.source;
    expectedKey.value = ex.expectedTypeKey;
  }
  run();
}

function pickExample(id: string) {
  const ex = EXAMPLES.find((e) => e.id === id);
  if (!ex) return;
  selectedExampleId.value = id;
  source.value = ex.source;
  profile.value = ex.profile;
  expectedKey.value = ex.expectedTypeKey;
  run();
}

function resetContext() {
  contextText.value = CONTEXT_JSON;
  contextHint.value = '';
  run();
}

function formatContext() {
  try {
    contextText.value = JSON.stringify(JSON.parse(contextText.value), null, 2);
    contextHint.value = '';
  } catch (err) {
    contextHint.value = `JSON 解析失败：${(err as Error).message}`;
  }
}

function statusInfo(o: RunOutcome | null): { label: string; cls: string } {
  if (!o) return { label: '待运行', cls: 'hint' };
  if (o.contextError) return { label: '上下文错误', cls: 'warn' };
  if (!o.compileSuccess) return { label: '编译失败', cls: 'err' };
  if (o.evaluate.status === 'ok') return { label: '执行成功', cls: 'ok' };
  if (o.evaluate.status === 'error') return { label: '执行失败', cls: 'err' };
  if (o.evaluate.status === 'context-error') return { label: '上下文创建失败', cls: 'err' };
  return { label: '未执行', cls: 'warn' };
}

function formatValue(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (v === null) return 'null';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

function valueTypeTag(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (v === null) return 'null';
  if (Array.isArray(v)) return `array · ${v.length} 项`;
  return typeof v;
}

function severityClass(sev: string): string {
  if (sev === 'error') return 'err';
  if (sev === 'warning') return 'warn';
  return 'hint';
}

function phaseClass(p: string): string {
  switch (p) {
    case 'lex':
    case 'parse':
      return 'info';
    case 'semantic':
    case 'type':
      return 'purple';
    case 'security':
      return 'warn';
    case 'execute':
    case 'function':
      return 'err';
    default:
      return 'hint';
  }
}

function spanText(d: DiagnosticView): string {
  if (!d.span) return '无 span';
  return `line ${d.span.start.line}:${d.span.start.column} · offset ${d.span.start.offset}–${d.span.end.offset}`;
}

function pretty(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

const statsEntries = computed(() => {
  const s = outcome.value?.stats;
  if (!s) return [];
  return Object.entries(s).filter(([, v]) => typeof v !== 'object' || v === null);
});

const prettyAst = computed(() => (outcome.value?.ast ? JSON.stringify(outcome.value.ast, null, 2) : ''));

onMounted(run);
</script>

<template>
  <h1>表达式实验台</h1>
  <p class="lead">
    在浏览器里直接运行引擎源码：输入表达式与上下文，查看编译诊断、执行结果、静态分析与 AST。
    策略已预设为只读放行 <code>page</code> / <code>form</code> / <code>env</code> 三个命名空间与全部标准函数。
  </p>

  <div class="pg-grid">
    <!-- 左：输入 -->
    <div>
      <div class="panel" style="margin-bottom: 16px">
        <div class="panel-head">
          <span>表达式</span>
          <span class="small muted">Ctrl / ⌘ + Enter 运行</span>
        </div>
        <div class="panel-body">
          <div class="pg-controls">
            <div class="pg-control" style="flex: 1 1 180px">
              <label class="field-label" for="pg-example">示例</label>
              <select
                id="pg-example"
                class="select"
                :value="selectedExampleId"
                @change="pickExample(($event.target as HTMLSelectElement).value)"
              >
                <option v-for="ex in EXAMPLES" :key="ex.id" :value="ex.id">{{ ex.title }} · {{ ex.hint }}</option>
              </select>
            </div>
            <div class="pg-control">
              <label class="field-label" for="pg-profile">Profile</label>
              <select id="pg-profile" :value="profile" class="select" @change="onProfileChange">
                <option v-for="p in PROFILE_OPTIONS" :key="p.value" :value="p.value">{{ p.label }}</option>
              </select>
            </div>
            <div class="pg-control">
              <label class="field-label" for="pg-expected">期望类型</label>
              <select id="pg-expected" v-model="expectedKey" class="select" @change="run()">
                <option v-for="o in EXPECTED_TYPE_OPTIONS" :key="o.key" :value="o.key">{{ o.label }}</option>
              </select>
            </div>
          </div>
          <p v-if="currentExample" class="small muted" style="margin: 0 0 8px">{{ currentExample.hint }}；{{ profileDesc }}</p>

          <textarea
            v-model="source"
            class="textarea expr"
            spellcheck="false"
            placeholder="输入表达式，例如 page.rows |> filter(r => r.age >= 18) |> map(r => r.name)"
            @keydown.ctrl.enter.prevent="run"
            @keydown.meta.enter.prevent="run"
          />
          <div style="display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap">
            <button type="button" class="btn primary" @click="run">▶ 运行</button>
            <button type="button" class="btn" @click="source = currentExample?.source ?? source; run()">重置示例代码</button>
          </div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <span>上下文数据（JSON）</span>
          <span class="small muted">page / form / env</span>
        </div>
        <div class="panel-body">
          <textarea
            v-model="contextText"
            class="textarea json"
            spellcheck="false"
            @keydown.ctrl.enter.prevent="run"
            @keydown.meta.enter.prevent="run"
          />
          <p v-if="contextHint" class="small" style="color: var(--err); margin: 6px 0 0">{{ contextHint }}</p>
          <div style="display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap">
            <button type="button" class="btn small" @click="formatContext">格式化 JSON</button>
            <button type="button" class="btn small" @click="resetContext">恢复默认上下文</button>
            <span class="small muted" style="align-self: center">修改上下文后点“运行”生效</span>
          </div>
        </div>
      </div>
    </div>

    <!-- 右：结果 -->
    <div class="panel">
      <div class="panel-head">
        <span>运行结果</span>
        <span style="display: flex; gap: 8px; align-items: center">
          <span class="badge" :class="statusInfo(outcome).cls">{{ statusInfo(outcome).label }}</span>
          <span v-if="outcome" class="small muted mono">{{ outcome.elapsedMs }} ms</span>
        </span>
      </div>

      <div class="tabs">
        <button type="button" class="tab" :class="{ active: activeTab === 'result' }" @click="activeTab = 'result'">结果</button>
        <button type="button" class="tab" :class="{ active: activeTab === 'diagnostics' }" @click="activeTab = 'diagnostics'">
          诊断<span v-if="outcome?.compileDiagnostics.length"> ({{ outcome.compileDiagnostics.length }})</span>
        </button>
        <button type="button" class="tab" :class="{ active: activeTab === 'analysis' }" @click="activeTab = 'analysis'">静态分析</button>
        <button type="button" class="tab" :class="{ active: activeTab === 'ast' }" @click="activeTab = 'ast'">AST</button>
      </div>

      <div class="panel-body">
        <div v-if="!outcome" class="empty-state">点击“运行”查看结果。</div>

        <template v-else>
          <!-- 结果 -->
          <div v-if="activeTab === 'result'">
            <div v-if="outcome.contextError" class="diag-item">
              <div class="diag-head"><span class="badge warn">上下文错误</span></div>
              <div class="diag-msg">{{ outcome.contextError }}</div>
            </div>

            <template v-else>
              <template v-if="outcome.evaluate.status === 'ok'">
                <div class="small muted" style="margin-bottom: 6px">
                  返回值 · <span class="mono">{{ valueTypeTag(outcome.evaluate.value) }}</span>
                </div>
                <pre class="result-value">{{ formatValue(outcome.evaluate.value) }}</pre>
              </template>

              <div v-else-if="outcome.evaluate.status === 'error' || outcome.evaluate.status === 'context-error'" class="diag-item">
                <div class="diag-head">
                  <span class="badge err">{{ outcome.evaluate.error.code }}</span>
                  <span class="badge" :class="phaseClass(outcome.evaluate.error.phase)">{{ outcome.evaluate.error.phase }}</span>
                  <span class="small muted">{{ outcome.evaluate.status === 'context-error' ? 'createContext 失败' : '求值失败' }}</span>
                </div>
                <div class="diag-msg">{{ outcome.evaluate.error.message }}</div>
                <div v-if="outcome.evaluate.error.details !== undefined" class="diag-meta">
                  details: {{ JSON.stringify(outcome.evaluate.error.details) }}
                </div>
                <div v-if="outcome.evaluate.error.span" class="diag-meta">
                  span: line {{ outcome.evaluate.error.span.start.line }}:{{ outcome.evaluate.error.span.start.column }} ·
                  offset {{ outcome.evaluate.error.span.start.offset }}–{{ outcome.evaluate.error.span.end.offset }}
                </div>
              </div>

              <div v-else class="empty-state">
                {{ outcome.evaluate.status === 'skipped' ? outcome.evaluate.reason : '未执行' }}
                <span v-if="!outcome.compileSuccess">（请查看“诊断”页）</span>
              </div>

              <div v-if="statsEntries.length" class="stat-row">
                <span v-for="[k, v] in statsEntries" :key="k" class="stat"><b>{{ k }}</b> {{ v }}</span>
              </div>

              <div v-if="outcome.artifact" class="stat-row">
                <span class="stat">expressionId <b>{{ outcome.artifact.expressionId }}</b></span>
                <span class="stat">pure <b>{{ String(outcome.artifact.pure) }}</b></span>
                <span class="stat">节点数 <b>{{ outcome.artifact.nodeCount }}</b></span>
                <span v-if="outcome.cacheHit" class="stat">cacheHit <b>{{ outcome.cacheHit }}</b></span>
              </div>
            </template>
          </div>

          <!-- 诊断 -->
          <div v-else-if="activeTab === 'diagnostics'">
            <div v-if="outcome.contextError" class="empty-state">{{ outcome.contextError }}</div>
            <div v-else-if="!outcome.compileDiagnostics.length" class="empty-state">
              <span class="badge ok">无诊断</span> 编译通过，没有 error / warning / hint。
            </div>
            <div v-else>
              <div v-for="(d, i) in outcome.compileDiagnostics" :key="i" class="diag-item">
                <div class="diag-head">
                  <span class="badge" :class="severityClass(d.severity)">{{ d.severity }}</span>
                  <span class="diag-code">{{ d.code }}</span>
                  <span class="badge" :class="phaseClass(d.phase)">{{ d.phase }}</span>
                </div>
                <div class="diag-msg">{{ d.message }}</div>
                <div class="diag-meta">{{ spanText(d) }}</div>
                <div v-if="d.params" class="diag-meta">params: {{ JSON.stringify(d.params) }}</div>
                <div v-if="d.code === 'TYPE_MISMATCH' && outcome.analysis" class="diag-meta">
                  inferredType: {{ pretty(outcome.analysis.inferredType) }}
                </div>
              </div>
              <p class="small muted" style="margin-top: 10px">
                解析阶段：{{ outcome.parseOk ? 'AST 可用' : 'AST 为 null' }}，parse 诊断 {{ outcome.parseDiagnostics.length }} 条。
              </p>
            </div>
          </div>

          <!-- 静态分析 -->
          <div v-else-if="activeTab === 'analysis'">
            <div v-if="outcome.contextError" class="empty-state">{{ outcome.contextError }}</div>
            <template v-else-if="outcome.analysis">
              <dl class="kv" style="margin-bottom: 12px">
                <dt>inferredType</dt>
                <dd><pre class="result-value" style="padding: 8px 10px">{{ pretty(outcome.analysis.inferredType) }}</pre></dd>
                <dt>pure</dt>
                <dd>{{ outcome.analysis.pure }}</dd>
                <dt>purityReasons</dt>
                <dd>
                  <template v-if="outcome.artifact">
                    {{ outcome.artifact.purityReasons.length ? outcome.artifact.purityReasons.join(', ') : '（无）' }}
                  </template>
                  <template v-else>（编译未通过，无产物）</template>
                </dd>
                <dt>namespaces</dt>
                <dd>{{ outcome.analysis.namespaces.length ? outcome.analysis.namespaces.join(', ') : '（无）' }}</dd>
                <dt>requiredCapabilities</dt>
                <dd>{{ outcome.analysis.requiredCapabilities.length ? outcome.analysis.requiredCapabilities.join(', ') : '（无）' }}</dd>
                <dt>estimatedCost</dt>
                <dd><pre class="result-value" style="padding: 8px 10px">{{ pretty(outcome.analysis.estimatedCost) }}</pre></dd>
                <dt>dependencies</dt>
                <dd><pre class="result-value" style="padding: 8px 10px">{{ pretty(outcome.analysis.dependencies) }}</pre></dd>
              </dl>
              <p v-if="!outcome.compileSuccess" class="small muted">编译未通过，以上为保守空结论（以诊断为准）。</p>
            </template>
          </div>

          <!-- AST -->
          <div v-else-if="activeTab === 'ast'">
            <div v-if="outcome.contextError" class="empty-state">{{ outcome.contextError }}</div>
            <div v-else-if="!prettyAst" class="empty-state">语法分析未产出 AST（存在 error 级诊断，见“诊断”页）。</div>
            <pre v-else class="result-value" style="max-height: 560px; overflow: auto">{{ prettyAst }}</pre>
          </div>
        </template>
      </div>
    </div>
  </div>

  <h2>实验台说明</h2>
  <ul>
    <li>每次运行都会重新装配一份只读 scope 快照与引擎实例，避免缓存影响观察结果。</li>
    <li><strong>编译面</strong>（诊断）与<strong>执行面</strong>（结果）严格分离：编译不通过时不会进入 <code>createContext</code> 与 <code>evaluateSync</code>。</li>
    <li><code>pure-sync</code> 等同步档的异步额度为 0，标准函数也不开放 <code>async-read</code>；异步示例需要自定义注册 <code>async: true</code> 的函数，不在本实验台范围内。</li>
    <li>策略预置为 <code>allowedNamespaces: ['page','form','env']</code>、<code>allowedProperties</code> 每条命名空间 <code>**</code>、<code>allowedFunctions</code> 为全部 36 个标准函数；<code>tenantId</code> 固定为 <code>playground</code>。</li>
    <li>
      逻辑运算 <code>&amp;&amp;</code> / <code>||</code> / <code>??</code> 的静态类型是两侧的并集（附录 A.4）。实验台不声明 Schema，属性类型为 <code>unknown</code>，
      所以 <code>page.user.age &gt;= 18 &amp;&amp; page.user.enabled</code> 会推导为 <code>union(boolean, unknown)</code>，此时期望类型选 <code>boolean</code> 会保守地报
      <code>TYPE_MISMATCH</code>；把右侧写成明确布尔（如 <code>page.user.enabled === true</code>）即可通过。
    </li>
  </ul>
</template>
