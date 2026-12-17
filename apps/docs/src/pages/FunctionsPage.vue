<script setup lang="ts">
import { computed, ref } from 'vue';
import { getManifest } from '@lowcode-expr/functions';

interface ManifestType {
  kind: string;
  name?: string;
  element?: ManifestType;
  members?: ManifestType[];
  properties?: Record<string, unknown>;
}

interface ManifestParam {
  name: string;
  type: ManifestType;
  required: boolean;
}

interface ManifestFn {
  name: string;
  version: string;
  description: string;
  category: string;
  params: ManifestParam[];
  returns: ManifestType;
  pure: boolean;
  async: boolean;
  trust: string;
  allowedProfiles: string[];
  requiredCapabilities: string[];
  cost: number;
  higherOrder?: unknown;
}

const manifest = getManifest() as unknown as ManifestFn[];

const keyword = ref('');
const category = ref('全部');

const categories = computed(() => ['全部', ...Array.from(new Set(manifest.map((f) => f.category)))]);

const filtered = computed(() => {
  const k = keyword.value.trim().toLowerCase();
  return manifest.filter((f) => {
    if (category.value !== '全部' && f.category !== category.value) return false;
    if (!k) return true;
    return (
      f.name.toLowerCase().includes(k) ||
      f.description.toLowerCase().includes(k) ||
      f.category.toLowerCase().includes(k)
    );
  });
});

function typeText(t: ManifestType | undefined): string {
  if (!t) return 'unknown';
  switch (t.kind) {
    case 'primitive':
      return t.name ?? 'primitive';
    case 'array':
      return `${typeText(t.element)}[]`;
    case 'object':
      return 'object';
    case 'union':
      return (t.members ?? []).map(typeText).join(' | ');
    case 'function':
      return 'lambda';
    default:
      return t.kind;
  }
}

function signature(f: ManifestFn): string {
  const params = f.params
    .map((p) => `${p.name}${p.required ? '' : '?'}: ${typeText(p.type)}`)
    .join(', ');
  return `${f.name}(${params}): ${typeText(f.returns)}`;
}
</script>

<template>
  <h1>标准函数库</h1>
  <p class="lead">
    共 {{ manifest.length }} 个内置函数，全部来自 <code>@lowcode-expr/functions</code> 的
    <code>functions.manifest.json</code> 清单。它们是 Registry 中的扁平函数名，不是命名空间成员；
    既可直接调用（<code>filter(page.rows, r =&gt; ...)</code>），也可作为管道阶段（<code>page.rows |&gt; filter(r =&gt; ...)</code>）。
    需要业务/平台专属函数时，见 <a href="#/custom-functions">自定义函数</a>。
  </p>

  <div class="toolbar">
    <input v-model="keyword" class="input" style="min-width: 240px" placeholder="搜索函数名或描述…" />
    <select v-model="category" class="select">
      <option v-for="c in categories" :key="c" :value="c">{{ c }}</option>
    </select>
    <span class="small muted">匹配 {{ filtered.length }} 个</span>
  </div>

  <div v-if="!filtered.length" class="empty-state">没有匹配的函数。</div>

  <div v-for="f in filtered" :key="f.name" class="api-item">
    <h3 style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap">
      <code class="mono">{{ f.name }}</code>
      <span class="badge hint">{{ f.category }}</span>
      <span v-if="f.higherOrder" class="badge purple">高阶</span>
      <span v-if="f.async" class="badge warn">async</span>
      <span v-if="!f.pure" class="badge warn">非纯</span>
    </h3>
    <div class="api-sig">{{ signature(f) }}</div>
    <p>{{ f.description }}</p>
    <div class="table-wrap" style="margin-bottom: 10px">
      <table>
        <thead><tr><th>参数</th><th>类型</th><th>必填</th></tr></thead>
        <tbody>
          <tr v-for="p in f.params" :key="p.name">
            <td><code>{{ p.name }}</code></td>
            <td><code>{{ typeText(p.type) }}</code></td>
            <td>{{ p.required ? '是' : '否' }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div class="chips" style="margin-bottom: 14px">
      <span class="chip">返回 {{ typeText(f.returns) }}</span>
      <span class="chip">cost {{ f.cost }}</span>
      <span class="chip">v{{ f.version }}</span>
      <span v-for="p in f.allowedProfiles" :key="p" class="chip">{{ p }}</span>
      <span v-for="c in f.requiredCapabilities" :key="c" class="chip">cap: {{ c }}</span>
    </div>
  </div>
</template>
