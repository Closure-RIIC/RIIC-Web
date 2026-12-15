// Search vocabulary only. Never use localized text to resolve a named
// operator, a combination, or a document path. Those come from the published
// disambiguation dictionary.
const vocabulary: [RegExp, string][] = [
  [/小飞机|小飛機|无人机|無人機|\bdrones?\b/i, "无人机 加速"],
  [/指挥中心|指揮中心|中樞|\bcontrol cent(?:er|re)\b/i, "控制中枢"],
  [/加工|副产物|副產物|额外掉落|額外掉落|\b(?:workshop|by-?products?)\b/i, "加工站 副产物"],
  [/专[一二三123]|專[一二三123]|专精|專精|訓練室|\b(?:mastery|training room)\b/i, "训练室 专精训练"],
  [/公招|招聘标签|招募標籤|\brecruitment\b/i, "公开招募"],
  [/好感度|好感|信賴|\btrust\b/i, "信赖值"],
  [/休息区|休息區|心情恢復|\b(?:dormitor(?:y|ies)|morale)\b/i, "宿舍 心情恢复"],
  [/贸易所|貿易站|\btrading posts?\b/i, "贸易站"],
  [/工厂|工廠|製造站|\bfactor(?:y|ies)\b/i, "制造站"],
  [/供电|发电厂|發電廠|發電站|\bpower plants?\b/i, "发电站"],
  [/接待(?:室|人[员員])|會客室|[线線]索|\b(?:reception room|clues?)\b/i, "会客室 线索搜集"],
  [/辦公室|人脉资源|人脈資源|\boffice\b/i, "办公室 人脉资源"],
  [/回收站|廢料|\brecycling station\b/i, "回收站"],
  [/活動室|\bactivity room\b/i, "活动室"],
  [/龙门币|龍門幣|\bLMD\b/i, "龙门币 订单"],
  [/经验书|经验卡|經驗書|\bbattle records?\b/i, "作战记录"],
  [/搓玉|合成玉|\borundum\b/i, "源石碎片 合成玉"],
  [/赤金|金条|金條|\b(?:pure gold|gold bars?)\b/i, "赤金 生产"],
  [/訂單|\borders?\b/i, "订单 贸易站"],
  [/信用點|好友商店|\bcredits?\b/i, "信用 商店"],
  [/建材|基建建設|\b(?:building materials|base construction)\b/i, "基建 建设"],
  [/换人|輪班|排班表|\b(?:rotation|shift changes?)\b/i, "换班 排班"],
  [/補位|补位|單掛|单挂|單走|单走|(?:單獨|单独|獨立|独立)(?:上[场場崗岗]|[值上]班|進駐|进驻)|\b(?:factory fillers?|solo operators?)\b/i, "散件 空位"],
  [/自動輪換|\bautomatic rotation\b/i, "自动轮换"],
];

export function expandTerms(text: string) {
  const normalized = text.normalize("NFKC");
  const related = vocabulary.filter(([pattern]) => pattern.test(normalized)).map(([, term]) => term);
  return [normalized, ...related].join(" ").slice(0, 400);
}

/** Localized names are extra search tokens, never document routes or operator IDs.
 * Build once from the host's catalogue. Prefer longer forms such as alters.
 */
export function operatorSearchTerms(names: Readonly<Record<string, readonly string[]>>) {
  const dictionary = new Map<string, string | null>();
  for (const [canonical, aliases] of Object.entries(names)) {
    // Consume the full canonical name as well, so its suffix cannot be
    // mistaken for a localized alias of a different operator.
    for (const raw of [canonical, ...aliases]) {
      const alias = raw.normalize("NFKC").trim();
      if (alias.length < (/\p{Script=Han}/u.test(alias) ? 2 : 4)) continue;
      if (dictionary.has(alias) && dictionary.get(alias) !== canonical) dictionary.set(alias, null);
      else dictionary.set(alias, canonical);
    }
  }
  const alternatives = [...dictionary.keys()].sort((a, b) => b.length - a.length)
    .map(alias => alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!alternatives.length) return () => [];
  const word = "[\\p{Script=Latin}\\p{N}_]";
  const localized = new RegExp("(?<!" + word + ")(?:" + alternatives.join("|") + ")(?!" + word + ")", "gu");
  return (query: string) => {
    const text = query.normalize("NFKC");
    const added = new Set<string>();
    for (const [alias] of text.matchAll(localized)) {
      const canonical = dictionary.get(alias);
      if (canonical && !text.includes(canonical)) added.add(canonical);
      if (added.size === 8) break;
    }
    return [...added];
  };
}
