/**
 * SHA-256（附录 D.4 冻结算法，输出小写 hex）。
 * 纯 TypeScript 实现：expression-core 不依赖 Node crypto / Web Crypto（§15 纯 TS 约束），
 * 且指纹计算发生在同步的 compile() 路径内，Web Crypto 的异步签名不可用。
 * 三处（产物绑定、缓存键、Worker 握手）复用同一实现。
 */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * 32 位循环右移（FIPS 180-4 的 ROTR），SHA-256 六处 Σ/σ 与四条移位都走它。
 * `x >>> n` 丢掉低位、`x << (32 - n)` 把它补回低位，末了 `>>> 0` 把结果从有符号拉回 [0, 2^32)：
 * 少这一步时 `x << k` 在符号位置 1 会返回负数，后续加法/异或的位模式虽仍一致，
 * 但 `h[t].toString(16)` 会带负号，摘要长度与字符集当场分叉（§18.5 四端逐字段比对）。
 * 不校验入参：x 必须是 32 位字、n 取本算法的固定常量组，否则 `32 - n` 退化为反向移位。
 *
 * @param x 参与运算的 32 位字：消息调度 W[t]、工作变量 a…h 或压缩常量
 * @param n 右移位数，实际取值仅 2/3/6/7/11/13/17/18/19/25（FIPS 180-4 §4.1.2 冻结的移位量）；
 *          传 0 时 `x << 32` 因 JS 按 32 取模而不移位，结果仍等于 x，但不属于算法调用形态
 * @returns 循环右移后的 32 位无符号整数
 */
function rotr(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

/**
 * SHA-256 → 64 字符小写 hex，是 Core 唯一的摘要入口（附录 D.4 冻结算法与输出形态）。
 * 六个消费方复用同一实现：产物绑定 sourceHash（§4.5）、policyFingerprint 与策略侧指纹（§7.5、附录 D.3）、
 * registryFingerprint（§6.4）、contextFingerprint（附录 D.6）、编译/结果缓存键（§4.5.2、§8.4）、
 * Worker 握手（§7.6.1）——任一处自写哈希即构成指纹不等价，跨边界校验会静默失效。
 * 输入先按 UTF-8 编码（D.4：sourceHash 的输入是 UTF-16 code unit 序列的 UTF-8 编码），再做
 * FIPS 180-4 填充：0x80 + 零填充到「≡56 (mod 64)」，末尾大端 64 位比特长度。长度字段用 DataView
 * 分高/低 32 位写（Math.floor(bitLen / 2^32)），避开 JS 位运算在 2^32 处回绕，长输入同样正确。
 * 已知答案（expression-core 的 contract 测试逐枚断言，可作四端最小锚点，§18.5）：
 * 空串 → e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855；
 * "abc" → ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad；
 * 落单代理 "\uD800"（含 "\uDC00"/"\uD83D"，同编为 `EF BF BD`）→
 *   83d544ccc223c057d2bf80d3f2a32982c32c3c0db8e2674820da5064783fb097；
 * "a\uD800b" → 05087813392efc16fe8ff448920c6328e53af865df39419436659d9ffda90f7b。
 * 后两枚是 F-86 的锚点，取值等于标准 UTF-8 摘要：只有前两枚时，实现即便走 WTF-8 也全绿，
 * 这正是旧缺陷在四端对账里藏住的原因。
 * 刻意不依赖 Node crypto / Web Crypto（§15 纯 TS 约束），且指纹计算处在同步的 compile() 路径内，
 * Web Crypto 的异步签名不可用；无宿主方言可依赖，故 H 初值、K 表、大端读取全部自带。
 *
 * @param input 待摘要文本：源码原文、canonicalSerialize 的规范化序列化结果，或附录 D.3/D.4/D.6
 *              各自冻结的指纹输入拼接串。不接收二进制入参——字节口径固定由 utf8Encode 决定，
 *              调用方自行编码会打破「计量字节 = 摘要字节」的同源前提
 * @returns 64 个小写十六进制字符（256 位），同一输入在浏览器/Node/Worker/服务端必须逐字符相等；
 *          不抛错、不返回错误码（纯函数，输入域为任意 JS 字符串）
 */
export function sha256Hex(input: string): string {
  const bytes = utf8Encode(input);
  const bitLen = bytes.length * 8;
  const padded = new Uint8Array(((bytes.length + 8) >> 6 << 6) + 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 4, bitLen >>> 0, false);
  dv.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000), false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let t = 0; t < 16; t++) w[t] = dv.getUint32(off + t * 4, false);
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[t] + w[t]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }
  let out = '';
  for (let t = 0; t < 8; t++) out += h[t].toString(16).padStart(8, '0');
  return out;
}

