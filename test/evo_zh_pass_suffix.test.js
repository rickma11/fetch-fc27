// 进化词典「通行证后缀」回归单测（2026-12-08）。
//
// 背景（用户 2026-12-08 报障）：小程序进化详情页中文名显示「重量级终结者 [SP 7]」「莫西干魔法 [SP 16]」，
//   而 Gitee 词典里录的是纯名字（「重量级终结者」「莫西干魔法」），不该带 [SP n]。
//   根因：fut.gg 全局标签的进化名带 `[SP n]` 后缀、**官方中文也带后缀**，
//         合并进词典后与 Gitee 的纯名条目并存；端上「全名精确匹配优先」命中带后缀那条。
// 修法（生成层，用户定口径「端上不用处理」）：
//   **英文键完整收录**（保留 `[SP 7]`，端上仍能按全名精确命中）
//   **中文值剥掉通行证后缀**再入库 ⇒ 纯名键与全名键指向同一个干净中文，绝不出现两个不同中文名。
//
// ⚠️ 本测试从**真实源码**抠函数体执行（不是复制粘贴的实现），
//    源码改了本测试会真实失败；末尾另有「变异回归」把源码改坏验证断言咬得住。
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'scripts', 'gen_dict_static.js');
const src = fs.readFileSync(SRC, 'utf8');

// ── 从真实源码抠出被测函数 ──────────────────────────────────────────────
// ⚠️ mergeFutggZh 内部会 require('./futgg_zh_labels') 并联网抓 fut.gg（Cloudflare 会挡），
//    所以不能直接调用整个函数 —— 改为抠出其中「evolutions 补缺」那段纯逻辑单独执行。
//    该段在源码里必须原样存在（含 stripPassSuffix 调用），否则测试直接失败。
function loadFns(srcText) {
  const spSrc = srcText.match(/function stripPassSuffix\(s\) \{[\s\S]*?\n\}/);
  assert.ok(spSrc, '源码里找不到 stripPassSuffix');
  const exSrc = srcText.match(/function extractEvolutions\(text\) \{[\s\S]*?\n\}/);
  assert.ok(exSrc, '源码里找不到 extractEvolutions');
  const mgSrc = srcText.match(/async function mergeFutggZh\([\s\S]*?\n\}/);
  assert.ok(mgSrc, '源码里找不到 mergeFutggZh');
  const block = mgSrc[0].match(/Object\.keys\(maps\.evolutions\)\.forEach\([\s\S]*?\n  \}\);/);
  assert.ok(block, 'mergeFutggZh 里找不到 evolutions 补缺代码块（源码结构变了，测试需同步）');

  // 包成 (evoMap, maps) => void：evoMap/maps 从参数注入，stripPassSuffix 在闭包里
  // ⚠️ 抠出的代码块里有 `ne++` / `neStripped++`（原函数里的计数器），
  //    这里补上变量声明，避免 ReferenceError —— 计数器值本身不参与断言。
  const body = block[0]
    .replace(
      /Object\.keys\(maps\.evolutions\)\.forEach\(function \(k\) \{/,
      'return (function (evoMap, maps) { var ne = 0, neStripped = 0; Object.keys(maps.evolutions).forEach(function (k) {'
    )
    .replace(/\}\);\s*$/, '}); });');

  const extractEvolutions = new Function(spSrc[0] + '\n' + exSrc[0] + '\nreturn extractEvolutions;')();
  const mergeEvoZh = new Function(spSrc[0] + '\n' + body)();
  return { extractEvolutions, mergeEvoZh };
}

const { extractEvolutions, mergeEvoZh } = loadFns(src);

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '->', e.message); fail++; }
}

