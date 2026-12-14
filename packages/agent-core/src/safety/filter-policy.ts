/**
 * Site content policy: bounded literal / `?`-wildcard rules with span-aware allow phrases.
 *
 * The same compiled policy guards all seven pipeline stages (see `FILTER_STAGES`)
 * and the streaming output, where `createFilteredTextBuffer` keeps every possibly
 * incomplete match held (bounded to 32 KB) so a hit split across deltas is still masked.
 */
export type FilterRule = { id: string; text: string; kind: "word" | "pattern"; enabled: boolean };
export type FilterPolicy = { rules: FilterRule[]; allow: string[] };

export const DEFAULT_FILTER_POLICY: FilterPolicy = {
  rules: [
    { id: "riic-filter-probe", text: "RIIC_FILTER_BLOCK_TEST", kind: "word", enabled: true },
    { id: "explicit-csam", text: "未成年人色情", kind: "word", enabled: true },
    { id: "explicit-csam-en", text: "child pornography", kind: "word", enabled: true },
  ],
  allow: [],
};

/** The seven checkpoints every agent turn passes through. */
export const FILTER_STAGES = ["persona", "input", "attachment", "system", "tool_input", "tool_output", "output"] as const;
export type FilterStage = typeof FILTER_STAGES[number];

const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });

export function normalizeFilterText(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/[\u200B-\u200D\u2060\uFEFF]/g, "");
}

export class AgentFilterError extends Error {
  readonly ruleIds: string[];
  readonly stage?: FilterStage;
  constructor(ruleIds: string[] = [], stage?: FilterStage) {
    super("请求包含不允许的内容，请调整后重试。");
    this.name = "AgentFilterError";
    this.ruleIds = ruleIds;
    this.stage = stage;
  }
}

