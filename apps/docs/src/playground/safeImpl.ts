import { parse } from 'acorn';
import type { Node } from 'acorn';

export interface SafeCheckResult {
  ok: boolean;
  errors: string[];
}

/** 安全模式允许直接调用的全局函数 */
const ALLOWED_CALL_GLOBALS = new Set([
  'Number', 'String', 'Boolean',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite',
]);

/** 安全模式允许引用为值的全局对象/常量 */
const ALLOWED_VALUE_GLOBALS = new Set([
  ...ALLOWED_CALL_GLOBALS,
  'Math', 'JSON', 'Object', 'Array',
  'undefined', 'NaN', 'Infinity',
]);

/** 危险属性名：即使不调用，只要被访问就拒绝 */
const BLOCKED_PROPERTIES = new Set([
  'constructor', '__proto__', 'prototype', 'caller', 'callee', 'arguments',
  'call', 'apply', 'bind',
  '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__',
]);

/** Object 仅开放纯查询方法（避免 getPrototypeOf / getOwnPropertyDescriptor 取回 Function 构造器） */
const ALLOWED_OBJECT_METHODS = new Set(['keys', 'values', 'entries', 'is']);

/** JSON 仅开放序列化 / 解析 */
const ALLOWED_JSON_METHODS = new Set(['stringify', 'parse']);

/** Array 仅开放 isArray（避免 Array(n) 构造超大稀疏数组拖垮页面） */
const ALLOWED_ARRAY_METHODS = new Set(['isArray']);

const ALLOWED_STATEMENTS = new Set([
  'VariableDeclaration', 'ExpressionStatement', 'ReturnStatement', 'IfStatement',
  'BlockStatement', 'EmptyStatement', 'ThrowStatement',
]);

const MAX_BODY_LENGTH = 4000;
const MAX_NODES = 2000;
const MAX_ARROW_DEPTH = 4;

type AnyNode = Node & Record<string, any>;

/**
 * 对自定义函数实现体做「安全子集」静态校验（基于 acorn 的真实 JS AST，不是正则黑名单）。
 *
 * 允许：const/let、赋值仅限声明初始化、表达式语句、return、if/else、块、throw、箭头函数、
 * 对象/数组/模板字符串字面量、普通运算与成员访问（非危险属性、计算属性仅限字面量）。
 * 禁止：eval / Function 构造器 / 所有宿主全局（window、document、fetch、process、require、import 等）、
 * 循环、函数声明、class、new、delete、赋值与自增自减、this、动态计算属性（obj[key]）、
 * 危险属性（constructor / prototype / __proto__ / call / apply / bind 等）、正则与 BigInt 字面量。
 *
 * 这只是「危险语法隔离」的第一道静态闸门，配合浏览器页面自身的同源策略使用；
 * 真正隔离不可信实现仍应使用独立 Worker / 进程 / 容器。
 */
