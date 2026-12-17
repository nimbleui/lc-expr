<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import type { ExpressionProfile } from '@lowcode-expr/core';
import CodeBlock from '../components/CodeBlock.vue';
import { CONTEXT_JSON } from '../data/examples';
import {
  CUSTOM_FUNCTION_PRESETS,
  CUSTOM_PROFILE_OPTIONS,
  CUSTOM_TYPE_OPTIONS,
  draftToDefinitionCode,
} from '../data/customFunctions';
import type { CustomFunctionDraft, CustomFunctionPreset } from '../data/customFunctions';
import { runCustomFunction } from '../playground/customRunner';
import type { CustomRunResult } from '../playground/customRunner';

const quickstart = `import { createExpressionEngine } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';

const builder = registerStandardFunctions(); // 或 createRegistryBuilder() 从零开始
const registered = builder.register({
  name: 'formatMoney',
  version: '1.0.0',
  description: '金额格式化：保留两位小数并加 ¥ 前缀',
  category: 'business',
  params: [
    { name: 'amount', type: { kind: 'primitive', name: 'number' }, required: true },
    { name: 'decimals', type: { kind: 'primitive', name: 'number' }, required: false },
  ],
  returns: { kind: 'primitive', name: 'string' },
  pure: true,
  async: false,
  trust: 'platform',
  allowedProfiles: ['pure-sync', 'condition', 'template', 'transform', 'validator'],
  requiredCapabilities: [],
  cost: 1,
  execute: (args) => {
    const amount = Number(args[0]);
    const decimals = args[1] === undefined ? 2 : Number(args[1]);
    return '¥' + amount.toFixed(decimals);
  },
});
if (!registered.ok) throw new Error(registered.error.code);

const registry = builder.buildSnapshot(); // 冻结快照：36 个标准函数 + 你的函数
const engine = createExpressionEngine({
  languageVersion: '1.0',
  registry,
  // 注意：policy.allowedFunctions 必须包含自定义函数名，否则编译期报 PROFILE_NOT_ALLOWED / ACCESS_DENIED
  policy: { ...policy, allowedFunctions: [...policy.allowedFunctions, 'formatMoney'] },
  scope,
});`;

const fields = [
  ['name', '扁平函数名（标识符，不能带命名空间前缀，大小写敏感、无重载）'],
  ['version', '非空版本串；同名函数再次注册必须严格递增（改实现必须升版本，实现体不进指纹）'],
  ['description / category', '展示与治理信息，不参与准入判定'],
  ['params', '位置参数数组：name、type（TypeRef）、required；可选参数只能放尾部'],
  ['returns', '返回类型（TypeRef）；运行期返回结果不符报 INVALID_EXPRESSION_VALUE'],
  ['pure', '显式布尔；false 会让产物带 function:<name> 不纯原因'],
  ['async', '显式布尔；为 true 时 allowedProfiles 必须恰为 [\'async-read\']'],
  ['trust', '自定义函数填 \'platform\'（\'builtin\' 仅随 Core 发布；\'isolated-extension\' 尚未开放）'],
  ['allowedProfiles', '允许调用本函数的 Profile 集合，必须非空'],
  ['requiredCapabilities', '索取的能力标签（如 read:page）；自定义演示填 [] 即可'],
  ['cost', '单次调用的函数成本点，非负有限数'],
  ['execute', '宿主实现：(args, ctx) => ExpressionValue；args 已通过参数校验，返回值仍需过类型与值模型校验'],
];

function cloneDraft(p: CustomFunctionDraft): CustomFunctionDraft {
  return {
    name: p.name,
    version: p.version,
    description: p.description,
    category: p.category,
    params: p.params.map((x) => ({ ...x })),
    returnsKey: p.returnsKey,
    pure: p.pure,
    allowedProfiles: [...p.allowedProfiles],
    body: p.body,
  };
}

