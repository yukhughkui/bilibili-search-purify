const fs = require('fs');
const P = 'C:/Users/28215/AppData/Local/Temp/bili-verify/rank-report.json';
const r = JSON.parse(fs.readFileSync(P, 'utf8'));

// 人工相关性标注（0=无关 1=部分相关 2=正是我要的），键=官方原序
const LABELS = {
  'D3-API两页(史家双壁)': { 102: 1, 103: 1, 117: 1 },
  'D4-API两页(史家双璧)': { 1: 1, 3: 1, 4: 1, 6: 1, 10: 1, 11: 1, 15: 2, 17: 2, 18: 1, 20: 1, 101: 1, 105: 1, 108: 1 },
  'D1-视频P1(页面DOM)': { 25: 1, 26: 1, 39: 1 },
  'D2-视频P2(页面DOM)': { 112: 1, 123: 1 },
  'D5-视频P1(史家双璧,页面DOM)': { 19: 1, 20: 1, 26: 1 }
};

const g = (label, rank) => (label[rank] === undefined ? 0 : label[rank]);

function ndcg(order, label, k) {
  const dcg = order.slice(0, k).reduce((s, rank, i) => s + (Math.pow(2, g(label, rank)) - 1) / Math.log2(i + 2), 0);
  const ideal = Object.values(label).sort((a, b) => b - a).slice(0, k);
  const idcg = ideal.reduce((s, v, i) => s + (Math.pow(2, v) - 1) / Math.log2(i + 2), 0);
  return idcg ? dcg / idcg : 0;
}
const pAt = (order, label, k) => order.slice(0, k).filter((r2) => g(label, r2) >= 1).length / k;

for (const [name, v] of Object.entries(r)) {
  const label = LABELS[name] || {};
  const official = v.base.map((x) => x.原序);
  const rows = [];
  const add = (tag, order) => rows.push({ 变体: tag, 条数: order.length, 'P@5': pAt(order, label, 5).toFixed(2), 'P@10': pAt(order, label, 10).toFixed(2), 'nDCG@10': ndcg(order, label, 10).toFixed(3) });
  add('官方原序', official);
  add('规则(现状)', v.变体序.base);
  add('P1核心覆盖', v.变体序.core);
  add('P1+P2同音补丁', v.变体序.corePatch);
  console.log(`\n### ${name}  相关条目数=${Object.values(label).filter((x) => x >= 1).length}/${v.N}`);
  console.table(rows);
}