// ── 夹具 ────────────────────────────────────────────────────────────────
// Gitee 侧（纯名字录入，运营手工译名）
const GITEE = [
  { name: 'Heavyweight Finisher', CN: '重量级终结者', source: '通行证' },
  { name: 'Mohawk Magic', CN: '莫西干魔法', source: '通行证' },
  { name: 'Relentless [SP 11]', CN: '坚持不懈', source: '通行证' },
  // Gitee 里少数从 fut.gg 抄过去的条目：中文值也带后缀（抽取层负责剥）
  { name: 'Ultimate Scream Retro 17 [SP+ 26]', CN: 'Ultimate Scream 复古 17 [SP+ 26]', source: 'fut.gg' },
  // 误剥防护：非通行证括号不得被剥
  { name: 'Relentless [FC 26 Obj]', CN: '迅猛', source: '任务' },
  { name: 'Plain Name', CN: '朴素', source: '进化' }
];
// fut.gg 侧（键带后缀、官方中文也带后缀）
const FUTGG = {
  'Heavyweight Finisher [SP 7]': '重量级终结者 [SP 7]',
  'Mohawk Magic [SP 16]': '莫西干魔法 [SP 16]',
  'Viking Row [SP+ 5]': '维京划船 [SP+ 5]',
  'Quiet Genius [SP+ 24]': '低调天才 [SP+ 24]',
  'Relentless [FC 26 Obj]': '迅猛 [FC 26 Obj]'
};

function merged(giteeArr, futggMap) {
  const m = extractEvolutions(JSON.stringify(giteeArr));
  mergeEvoZh(m, { evolutions: futggMap });
  return m;
}

console.log('=== 一、Gitee 抽取层：英文键完整保留，中文值剥后缀 ===');

t('Gitee 纯名字条目原样保留（不被误剥）', () => {
  const m = extractEvolutions(JSON.stringify(GITEE));
  assert.strictEqual(m['Heavyweight Finisher'], '重量级终结者');
  assert.strictEqual(m['Plain Name'], '朴素');
});

t('Gitee 里「键+值都带后缀」的条目：值剥后缀、键保留', () => {
  const m = extractEvolutions(JSON.stringify(GITEE));
  assert.strictEqual(m['Ultimate Scream Retro 17 [SP+ 26]'], 'Ultimate Scream 复古 17');
});

t('Gitee 抽取层：中文值不残留任何 [SP] 后缀', () => {
  const m = extractEvolutions(JSON.stringify(GITEE));
  Object.keys(m).forEach(k => {
    assert.ok(!/\s*\[SP\+?\s*\d*\s*\]/i.test(m[k]), k + ' 的中文值仍带后缀: ' + m[k]);
  });
});

t('误剥防护：[FC 26 Obj] 不得被剥（Gitee 层）', () => {
  const m = extractEvolutions(JSON.stringify(GITEE));
  assert.strictEqual(m['Relentless [FC 26 Obj]'], '迅猛');
});

console.log('\n=== 二、fut.gg 补缺：英文键完整收录 + 中文值剥后缀 ===');

t('全名键被收录（英文完整、不剥键）', () => {
  const m = merged(GITEE, FUTGG);
  assert.ok('Heavyweight Finisher [SP 7]' in m, '全名键缺失');
  assert.ok('Mohawk Magic [SP 16]' in m, '全名键缺失');
});

t('核心：纯名键与全名键指向【同一个】中文（不出现两个不同中文名）', () => {
  const m = merged(GITEE, FUTGG);
  assert.strictEqual(m['Heavyweight Finisher [SP 7]'], m['Heavyweight Finisher']);
  assert.strictEqual(m['Heavyweight Finisher [SP 7]'], '重量级终结者');
  assert.strictEqual(m['Mohawk Magic [SP 16]'], m['Mohawk Magic']);
  assert.strictEqual(m['Mohawk Magic [SP 16]'], '莫西干魔法');
});

t('Gitee 已有手工译名时，fut.gg 不覆盖它（复用纯名条目的值）', () => {
  const m = merged(GITEE, { 'Heavyweight Finisher [SP 7]': 'fut.gg 的另一个译名 [SP 7]' });
  assert.strictEqual(m['Heavyweight Finisher [SP 7]'], '重量级终结者', 'Gitee 手工译名被覆盖了');
});