const selectedPresetId = ref(CUSTOM_FUNCTION_PRESETS[0]!.id);
const draft = reactive<CustomFunctionDraft>(cloneDraft(CUSTOM_FUNCTION_PRESETS[0]!));
const expression = ref(CUSTOM_FUNCTION_PRESETS[0]!.expression);
const profile = ref<ExpressionProfile>(CUSTOM_FUNCTION_PRESETS[0]!.profile);
const contextText = ref(CONTEXT_JSON);
const safeMode = ref(true);
const result = ref<CustomRunResult | null>(null);
const contextError = ref('');

const generatedCode = computed(() => draftToDefinitionCode(draft));

const HOST_CAPABILITY_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /\beval\s*\(/, label: 'eval' },
  { re: /\bnew\s+Function\b|\bFunction\s*\(/, label: 'Function 构造器' },
  { re: /\bwindow\b/, label: 'window' },
  { re: /\bdocument\b/, label: 'document' },
  { re: /\bglobalThis\b/, label: 'globalThis' },
  { re: /\bfetch\s*\(/, label: 'fetch' },
  { re: /\blocalStorage\b|\bsessionStorage\b/, label: 'storage' },
  { re: /\bconsole\s*\./, label: 'console' },
  { re: /\bimport\s*\(/, label: '动态 import' },
  { re: /\brequire\s*\(/, label: 'require' },
  { re: /\bprocess\b/, label: 'process' },
];

/** 仅做词面提示：检测实现体里出现的宿主能力，帮助理解「白名单 ≠ 沙箱」；不是安全拦截 */
const hostCapabilityHints = computed(() => {
  const body = draft.body;
  return HOST_CAPABILITY_PATTERNS.filter((p) => p.re.test(body)).map((p) => p.label);
});

const currentPreset = computed(() => CUSTOM_FUNCTION_PRESETS.find((p) => p.id === selectedPresetId.value));

function run() {
  contextError.value = '';
  try {
    JSON.parse(contextText.value);
  } catch (err) {
    contextError.value = `上下文不是合法 JSON：${(err as Error).message}`;
    return;
  }
  result.value = runCustomFunction({
    draft: cloneDraft(draft),
    expression: expression.value,
    profile: profile.value,
    contextText: contextText.value,
    safeMode: safeMode.value,
  });
}

function loadPreset(id: string) {
  const preset: CustomFunctionPreset | undefined = CUSTOM_FUNCTION_PRESETS.find((p) => p.id === id);
  if (!preset) return;
  selectedPresetId.value = id;
  Object.assign(draft, cloneDraft(preset));
  expression.value = preset.expression;
  profile.value = preset.profile;
  run();
}

function resetCurrent() {
  loadPreset(selectedPresetId.value);
}

function addParam() {
  const index = draft.params.length + 1;
  draft.params.push({ name: `arg${index}`, typeKey: 'string', required: true });
}

function removeParam(index: number) {
  draft.params.splice(index, 1);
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

function pretty(v: unknown): string {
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

function severityClass(sev: string): string {
  if (sev === 'error') return 'err';
  if (sev === 'warning') return 'warn';
  return 'hint';
}

onMounted(run);
</script>

<template>
  <h1>自定义函数</h1>
  <p class="lead">
    除了 36 个标准函数，还可以通过 <code>FunctionRegistryBuilder.register()</code> 注册宿主自定义函数。
    本页给出字段说明、5 个可直接运行的实例，以及一个在线实验台：编辑函数元数据与实现体，注册后立刻用 DSL 调用验证。
  </p>

  <h2>快速上手</h2>
  <p>
    自定义函数是宿主侧的 JavaScript / TypeScript 实现，经注册表校验后进入不可变快照；引擎仍按 AST 解释执行 DSL，
    调用时通过 <code>execute(args, ctx)</code> 进入你的实现体。注册失败走 <code>Result</code> 通道返回
    <code>REGISTRY_INVALID</code>（<code>details.reason</code> 指出具体原因），不会部分入库。
  </p>
  <div class="callout">
    <strong>与 DSL 函数值的分工：</strong>如果只是想在一条表达式里复用一小段逻辑（例如
    <code>const adult = r =&gt; r.age &gt;= 18; countIf(page.rows, adult)</code>），直接用
    <code>const</code> 绑定箭头函数即可——函数值是一等值，可绑定、传参、返回、调用，但只存在于该条表达式内部。
    需要跨表达式复用、带元数据（版本 / 权限 / 纯度声明）或访问宿主能力时，才注册成本页的自定义函数。
  </div>
  <CodeBlock :code="quickstart" title="custom-function.ts" lang="ts" />

  <h2>FunctionDefinition 字段说明</h2>
  <div class="table-wrap">
    <table>
      <thead><tr><th>字段</th><th>说明</th></tr></thead>
      <tbody>
        <tr v-for="[k, v] in fields" :key="k">
          <td><code>{{ k }}</code></td>
          <td>{{ v }}</td>
        </tr>
      </tbody>
    </table>
  </div>
  <div class="callout warn">
    <strong>容易踩的点：</strong>
    <code>version</code> 必须严格递增（同名同版本会被 <code>version-conflict</code> 拒绝）；
    <code>pure</code> / <code>async</code> / <code>required</code> 必须显式写布尔；
    自定义函数通常用 <code>trust: 'platform'</code>；
    引擎的 <code>policy.allowedFunctions</code> 与 <code>grant.functions</code> 都要包含自定义函数名，否则编译或执行阶段被拒。
  </div>

  <h2>自定义函数实例</h2>
  <p>以下实例均使用默认上下文（<code>page.user.age = 20</code>、<code>page.price = 10</code>、<code>page.quantity = 3</code>），点击“载入实验台”即可编辑与运行。</p>
  <div class="card-grid">
    <div v-for="p in CUSTOM_FUNCTION_PRESETS" :key="p.id" class="card">
      <h3>{{ p.title }}</h3>
      <p style="margin-bottom: 8px">{{ p.hint }}</p>
      <div class="chips" style="margin-bottom: 8px">
        <span class="chip">{{ p.params.length }} 参数</span>
        <span class="chip">→ {{ p.returnsKey }}</span>
        <span class="chip">pure: {{ p.pure }}</span>
        <span class="chip">{{ p.category }}</span>
      </div>
      <pre class="result-value" style="padding: 8px 10px; font-size: 12px; margin-bottom: 10px">{{ p.expression }}
→ {{ p.expected }}</pre>
      <button type="button" class="btn small" :class="{ primary: selectedPresetId === p.id }" @click="loadPreset(p.id)">
        {{ selectedPresetId === p.id ? '当前实例' : '载入实验台' }}
      </button>
    </div>
  </div>

  <h2>在线自定义函数实验台</h2>
  <p>
    左侧编辑函数定义与实现体，右侧填写调用表达式与上下文。每次运行都会新建 Builder，把标准函数与你的函数一起装配成新快照再执行。
    实现体在浏览器内通过 <code>new Function</code> 编译，仅用于本地演示；生产环境应由宿主直接提供函数实现。
  </p>
  <div class="callout warn">
    <strong>实验台不是沙箱：</strong>
    <code>policy.allowedFunctions</code> 与 Registry 白名单只约束 <strong>DSL 能调用哪些已注册函数名</strong>，不会检查宿主实现体的 JS 内容。
    本页的实现体经 <code>new Function</code> 在浏览器页面上下文执行，因此 <code>eval</code>、<code>console</code>、<code>window</code>、<code>fetch</code>
    等宿主能力都会真实生效（仅受浏览器同源策略约束）。引擎的 AST 解释器本身不含 <code>eval</code> / <code>new Function</code>；
    需要隔离不可信实现时应使用独立 Worker / 进程 / 容器（<code>trust: 'isolated-extension'</code>，当前 AC-03 未开放）。
    <br /><br />
    <strong>安全模式（默认开启）：</strong>本页在执行前用 acorn 解析实现体 AST，只放行安全子集（const/let、if、return、箭头函数、安全内置对象），
    拒绝 <code>eval</code> / <code>Function</code> / 宿主全局 / 循环 / <code>new</code> / 赋值 / 危险属性（<code>constructor</code>、<code>prototype</code>、<code>__proto__</code>、<code>call</code>、<code>apply</code>、<code>bind</code> 等）。
    这是文档站的静态闸门，不是引擎能力，也不能替代真正的沙箱隔离。
  </div>

  <div class="pg-grid">
    <!-- 左：函数定义 -->
    <div class="panel">
      <div class="panel-head">
        <span>函数定义</span>
        <span class="small muted">FunctionDefinition</span>
      </div>
      <div class="panel-body">
        <div class="cf-row" style="margin-bottom: 10px">
          <div class="cf-field">
            <label class="field-label" for="cf-preset">示例</label>
            <select id="cf-preset" class="select" :value="selectedPresetId" @change="loadPreset(($event.target as HTMLSelectElement).value)">
              <option v-for="p in CUSTOM_FUNCTION_PRESETS" :key="p.id" :value="p.id">{{ p.title }}</option>
            </select>
          </div>
          <div class="cf-field" style="justify-content: flex-end">
            <button type="button" class="btn small" @click="resetCurrent">重置当前示例</button>
          </div>
        </div>

        <div class="cf-row">
          <div class="cf-field">
            <label class="field-label" for="cf-name">name</label>
            <input id="cf-name" v-model="draft.name" class="input" spellcheck="false" placeholder="myFunc" />
          </div>
          <div class="cf-field" style="max-width: 110px">
            <label class="field-label" for="cf-version">version</label>
            <input id="cf-version" v-model="draft.version" class="input" spellcheck="false" placeholder="1.0.0" />
          </div>
        </div>

        <div class="cf-row">
          <div class="cf-field">
            <label class="field-label" for="cf-category">category</label>
            <input id="cf-category" v-model="draft.category" class="input" spellcheck="false" placeholder="business" />
          </div>
          <div class="cf-field">
            <label class="field-label" for="cf-returns">returns</label>
            <select id="cf-returns" v-model="draft.returnsKey" class="select">
              <option v-for="t in CUSTOM_TYPE_OPTIONS" :key="t.key" :value="t.key">{{ t.label }}</option>
            </select>
          </div>
        </div>

        <div style="margin-bottom: 10px">
          <label class="field-label" for="cf-desc">description</label>
          <input id="cf-desc" v-model="draft.description" class="input" spellcheck="false" />
        </div>

        <div style="margin-bottom: 6px">
          <label class="field-label">params（位置参数，可选参数放尾部）</label>
          <div v-for="(p, i) in draft.params" :key="i" class="param-row">
            <input v-model="p.name" class="input" spellcheck="false" placeholder="参数名" style="flex: 1 1 90px" />
            <select v-model="p.typeKey" class="select" style="flex: 0 0 110px">
              <option v-for="t in CUSTOM_TYPE_OPTIONS" :key="t.key" :value="t.key">{{ t.label }}</option>
            </select>
            <label class="check-label">
              <input v-model="p.required" type="checkbox" />
              required
            </label>
            <button type="button" class="btn small" title="删除参数" @click="removeParam(i)">✕</button>
          </div>
          <button type="button" class="btn small" @click="addParam">+ 添加参数</button>
        </div>

        <div style="margin: 12px 0 10px">
          <label class="field-label">allowedProfiles</label>
          <div class="check-row">
            <label v-for="opt in CUSTOM_PROFILE_OPTIONS" :key="opt.value" class="check-label">
              <input v-model="draft.allowedProfiles" type="checkbox" :value="opt.value" />
              {{ opt.label }}
            </label>
            <label class="check-label" style="margin-left: 6px">
              <input v-model="draft.pure" type="checkbox" />
              pure
            </label>
          </div>
        </div>

        <div>
          <label class="field-label" for="cf-body">实现体（可用 args 实参数组与 ctx）</label>
          <textarea id="cf-body" v-model="draft.body" class="textarea json" spellcheck="false" />
          <div v-if="hostCapabilityHints.length" class="callout warn" style="margin: 10px 0 0; font-size: 12.5px">
            <template v-if="safeMode">
              <strong>检测到宿主能力：</strong>{{ hostCapabilityHints.join('、') }}。安全模式会拒绝执行这些语法；关闭安全模式后它们会在页面上下文真实执行。
            </template>
            <template v-else>
              <strong>检测到宿主能力：</strong>{{ hostCapabilityHints.join('、') }}。安全模式已关闭，这些调用会真实执行——白名单只限制 DSL
              可调用的函数名，不限制宿主实现体。
            </template>
          </div>
        </div>
      </div>
    </div>

    <!-- 右：注册与调用 -->
    <div class="panel">
      <div class="panel-head">
        <span>注册并调用</span>
        <span class="small muted">Builder → Snapshot → Engine</span>
      </div>
      <div class="panel-body">
        <div class="cf-row" style="margin-bottom: 10px">
          <div class="cf-field" style="max-width: 170px">
            <label class="field-label" for="cf-profile">Profile</label>
            <select id="cf-profile" v-model="profile" class="select" @change="run">
              <option v-for="opt in CUSTOM_PROFILE_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
            </select>
          </div>
          <div class="cf-field" style="justify-content: flex-end">
            <button type="button" class="btn primary" @click="run">注册并运行</button>
          </div>
        </div>
        <label class="check-label" style="margin-bottom: 10px">
          <input v-model="safeMode" type="checkbox" @change="run" />
          安全模式（静态校验实现体，拒绝 eval / Function / 宿主全局 / 循环等）
        </label>

        <div style="margin-bottom: 10px">
          <label class="field-label" for="cf-expr">调用表达式</label>
          <textarea id="cf-expr" v-model="expression" class="textarea expr" spellcheck="false" />
        </div>

        <div style="margin-bottom: 10px">
          <label class="field-label" for="cf-context">上下文数据（JSON）</label>
          <textarea id="cf-context" v-model="contextText" class="textarea json" style="min-height: 110px" spellcheck="false" />
          <p v-if="contextError" class="small" style="color: var(--err); margin: 6px 0 0">{{ contextError }}</p>
        </div>

        <template v-if="result">
          <!-- 注册结果 -->
          <div class="diag-item">
            <div class="diag-head">
              <span class="badge" :class="result.safetyErrors.length || result.buildError || !result.registerOk ? 'err' : 'ok'">
                {{
                  result.safetyErrors.length
                    ? '安全校验未通过'
                    : result.buildError
                      ? '实现体错误'
                      : result.registerOk
                        ? '注册成功'
                        : '注册失败'
                }}
              </span>
              <span v-if="result.registerOk" class="small muted mono">
                共 {{ result.functionCount }} 个函数
              </span>
            </div>
            <template v-if="result.safetyErrors.length">
              <div class="diag-msg">安全模式静态校验拒绝执行（关闭安全模式可继续演示，但实现体会在页面上下文真实执行）：</div>
              <ul style="margin: 6px 0 0; padding-left: 18px; font-size: 12.5px; color: var(--text-soft)">
                <li v-for="(err, i) in result.safetyErrors" :key="i">{{ err }}</li>
              </ul>
            </template>
            <div v-else-if="result.buildError" class="diag-msg">{{ result.buildError }}</div>
            <template v-else-if="result.registerError">
              <div class="diag-head" style="margin-bottom: 4px">
                <span class="diag-code">{{ result.registerError.code }}</span>
                <span class="badge" :class="phaseClass(result.registerError.phase)">{{ result.registerError.phase }}</span>
              </div>
              <div class="diag-msg">{{ result.registerError.message }}</div>
              <div v-if="result.registerError.details !== undefined" class="diag-meta">
                details: {{ JSON.stringify(result.registerError.details) }}
              </div>
            </template>
            <div v-else class="diag-meta" style="word-break: break-all">registryFingerprint: {{ result.fingerprint }}</div>
          </div>

          <!-- 调用结果 -->
          <template v-if="result.outcome">
            <div v-if="result.outcome.contextError" class="diag-item">
              <div class="diag-head"><span class="badge warn">上下文错误</span></div>
              <div class="diag-msg">{{ result.outcome.contextError }}</div>
            </div>

            <template v-else>
              <div class="diag-item">
                <div class="diag-head">
                  <span class="badge" :class="result.outcome.compileSuccess ? 'ok' : 'err'">
                    {{ result.outcome.compileSuccess ? '编译通过' : '编译失败' }}
                  </span>
                  <span v-if="result.outcome.compileDiagnostics.length" class="small muted">
                    诊断 {{ result.outcome.compileDiagnostics.length }} 条
                  </span>
                </div>

                <div v-for="(d, i) in result.outcome.compileDiagnostics" :key="i" class="diag-item" style="margin-top: 8px; background: var(--bg)">
                  <div class="diag-head">
                    <span class="badge" :class="severityClass(d.severity)">{{ d.severity }}</span>
                    <span class="diag-code">{{ d.code }}</span>
                    <span class="badge" :class="phaseClass(d.phase)">{{ d.phase }}</span>
                  </div>
                  <div class="diag-msg">{{ d.message }}</div>
                  <div v-if="d.params" class="diag-meta">params: {{ JSON.stringify(d.params) }}</div>
                </div>
              </div>

              <template v-if="result.outcome.compileSuccess">
                <template v-if="result.outcome.evaluate.status === 'ok'">
                  <div class="small muted" style="margin-bottom: 6px">
                    返回值 · <span class="mono">{{ valueTypeTag(result.outcome.evaluate.value) }}</span>
                  </div>
                  <pre class="result-value">{{ formatValue(result.outcome.evaluate.value) }}</pre>
                </template>
                <div
                  v-else-if="result.outcome.evaluate.status === 'error' || result.outcome.evaluate.status === 'context-error'"
                  class="diag-item"
                >
                  <div class="diag-head">
                    <span class="badge err">{{ result.outcome.evaluate.error.code }}</span>
                    <span class="badge" :class="phaseClass(result.outcome.evaluate.error.phase)">
                      {{ result.outcome.evaluate.error.phase }}
                    </span>
                    <span class="small muted">
                      {{ result.outcome.evaluate.status === 'context-error' ? 'createContext 失败' : '求值失败' }}
                    </span>
                  </div>
                  <div class="diag-msg">{{ result.outcome.evaluate.error.message }}</div>
                  <div v-if="result.outcome.evaluate.error.details !== undefined" class="diag-meta">
                    details: {{ JSON.stringify(result.outcome.evaluate.error.details) }}
                  </div>
                </div>
                <div v-else class="empty-state">
                  {{ result.outcome.evaluate.status === 'skipped' ? result.outcome.evaluate.reason : '未执行' }}
                </div>

                <div v-if="result.executeError" class="diag-item" style="margin-top: 8px">
                  <div class="diag-head"><span class="badge warn">实现体抛出异常</span></div>
                  <div class="diag-msg">{{ result.executeError }}</div>
                </div>

                <div class="stat-row">
                  <span class="stat">steps <b>{{ result.outcome.stats?.steps ?? '-' }}</b></span>
                  <span class="stat">functionCalls <b>{{ result.outcome.stats?.functionCalls ?? '-' }}</b></span>
                  <span class="stat">functionCost <b>{{ result.outcome.stats?.functionCost ?? '-' }}</b></span>
                  <span class="stat">节点数 <b>{{ result.outcome.artifact?.nodeCount ?? '-' }}</b></span>
                  <span class="stat">pure <b>{{ result.outcome.artifact?.pure ?? '-' }}</b></span>
                </div>
              </template>
            </template>
          </template>
        </template>
      </div>
    </div>
  </div>

  <h3 style="margin-top: 22px">等价注册代码（随左侧编辑实时生成）</h3>
  <p class="small muted">
    下面是当前表单对应的 TypeScript 注册代码，可直接复制到宿主项目中使用；<code>execute</code> 里的实现体在浏览器实验台中通过
    <code>new Function</code> 执行，在真实项目中直接写函数即可。
  </p>
  <CodeBlock :code="generatedCode" title="definition.ts" lang="ts" />

  <div v-if="currentPreset" class="callout" style="margin-top: 14px">
    <strong>当前实例：</strong>{{ currentPreset.title }} —— {{ currentPreset.description }}
  </div>
</template>

<style scoped>
.cf-row {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  align-items: flex-start;
  margin-bottom: 10px;
}
.cf-field {
  flex: 1 1 130px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.param-row {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-bottom: 8px;
  flex-wrap: wrap;
}
.param-row .select {
  min-width: 96px;
}
.check-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}
.check-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
  color: var(--text-soft);
  cursor: pointer;
}
</style>
