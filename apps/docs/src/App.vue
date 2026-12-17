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
import { REPO_NAME, REPO_URL, REPO_URL_DISPLAY } from './data/repo';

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
        <a
          class="repo-link"
          :href="REPO_URL"
          target="_blank"
          rel="noopener noreferrer"
          :title="`GitHub 仓库：${REPO_NAME}`"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
            <path
              d="M8 0C3.58 0 0 3.58 0 8a8 8 0 0 0 5.47 7.59c.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.42 7.42 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"
            />
          </svg>
          <span class="repo-link-text">
            <span class="repo-link-title">GitHub 仓库</span>
            <span class="repo-link-url">{{ REPO_URL_DISPLAY }}</span>
          </span>
        </a>
        <div>@lc-expr/core · 纯 TypeScript</div>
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
        <a
          class="repo-link repo-link-inline"
          :href="REPO_URL"
          target="_blank"
          rel="noopener noreferrer"
          :title="`GitHub 仓库：${REPO_NAME}`"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
            <path
              d="M8 0C3.58 0 0 3.58 0 8a8 8 0 0 0 5.47 7.59c.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.42 7.42 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"
            />
          </svg>
          <span>GitHub</span>
        </a>
      </div>
      <main class="content">
        <component :is="current.component" :key="path" @navigate="go" />
      </main>
    </div>
  </div>
</template>