/**
 * UTF-16 → UTF-8 字节序列（含落单代理替换，即 Unicode 的 "UTF-8 with maximal substitution"），
 * 是 D.4「UTF-8 编码」与 D.5 字节计量的同一实现腿。
 *
 * 不用宿主 TextEncoder 的理由（仍然成立）：expression-core 受 §15 纯 TS 约束不依赖宿主 API 面，
 * 摘要在同步的 compile() 路径内计算，且小程序端无该 API。
 *
 * **F-86 收敛的口径变更**：落单代理（未配对的 U+D800~U+DFFF，含结尾被截断的高位代理）一律编成
 * U+FFFD 的三字节 `EF BF BD`，与 Unicode 推荐做法（Unicode Standard §3.9 一致性与 ill-formed
 * 子字符处置）及 WHATWG Encoding Standard 的 UTF-8 encoder 同形，也就与宿主 TextEncoder /
 * Node crypto / 服务端原生摘要逐字节相等。旧实现按码点值直接编 3 字节（WTF-8/CESU-8 形态），
 * 当时的主张是「四端复用这一份代码就足够复现」；但 D.4 用的是「UTF-8 编码」这个有外部定义的
 * 标准词，而 §18.5 的四端中 流程服务端 与 Worker 握手（§7.6.1 规则 1）都是**独立实现**，
 * 任何一端按标准实现即对同一输入算出不同摘要——于是 §4.4.2 的 sourceHash 复校、contextFingerprint
 * 与缓存键从「一致地拒绝」退化为「静默不一致」，而这恰是指纹要防的那类失效。
 * 标准形态同时满足复现性与互操作性，旧形态只满足前者，故取标准。
 *
 * 影响面：仅「含落单代理」的输入摘要改变，空串/ASCII/合法 astral 逐字节不变；
 * **字节长度任何输入下都不变**（U+FFFD 与落单代理同为 3 字节），所以 D.5 的字节计量与
 * §4.2.6 词法预算的判定结果不受本改动影响（contract 用例逐例对账长度，防"顺手改了尺"）。
 * 存量影响：持久化的产物若其源码含落单代理，载入时 sourceHash 必然不等而 `ARTIFACT_INVALID`，
 * 属预期（按 §14.2 该修复是 Patch 级语义修正，需随发布说明提示一次性产物失效）。
 *
 * @param s 待编码字符串（UTF-16 code unit 序列）：源码原文、规范化序列化文本或指纹拼接串；
 *          非字符串（含 undefined）会在 charCodeAt 处抛 TypeError，调用方须先保证是 string
 * @returns 紧凑的 Uint8Array，长度即 UTF-8 字节数（每个 BMP 码元 1~3 字节、合法代理对 4 字节、
 *          落单代理 3 字节的 U+FFFD）；新建缓冲、不与调用方共享内存，仅取长度时优先用
 *          utf8ByteLength 的同一口径
 */
export function utf8Encode(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let cp = s.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      const lo = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
        i++;
      } else {
        cp = 0xfffd;
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      cp = 0xfffd;
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return Uint8Array.from(out);
}

/**
 * 字符串的 UTF-8 字节数，是全文字节类限额的唯一计量口径（附录 D.5 第一条：按规范化序列化后的
 * UTF-8 字节数计，禁止用 JSON.stringify(x).length 近似——那是 UTF-16 code unit 数，非 ASCII 场景低估一半；
 * 也不得用宿主对象内存占用估算，四端各写一份就打破 §18.5）。
 * 唯一内部消费方是同包的 canonicalBytes（values.ts，canonicalSerialize → 本函数），它供给
 * §5.4 规则 4 的 budget.consumeRead、ReadMemo 的条目累计字节与 snapshotBytes → CONTEXT_TOO_LARGE；
 * 同时经 index.ts 对外导出，供平台侧按同一口径做 Worker 帧与审计记录（§7.6.1、附录 D.5）。
 * 与 sha256Hex 共用 utf8Encode，保证「计量的字节」与「摘要的字节」同源，否则同一值可能一侧超限一侧通过。
 *
 * @param s 待计量的文本，通常是 canonicalSerialize(v) 的输出（而非值本身）；传未规范化的
 *          JSON.stringify 结果会得到不同数字，因对象键序未冻结
 * @returns UTF-8 字节数（≥0 整数，未换算上限）。代价是 O(n) 分配一份字节数组——量级正确但非零拷贝，
 *          热路径若要免分配可换计数实现，但必须与 utf8Encode 逐字节等价（含落单代理取 U+FFFD
 *          的 3 字节形态；F-86 改前后长度未变，故限额判定不受影响）
 */
export function utf8ByteLength(s: string): number {
  return utf8Encode(s).length;
}