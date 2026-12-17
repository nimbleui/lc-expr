<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import HomePage from './pages/HomePage.vue';
import ConceptsPage from './pages/ConceptsPage.vue';
import ApiPage from './pages/ApiPage.vue';
import SyntaxPage from './pages/SyntaxPage.vue';
import FunctionsPage from './pages/FunctionsPage.vue';
import CustomFunctionsPage from './pages/CustomFunctionsPage.vue';
import ErrorsPage from './pages/ErrorsPage.vue';
import PackagesPage from './pages/PackagesPage.vue';
import PlaygroundPage from './pages/PlaygroundPage.vue';

const routes: Record<string, { title: string; component: unknown }> = {
  '/': { title: '快速开始', component: HomePage },
  '/concepts': { title: '核心概念', component: ConceptsPage },
  '/api': { title: 'API 参考', component: ApiPage },
  '/syntax': { title: 'DSL 语法', component: SyntaxPage },
  '/functions': { title: '标准函数库', component: FunctionsPage },
  '/custom-functions': { title: '自定义函数', component: CustomFunctionsPage },
  '/errors': { title: '错误码', component: ErrorsPage },
  '/packages': { title: '包与架构', component: PackagesPage },
  '/playground': { title: '表达式实验台', component: PlaygroundPage },
};

const navGroups = [
  {
    label: '入门',
    items: [
      { path: '/', label: '快速开始' },
      { path: '/concepts', label: '核心概念' },
    ],
  },
  {
    label: '参考',
    items: [
      { path: '/api', label: 'API 参考' },
      { path: '/syntax', label: 'DSL 语法' },
      { path: '/functions', label: '标准函数库' },
      { path: '/custom-functions', label: '自定义函数' },
      { path: '/errors', label: '错误码' },
      { path: '/packages', label: '包与架构' },
    ],
  },
  {
    label: '工具',
    items: [{ path: '/playground', label: '表达式实验台' }],
  },
];

function currentPath(): string {
  const raw = window.location.hash.replace(/^#/, '');
  const path = raw.split('?')[0] || '/';
  return routes[path] ? path : '/';
}

const path = ref(currentPath());

function onHashChange() {
  path.value = currentPath();
  window.scrollTo({ top: 0 });
}

onMounted(() => window.addEventListener('hashchange', onHashChange));
onBeforeUnmount(() => window.removeEventListener('hashchange', onHashChange));

function go(p: string) {
  if (window.location.hash !== `#${p}`) {
    window.location.hash = p;
  } else {
    window.scrollTo({ top: 0 });
  }
}

const current = computed(() => routes[path.value]!);
</script>

<template>
  <div class="app">
    <aside class="sidebar">
      <div class="brand">
        <div class="brand-logo">λ</div>
        <div>
          <div class="brand-name">表达式引擎</div>
          <div class="brand-sub">文档 · 参考 · 实验台</div>
        </div>
      </div>

      <nav v-for="group in navGroups" :key="group.label" class="nav-group">
        <div class="nav-group-title">{{ group.label }}</div>
        <button
          v-for="item in group.items"
          :key="item.path"
          type="button"
          class="nav-link"
          :class="{ active: path === item.path }"
          @click="go(item.path)"
        >
          <span class="nav-dot" />
          {{ item.label }}
        </button>
      </nav>

      <div class="sidebar-foot">
        <div>@lowcode-expr/core · 纯 TypeScript</div>
        <div>AST 解释执行，无 eval / new Function</div>
      </div>
    </aside>

    <div class="main">
      <div class="topbar">
        <button
          v-for="item in navGroups.flatMap((g) => g.items)"
          :key="item.path"
          type="button"
          class="nav-link"
          :class="{ active: path === item.path }"
          @click="go(item.path)"
        >
          {{ item.label }}
        </button>
      </div>
      <main class="content">
        <component :is="current.component" :key="path" @navigate="go" />
      </main>
    </div>
  </div>
</template>
