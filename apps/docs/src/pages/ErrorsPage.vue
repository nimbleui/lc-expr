<script setup lang="ts">
import { computed, ref } from 'vue';
import { ALL_ERROR_CODES, ERROR_META } from '@lowcode-expr/core';
import { ERROR_DESCRIPTIONS } from '../data/errorDescriptions';

interface ErrorMetaView {
  phases: readonly string[];
  retryable: boolean;
  span: readonly string[];
}

const rows = ALL_ERROR_CODES.map((code) => {
  const meta = (ERROR_META as unknown as Record<string, ErrorMetaView>)[code];
  return {
    code,
    description: ERROR_DESCRIPTIONS[code] ?? '',
    phases: meta?.phases ?? [],
    retryable: meta?.retryable ?? false,
    span: meta?.span ?? [],
  };
});

const keyword = ref('');
const phase = ref('全部');

const phases = computed(() => ['全部', ...Array.from(new Set(rows.flatMap((r) => r.phases))).sort()]);

const filtered = computed(() => {
  const k = keyword.value.trim().toUpperCase();
  return rows.filter((r) => {
    if (phase.value !== '全部' && !r.phases.includes(phase.value)) return false;
    if (!k) return true;
    return r.code.includes(k) || r.description.toUpperCase().includes(k) || r.phases.some((p) => p.toUpperCase().includes(k));
  });
});

function badgeClass(p: string): string {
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
</script>

<template>
  <h1>错误码</h1>
  <p class="lead">
    共 {{ rows.length }} 个错误码（<code>ExpressionErrorCode</code> 全集）。每个码都声明了允许出现的阶段、是否可重试与 span 归属，
    编译期以 <code>Diagnostic.code</code> 出现，执行期以 <code>ExpressionError.code</code> 出现。
  </p>

  <div class="toolbar">
    <input v-model="keyword" class="input" style="min-width: 280px" placeholder="搜索错误码或说明，如 TYPE_、PIPE 或 管道…" />
    <select v-model="phase" class="select">
      <option v-for="p in phases" :key="p" :value="p">{{ p }}</option>
    </select>
    <span class="small muted">匹配 {{ filtered.length }} 个</span>
  </div>

  <div class="table-wrap">
    <table>
      <thead>
        <tr><th>错误码</th><th>描述</th><th>允许阶段</th><th>可重试</th><th>Span 归属</th></tr>
      </thead>
      <tbody>
        <tr v-for="r in filtered" :key="r.code">
          <td><code class="mono">{{ r.code }}</code></td>
          <td class="err-desc">{{ r.description }}</td>
          <td>
            <span v-for="p in r.phases" :key="p" class="badge" :class="badgeClass(p)" style="margin-right: 4px">{{ p }}</span>
          </td>
          <td>{{ r.retryable ? '是' : '否' }}</td>
          <td><span class="muted small">{{ r.span.join(' / ') }}</span></td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.err-desc {
  min-width: 300px;
  line-height: 1.55;
  color: var(--text-soft);
}
</style>
