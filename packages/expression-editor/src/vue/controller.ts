/**
 * Vue 集成的框架无关控制器（§15 expression-editor/vue）。
 *
 * 本仓不引入 Vue 运行时依赖（ADR-0005）：控制器只暴露 getState / subscribe / setSource 三个面，
 * Vue 组件用 `shallowRef(controller.getState())` + `controller.subscribe(s => state.value = s)` 即可接入；
 * 同一控制器也可用于 React / 原生页面。状态对象每次更新整体替换（不可变快照），
 * 避免深层响应式代理与 Core 冻结值/大 Schema 的额外开销。
 */
import type {
  DependencyAnalysis, EditorDiagnostic, ExpressionEditor, FunctionItem, VariableItem,
} from '../types';

/** 控制器状态快照：一次 setSource / refresh 产出同一版本号的完整视图。 */
export interface ExpressionEditorControllerState {
  readonly source: string;
  readonly diagnostics: readonly EditorDiagnostic[];
  readonly dependencies: DependencyAnalysis;
  readonly variables: readonly VariableItem[];
  readonly functions: readonly FunctionItem[];
  /** 每次状态更新递增（订阅方据此判断是否需要重渲染）。 */
  readonly version: number;
}

/** 无框架依赖的编辑器状态控制器。 */
export interface ExpressionEditorController {
  getState(): ExpressionEditorControllerState;
  /** 替换源码并同步重算诊断与依赖；同值调用不触发通知。 */
  setSource(source: string): void;
  /** 重算全部派生数据（变量/函数面板 + 诊断 + 依赖）；用于宿主 Schema / Registry 外部刷新后同步。 */
  refresh(): void;
  /** 订阅状态变化；返回取消订阅函数。 */
  subscribe(listener: (state: ExpressionEditorControllerState) => void): () => void;
  /** 清空订阅（控制器不拥有 engine，不调用 engine.dispose）。 */
  dispose(): void;
}

/**
 * 创建编辑器控制器。
 * @param editor 由 createExpressionEditor 产出的编辑器服务
 * @param initialSource 初始源码，缺省空串
 */
export function createExpressionEditorController(
  editor: ExpressionEditor,
  initialSource = '',
): ExpressionEditorController {
  if (editor === null || typeof editor !== 'object' || typeof editor.diagnose !== 'function') {
    throw new TypeError('ExpressionEditor instance is required');
  }
  const listeners = new Set<(state: ExpressionEditorControllerState) => void>();
  let version = 0;
  let disposed = false;

  const build = (source: string): ExpressionEditorControllerState => ({
    source,
    diagnostics: editor.diagnose(source),
    dependencies: editor.analyzeDependencies(source),
    variables: editor.variables(),
    functions: editor.functions(),
    version: ++version,
  });

  let state = build(initialSource);

  const emit = (): void => {
    for (const listener of [...listeners]) listener(state);
  };

  return {
    getState: () => state,
    setSource(source: string): void {
      if (disposed) return;
      if (typeof source !== 'string') throw new TypeError('source must be a string');
      if (source === state.source) return;
      state = build(source);
      emit();
    },
    refresh(): void {
      if (disposed) return;
      state = build(state.source);
      emit();
    },
    subscribe(listener): () => void {
      if (typeof listener !== 'function') throw new TypeError('listener must be a function');
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose(): void {
      disposed = true;
      listeners.clear();
    },
  };
}