export function validateSafeImplementation(body: string): SafeCheckResult {
  const errors: string[] = [];
  if (body.length > MAX_BODY_LENGTH) {
    return { ok: false, errors: [`实现体过长（${body.length} 字符，上限 ${MAX_BODY_LENGTH}）`] };
  }

  let ast: AnyNode;
  try {
    ast = parse(body, { ecmaVersion: 2022, sourceType: 'script', allowReturnOutsideFunction: true }) as unknown as AnyNode;
  } catch (err) {
    return { ok: false, errors: [`实现体语法错误：${(err as Error).message}`] };
  }

  let nodeCount = 0;
  const addError = (node: AnyNode, msg: string) => {
    if (errors.length >= 12) return;
    const pos = typeof node.start === 'number' ? `（偏移 ${node.start}）` : '';
    const text = `${msg}${pos}`;
    if (!errors.includes(text)) errors.push(text);
  };

  const scopes: Set<string>[] = [new Set(['args', 'ctx'])];

  const isLocal = (name: string): boolean => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i]!.has(name)) return true;
    }
    return false;
  };

  const isGlobalRef = (name: string): boolean => !isLocal(name) && ALLOWED_VALUE_GLOBALS.has(name);

  const checkPropertyName = (node: AnyNode, name: string, objectName: string | null) => {
    if (BLOCKED_PROPERTIES.has(name)) {
      addError(node, `禁止访问危险属性 "${name}"`);
      return false;
    }
    if (objectName === 'Object' && !ALLOWED_OBJECT_METHODS.has(name)) {
      addError(node, `安全模式仅允许 Object.${[...ALLOWED_OBJECT_METHODS].join(' / ')}，禁止 Object.${name}`);
      return false;
    }
    if (objectName === 'JSON' && !ALLOWED_JSON_METHODS.has(name)) {
      addError(node, `安全模式仅允许 JSON.stringify / JSON.parse，禁止 JSON.${name}`);
      return false;
    }
    if (objectName === 'Array' && !ALLOWED_ARRAY_METHODS.has(name)) {
      addError(node, '安全模式仅允许 Array.isArray，禁止其他 Array 静态成员');
      return false;
    }
    return true;
  };

  const checkIdentifierRef = (node: AnyNode) => {
    const name: string = node.name;
    if (!isLocal(name) && !ALLOWED_VALUE_GLOBALS.has(name)) {
      addError(node, `禁止引用标识符 "${name}"（安全模式只允许 args / ctx / 局部变量与 Math、Number、String、Boolean、Array、JSON、Object 等内置对象）`);
    }
  };

  const visitExpression = (node: AnyNode | null | undefined, arrowDepth: number): void => {
    if (!node) return;
    nodeCount++;
    if (nodeCount > MAX_NODES) {
      addError(node, `实现体过于复杂（节点数超过 ${MAX_NODES}）`);
      return;
    }
    switch (node.type) {
      case 'Literal': {
        if (node.regex || node.bigint !== undefined) {
          addError(node, '安全模式禁止正则表达式与 BigInt 字面量');
        }
        return;
      }
      case 'Identifier':
        checkIdentifierRef(node);
        return;
      case 'TemplateLiteral':
        for (const expr of node.expressions as AnyNode[]) visitExpression(expr, arrowDepth);
        return;
      case 'ArrayExpression':
        for (const el of node.elements as (AnyNode | null)[]) {
          if (el) visitExpression(el, arrowDepth);
        }
        return;
      case 'ObjectExpression':
        for (const prop of node.properties as AnyNode[]) {
          if (prop.type === 'SpreadElement') {
            visitExpression(prop.argument, arrowDepth);
            continue;
          }
          if (prop.computed) {
            addError(prop, '安全模式禁止对象字面量使用计算属性键');
          }
          if (prop.kind !== 'init' || prop.method) {
            addError(prop, '安全模式禁止对象字面量中的 getter / setter / 方法简写');
          }
          if (prop.key?.type === 'Identifier' && !prop.computed) {
            if (BLOCKED_PROPERTIES.has(prop.key.name)) addError(prop, `禁止使用危险属性名 "${prop.key.name}"`);
          }
          visitExpression(prop.value, arrowDepth);
        }
        return;
      case 'SpreadElement':
        visitExpression(node.argument, arrowDepth);
        return;
      case 'UnaryExpression': {
        if (node.operator === 'delete') addError(node, '安全模式禁止 delete 运算符');
        visitExpression(node.argument, arrowDepth);
        return;
      }
      case 'BinaryExpression':
      case 'LogicalExpression':
        visitExpression(node.left, arrowDepth);
        visitExpression(node.right, arrowDepth);
        return;
      case 'ConditionalExpression':
        visitExpression(node.test, arrowDepth);
        visitExpression(node.consequent, arrowDepth);
        visitExpression(node.alternate, arrowDepth);
        return;
      case 'MemberExpression': {
        visitExpression(node.object, arrowDepth);
        let objectName: string | null = null;
        if (node.object?.type === 'Identifier' && isGlobalRef(node.object.name)) {
          objectName = node.object.name;
        }
        if (node.computed) {
          const prop = node.property as AnyNode;
          if (prop.type === 'Literal' && (typeof prop.value === 'string' || typeof prop.value === 'number')) {
            if (typeof prop.value === 'string') checkPropertyName(node, prop.value, objectName);
            return;
          }
          addError(node, '安全模式禁止动态计算属性访问（obj[key]），仅允许字面量下标如 args[0]');
          return;
        }
        const prop = node.property as AnyNode;
        if (prop.type !== 'Identifier') {
          addError(node, '非法属性访问');
          return;
        }
        checkPropertyName(node, prop.name, objectName);
        return;
      }
      case 'ChainExpression':
        visitExpression(node.expression, arrowDepth);
        return;
      case 'CallExpression': {
        const callee = node.callee as AnyNode;
        if (callee.type === 'Identifier') {
          if (!isLocal(callee.name) && !ALLOWED_CALL_GLOBALS.has(callee.name)) {
            addError(callee, `禁止调用 "${callee.name}"（安全模式不允许调用未在允许清单中的函数）`);
          }
        } else if (callee.type === 'MemberExpression') {
          visitExpression(callee, arrowDepth);
        } else {
          visitExpression(callee, arrowDepth);
        }
        for (const arg of node.arguments as AnyNode[]) visitExpression(arg, arrowDepth);
        return;
      }
      case 'ArrowFunctionExpression': {
        if (node.async || node.generator) {
          addError(node, '安全模式禁止 async / generator 箭头函数');
        }
        if (arrowDepth >= MAX_ARROW_DEPTH) {
          addError(node, '箭头函数嵌套过深');
          return;
        }
        const paramNames: string[] = [];
        for (const p of node.params as AnyNode[]) {
          if (p.type !== 'Identifier') {
            addError(p, '安全模式箭头函数仅支持简单标识符参数');
            continue;
          }
          paramNames.push(p.name);
        }
        scopes.push(new Set(paramNames));
        if (node.body?.type === 'BlockStatement') {
          visitBlock(node.body, arrowDepth + 1);
        } else {
          visitExpression(node.body, arrowDepth + 1);
        }
        scopes.pop();
        return;
      }
      case 'ThisExpression':
        addError(node, '安全模式禁止使用 this');
        return;
      case 'NewExpression':
        addError(node, '安全模式禁止 new 表达式');
        return;
      case 'AssignmentExpression':
      case 'UpdateExpression':
        addError(node, '安全模式禁止赋值与自增自减运算');
        return;
      case 'SequenceExpression':
        addError(node, '安全模式禁止逗号序列表达式');
        return;
      case 'FunctionExpression':
      case 'ClassExpression':
        addError(node, '安全模式禁止函数表达式与类表达式');
        return;
      case 'TaggedTemplateExpression':
        addError(node, '安全模式禁止标签模板');
        return;
      case 'AwaitExpression':
      case 'YieldExpression':
      case 'ImportExpression':
      case 'MetaProperty':
      case 'Super':
        addError(node, `安全模式禁止 ${node.type}`);
        return;
      default:
        addError(node, `安全模式不支持该语法节点：${node.type}`);
    }
  };

  const visitStatement = (node: AnyNode | null | undefined, arrowDepth: number): void => {
    if (!node) return;
    nodeCount++;
    if (nodeCount > MAX_NODES) {
      addError(node, `实现体过于复杂（节点数超过 ${MAX_NODES}）`);
      return;
    }
    if (!ALLOWED_STATEMENTS.has(node.type)) {
      addError(node, `安全模式不支持该语句：${node.type}（禁止循环、函数声明、class、try/switch 等）`);
      return;
    }
    switch (node.type) {
      case 'VariableDeclaration': {
        if (node.kind !== 'const' && node.kind !== 'let') {
          addError(node, '安全模式仅允许 const / let 声明');
        }
        for (const decl of node.declarations as AnyNode[]) {
          if (decl.id?.type !== 'Identifier') {
            addError(decl, '安全模式仅支持简单标识符声明（不支持解构）');
            continue;
          }
          if (node.kind === 'const' && !decl.init) {
            addError(decl, 'const 声明必须提供初始值');
          }
          if (decl.init) visitExpression(decl.init, arrowDepth);
          // 初始化完成后再把名字加入当前作用域：既允许后续语句引用，也阻止自引用递归
          scopes[scopes.length - 1]!.add(decl.id.name);
        }
        return;
      }
      case 'ExpressionStatement':
        visitExpression(node.expression, arrowDepth);
        return;
      case 'ReturnStatement':
        if (node.argument) visitExpression(node.argument, arrowDepth);
        return;
      case 'IfStatement':
        visitExpression(node.test, arrowDepth);
        visitStatement(node.consequent, arrowDepth);
        visitStatement(node.alternate, arrowDepth);
        return;
      case 'BlockStatement':
        visitBlock(node, arrowDepth);
        return;
      case 'ThrowStatement':
        visitExpression(node.argument, arrowDepth);
        return;
      case 'EmptyStatement':
        return;
      default:
        addError(node, `安全模式不支持该语句：${node.type}`);
    }
  };

  function visitBlock(node: AnyNode, arrowDepth: number): void {
    scopes.push(new Set());
    for (const stmt of node.body as AnyNode[]) visitStatement(stmt, arrowDepth);
    scopes.pop();
  }

  for (const stmt of ast.body as AnyNode[]) visitStatement(stmt, 0);

  return { ok: errors.length === 0, errors };
}
