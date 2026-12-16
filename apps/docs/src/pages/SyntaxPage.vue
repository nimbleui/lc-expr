<script setup lang="ts">
import CodeBlock from '../components/CodeBlock.vue';

const literals = `42           3.14          1e3          // 数值
'文本'       "文本"                      // 字符串（转义集固定）
true  false  null  undefined            // 字面量
[1, 2, 3]                               // 数组
{ name: '张三', age: 20 }               // 对象（仅显式属性）
\`你好，\${page.user.name}\`              // 模板字符串`;

const operators = [
  { level: '16', ops: '.  ?.  []  ()', assoc: '左', note: '成员访问、下标、调用' },
  { level: '15', ops: '!  +  -  await', assoc: '右', note: '一元运算；await 仅 async-read' },
  { level: '14', ops: '*  /  %', assoc: '左', note: '算术乘除' },
  { level: '13', ops: '+  -', assoc: '左', note: '算术加减（不做字符串拼接）' },
  { level: '12', ops: '<  <=  >  >=', assoc: '左', note: '比较；链式比较左结合' },
  { level: '11', ops: '==  !=  ===  !==', assoc: '左', note: '相等' },
  { level: '10', ops: '&&', assoc: '左', note: '逻辑与，短路' },
  { level: '9', ops: '||', assoc: '左', note: '逻辑或，短路' },
  { level: '8', ops: '??', assoc: '左', note: '空值合并；不得与 && / || 无括号混用' },
  { level: '7', ops: '?:', assoc: '右', note: '条件表达式' },
  { level: '6', ops: '|>', assoc: '左', note: '管道，优先级最低' },
];

const pipes = `// value |> f(a) 等价于 f(value, a)：输入固定注入第 0 个实参位
page.rows |> filter(r => r.age >= 18) |> map(r => r.name)

// 等价写法（直接调用）
map(filter(page.rows, r => r.age >= 18), r => r.name)

// 零额外实参的裸标识符阶段
page.name |> isEmpty

// 带实参的阶段
page.rows |> map(r => r.name) |> join('、')

// 多行续行合法：行首 |> 视为前一操作数的下一阶段
page.rows
  |> filter(r => r.age >= 18)
  |> map(r => r.name)

// 聚合：reduce 的累加器类型由初值推导
page.rows |> filter(r => r.age >= 18) |> reduce((acc, r) => acc + r.age, 0)`;

const invalidPipes = `a |> b + 1              // ✗ PIPE_STAGE_INVALID：阶段是 Binary
a |> f ? b : c          // ✗ 按优先级解析为 a |> (f ? b : c)，阶段是 Conditional
a |> 42                 // ✗ 阶段是 Literal
a |> obj.method(x)      // ✗ 阶段是成员链（函数是扁平名，命名空间成员是数据）
a |> await f            // ✗ 阶段是 Await；写 await f(a) 或 await (a |> f)`;

const optional = `page.user?.profile?.name          // 可选链：任一层为 null/undefined 即短路为 undefined
page.user.nickname ?? '匿名用户'      // 空值合并：仅 null/undefined 触发右侧
page.user.age >= 18 ? '成年' : '未成年'`;

const rules = [
  ['只有表达式，没有语句', '不支持赋值、if/for、代码块、return、throw、new、class、模块加载。'],
  ['函数不是一等值', '函数名只能在调用位使用（map(...) 或管道阶段）；裸写函数名报 function-not-a-value。'],
  ['没有 this 绑定', 'DSL 不提供数组方法调用形式与 this 语义；数组只允许合法下标与白名单只读属性 length。'],
  ['对象字面量仅显式属性', '静态键在编译期过危险键名校验；计算属性键求值须为 String 或有限 Number，并在运行期二次校验。'],
  ['箭头函数只进高阶参数位', 'map / filter / reduce 等 10 个高阶原语声明了 higherOrder，其余位置写箭头报 LAMBDA_NOT_ALLOWED。'],
  ['禁止危险属性名', '__proto__ / constructor / prototype 及其同形变体在词法 / 安全阶段报 UNSAFE_PROPERTY。'],
  ['正则、typeof 不在 V1.0', 'typeof 是保留字但不开放；正则需走语言扩展提案（附录 B）。'],
  ['未定义组合显式拒绝', '附录 A 未列出的语义组合不会由实现自行补全，报 UNSPECIFIED_SEMANTICS。'],
];
</script>

