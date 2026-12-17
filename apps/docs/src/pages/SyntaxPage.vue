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
  { level: '6', ops: '|>', assoc: '左', note: '管道' },
  { level: '5', ops: '=  （赋值）', assoc: '右', note: '赋值表达式，目标只允许简单标识符；优先级最低' },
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

const consts = `// 声明表达式：const name = value; body
const total = page.price * page.quantity; total + 1
const u = page.user; u.name                    // 绑定携带读取来源，授权与依赖路径继续生效

// 链式声明右结合：const a = 1; const b = a + 1; a + b
// 普通值自引用不可见：const x = x + 1; x   ✗ SEM_UNKNOWN_IDENTIFIER
// 值侧为箭头字面量时允许自引用（递归函数）：const fact = x => x <= 1 ? 1 : x * fact(x - 1); fact(5)
// 同名遮蔽：const page = 1; page    ✗ SEM_AMBIGUOUS_BINDING

// 函数值：箭头函数可以绑定、传参、返回、调用
const double = x => x * 2; double(21)
const add = (a, b) => a + b; add(1, 2)
const makeAdder = x => y => x + y; makeAdder(1)(2)
(x => x + 1)(2)                                // 立即调用

// 函数值传给高阶原语（等价于就地写箭头字面量）
const nameOf = r => r.name; map(page.rows, nameOf)

// 函数值属性协议：只读 length（形参个数）与 name（绑定名）；其余属性按留白拒绝
const f = (a, b) => a + b; f.length             // 2
const f2 = (a, b) => a + b; f2.name             // 'f2'
const g = x => x; const h = g; h.name           // 'g'（别名保留首个名字）
(x => x).name                                   // ''（匿名立即调用）
const f3 = x => x; f3.age                       // ✗ UNSPECIFIED_SEMANTICS
const f4 = x => x + 1; f4()                     // ✗ INVALID_ARGUMENT（实参个数须与形参相等）`;

const control = `// let 可变绑定与重赋值（顶层是语句序列，以 ; 分隔）
let total = page.price; total = total * page.quantity; total

// 块语句：{ 语句; ...; return expr }，return 必须是块的最后一条语句
{ let x = 1; x = x + 2; return x * page.price }

// while 循环：条件按真值规则判定，循环体不要求 return；受步数 / 超时预算约束
let i = 0; let s = 0; while (i < 5) { s = s + i; i = i + 1 }; s

// try / catch：只捕获表达式级 throw，catch 绑定不可变（类型 unknown）
try { throw page.user.age } catch (e) { return e + 1 }

// 未捕获的 throw 在运行期收口为 RUNTIME_ERROR（details 只记被抛值类型标签）
throw 'boom'                                    // ✗ RUNTIME_ERROR

// 赋值静态检查：const / 形参 / catch 绑定不可变；类型不符报 TYPE_MISMATCH
const x = 1; x = 2; x                           // ✗ UNSPECIFIED_SEMANTICS
let y = 1; y = 'a'; y                           // ✗ TYPE_MISMATCH
let z = null; z = 1; z                          // ✓ 初值 null/undefined 时绑定类型记 unknown

// 递归函数：值侧为箭头字面量时允许自引用
const fact = x => x <= 1 ? 1 : x * fact(x - 1); fact(5)`;

