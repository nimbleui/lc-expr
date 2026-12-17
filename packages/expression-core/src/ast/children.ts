/**
 * childrenOf：全文唯一「谁是子节点」口径的运行时实现（§4.4 / §4.4.3，F-79）。
 * 节点数 = 1 + Σ childrenOf 递归；深度 = 沿 childrenOf 的最长链（根为 0）。
 * Visitor、maxAstNodes、加载重校验第 ①④ 项、Trace 覆盖集合全部以本函数为尺，
 * 不得另写一套 traverse（§19 第一阶段交付项）。
 */
import type { ExpressionNode } from './nodes';

/**
 * 全文唯一「谁是子节点」口径的运行时实现，即 §4.4.3 末节 14 行「childrenOf 逐 kind 序列」表的转写（F-79）。
 *
 * 处在流水线的位置：Parser 产出 AST 之后，计数（countNodes）、深度（astDepth）、逐节点先序（preorder）、
 * 路径定位（nodePathOf）、§13.1 Trace 覆盖集合、§4.5.3 纯度归约、§4.4.2 第 ①④ 项的复校循环全部只经由这里，
 * §19 第一阶段交付项的 Visitor 也以本函数为唯一遍历口径，不得另写一套 traverse（§4.4.3 末段）。
 * 返回数组的**顺序即源码序**（与附录 A.8 的求值序同源），因此它同时是 NodePath 编号的尺。
 *
 * 刻意不计入的三类（§4.4.3「计数单位」）：ObjectPropertyNode 记录本身、Template 的 Text/Expression 包装、
 * StaticKey——它们都是结构记录而非节点。于是 Object 只把计算键当节点（静态键展开 0 个），
 * Member.property 为静态键时同样展开 0 个；把 StaticKey 当节点传入属 §4.4.3「拒绝行为」条目，
 * 由 parseNode 在加载期拒为 ARTIFACT_INVALID，本函数不承担判别。
 * Conditional 的未命中支、Binary 的短路侧照样进序列：A.4 只规定它不被求值，结构全集才是计数与依赖记录的基准。
 * 本函数不做任何校验，也不检测环——入参须是已过 §4.4.2 第 ① 项的节点树；新增 kind 而漏补分支时，
 * strict 下的「并非所有代码路径都返回值」与 nodes.ts 的 ChildrenOfLint 断言行会同时翻红。
 *
 * @param node 任一 ExpressionNode（NodeKind 的 14 种之一）；来自 Parser 产物或 parseNode 的加载结果
 * @returns 子节点数组，每个分支都返回新建数组（Array 走 slice、其余走字面量构造），
 *          调用方增删返回值不会污染 AST，但元素仍是原节点引用（浅层只读）；
 *          Literal 与 Identifier 恒返回空数组，即递归的叶子情形
 */
export function childrenOf(node: ExpressionNode): ExpressionNode[] {
  switch (node.kind) {
    case 'Literal':
    case 'Identifier':
      return [];
    case 'Array':
      return node.elements.slice();
    case 'Object': {
      // 结构记录本身不进序列；计算键是节点、静态键展开 0 个，值恒为节点
      const out: ExpressionNode[] = [];
      for (const p of node.properties) {
        if (p.computed) out.push(p.key as ExpressionNode);
        out.push(p.value);
      }
      return out;
    }
    case 'Member':
      return node.computed
        ? [node.object, node.property as ExpressionNode]
        : [node.object];
    case 'Call':
      return [node.callee, ...node.arguments];
    case 'Unary':
      return [node.argument];
    case 'Binary':
      return [node.left, node.right];
    case 'Conditional':
      // 结构全集：未命中支照样是子节点（A.4 只规定它不被求值）
      return [node.test, node.consequent, node.alternate];
    case 'ArrowFunction':
      return [node.body];
    case 'Let':
      // 求值序：先 value 后 body（与附录 A.8 同源）；name 是标量绑定名，不进子节点序列
      return [node.value, node.body];
    case 'Var':
      // 与 Let 同构：先 value 后 body；name 是标量绑定名
      return [node.value, node.body];
    case 'Assign':
      return [node.value];
    case 'Seq':
      return [node.first, node.second];
    case 'While':
      return [node.test, node.body];
    case 'Try':
      return [node.body, node.handler];
    case 'Throw':
      return [node.value];
    case 'Template': {
      const out: ExpressionNode[] = [];
      for (const part of node.parts) {
        if (part.kind === 'Expression') out.push(part.value);
      }
      return out;
    }
    case 'Pipe':
      // 输入不写回阶段实参，整条序列里只出现一次（不变量 9）
      return [node.input, ...node.stages];
    case 'Await':
      return [node.argument];
  }
}

