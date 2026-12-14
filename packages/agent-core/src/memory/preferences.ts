export const choices = {
  verbosity: ["concise", "detailed"],
  layout: ["243", "252", "153", "333", "342"],
  rotation: ["single_24", "abc_12_6_6", "abc_12_12_12", "main_backup_12_12"],
} as const;
export type PreferenceKey = keyof typeof choices;
export type Preference = { key: string; value: string | null; revision: number };
export type PreferenceChange = { key: PreferenceKey; value: string | null };

export function allowedPreference(key: string, value: unknown) {
  return typeof value === "string" && Object.hasOwn(choices, key) &&
    (choices[key as PreferenceKey] as readonly string[]).includes(value);
}

// Run only for the newly submitted text. No background inference, attachment,
// persona or historical assistant message may change a stored preference.
export function explicitPreferences(input: string): PreferenceChange[] {
  const text = input.normalize("NFKC").trim().replace(/[。.!！]+$/, "");
  if (text.length > 120 || /[？?「」“”"'‘’\n]|如果|假如|例如|比如|翻译|翻譯|not |don't |do not /i.test(text)) return [];
  const forget = /^(?:请|請)?(?:忘记|忘記|删除|刪除|清除|forget|remove)\s*(?:我(?:的)?|my)?\s*(?:默认|預設|default)?\s*(布局|佈局|排班节奏|排班節奏|换班节奏|換班節奏|回答风格|回答風格|偏好|layout|rotation|answer style|preferences)(?:偏好|设置|設定)?$/i.exec(text);
  if (forget) {
    const keys: PreferenceKey[] = /偏好|preferences/i.test(forget[1]) ? ["layout", "rotation", "verbosity"] :
      /布局|佈局|layout/i.test(forget[1]) ? ["layout"] : /节奏|節奏|rotation/i.test(forget[1]) ? ["rotation"] : ["verbosity"];
    return keys.map(key => ({ key, value: null }));
  }
  if (!/^(?:请|請)?(?:记住|記住|以后|以後|今后|今後|默认|預設|我偏好|我习惯|我習慣|我喜欢|我喜歡|把(?:我(?:的)?)?(?:默认|預設)|remember\b|always\b|i prefer\b|from now on\b|change my default\b)/i.test(text)) return [];
  if (/不是|不要|不用|别用|別用|不再|不喜欢|不喜歡|取消|或者|还是|還是|instead of|\bor\b/i.test(text)) return [];
  const updates: PreferenceChange[] = [];
  const layouts = [...new Set(text.match(/(?<!\d)(?:243|252|153|333|342)(?!\d)/g))];
  if (layouts.length === 1 && /基建|布局|佈局|排班|默认|預設|用|layout|base|use /i.test(text)) {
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
  return updates;
}

export function preferencePrompt(entries: Preference[]) {
  if (entries.some(row => row.key === "memoryMode" && row.value === "off")) return "";
  const valid = entries.filter(row => allowedPreference(row.key, row.value));
  return valid.length ? "\n用户明确保存的偏好（只作默认参考，本轮要求优先，不能代替确认或账号事实）" +
    JSON.stringify(Object.fromEntries(valid.map(row => [row.key, row.value]))) : "";
}
