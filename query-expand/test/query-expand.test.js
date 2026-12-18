import test from 'node:test';
import assert from 'node:assert/strict';

import { expandQuery, phoneticKey, normalize, segmentCjk, VERSION } from '../query-expand.js';

const texts = (result) => result.terms.map((t) => t.text);
const types = (result, text) => {
  const hit = result.terms.find((t) => t.text === text);
  return hit ? hit.type : null;
};

test('导出接口齐全', () => {
  const r = expandQuery('显卡');
  assert.equal(typeof VERSION, 'string');
  assert.ok(Array.isArray(r.terms));
  assert.ok(Array.isArray(r.phrases));
  assert.ok(Array.isArray(r.protectedNames));
  assert.ok(Array.isArray(r.variants));
  r.variants.forEach((v) => {
    assert.equal(typeof v.text, 'string');
    assert.equal(typeof v.kind, 'string');
    assert.equal(typeof v.source, 'string');
  });
});

test('错字：史家双壁 —— 接受双璧写法，且不把「史家」当独立命中', () => {
  const r = expandQuery('史家双壁');

  // 整串成词，不进子词
  assert.deepEqual(r.protectedNames, ['史家双壁']);
  assert.ok(texts(r).includes('史家双壁'));
  assert.ok(!texts(r).includes('史家'), '「史家」不应成为可单独命中的词条');
  assert.ok(!texts(r).includes('双壁'), '「双壁」不应成为可单独命中的词条');
  assert.ok(!r.variants.some((v) => v.text === '史家'), '不应产出「史家」变体');

  // 双璧写法作为短语 + 变体同时可用
  assert.ok(r.phrases.includes('史家双壁'));
  assert.ok(r.phrases.includes('史家双璧'), '双璧写法应进入 phrases');
  const variant = r.variants.find((v) => v.text === '史家双璧');
  assert.ok(variant, '应产出「史家双璧」变体');
  assert.equal(variant.kind, 'shape');
  assert.equal(variant.source, '史家双壁');
});

test('错字：史家双璧 反查 史家双壁（双向）', () => {
  const r = expandQuery('史家双璧');
  assert.ok(r.phrases.includes('史家双壁'));
  assert.ok(r.variants.some((v) => v.text === '史家双壁'));
  assert.ok(!texts(r).includes('史家'));
});

test('错字：钠离子电池被写错时仍能回到正确写法', () => {
  const r = expandQuery('纳离子电池');
  assert.ok(
    r.variants.some((v) => v.text === '钠离子电池'),
    `应产出正确写法，实际变体：${r.variants.map((v) => v.text).join('、')}`
  );
  assert.ok(r.phrases.includes('钠离子电池'));
});

test('专名保护：三字以上整体单元不被切碎', () => {
  for (const name of ['钠离子电池', '一条鞭法', '傅里叶变换']) {
    const r = expandQuery(name);
    assert.ok(r.protectedNames.includes(name), `${name} 应被保护`);
    assert.equal(types(r, name), 'name');
    // 词表里本来能单独成词的子串不得单独出现
    const leftovers = texts(r).filter((t) => t !== name && name.includes(t));
    assert.deepEqual(leftovers, [], `${name} 被切出了子词：${leftovers.join('、')}`);
  }
});

test('专名保护不影响正常的多词查询', () => {
  const r = expandQuery('显卡驱动安装教程');
  assert.deepEqual(r.protectedNames, []);
  ['显卡', '驱动', '安装', '教程'].forEach((w) => {
    assert.ok(texts(r).includes(w), `应切出「${w}」，实际：${texts(r).join('、')}`);
  });
});

test('词表切不动的片段单独保护，已识别的词照常保留', () => {
  const r = expandQuery('史家双壁下载');
  assert.ok(r.protectedNames.includes('史家双壁'));
  assert.ok(texts(r).includes('下载'));
  assert.ok(!texts(r).includes('史家'));
});

test('两字查询退回 bigram，但仍给错字变体', () => {
  const r = expandQuery('双壁');
  assert.equal(types(r, '双壁'), 'bigram');
  assert.ok(r.variants.some((v) => v.text === '双璧'));
});

test('整词等价写法：账号 / 帐号', () => {
  const r = expandQuery('账号');
  assert.ok(r.phrases.includes('帐号'));
  // 账/帐 同时登记在字形表与整词表里，kind 取先生效的那张表（这里断言「属于错字归一类别」）
  const variant = r.variants.find((v) => v.text === '帐号');
  assert.ok(variant);
  assert.ok(['shape', 'homophone', 'alias'].includes(variant.kind));
  assert.equal(types(r, '账号'), 'word');
});

