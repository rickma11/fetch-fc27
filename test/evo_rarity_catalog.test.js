// 进化专属稀有度目录解析单测（2026-12-31）
'use strict';
const assert = require('assert');
const imgs = require('../scripts/images.js');
const cat = require('../scripts/evo_rarity_catalog.js');

const HTML = [
  'rarityName:"Gallery Excellence",rarityEaId:45,textColor:"edfaff",overallColor:"edfaff",lineColor:"622ab1"',
  'rarityName:"Winter Wildcards Evolution",rarityEaId:137,textColor:"ffdf92",overallColor:"ffdf92",lineColor:"014332"',
  'rarityName:"Only Name No Image",rarityEaId:999,textColor:"ffffff",overallColor:"ffffff",lineColor:"000000"',
  '2027/rarities-level-0-large/45.5041d3341219f7d98de3368d6fd88beafb5b25ac7ab3341abfefc56b554ff97b.png',
  '2027/rarities-level-0-large/137.dd8a8f571bd5d73b0ec717ef84c23eee4c6196e9f3ff6186d208639a13e1ee10.png',
  '2027/rarities-level-0-large/999.abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789.png'
].join('\n');

// 兼容带引号 key 的 SSR 序列化（"rarityName":"…"）
const QUOTED_HTML = '"rarityName":"Positional Excellence","rarityEaId":63,"textColor":"ffffff","overallColor":"ffffff","lineColor":"014332"'
  + '\n2027/rarities-level-0-large/63.74e3ab51188acb3e0ec717ef84c23eee4c6196e9f3ff6186d208639a13e1ee10.png';

const d = cat.parseEvoRarityHtml(HTML, imgs);
assert.strictEqual(Object.keys(d).length, 3);
const dq = cat.parseEvoRarityHtml(QUOTED_HTML, imgs);
assert.strictEqual(dq[63] && dq[63].name, 'Positional Excellence');
assert.strictEqual(dq[63] && dq[63].file, 'rarity_74e3ab51188acb3e.webp');
assert.strictEqual(d[45].file, 'rarity_5041d3341219f7d9.webp');
assert.strictEqual(d[137].file, 'rarity_dd8a8f571bd5d73b.webp');
assert.strictEqual(d[137].name, 'Winter Wildcards Evolution');
assert.strictEqual(d[137].shadow, true);
assert.strictEqual(d[137].fill, '#014332');
assert.ok(imgs.raritySrcUrlOf(d[137].imagePath, 500).includes('width=500'));
assert.ok(imgs.raritySrcUrlOf(d[137].imagePath).includes('width=240'));

const map = cat.buildCatalogMap(d, new Set([45, 137, 110]));
assert.deepStrictEqual(Object.keys(map), ['45', '137']);
assert.strictEqual(map[137].f, 'rarity_dd8a8f571bd5d73b.webp');
assert.strictEqual(map[137].n, 'Winter Wildcards Evolution');
assert.strictEqual(map[45].c, '#edfaff');

// ── 稀有度化学档案（2026-12-31）：7 元数值 [full, exC, exL, exN, sqC, sqL, sqN] ──
const dChem = cat.parseRarityChemHtml([
  'rarityName:"Positional Excellence",rarityEaId:63', 'x'.repeat(200),
  'isFullChemistry:!0,extraLeagueChemistry:0,extraNationChemistry:0,extraClubChemistry:0,extraSquadLeagueChemistry:!1,extraSquadNationChemistry:!1,hasExtraChemistry:!0',
  'rarityName:"Winter Wildcards Evolution",rarityEaId:137', 'x'.repeat(200),
  'isFullChemistry:!1,extraLeagueChemistry:0,extraNationChemistry:0,extraClubChemistry:0,extraSquadLeagueChemistry:!1,extraSquadNationChemistry:!1,hasExtraChemistry:!1',
  'rarityName:"Only League Bonus",rarityEaId:45', 'x'.repeat(200),
  'isFullChemistry:!1,extraLeagueChemistry:2,extraNationChemistry:1,extraClubChemistry:0,extraSquadLeagueChemistry:!1,extraSquadNationChemistry:!1,hasExtraChemistry:!0',
  'rarityName:"Mixed Rarity",rarityEaId:110', 'x'.repeat(200),
  'isFullChemistry:!0,extraLeagueChemistry:0,extraNationChemistry:0,extraClubChemistry:0,extraSquadLeagueChemistry:!1,extraSquadNationChemistry:!1,hasExtraChemistry:!0',
  'rarityName:"Mixed Rarity",rarityEaId:110', 'x'.repeat(200),
  'isFullChemistry:!1,extraLeagueChemistry:0,extraNationChemistry:0,extraClubChemistry:0,extraSquadLeagueChemistry:!1,extraSquadNationChemistry:!1,hasExtraChemistry:!1'
].join('\n'));
assert.deepStrictEqual(dChem[63], [1, 0, 0, 0, 0, 0, 0]);     // 满化学：位置正确即 3 点
assert.strictEqual(dChem[137], undefined);                    // 全 0 不落表
assert.deepStrictEqual(dChem[45], [0, 0, 2, 1, 0, 0, 0]);     // 数值型 +N（exClub=0, exLeague=2, exNation=1）
assert.strictEqual(dChem[110], undefined);                    // 同稀有度样本不一致 ⇒ 跳过（防混合污染）

const catWithChem = Object.assign({}, d, { 63: Object.assign({}, dq[63], { id: 63, key: 'rarity_74e3ab51188acb3e', imagePath: 'x', chem: dChem[63] }) });
const mapChem = cat.buildCatalogMap(catWithChem, new Set([63, 137]));
assert.deepStrictEqual(mapChem['63'].ch, [1, 0, 0, 0, 0, 0, 0]);
assert.strictEqual(mapChem['137'].ch, undefined);             // 无 chem / 全 0 ⇒ 字典不写 ch

const light = cat.themeOf('1e252a', 'c1c4cf');
assert.strictEqual(light.shadow, false);
assert.strictEqual(light.c, '#1e252a');

console.log('evo_rarity_catalog.test.js: OK');