export function parseFilterPolicy(value: unknown): FilterPolicy {
  if (!value || typeof value !== "object") throw new Error("Invalid filter policy");
  const input = value as FilterPolicy;
  if (!Array.isArray(input.rules) || input.rules.length > 500 || !Array.isArray(input.allow) || input.allow.length > 200) throw new Error("Filter policy is too large");
  const ids = new Set<string>();
  for (const rule of input.rules) {
    if (!rule || typeof rule.id !== "string" || !/^[a-z0-9_-]{1,64}$/i.test(rule.id) || ids.has(rule.id)
      || typeof rule.text !== "string" || !normalizeFilterText(rule.text).trim() || rule.text.length > 128
      || !["word", "pattern"].includes(rule.kind) || typeof rule.enabled !== "boolean") throw new Error("Invalid filter rule");
    // Pattern syntax deliberately has only '?' (one character), never unbounded regex.
    if (rule.kind === "pattern" && (/[\]{}()*+|\\^$[]/.test(rule.text) || !rule.text.replaceAll("?", "").trim())) throw new Error("Patterns support literals and ? only");
    ids.add(rule.id);
  }
  for (const word of input.allow) if (typeof word !== "string" || !word.trim() || word.length > 128) throw new Error("Invalid allow phrase");
  return structuredClone(input);
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Secondary guard options for the gateway (allow phrases need span-aware evaluation here). */
export function gatewayFilterOptions(policy: FilterPolicy) {
  const rules = policy.allow.length ? [] : policy.rules.filter(rule => rule.enabled);
  return {
    action: "reject", check: "all", message: "Content rejected by site policy.",
    words: rules.filter(rule => rule.kind === "word").map(rule => rule.text),
    patterns: rules.filter(rule => rule.kind === "pattern").map(rule => rule.text.split("?").map(escapeRegex).join("[\\s\\S]")),
  };
}

export type FilterHit = { id: string; start: number; end: number };

export function compileFilterPolicy(value: unknown) {
  const policy = parseFilterPolicy(value);
  const rules = policy.rules.filter(rule => rule.enabled).map(rule => ({
    id: rule.id,
    regex: new RegExp(rule.kind === "pattern"
      ? normalizeFilterText(rule.text).split("?").map(escapeRegex).join("[\\s\\S]")
      : escapeRegex(normalizeFilterText(rule.text)), "gu"),
  }));
  const allowed = [...new Set(policy.allow.map(normalizeFilterText).filter(Boolean))];
  const maxLength = Math.max(1, ...policy.rules.map(rule => normalizeFilterText(rule.text).length), ...allowed.map(word => word.length));

  function inspect(text: string, allowPrefix = ""): FilterHit[] {
    if (text.length > 1_000_000) throw new Error("Filter text limit exceeded");
    const map: Array<{ start: number; end: number }> = [];
    let normalized = "";
    for (const item of segmenter.segment(text)) {
      if (item.segment.length > 256) throw new Error("Filter grapheme limit exceeded");
      const fragment = normalizeFilterText(item.segment);
      normalized += fragment;
      for (let i = 0; i < fragment.length; i++) map.push({ start: item.index, end: item.index + item.segment.length });
    }
    // At each normalized position, record the farthest end of an allow phrase starting there or earlier.
    const allowEnds = allowed.length ? new Int32Array(normalized.length) : undefined;
    if (allowEnds) {
      const allowText = allowPrefix + normalized;
      for (const word of allowed) {
        for (let at = allowText.indexOf(word); at >= 0; at = allowText.indexOf(word, at + 1)) {
          const start = Math.max(0, at - allowPrefix.length);
          const end = at + word.length - allowPrefix.length;
          if (start < allowEnds.length && end > allowEnds[start]) allowEnds[start] = end;
        }
      }
      for (let i = 1; i < allowEnds.length; i++) allowEnds[i] = Math.max(allowEnds[i], allowEnds[i - 1]);
    }
    const hits: FilterHit[] = [];
    for (const rule of rules) {
      rule.regex.lastIndex = 0;
      for (const match of normalized.matchAll(rule.regex)) {
        const start = match.index; const end = start + match[0].length;
        if (end > (allowEnds?.[start] ?? 0)) hits.push({ id: rule.id, start: map[start].start, end: map[end - 1].end });
      }
    }
    return hits.sort((a, b) => a.start - b.start || b.end - a.end);
  }

  function mask(text: string) {
    const hits = inspect(text); let out = ""; let offset = 0;
    for (const hit of hits) { if (hit.end <= offset) continue; out += text.slice(offset, Math.max(offset, hit.start)) + "***"; offset = hit.end; }
    return { text: out + text.slice(offset), ruleIds: [...new Set(hits.map(hit => hit.id))] };
  }

  return {
    policy, maxLength, inspect, mask,
    assert(text: string, stage?: FilterStage) {
      const hits = inspect(text);
      if (hits.length) throw new AgentFilterError([...new Set(hits.map(hit => hit.id))], stage);
    },
  };
}
export type CompiledFilter = ReturnType<typeof compileFilterPolicy>;

const FILTER_WINDOW = 2_048;
/** Max raw text held while a match may still be incomplete (the "32 KB" streaming window). */
export const FILTER_PENDING_LIMIT = 32_768;
const FILTER_DELTA_LIMIT = 1_048_576;
const FILTER_RESCAN_LIMIT = 1_048_576;

/** Streaming masker: keep whole graphemes and every possible incomplete match; never flush on abnormal ending. */
export function createFilteredTextBuffer(filter: CompiledFilter, onHit: (ids: string[]) => void = () => {}) {
  let pending = "";
  let allowPrefix = "";
  let rescanWork = 0;
  const allowLookbehind = filter.policy.allow.length ? filter.maxLength - 1 : 0;
  const discard = () => { pending = ""; allowPrefix = ""; rescanWork = 0; };

  function drain(final: boolean, retained: number, ruleIds: Set<string>) {
    const segments = segmenter.segment(pending);
    let boundary = pending.length;
    if (!final) {
      let kept = 0;
      while (boundary > 0 && kept < filter.maxLength + 2) {
        const item = segments.containing(boundary - 1)!;
        kept += normalizeFilterText(item.segment).length;
        boundary = item.index;
      }
    }
    // Work backwards: moving the boundary for one hit may expose an overlap with an earlier one.
    const hits = filter.inspect(pending, allowPrefix);
    for (let i = hits.length - 1; i >= 0; i--) {
      const hit = hits[i];
      if (hit.start < boundary && hit.end > boundary) boundary = hit.start;
    }
    let text = ""; let offset = 0;
    for (const hit of hits) {
      if (hit.end > boundary) continue;
      ruleIds.add(hit.id);
      if (hit.end <= offset) continue;
      text += pending.slice(offset, Math.max(offset, hit.start)) + "***"; offset = hit.end;
    }
    text += pending.slice(offset, boundary);
    // A later hit may still be exempted by an allow phrase that began in emitted text.
    if (allowLookbehind && boundary) {
      let suffix = "";
      for (let at = boundary; at > 0 && suffix.length < allowLookbehind;) {
        const item = segments.containing(at - 1)!;
        suffix = normalizeFilterText(item.segment) + suffix;
        at = item.index;
      }
      allowPrefix = (allowPrefix + suffix).slice(-allowLookbehind);
    }
    pending = pending.slice(boundary);
    if (pending.length > FILTER_PENDING_LIMIT) throw new Error("Filter buffer limit exceeded");
    rescanWork = Math.max(0, rescanWork + Math.max(0, retained - FILTER_WINDOW) - 8 * boundary);
    if (rescanWork > FILTER_RESCAN_LIMIT) throw new Error("Filter buffer work limit exceeded");
    return text;
  }

  return {
    push(delta: string, final = false) {
      if (!delta && !final) return "";
      try {
        if (delta.length > FILTER_DELTA_LIMIT) throw new Error("Filter delta limit exceeded");
        const ruleIds = new Set<string>();
        let text = "";
        for (let start = 0; start < delta.length; start += FILTER_WINDOW) {
          const end = start + FILTER_WINDOW;
          const retained = pending.length;
          pending += delta.slice(start, end);
          text += drain(final && end >= delta.length, retained, ruleIds);
        }
        if (!delta) text = drain(true, pending.length, ruleIds);
        if (final) discard();
        if (ruleIds.size) onHit([...ruleIds]);
        return text;
      } catch (error) {
        discard();
        throw error;
      }
    },
    discard,
  };
}