const rules = [
  ['表达式语言 + 局部语句块', '不提供 if / for / for..of、new、class、原型、this 与模块加载；const / let 是声明表达式，块语句 { 语句; ...; return expr } 折叠为 Let/Var/Seq 组合，另有 while 循环、throw / try / catch 与赋值（仅标识符目标）。'],
  ['函数值来自箭头，注册函数名仍不可裸写', '箭头函数是一等值（可绑定、传参、返回、调用）；注册函数只能在调用位或管道阶段使用，裸写函数名报 function-not-a-value。'],
  ['函数值属性协议仅开放 length / name', '函数值只读 length（形参个数）与 name（绑定显示名，匿名函数为空串，别名保留首个名字）；其余属性静态与运行期均报 UNSPECIFIED_SEMANTICS。'],
  ['没有 this 绑定', 'DSL 不提供数组方法调用形式与 this 语义；数组只允许合法下标与白名单只读属性 length。'],
  ['对象字面量仅显式属性', '静态键在编译期过危险键名校验；计算属性键求值须为 String 或有限 Number，并在运行期二次校验。'],
  ['箭头函数的位置约束', '作为值可出现在 const / let 值、续体、块内语句、实参、返回位置；注册函数的实参位仍按声明签名校验——非高阶位写箭头报 LAMBDA_NOT_ALLOWED，高阶位可写箭头字面量或已绑定的函数值。'],
  ['绑定不可变性与遮蔽', 'const、箭头形参、catch 绑定不可变（赋值报 UNSPECIFIED_SEMANTICS）；只有 let 绑定可重赋值。绑定名禁止与已注册命名空间、任一层外层绑定同名（含大小写折叠冲突），报 SEM_AMBIGUOUS_BINDING；与注册函数同名允许，局部绑定优先。'],
  ['异常边界：只捕获 DSL throw', 'try/catch 只捕获表达式级 throw；引擎自身拒绝（越权、预算超限、类型/参数错误等）不被 catch 吞掉，照常以原码上抛。未捕获 throw 收口为 RUNTIME_ERROR，details 只记被抛值类型标签。'],
  ['循环受预算约束', 'while 的每轮条件与循环体都经统一控制点计步，超 maxSteps / maxExecutionTime 报 EXECUTION_LIMIT 或 TIMEOUT，不存在绕开预算的循环。'],
  ['禁止危险属性名', '__proto__ / constructor / prototype 及其同形变体在词法 / 安全阶段报 UNSAFE_PROPERTY。'],
  ['正则、typeof 不在 V1.0', 'typeof 是保留字但不开放；正则需走语言扩展提案（附录 B）。'],
  ['未定义组合显式拒绝', '附录 A 未列出的语义组合不会由实现自行补全，报 UNSPECIFIED_SEMANTICS。'],
];
</script>

