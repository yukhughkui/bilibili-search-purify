/**
 * 轻量拼音表（可选能力，只服务 phoneticKey 的「同音归一」比较）。
 *
 * 体积与取舍：
 *  - 本表只收与错字表 / 词表相关的常用字，约 220 字，源码约 3.6 KB；
 *  - 不标声调、不处理多音字（「率」只给 lv，「行」只给 xing），因此它只能做
 *    「同音不同调」的粗归一 —— 对「史家双壁 / 史家双璧」这类同音错字足够；
 *  - 若要用完整拼音表（带声调 + 多音字 + 词组注音，如 pinyin-pro 的字典数据），
 *    数据量约 250–400 KB（gzip 后约 90–150 KB），对一个注入搜索页的内容脚本
 *    来说得不偿失，所以这里默认只做「小表 + 覆盖率回退」：
 *    phoneticKey 会返回 coverage，覆盖率低时调用方应退回字面匹配。
 */
export const PINYIN_TABLE = {
  // ── 错字表里的字
  双: 'shuang', 壁: 'bi', 璧: 'bi', 史: 'shi', 家: 'jia',
  钠: 'na', 纳: 'na', 离: 'li', 子: 'zi', 电: 'dian', 池: 'chi',
  一: 'yi', 条: 'tiao', 鞭: 'bian', 法: 'fa', 傅: 'fu', 里: 'li',
  叶: 'ye', 变: 'bian', 换: 'huan',
  账: 'zhang', 帐: 'zhang', 号: 'hao', 登: 'deng', 录: 'lu', 陆: 'lu',
  己: 'ji', 已: 'yi', 巳: 'si', 未: 'wei', 末: 'mo', 博: 'bo', 搏: 'bo',
  析: 'xi', 折: 'zhe', 治: 'zhi', 冶: 'ye', 准: 'zhun', 淮: 'huai',
  辩: 'bian', 辨: 'bian', 辫: 'bian', 即: 'ji', 既: 'ji',
  籍: 'ji', 藉: 'jie', 度: 'du', 渡: 'du', 碳: 'tan', 炭: 'tan',
  检: 'jian', 捡: 'jian', 燥: 'zao', 躁: 'zao', 副: 'fu', 幅: 'fu',
  需: 'xu', 须: 'xu', 震: 'zhen', 振: 'zhen', 份: 'fen', 分: 'fen',
  覆: 'fu', 复: 'fu', 阴: 'yin', 荫: 'yin',
  在: 'zai', 再: 'zai', 像: 'xiang', 象: 'xiang', 做: 'zuo', 作: 'zuo',
  练: 'lian', 炼: 'lian', 带: 'dai', 戴: 'dai',
  视: 'shi', 频: 'pin', 屏: 'ping', 相: 'xiang', 册: 'ce',
  词: 'ci', 典: 'dian', 辞: 'ci', 笔: 'bi', 划: 'hua', 其: 'qi', 他: 'ta',

  // ── 词表里的高频字
  手: 'shou', 机: 'ji', 脑: 'nao', 版: 'ban', 本: 'ben', 下: 'xia', 载: 'zai',
  播: 'bo', 主: 'zhu', 画: 'hua', 质: 'zhi', 码: 'ma', 率: 'lv', 显: 'xian',
  卡: 'ka', 内: 'nei', 存: 'cun', 硬: 'ying', 盘: 'pan', 幕: 'mu', 驱: 'qu',
  动: 'dong', 安: 'an', 装: 'zhuang', 教: 'jiao', 程: 'cheng', 学: 'xue',
  习: 'xi', 编: 'bian', 数: 'shu', 据: 'ju', 结: 'jie', 构: 'gou', 算: 'suan',
  神: 'shen', 经: 'jing', 网: 'wang', 络: 'luo', 模: 'mo', 型: 'xing',
  训: 'xun', 推: 'tui', 理: 'li', 提: 'ti', 示: 'shi', 音: 'yin', 乐: 'yue',
  游: 'you', 戏: 'xi', 历: 'li', 考: 'kao', 试: 'shi', 研: 'yan', 究: 'jiu',
  论: 'lun', 文: 'wen', 化: 'hua', 政: 'zheng', 济: 'ji', 军: 'jun', 事: 'shi',
  战: 'zhan', 争: 'zheng', 三: 'san', 国: 'guo', 演: 'yan', 义: 'yi',
  红: 'hong', 楼: 'lou', 梦: 'meng', 门: 'men', 阀: 'fa', 士: 'shi', 族: 'zu',
  世: 'shi', 豪: 'hao', 魏: 'wei', 晋: 'jin', 朝: 'chao', 南: 'nan', 北: 'bei',
  形: 'xing', 成: 'cheng', 起: 'qi', 源: 'yuan', 由: 'you', 因: 'yin',
  赋: 'fu', 税: 'shui', 土: 'tu', 地: 'di', 户: 'hu', 科: 'ke', 举: 'ju',
  官: 'guan', 僚: 'liao', 贵: 'gui', 宗: 'zong', 婚: 'hun', 姻: 'yin',
  礼: 'li', 制: 'zhi', 固: 'gu', 态: 'tai', 磷: 'lin', 酸: 'suan',
  铁: 'tie', 锂: 'li', 拉: 'la', 普: 'pu', 斯: 'si', 卷: 'juan', 积: 'ji',
  贝: 'bei', 定: 'ding', 方: 'fang', 量: 'liang', 纠: 'jiu', 缠: 'chan',
  干: 'gan', 涉: 'she', 力: 'li', 对: 'dui', 光: 'guang', 缝: 'feng',
  的: 'de', 了: 'le', 是: 'shi', 和: 'he', 与: 'yu', 我: 'wo', 你: 'ni'
};
