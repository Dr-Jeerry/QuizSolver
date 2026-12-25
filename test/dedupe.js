'use strict';
/**
 * 题干去重测试。
 *
 * 背景（真实故障）：同一道题会从两个来源各来一份 ——
 *   1) 截图识别（视觉模型）：题干常写成「(多选) 下列哪些属于 HTTP 请求方法?」
 *   2) 网页文本识别（文本模型）：题干常写成「（多选）下列哪些属于 HTTP 请求方法？」
 * 两处差异是全角/半角括号、全角/半角问号、题号前缀「1. 」、LaTeX 的 \( \) 与 $ $。
 * 归一化不到位时，4 道题会被合并成 7 道，多出来的题在页面上找不到输入框，
 * 于是报「N 道题未能自动点选」，同时把正确答案算错位置。
 *
 * 这个测试把归一化规则和合并行为钉死，防止回退。
 */
const assert = require('assert');
const { questionKey, mergeQuestions } = require('../src/pipeline');

let passed = 0;
let failed = 0;
const check = (name, cond, extra = '') => {
  if (cond) { passed++; console.log('  ✓', name); }
  else { failed++; console.log('  ✗', name, extra); }
};

console.log('\n[题干去重]');

// ---- 归一化：同一道题的不同写法必须得到同一个 key ----
const samePairs = [
  ['（多选）下列哪些属于 HTTP 请求方法？', '(多选) 下列哪些属于 HTTP 请求方法?', '全角括号 + 全角问号'],
  ['3. 多选题：下列哪些是关系型数据库？', '多选题: 下列哪些是关系型数据库?', '题号前缀 + 全角冒号'],
  ['若 \\(x + 3 = 10\\)，则 \\(x\\) 的值为？', '若 $x + 3 = 10$，则 $x$ 的值为?', 'LaTeX \\( \\) 与 $ $'],
  ['1、HTTP 协议默认端口是？', 'HTTP 协议默认端口是？', '顿号题号前缀'],
  ['(2) 光合作用的场所是？', '光合作用的场所是？', '括号题号前缀'],
  ['第 4 题 下列哪个是数据库？', '下列哪个是数据库？', '「第 N 题」前缀'],
  ['下列  哪些   是数据库？', '下列哪些是数据库？', '多余空格'],
];
for (const [a, b, why] of samePairs) {
  const ka = questionKey(a);
  const kb = questionKey(b);
  check(`归一化一致：${why}`, ka === kb, `\n    A=${ka}\n    B=${kb}`);
}

// ---- 归一化：不同题目不能被误合并 ----
const diffPairs = [
  ['HTTP 默认端口是多少？', 'HTTPS 默认端口是多少？'],
  ['下列哪些是关系型数据库？', '下列哪些是键值数据库？'],
  ['1 + 1 = ?', '2 + 2 = ?'],
];
for (const [a, b] of diffPairs) {
  check(`不误合并：${a.slice(0, 12)} vs ${b.slice(0, 12)}`, questionKey(a) !== questionKey(b));
}

// ---- 合并行为 ----
const fromShot = [
  { stem: '1. 下列哪一项是 HTTP 协议默认使用的端口号？' },
  { stem: '2. (多选) 下列哪些属于 HTTP 请求方法?' },
  { stem: '3. 多选题： 下列哪些是关系型数据库?' },
  { stem: '4. 若 $x + 3 = 10$，则 $x$ 的值为?' },
];
const fromText = [
  { stem: '下列哪一项是 HTTP 协议默认使用的端口号？' },
  { stem: '（多选）下列哪些属于 HTTP 请求方法？' },
  { stem: '多选题：下列哪些是关系型数据库？' },
  { stem: '若 \\(x + 3 = 10\\)，则 \\(x\\) 的值为？' },
];
const merged = mergeQuestions([fromShot, fromText]);
check('跨来源合并 8 条 → 4 题', merged.length === 4, `实际 ${merged.length}：${merged.map((q) => q.stem).join(' | ')}`);
check('合并后保留第一来源的题干写法', merged[0].stem === fromShot[0].stem, merged[0].stem);
check('合并后 index 连续为 1..4', merged.map((q) => q.index).join(',') === '1,2,3,4', merged.map((q) => q.index).join(','));

// 空题干 / 纯空白题干必须丢弃，且不影响其它题
const withEmpty = mergeQuestions([[{ stem: '' }, { stem: '   ' }, { stem: '真正的题目？' }]]);
check('空题干被丢弃', withEmpty.length === 1 && withEmpty[0].stem === '真正的题目？', JSON.stringify(withEmpty));

// 同一列表内部重复也要去掉
const dupInside = mergeQuestions([[{ stem: '同一题？' }, { stem: '同一题?' }]]);
check('同一列表内部去重', dupInside.length === 1, String(dupInside.length));

// 空输入不崩
check('空输入返回空数组', mergeQuestions([]).length === 0 && mergeQuestions([null, undefined]).length === 0);

// ---- 截图转录的「题号 + 题型 + 分值」前缀（v1.6.2） ----
// 真实故障：截图转录出「11 单选 (3分) 向量组 ...」，网页文本只有「向量组 ...」，
// 同一道题被当成两道。以及两道矩阵题前 40 个字符完全一样（只差后面的列数），
// 旧实现 .slice(0, 40) 把它们误判成同一题（14 题被吞成 13 题）。
const labeled = [
  '11 单选 (3分) 向量组 $\\alpha_1$ 线性相关吗？',
  '11 单选 (3分) 向量组 $\\alpha_1$ 线性相关吗?',
];
check('剥掉「11 单选 (3分)」前缀后与无前缀题干一致',
  questionKey(labeled[0]) === questionKey('向量组 $\\alpha_1$ 线性相关吗？'),
  questionKey(labeled[0]) + ' vs ' + questionKey('向量组 $\\alpha_1$ 线性相关吗？'));
check('「单选 (3分)」无题号也能剥', questionKey('单选 (3分) 设向量 $\\alpha$ 满足？') === questionKey('设向量 $\\alpha$ 满足？'));
const longA = '向量组 $\\alpha_1=\\begin{pmatrix}1\\\\2\\\\1\\end{pmatrix},\\alpha_2=\\begin{pmatrix}1\\\\0\\\\2\\end{pmatrix}$ 是（ ）．';
const longB = '11 单选 (3分) 向量组 $\\alpha_1=\\begin{pmatrix}1\\\\2\\\\1\\end{pmatrix},\\alpha_2=\\begin{pmatrix}1\\\\0\\\\2\\end{pmatrix},\\alpha_3=0$ 是 ( ).';
check('前 40 字符相同、后面不同的两道矩阵题不能合并', questionKey(longA) !== questionKey(longB),
  questionKey(longA) + ' | ' + questionKey(longB));
const longMerged = mergeQuestions([[{ stem: longA, options: [{ label: 'A', text: '线性相关' }] }, { stem: longB, options: [{ label: 'A', text: '不能确定' }] }]]);
check('这两道题合并后仍是 2 题', longMerged.length === 2, String(longMerged.length));

console.log(`\n题干去重：${passed} 通过，${failed} 失败\n`);
process.exit(failed ? 1 : 0);
