/** The commonest Chinese surnames in pinyin, for citation keys: `\cite` takes only ASCII in every engine. */
const TABLE =
  "Zhao赵趙肇 Qian钱錢 Sun孙孫 Li李黎厉厲利栗郦 Zhou周 Wu吴吳武伍邬鄔乌烏巫 Zheng郑鄭 Wang王汪 Feng冯馮封丰凤 Chen陈陳谌 Chu褚楚储 Wei卫衛魏韦韋 Jiang蒋蔣姜江 Shen沈申 Han韩韓 Yang杨楊羊阳 Zhu朱祝竺诸 Qin秦覃 You尤游 Xu许許徐胥 He何贺賀和赫 Lv吕呂 Shi施石史时師师 Zhang张張章 Kong孔 Cao曹 Yan严嚴颜顏闫閆阎燕晏言 Hua华華花滑 Jin金靳晋 Tao陶 Qi戚齐齊祁 Xie谢謝解 Zou邹鄒 Yu喻于余俞虞郁尉 Bai白柏 Shui水 Dou窦竇 Yun云雲 Su苏蘇宿 Pan潘 Ge葛戈盖 Xi奚席习 Fan范樊 Peng彭 Lang郎 Lu鲁魯陆陸卢盧路逯芦 Chang常昌 Ma马馬麻 Miao苗缪 Fang方房 Ren任 Yuan袁元苑 Liu柳刘劉 Bao鲍鮑包 Tang唐汤湯 Fei费費 Lian廉连連 Cen岑 Xue薛 Lei雷 Ni倪 Teng滕 Yin殷尹阴印 Luo罗羅骆駱洛 Bi毕畢 Hao郝 An安 Le乐 Fu傅付符伏 Pi皮 Bian卞边邊 Kang康 Bu卜 Gu顾顧古谷 Meng孟蒙 Ping平 Huang黄黃 Mu穆牧慕 Xiao萧蕭肖 Yao姚 Shao邵 Mao毛茅 Di狄邸 Mi米糜 Ming明 Zang臧 Ji计計季纪紀吉冀姬嵇籍 Cheng成程 Dai戴代 Tan谈談谭譚檀 Song宋 Pang庞龐逄 Xiong熊 Shu舒束 Qu屈曲瞿 Xiang项項向相 Dong董东東 Liang梁 Du杜 Ruan阮 Lan蓝藍兰蘭 Min闵閔 Jia贾賈 Lou娄婁楼樓 Tong童佟仝 Guo郭 Mei梅 Sheng盛 Lin林蔺 Diao刁 Zhong钟鍾鐘仲 Qiu邱丘裘仇 Gao高 Xia夏 Cai蔡 Tian田 Hu胡扈 Ling凌令 Huo霍 Wan万萬 Zhi支 Ke柯 Guan管关關官 Mo莫 Jing经景荆井 Qiao乔喬谯 Xing邢 Pei裴 Weng翁 Xun荀 Rong荣榮容戎 Gan甘干 Hou侯 Ban班 Gong宫龚龔巩弓公 Ning宁寧 Ju鞠巨居 Bing邴 Song松 Duan段 Wen温溫文闻聞 Zhuang庄莊 Chai柴 Mu牟 Xian冼咸 Ying应應 Zong宗 Ding丁 Xuan宣 Deng邓鄧 Hang杭 Hong洪 Zuo左 Cui崔 Niu钮牛 Ou欧歐区區 Sha沙 Yue岳 Shuai帅 Kuang匡邝鄺况 Shang尚商 Chi迟池 Gou苟勾 Ye叶葉 Nie聂聶 Zeng曾 Tu涂屠 Lai赖賴 Zhan詹占战 Mu木 Liao廖 Xin辛 Kan阚 Na那 Jian简簡蹇 Rao饶饒 Sang桑 Gui桂 Che车車 Ai艾 Ao敖 Bie别 Shan单單 Zha查 Leng冷 Ha哈 Hai海 Quan全权 Ouyang欧阳歐陽 Sima司马司馬 Shangguan上官 Zhuge诸葛諸葛 Huangfu皇甫 Murong慕容 Linghu令狐 Situ司徒 Xiahou夏侯 Dongfang东方東方 Gongsun公孙公孫 Zhangsun长孙長孫 Yuwen宇文 Duanmu端木 Dugu独孤獨孤 Nangong南宫南宮";

const SINGLE = new Map<string, string>();
const DOUBLE = new Map<string, string>();
for (const item of TABLE.split(" ")) {
  const [, latin, characters] = /^([A-Za-z]+)(.+)$/u.exec(item)!;
  // The two-character surnames stand at the end, from Ouyang on.
  if (DOUBLE.size || latin === "Ouyang")
    for (let i = 0; i < characters!.length; i += 2)
      DOUBLE.set(characters!.slice(i, i + 2), latin!);
  else
    for (const character of characters!)
      if (!SINGLE.has(character)) SINGLE.set(character, latin!);
}

/** The surname a name written in Chinese starts with; null for another name. */
export function surnameInLatin(name: string): string | null {
  if (!/^\p{Script=Han}/u.test(name)) return null;
  return DOUBLE.get(name.slice(0, 2)) ?? SINGLE.get(name[0]!) ?? null;
}