<template>
  <h1>DSL 语法速查</h1>
  <p class="lead">V1.0 表达式语言：字面量、运算符、管道、箭头函数、模板字符串、可选链与受控异步（仅 async-read）。</p>

  <h2 id="literals">字面量</h2>
  <CodeBlock :code="literals" title="literals.expr" lang="text" />

  <h2 id="operators">运算符优先级</h2>
  <p>以下为本文档唯一优先级契约（从高到低），实现不内置宿主 JS 的优先级表：</p>
  <div class="table-wrap">
    <table>
      <thead><tr><th>优先级</th><th>运算符 / 语法</th><th>结合性</th><th>说明</th></tr></thead>
      <tbody>
        <tr v-for="o in operators" :key="o.level">
          <td><code>{{ o.level }}</code></td>
          <td><code>{{ o.ops }}</code></td>
          <td>{{ o.assoc }}</td>
          <td>{{ o.note }}</td>
        </tr>
      </tbody>
    </table>
  </div>
  <div class="callout warn">
    <strong>优先级陷阱：</strong><code>|&gt;</code> 优先级最低，所以 <code>a |&gt; f ? b : c</code> 解析为
    <code>a |&gt; (f ? b : c)</code>，而不是 <code>(a |&gt; f) ? b : c</code>；后者必须显式加括号。
    管道阶段只允许裸函数名（可带实参列表），这类表达式在 parse 阶段直接报 <code>PIPE_STAGE_INVALID</code>。
  </div>

  <h2 id="pipe">管道与高阶函数</h2>
  <CodeBlock :code="pipes" title="pipe.expr" lang="text" />
  <h4>非法阶段示例</h4>
  <CodeBlock :code="invalidPipes" title="pipe-invalid.expr" lang="text" compact />

  <h2 id="optional">可选链与空值合并</h2>
  <CodeBlock :code="optional" title="optional.expr" lang="text" />

  <h2 id="rules">语言边界与禁止项</h2>
  <div class="table-wrap">
    <table>
      <thead><tr><th>规则</th><th>说明</th></tr></thead>
      <tbody>
        <tr v-for="[k, v] in rules" :key="k"><td><strong>{{ k }}</strong></td><td>{{ v }}</td></tr>
      </tbody>
    </table>
  </div>

  <h2 id="common-errors">常见错误对照</h2>
  <div class="table-wrap">
    <table>
      <thead><tr><th>写法</th><th>错误码</th><th>原因</th></tr></thead>
      <tbody>
        <tr><td><code>foo(1)</code></td><td><code>UNKNOWN_FUNCTION</code></td><td>函数未在 Registry 注册</td></tr>
        <tr><td><code>page.__proto__</code></td><td><code>UNSAFE_PROPERTY</code></td><td>危险属性名</td></tr>
        <tr><td><code>page.unknown</code></td><td><code>SEM_UNKNOWN_NAMESPACE</code></td><td>命名空间未注册（已注册但路径缺失则求值为 undefined）</td></tr>
        <tr><td><code>map</code>（裸写）</td><td><code>SEM_UNKNOWN_IDENTIFIER</code></td><td>函数名不可作为值引用</td></tr>
        <tr><td><code>page.user.name + 1</code></td><td><code>TYPE_OPERATOR_ERROR</code></td><td>运行期算术要求两侧为 number</td></tr>
        <tr><td><code>page.rows |&gt; filter(1)</code></td><td><code>TYPE_MISMATCH</code></td><td>高阶参数位要求箭头函数</td></tr>
        <tr><td><code>a ?? b || c</code></td><td><code>PARSE_NULLISH_LOGICAL_MIX</code></td><td>?? 不得与逻辑运算无括号混用</td></tr>
      </tbody>
    </table>
  </div>
</template>
