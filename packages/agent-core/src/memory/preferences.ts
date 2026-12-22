export const choices = {
  verbosity: ["concise", "detailed"],
  layout: ["243", "252", "153", "333", "342"],
  rotation: ["single_24", "abc_12_6_6", "abc_12_12_12", "main_backup_12_12"],
  daily_login_frequency: ["1", "2", "3", "4"],
  allow_two_power_plant: ["yes", "no"],
  orundum_farming: ["yes", "no"],
  schedule_focus: ["convenience", "production"],
} as const;
export type PreferenceKey = keyof typeof choices;
export type Preference = { key: string; value: string | null; revision: number;
  scope?: "user" | "role"; category?: string; source?: "explicit" | "inferred";
  confidence?: number; deleted?: boolean; updatedAt?: string };
export type PreferenceChange = { key: PreferenceKey; value: string | null };
export const preferenceKeys = Object.keys(choices) as PreferenceKey[];
export function preferenceCategory(key: string) {
  if (key === "verbosity") return "style_preference";
  if (key === "memoryMode") return "settings";
  if (key === "orundum_farming") return key;
  if (key === "layout" || key === "allow_two_power_plant") return "layout_preference";
  return "schedule_habit";
}
export function isUserPreference(key: string) {
  return key === "verbosity" || key === "memoryMode";
}

export function allowedPreference(key: string, value: unknown) {
  return typeof value === "string" && Object.hasOwn(choices, key) &&
    (choices[key as PreferenceKey] as readonly string[]).includes(value);
}

function forgetPreferences(text: string): PreferenceKey[] {
  const command = /^(?:请|請)?(?:忘记|忘記|删除|刪除|清除|forget\b|remove\b)\s*(.*)$/i.exec(text);
  if (!command) return [];
  const subject = command[1].toLowerCase()
    .replace(/^(?:all\s+)?(?:我(?:的)?|my\b)?\s*(?:全部|所有|all\b)?\s*(?:默认|預設|长期|長期|default\b)?\s*/, "");
  if (/^(?:偏好|偏好设置|偏好設定|preferences)$/.test(subject)) return preferenceKeys;
  const key = subject.replace(/\s*(?:偏好|设置|設定|preference)$/, "");
  if (/^(?:布局|佈局|layout)$/.test(key)) return ["layout", "allow_two_power_plant"];
  if (/^(?:排班节奏|排班節奏|换班节奏|換班節奏|rotation)$/.test(key)) return ["rotation", "daily_login_frequency"];
  if (/^(?:回答风格|回答風格|answer style)$/.test(key)) return ["verbosity"];
  if (/^(?:每日|每天)?(?:上[线線]|登录|登入)(?:次数|次數|频率|頻率|习惯|習慣)$|^(?:daily )?login frequency$/.test(key)) return ["daily_login_frequency"];
  if (/^(?:[两兩二2](?:座)?(?:发电|發電)站?|two power plants?)$/.test(key)) return ["allow_two_power_plant"];
  if (/^(?:搓玉|orundum farming)$/.test(key)) return ["orundum_farming"];
  if (/^(?:排班目标|排班目標|排班侧重|排班側重|schedule focus)$/.test(key)) return ["schedule_focus"];
  return [];
}

export function requestsMemoryWrite(input: string) {
  return /^(?:(?:请|請)?(?:重新|再次)?(?:记住|記住)|(?:please )?remember\b)/i.test(input.normalize("NFKC").trim());
}