/**
 * 按 §4.4.3 的口径统计一棵子树的节点数，是 limits.maxAstNodes 阈值的判定单位。
 *
 * 调用方：compiler/analyzer.ts 用它作附录 D.2 成本估算里 steps 的基线（steps = 节点数 + Σ 回调次数 × 体节点数），
 * engine.ts 的 loadArtifact 把它作为 §4.4.2 第 ④ 项（超限报 ARTIFACT_INVALID、details.field='ast'）。计数只有携带 BaseNode（kind + id + span）的对象计 1，
 * 结构记录不计——本函数因此不为 Pipe 写特例：stages 的元素本身就是 Call 节点，其 callee Identifier
 * 由 childrenOf 自然展开，于是"每阶段恒计 2"（F-76）与 §4.4.3 四条样例（page.user.age = 3、
 * `a |> f(x) |> g` = 7）在本尺下自动成立，无需另表。
 * 无 memo、无剪枝：超限阈值在**调用方**判定，本函数总是把整棵树数完，含环输入会无限递归。
 *
 * @param root 子树根节点，根自身计入结果，故返回值恒不小于 1
 * @returns 该子树的节点总数（正整数）；与 preorder(root).length 恒等，contract.test.ts 逐源码断言这一等价
 */
export function countNodes(root: ExpressionNode): number {
  let n = 1;
  for (const c of childrenOf(root)) n += countNodes(c);
  return n;
}

/**
 * 沿 childrenOf 的最长链求子树深度，是 limits.maxDepth 在 AST 侧的判定值（§4.4.2 第 ④ 项）。
 *
 * §4.4.3「深度定义」冻结为「根为 0、子节点 = 父深度 + 1」，且结构记录的包装层不计深度、
 * 其内部表达式照常计层——所以 Object 的三层嵌套属性只算 1 层容器，Template 的 Expression 包装不加层。
 * 与 countNodes 共用同一把尺是 F-79 的全部动机：两端各写一套遍历序时，同一条 Object 会被分别按 1 个与 2 个
 * 子节点访问，深度与节点数同时浮动，第 ①④ 项的判定边界就不再可比（§18.5 四端一致当场破）。
 * 注意与 runtime/values.ts 的 validateValue 区分：两者读同一个 maxDepth 字段，但本函数量的是 AST 节点层，
 * 那里量的是数据值层（§9.1 规则 4），不是同一次判定。
 *
 * @param root 子树根节点，其自身深度记为 0；含环输入会无限递归（前置条件由 loadArtifact 第 ① 项先过 parseNode 保证）
 * @returns 根到最远后代节点的边数：叶子节点（Literal/Identifier）为 0，三层成员链为 2；
 *          调用方（engine.ts）以 `> limits.maxDepth` 拒为 ARTIFACT_INVALID，本函数只给数、不判限
 */
export function astDepth(root: ExpressionNode): number {
  let max = 0;
  for (const c of childrenOf(root)) {
    const d = 1 + astDepth(c);
    if (d > max) max = d;
  }
  return max;
}