<template>
  <h1>DSL 语法速查</h1>
  <p class="lead">V1.0 表达式语言：字面量、运算符、管道、箭头函数（函数值）、const / let 声明、块语句与 return、while 循环、throw / try / catch、模板字符串、可选链与受控异步（仅 async-read）。</p>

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
    <strong>优先级陷阱：</strong>赋值（<code>=</code>）优先级最低，管道（<code>|&gt;</code>）次之，因此
    <code>a |&gt; f ? b : c</code> 解析为 <code>a |&gt; (f ? b : c)</code>，而不是 <code>(a |&gt; f) ? b : c</code>；
    后者必须显式加括号。管道阶段只允许裸函数名（可带实参列表），这类表达式在 parse 阶段直接报
    <code>PIPE_STAGE_INVALID</code>。赋值目标只允许简单标识符（<code>1 = 2</code> 报 <code>PARSE_UNEXPECTED_TOKEN</code>），
    在条件表达式分支中书写赋值建议加括号。
  </div>

  <h2 id="pipe">管道与高阶函数</h2>
  <CodeBlock :code="pipes" title="pipe.expr" lang="text" />
  <h4>非法阶段示例</h4>
  <CodeBlock :code="invalidPipes" title="pipe-invalid.expr" lang="text" compact />

  <h2 id="optional">可选链与空值合并</h2>
  <CodeBlock :code="optional" title="optional.expr" lang="text" />

  <h2 id="const">const 声明与函数值</h2>
  <CodeBlock :code="consts" title="const.expr" lang="text" />
  <div class="callout">
    <strong>要点：</strong>
    <code>const name = value; body</code> 是表达式而不是语句：<code>value</code> 只求值一次，绑定在
    <code>body</code> 内可见、在 <code>value</code> 内不可见（普通值不能自引用）；当 <code>value</code> 是箭头字面量时
    允许自引用，从而支持递归函数。同名遮蔽报 <code>SEM_AMBIGUOUS_BINDING</code>；<code>const</code> 为保留字，不能作标识符或参数名。
    箭头函数作为一等值（函数值）由解释器以闭包句柄承载：可调用，且只读属性协议 <code>length</code> / <code>name</code> 两枚属性；
    形参没有类型标注（默认 <code>unknown</code>），体内 <code>x + 1</code> 这类受未知形参影响的推导并集不会作为静态结论外泄。
    注册函数（<code>map</code> / <code>filter</code> 等）的实参位仍按声明签名校验：非高阶位写箭头仍报
    <code>LAMBDA_NOT_ALLOWED</code>，高阶位既可写箭头字面量也可传已绑定的函数值。
  </div>

  <h2 id="control">let、块语句、循环与异常</h2>
  <CodeBlock :code="control" title="control.expr" lang="text" />
  <div class="callout">
    <strong>要点：</strong>
    <code>let name = value; body</code> 与 <code>const</code> 同形，但绑定可变（<code>x = x + 1</code> 只改写
    <code>let</code> 绑定；<code>const</code> / 形参 / <code>catch</code> 绑定不可变，赋值报 <code>UNSPECIFIED_SEMANTICS</code>）。
    块语句 <code>{ 语句; ...; return expr }</code> 以 <code>return</code>（或 <code>throw</code>）收尾，不引入独立 Block 节点，
    而是折叠为 <code>Let</code> / <code>Var</code> / <code>Seq</code> 组合；<code>while</code> 循环体不要求 return，结果恒为
    <code>undefined</code>；<code>try / catch</code> 只捕获表达式级 <code>throw</code>，引擎自身的拒绝不可被捕获。
    <code>let</code> / <code>while</code> / <code>try</code> / <code>catch</code> 是上下文关键字（不在保留字表内，旧标识符用法仍合法），
    <code>return</code> / <code>throw</code> / <code>const</code> 是保留字。
  </div>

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
        <tr><td><code>const x = x + 1; x</code></td><td><code>SEM_UNKNOWN_IDENTIFIER</code></td><td>普通值自引用不可见（仅箭头字面量值允许递归自引用）</td></tr>
        <tr><td><code>const page = 1; page</code></td><td><code>SEM_AMBIGUOUS_BINDING</code></td><td>绑定遮蔽命名空间或外层绑定</td></tr>
        <tr><td><code>const f = x =&gt; x; f()</code></td><td><code>INVALID_ARGUMENT</code></td><td>函数值调用实参个数须与形参相等</td></tr>
        <tr><td><code>const f = x =&gt; x; f.age</code></td><td><code>UNSPECIFIED_SEMANTICS</code></td><td>函数值仅开放 length / name 两枚只读属性</td></tr>
        <tr><td><code>const x = 1; x = 2; x</code></td><td><code>UNSPECIFIED_SEMANTICS</code></td><td>对不可变绑定赋值（const / 形参 / catch）</td></tr>
        <tr><td><code>let x = 1; x = 'a'; x</code></td><td><code>TYPE_MISMATCH</code></td><td>赋值类型与绑定类型不兼容</td></tr>
        <tr><td><code>{ let x = 1; x }</code></td><td><code>PARSE_EXPECTED_TOKEN</code></td><td>块必须以 return 或 throw 收尾</td></tr>
        <tr><td><code>throw 1</code></td><td><code>RUNTIME_ERROR</code></td><td>未捕获的 throw（details.thrownType 记类型标签）</td></tr>
        <tr><td><code>const x = 1; x(2)</code></td><td><code>TYPE_MISMATCH</code></td><td>静态可定的非函数值不可调用</td></tr>
        <tr><td><code>a ?? b || c</code></td><td><code>PARSE_NULLISH_LOGICAL_MIX</code></td><td>?? 不得与逻辑运算无括号混用</td></tr>
      </tbody>
    </table>
  </div>
</template>