// Run only for the newly submitted text. No background inference, attachment,
// persona or historical assistant message may change a stored preference.
export function explicitPreferences(input: string): PreferenceChange[] {
  const text = input.normalize("NFKC").trim().replace(/[。.!！]+$/, "");
  if (text.length > 120 || /[？?「」“”"'‘’\n]|如果|假如|例如|比如|翻译|翻譯|not |don't |do not /i.test(text)) return [];
  const forget = forgetPreferences(text);
  if (forget.length) return forget.map(key => ({ key, value: null }));
  // Reject uncertain, third-person and negative instructions before matching
  // a positive substring. Explicit "不接受"/"不允许" remain valid constraints.
  if (/不是|不一定|不(?:再|要|用|想|需要|喜欢|喜歡|拒绝|拒絕|偏好|倾向|傾向|优先|優先)|别用|別用|取消|或者|还是|還是|可能|也许|也許|偶尔|偶爾|朋友|别人|別人|这次|這次|instead of|\b(?:or|maybe|sometimes|if|unless|might|never)\b/i.test(text)) return [];
  const stable = /^(?:我)?(?:平时|平時|平常|通常|一向|长期|長期|每天|每日)|^(?:i )?(?:usually|normally|every day)\b/i;
  if (stable.test(text)) return stablePreferences(text);
  if (!requestsMemoryWrite(text) && !/^(?:请|請)?(?:以后|以後|今后|今後|默认|預設|我偏好|我习惯|我習慣|我喜欢|我喜歡|把(?:我(?:的)?)?(?:默认|預設)|always\b|i prefer\b|from now on\b|change my default\b)/i.test(text)) return [];
  const updates: PreferenceChange[] = [];
  const layouts = [...new Set(text.match(/(?<!\d)(?:243|252|153|333|342)(?!\d)/g))];
  if (layouts.length === 1 && !/\d\s*(?:个|個|名|次|位|份|枚|件|级|級|本|张|張|operators?)/i.test(text) && /基建|布局|佈局|排班|默认|預設|用|layout|base|use /i.test(text)) {
    updates.push({ key: "layout", value: layouts[0] });
  }
  const concise = /简短|簡短|简洁|簡潔|精简|精簡|简明|簡明|concise|brief|short answers/i.test(text);
  const detailed = /详细|詳細|详尽|詳盡|展开讲|展開講|detailed|in detail/i.test(text);
  if (concise !== detailed && /回答|回复|回覆|说|說|解释|解釋|风格|風格|answer|response|reply|replies/i.test(text)) {
    updates.push({ key: "verbosity", value: concise ? "concise" : "detailed" });
  }
  const rotation = [
    ["single_24", /单班|單班|single[_ ]24|single shift/i],
    ["abc_12_6_6", /12[/_-]6[/_-]6/],
    ["abc_12_12_12", /12[/_-]12[/_-]12/],
    ["main_backup_12_12", /主备|主備|main.backup/i],
  ] as const;
  const matches = rotation.filter(([, pattern]) => pattern.test(text));
  if (matches.length === 1) updates.push({ key: "rotation", value: matches[0][0] });
  updates.push(...stablePreferences(text));
  return updates;
}

function stablePreferences(text: string): PreferenceChange[] {
  const changes: PreferenceChange[] = [];
  const numbers: Record<string, string> = {
    一: "1", 二: "2", 两: "2", 兩: "2", 三: "3", 四: "4",
    once: "1", twice: "2", "three times": "3", "four times": "4",
  };
  for (const clause of text.split(/[，,。；;]/)) {
    const login = /(?:每天|每日)(?:最多|只|至多)?(?:上[线線]|登录|登入)\s*([一二两兩三四1-4])\s*次|(?:每天|每日)(?:最多|只|至多)?\s*([一二两兩三四1-4])\s*次(?:上[线線]|登录|登入)|\blog in (once|twice|three times|four times) (?:a day|daily|every day)\b/gi;
    for (const match of clause.matchAll(login)) {
      const frequency = (match[1] ?? match[2] ?? match[3]).toLowerCase();
      changes.push({ key: "daily_login_frequency", value: numbers[frequency] ?? frequency });
    }
    const power = /(不?(?:接受|允许|允許)|拒绝|拒絕)(?:使用)?[两兩二2](?:座)?(?:发电|發電)|\b(accept|allow|reject) two power plants\b/gi;
    for (const match of clause.matchAll(power)) {
      changes.push({ key: "allow_two_power_plant", value: /^(?:不|拒|reject)/i.test(match[0]) ? "no" : "yes" });
    }
    const farming = /不搓玉|拒绝搓玉|拒絕搓玉|不?(?:偏好|习惯|習慣|接受)搓玉|\b(?:farm|avoid farming) orundum\b/gi;
    for (const match of clause.matchAll(farming)) {
      changes.push({ key: "orundum_farming", value: /^(?:不|拒|avoid)/i.test(match[0]) ? "no" : "yes" });
    }
    const focus = /(?:倾向|傾向|偏好|优先|優先|更看重)(?:排班)?(省心|极限产出|極限產出)|\bprefer (convenience|maximum production)\b/gi;
    for (const match of clause.matchAll(focus)) {
      changes.push({ key: "schedule_focus", value: /省心|convenience/i.test(match[0]) ? "convenience" : "production" });
    }
  }
  return changes.filter(({ key, value }) => changes.every(change => change.key !== key || change.value === value))
    .filter(({ key }, index, all) => all.findIndex(change => change.key === key) === index);
}

/** Repeated personal choices from distinct user turns are weak evidence. */
export function inferredPreferences(current: string, previous: string[]): PreferenceChange[] {
  const observe = (value: string): PreferenceChange[] => {
    const text = value.normalize("NFKC").trim().replace(/[。.!！]+$/, "");
    const layout = /^(?:我这次|我這次|这次我|這次我)(?:想用|选|選|用)\s*(243|252|153|333|342)\s*(?:布局|佈局)?$/.exec(text);
    if (layout) return [{ key: "layout", value: layout[1] }];
    const style = /^(?:这次|這次)(?:请|請)?(简短|簡短|详细|詳細)(?:回答|回复|回覆)$/.exec(text);
    return style ? [{ key: "verbosity", value: /^[简簡]/.test(style[1]) ? "concise" : "detailed" }] : [];
  };
  const evidence = previous.flatMap(observe);
  return observe(current).filter(candidate =>
    evidence.filter(entry => entry.key === candidate.key).length >= 2 &&
    evidence.every(entry => entry.key !== candidate.key || entry.value === candidate.value));
}

export function preferencePrompt(entries: Preference[]) {
  if (entries.some(row => row.key === "memoryMode" && row.value === "off")) return "";
  const valid = entries.filter(row => !row.deleted && allowedPreference(row.key, row.value));
  return valid.length ? "\n长期游戏偏好（本轮要求优先。推荐时说明采用的偏好依据，账号事实以权威快照为准）" +
    JSON.stringify(Object.fromEntries(valid.map(row => [row.key, { value: row.value, source: row.source ?? "explicit" }]))) : "";
}