/**
 * 沿 childrenOf 的先序展开整棵子树（含根）——全文唯一的「逐节点」访问序（§4.4.3 末段，F-79）。
 *
 * 消费方：engine.ts 的 loadArtifact 用它做 §4.4.2 第 ⑤ 项（逐节点 Span 落界）与父子区间包含复校，
 * analyzer.ts 用它给节点编号（nodePos）与纯度归约定序，§13.1 的 TraceEvent.nodeId 覆盖集合也等于本序。
 * 选先序而非后序：父先于子，"首个非法阶段"（§13.2 规则 9 对 PIPE_STAGE_INVALID 的归属）这类定位判据
 * 才能一次遍历定论，不依赖递归回传。
 * 本函数把整棵树物化成数组、不做中途截断，且结构与 preorder 一致地不含结构记录（ObjectPropertyNode 等
 * 不产出元素）；engine.ts 的顺序是先 countNodes 命中阈值、再进本循环，故超限产物不会先被展开。
 *
 * @param root 子树根节点，恒为返回数组的第 0 个元素
 * @returns 先序节点数组，长度恒等于 countNodes(root)；同一输入在同一份 AST 上序唯一，
 *          可直接用作跨端逐节点比对（附录 G.3 的 T2-AST-03）的基准序
 */
export function preorder(root: ExpressionNode): ExpressionNode[] {
  const out: ExpressionNode[] = [root];
  for (const c of childrenOf(root)) out.push(...preorder(c));
  return out;
}

/**
 * 求 target 在 root 子树内的 NodePath（§4.4 的 NodePath 类型，F-79）：沿 childrenOf 的下标序列，
 * 十进制、`.` 分隔、无前导零；不在该子树内则返回 null。
 *
 * 消费方是 §4.5.3 的 `lambda:<NodePath>` 纯度原因串与产物复校——那里刻意用 NodePath 而非 NodeId，
 * 因为 NodeId 只承诺「一次编译产物内稳定」（§4.4.1 不变量 8），编进落库字段会让同一表达式重编译后文本漂移。
 * 根的路径取值文档未冻结：§4.5.3 只给出示例 lambda:0.2.1（编号从根的直接子层出现），没写根自身是 '0' 还是空串。
 * 本实现约定根为 '0'、其第 i 个子节点为 '0.i'（与示例同形），稳定域因此落在「同一份 AST 内确定」这条承诺里，
 * 不承诺跨 compilerVersion 不变（与产物绑定八项同源失效）。
 * 下标取的是 **childrenOf 的序列位**，不是源码字段位：Object 的一个计算键属性占两个下标（先 key 后 value）、
 * 静态键只占一个，故同一条 properties 里的路径随 computed 与否而变——这是 §4.4.3 序列表的直接后果，
 * 也是 nodes.ts 里「类型层只锁得住首段是数字、整串格式由加载期复校」那条注释所指的现实来源。
 *
 * @param root 编号的参照子树根；同节点在两棵不同的树里得到不同路径，故调用方必须传产物自己的 AST
 * @param target 待定位的后代节点，按**引用相等**比较（不是 id 相等）；传 root 自身得到 '0'，
 *               传另一棵树的同 id 节点得到 null——共享 id 不能替代共享引用
 * @returns 形如 '0' 或 '0.2.1' 的路径串（先序最先到达的那条），或 null 表示 target 不在 root 的
 *          childrenOf 闭包内；调用方须按「定位信息缺失」处理，不得把 null 拼进 lambda 原因串
 */
export function nodePathOf(root: ExpressionNode, target: ExpressionNode): string | null {
  /**
   * nodePathOf 的深度优先内核：把已走过的 childrenOf 下标拼成路径串，命中即返回、未命中回溯继续兄弟分支。
   * 与 preorder 的区别是这里带「首个匹配即停」语义且不做数组物化，因此在超限 AST 上更省内存；
   * 若同一引用在树里出现两次（合法共享子树，§4.4.1 不变量 7 允许内部用不可变结构），
   * 返回先序最先到达的那条路径，结果因此确定、四端可比。
   *
   * @param node 当前访问节点
   * @param path 到达 node 为止已拼好的路径串（根调用传 '0'）
   * @returns 命中时就是 path，否则 null 交由上层继续遍历同层兄弟
   */
  function walk(node: ExpressionNode, path: string): string | null {
    if (node === target) return path;
    const kids = childrenOf(node);
    for (let i = 0; i < kids.length; i++) {
      const r = walk(kids[i], `${path}.${i}`);
      if (r !== null) return r;
    }
    return null;
  }
  return walk(root, '0');
}