t('Gitee 没有该进化时：剥后缀兜底（值干净、键完整）', () => {
  const m = merged(GITEE, { 'Viking Row [SP+ 5]': '维京划船 [SP+ 5]' });
  assert.strictEqual(m['Viking Row [SP+ 5]'], '维京划船');
});

t('合并后全词典中文值零 [SP] 后缀残留', () => {
  const m = merged(GITEE, FUTGG);
  Object.keys(m).forEach(k => {
    assert.ok(!/\s*\[SP\+?\s*\d*\s*\]/i.test(m[k]), k + ' 的中文值仍带后缀: ' + m[k]);
  });
});

t('误剥防护：[FC 26 Obj] 在补缺层也不被剥', () => {
  const m = merged(GITEE, FUTGG);
  assert.strictEqual(m['Relentless [FC 26 Obj]'], '迅猛');
});

t('Gitee 已有该键（一字不差）⇒ fut.gg 不覆盖', () => {
  const m = merged(GITEE, { 'Relentless [SP 11]': 'fut.gg 别的译名' });
  assert.strictEqual(m['Relentless [SP 11]'], '坚持不懈');
});

console.log('\n=== 三、变异回归：把源码改坏，本测试必须失败 ===');

function mergedBySrc(srcText, giteeArr, futggMap) {
  const f = loadFns(srcText);
  const m = f.extractEvolutions(JSON.stringify(giteeArr));
  f.mergeEvoZh(m, { evolutions: futggMap });
  return m;
}

t('变异1：补缺层不剥中文值 → 必失败', () => {
  const bad = src.replace('const zhClean = stripPassSuffix(zh);', 'const zhClean = zh;');
  assert.notStrictEqual(bad, src, '变异未注入');
  const m = mergedBySrc(bad, GITEE, FUTGG);
  assert.ok(!/\s*\[SP\+?\s*\d*\s*\]/i.test(m['Heavyweight Finisher [SP 7]']),
    '变异后中文仍带后缀 —— 说明测试没咬住（应失败却过了）');
});

t('变异2：Gitee 抽取层不剥中文值 → 必失败', () => {
  const bad = src.replace('const zh = stripPassSuffix(map[en]);', 'const zh = map[en];');
  assert.notStrictEqual(bad, src, '变异未注入');
  const m = mergedBySrc(bad, GITEE, FUTGG);
  assert.ok(/\s*\[SP\+?\s*\d*\s*\]/i.test(m['Ultimate Scream Retro 17 [SP+ 26]']),
    '变异后中文仍带后缀 —— 说明测试没咬住（应失败却过了）');
});

t('变异3：剥后缀正则放宽到任意括号 → 必失败（误剥防护被破坏）', () => {
  const mutantFn = "function stripPassSuffix(s) { return String(s == null ? '' : s).replace(/\\s*\\[[^\\]]*\\]/i, '').trim(); }";
  const bad = src.replace(/function stripPassSuffix\(s\) \{[\s\S]*?\n\}/, mutantFn);
  assert.notStrictEqual(bad, src, '变异未注入');
  const m = mergedBySrc(bad, GITEE, FUTGG);
  assert.strictEqual(m['Relentless [FC 26 Obj]'], '迅猛',
    '变异后 [FC 26 Obj] 被误剥 —— 说明误剥防护断言没咬住');
});

t('变异4：补缺层剥掉英文键的后缀 → 必失败（英文键必须完整收录）', () => {
  const bad = src.replace('const bare = stripPassSuffix(k);', 'const bare = k;');
  assert.notStrictEqual(bad, src, '变异未注入');
  const m = mergedBySrc(bad, GITEE, FUTGG);
  // 键被剥后 → 全名键与纯名键冲突成同一个 key，Gitee 译名被 fut.gg 覆盖
  assert.strictEqual(m['Heavyweight Finisher'], '重量级终结者',
    '变异后 Gitee 手工译名被覆盖 —— 说明「复用 Gitee 译名」断言没咬住');
});

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
