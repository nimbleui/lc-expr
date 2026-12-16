<script setup lang="ts">
import { ref } from 'vue';

const props = withDefaults(
  defineProps<{
    code: string;
    lang?: string;
    title?: string;
    compact?: boolean;
  }>(),
  { lang: 'ts', title: '', compact: false },
);

const copied = ref(false);

async function copy() {
  try {
    await navigator.clipboard.writeText(props.code);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = props.code;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } finally {
      document.body.removeChild(ta);
    }
  }
  copied.value = true;
  window.setTimeout(() => {
    copied.value = false;
  }, 1400);
}
</script>

<template>
  <div class="codeblock" :class="{ compact }">
    <div class="codeblock-head">
      <span>{{ title || lang }}</span>
      <button class="codeblock-copy" type="button" @click="copy">{{ copied ? '已复制' : '复制' }}</button>
    </div>
    <pre><code>{{ code }}</code></pre>
  </div>
</template>