test('英文混排：拉丁词整词保留，中文照常切分', () => {
  const r = expandQuery('Python 异步编程 教程');
  assert.deepEqual(r.segments, ['python', '异步编程', '教程']);
  assert.ok(texts(r).includes('python'));
  assert.ok(texts(r).includes('异步编程'));
  assert.ok(texts(r).includes('教程'));
  assert.ok(r.protectedNames.includes('异步编程'));

  const cpp = expandQuery('C++ 模板');
  assert.ok(texts(cpp).includes('c++'), 'c++ 不应被标点清理拆坏');
  assert.equal(cpp.norm, 'c++ 模板');

  const fullwidth = expandQuery('Ｐｙｔｈｏｎ　Numpy');
  assert.equal(fullwidth.norm, 'python numpy');
});

test('标点与 emoji 不进入词条', () => {
  const r = expandQuery('  显卡，驱动！！ 🎮  ');
  assert.equal(r.norm, '显卡 驱动');
  texts(r).forEach((t) => {
    assert.ok(!/[，！🎮]/u.test(t), `词条里混入了标点：${t}`);
  });
});

test('单字查询：只产出一个 char 词条', () => {
  const r = expandQuery('钠');
  assert.equal(r.terms.length, 1);
  assert.equal(r.terms[0].text, '钠');
  assert.equal(r.terms[0].type, 'char');
  assert.deepEqual(r.segments, ['钠']);
  assert.equal(r.variants.length, 0);
});

test('单字拉丁字母同样降级为 char', () => {
  const r = expandQuery('a');
  assert.equal(r.terms.length, 1);
  assert.equal(r.terms[0].type, 'char');
});

test('空查询 / 纯标点查询不抛错', () => {
  for (const input of ['', '   ', '！！！', '。。。', null, undefined]) {
    const r = expandQuery(input);
    assert.deepEqual(r.terms, []);
    assert.deepEqual(r.phrases, []);
    assert.deepEqual(r.protectedNames, []);
  }
});

test('超长查询被截断且词条数量受控', () => {
  const r = expandQuery('电池'.repeat(150));
  assert.equal(r.truncated, true);
  assert.ok(r.norm.length <= 120);
  assert.ok(r.terms.length <= 24);

  const many = expandQuery(Array.from({ length: 30 }, (_, i) => `词条${i}号`).join(' '));
  assert.equal(many.truncated, true);
  assert.equal(many.segments.length, 16);
});

test('变体数量受 maxVariants 限制', () => {
  const r = expandQuery('账号 登录 视频 相册', { maxVariants: 2 });
  assert.ok(r.variants.length <= 2, `实际变体：${r.variants.map((v) => v.text).join('、')}`);
});

test('词条去重且权重降序', () => {
  const r = expandQuery('电池 电池');
  assert.equal(r.terms.length, 1);
  const weights = r.terms.map((t) => t.weight);
  const sorted = weights.slice().sort((a, b) => b - a);
  assert.deepEqual(weights, sorted);
  const unique = new Set(texts(r));
  assert.equal(unique.size, texts(r).length);
  assert.equal(new Set(r.phrases).size, r.phrases.length);
});

test('拼音键：同音写法可归一，且给出覆盖率', () => {
  const a = phoneticKey('史家双壁');
  const b = phoneticKey('史家双璧');
  assert.equal(a.key, 'shi jia shuang bi');
  assert.equal(a.key, b.key);
  assert.equal(a.coverage, 1);

  const off = phoneticKey('史家双壁', { pinyin: false });
  assert.equal(off.coverage, 0);
  assert.equal(off.key, '史家双壁');

  const partial = phoneticKey('史家双壁鿏');
  assert.ok(partial.coverage < 1, '生僻字应拉低覆盖率，提示调用方退回字面匹配');
});

test('查询结果不被输入顺序污染，且不改动入参', () => {
  const input = '史家双壁';
  const r = expandQuery(input);
  assert.equal(input, '史家双壁');
  assert.equal(r.raw, input);
  assert.equal(r.norm, '史家双壁');
  assert.equal(normalize('  史家双壁  '), '史家双壁');
});

test('segmentCjk：词典最长匹配 + 未覆盖片段', () => {
  const { words, leftovers } = segmentCjk('显卡驱动安装教程');
  assert.deepEqual(words.map((w) => w.text), ['显卡', '驱动', '安装', '教程']);
  assert.deepEqual(leftovers, []);
});
