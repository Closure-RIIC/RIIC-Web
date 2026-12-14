// Vocabulary expansion only. Canonical operators and combinations continue
// to come from the published disambiguation dictionary, never from this list.
const vocabulary: [RegExp, string][] = [
  [/小飞机|小飛機|无人机|無人機|drone/i, "无人机 加速"],
  [/指挥中心|指揮中心|中樞|control cent(?:er|re)/i, "控制中枢"],
  [/加工|副产物|副產物|额外掉落|額外掉落|byproduct/i, "加工站 副产物"],
  [/专[一二三123]|專[一二三123]|专精|專精|mastery/i, "训练室 专精训练"],
  [/公招|招聘标签|招募標籤|recruitment/i, "公开招募"],
  [/好感度|好感|信賴|trust/i, "信赖值"],
  [/休息区|休息區|dormitor/i, "宿舍 心情恢复"],
  [/贸易所|貿易站|trading post/i, "贸易站"],
  [/工厂|工廠|製造站|factory/i, "制造站"],
  [/供电|发电厂|發電廠|power plant/i, "发电站"],
  [/龙门币|龍門幣|\bLMD\b/i, "龙门币 订单"],
  [/经验书|经验卡|經驗書|battle record/i, "作战记录"],
  [/搓玉|合成玉|orundum/i, "源石碎片 合成玉"],
  [/换人|輪班|排班表|rotation/i, "换班 排班"],
];

export function expandTerms(text: string) {
  const related = vocabulary.filter(([pattern]) => pattern.test(text)).map(([, term]) => term);
  return [text, ...related].join(" ").slice(0, 400);
}
