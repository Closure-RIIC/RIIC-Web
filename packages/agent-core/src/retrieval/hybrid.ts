export type Document = { path:string; content:string };
export type Hit = { ordinal:number; path:string; heading:string; body:string; parent:string };

export function terms(text:string) {
  const tokens:string[] = [];
  for (const [word] of text.normalize("NFKC").toLowerCase().matchAll(/\p{Script=Han}+|[a-z0-9]+/gu)) {
    if (!/\p{Script=Han}/u.test(word)) tokens.push(word.slice(0,100));
    else {
      const chars = [...word];
      if (chars.length < 2) tokens.push(word);
      else for (let i=1;i<chars.length;i++) tokens.push(chars[i-1] + chars[i]);
    }
  }
  return tokens;
}

export type Encoder = {
  id: string;
  encode(texts: string[], type: "query" | "document"): Promise<number[][]>;
};

export function vectorLiteral(vector: number[]) {
  if (!Array.isArray(vector) || vector.length !== 512 || !vector.every(Number.isFinite)) {
    throw new Error("Invalid semantic vector");
  }
  const rounded = vector.map(Math.fround);
  if (!rounded.every(Number.isFinite) || !rounded.some(value => value !== 0)) throw new Error("Invalid semantic vector");
  return JSON.stringify(rounded);
}

type Section = {
  level: number;
  title: string;
  heading: string;
  text: string;
  parent?: Section;
  children: Section[];
};

function markdownSections(file: Document) {
  const first: Section = { level: 0, title: "", heading: file.path, text: "", children: [] };
  const sections = [first];
  const stack: Section[] = [];
  let buffer: string[] = [];
  let fence = "";
  const flush = () => {
    (stack.at(-1) ?? first).text = buffer.join("\n").trim();
    buffer = [];
  };
  const markdown = file.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  for (const line of markdown.split(/\r?\n/)) {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker) fence = fence ? (marker === fence ? "" : fence) : marker;
    const title = !fence && /^(#{1,6})\s+(.+)$/.exec(line);
    if (!title) { buffer.push(line); continue; }
    flush();
    const level = title[1].length;
    while (stack.length && stack[stack.length-1].level >= level) stack.pop();
    const parent = stack.at(-1);
    const heading = parent ? parent.heading + " / " + title[2] : title[2];
    const section: Section = { level, title: title[2], heading, text: "", parent, children: [] };
    parent?.children.push(section);
    stack.push(section);
    sections.push(section);
  }
  flush();
  return sections;
}

const PARENT_CHARS = 1200;
const OMITTED = "\n[…]\n";
const QUALIFIER_HEADING = /^(?:适用(?:前提|条件|范围)?|前提|限制|例外|注意(?:事项)?|条件)(?=$|[\s：:（(])/u;

function parentExcerpt(section: Section) {
  const parts: string[] = [];
  for (let ancestor = section.parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.text) parts.unshift(ancestor.text);
  }
  const qualifiers = [...(section.parent?.children ?? []), ...section.children]
    .filter(child => child !== section && child.text && QUALIFIER_HEADING.test(child.title))
    .slice(0, 4);
  for (const child of qualifiers) parts.push("#".repeat(child.level) + " " + child.title + "\n" + child.text);
  if (parts.join("\n").length <= PARENT_CHARS) return parts.join("\n");
  const perSection = Math.floor((PARENT_CHARS - parts.length + 1) / parts.length);
  return parts.map(text => {
    if (text.length <= perSection) return text;
    const start = Math.ceil((perSection - OMITTED.length) / 2);
    const end = perSection - OMITTED.length - start;
    return text.slice(0, start).trimEnd() + OMITTED + text.slice(-end).trimStart();
  }).join("\n");
}

export function chunks(files:Document[]) {
  const rows:Hit[] = [];
  for (const file of files) {
    if (!file.path.startsWith("docs/") || !file.path.endsWith(".md")) continue;
    for (const section of markdownSections(file)) {
      if (!section.text) continue;
      const parent = parentExcerpt(section);
      for (let i=0;i<section.text.length;i+=320) {
        rows.push({ordinal:rows.length,path:file.path,heading:section.heading,body:section.text.slice(i,i+380),parent});
        if (i+380 >= section.text.length) break;
      }
    }
  }
  return rows;
}

// Resource arrays are reused for an active publication. Keep the parsed
// snapshot only while its owner is reachable. Check the source as well for
// editors reusing the same array with a different order or revised text.
const snapshots = new WeakMap<Document[], { source: Document[]; rows: Hit[] }>();
function snapshotRows(files: Document[]) {
  const cached = snapshots.get(files);
  if (cached && cached.source.length === files.length && cached.source.every((file, index) =>
    file.path === files[index].path && file.content === files[index].content)) return cached.rows;
  const rows = chunks(files);
  snapshots.set(files, { source: files.map(({ path, content }) => ({ path, content })), rows });
  return rows;
}

export function passageCount(files: Document[]) {
  return snapshotRows(files).length;
}

// Ordinals distinguish identical excerpts under repeated headings. Never
// borrow context from another section or trust a stale parent in the index.
export function expandParentPassages(files: Document[], hits: Hit[]) {
  const rows = snapshotRows(files);
  return hits.map(hit => {
    const row = rows[hit.ordinal];
    if (!row || row.path !== hit.path || row.heading !== hit.heading || row.body !== hit.body) {
      throw new Error("Passage does not match the resource snapshot");
    }
    return { ...row };
  });
}

export function fuse(...lists:Hit[][]) {
  const results = new Map<number,{hit:Hit; score:number}>();
  for (const list of lists) list.forEach((hit,index) => {
    const item = results.get(hit.ordinal) ?? {hit,score:0};
    item.score += 1/(61+index);
    results.set(hit.ordinal,item);
  });
  return [...results.values()].sort((a,b)=>b.score-a.score || a.hit.ordinal-b.hit.ordinal).map(item=>item.hit);
}

// Freeze document formatting alongside the embedding model. The path supplies
// a meaningful subject even when the local heading is just "例外".
export function passageText(hit: Hit) {
  const subject = hit.path.split("/").at(-1)?.replace(/\.md$/i, "") ?? "";
  return (subject + " " + hit.heading + "\n" + hit.body).slice(0, 480);
}

// Give a document one extra RRF vote when the query names its subject.
// Require both the leading term and at least half the title. A catalogue
// that mentions a facility in passing should not win by repetition alone.
function titleRanking(hits: Iterable<Hit>, query: string) {
  const tokens = new Set(terms(query));
  const normalized = query.normalize("NFKC").toLowerCase();
  const matches: { hit: Hit; count: number }[] = [];
  for (const hit of hits) {
    const title = hit.path.split("/").at(-1)?.replace(/\.md$/i, "") ?? "";
    const words = [...new Set(terms(title))];
    const count = words.filter(word => tokens.has(word)).length;
    const titleMatch = words.length && tokens.has(words[0]) && count * 2 >= words.length;
    // Skill articles often put the operator in parentheses after the title.
    // Only consider a complete qualifier of the root, never nested mentions.
    const root = hit.heading.split(" / ", 1)[0].normalize("NFKC").toLowerCase();
    const subject = /\(([^()]{2,48})\)$/.exec(root)?.[1].trim();
    const subjectTerms = subject && normalized.includes(subject) ? terms(subject) : [];
    // Prefer a complete name over equally many partial title terms.
    const qualifier = subjectTerms.length && subjectTerms.every(term => tokens.has(term)) ? subjectTerms.length + 1 : 0;
    if (titleMatch || qualifier) matches.push({ hit, count: (titleMatch ? count : 0) + qualifier });
  }
  return matches.sort((a, b) => b.count - a.count).map(item => item.hit);
}

export function distinctPassages(lists: Hit[][], limit = 5, exactPaths: string[] = [], query = "") {
  const best = fuse(...lists);
  const documents = new Map<string, Hit>();
  for (const hit of best) if (!documents.has(hit.path)) documents.set(hit.path, hit);
  // Collapse repeated chunks per ranker before fusing document ranks. A long
  // article gets one vote per source, while the snippet is its strongest hit.
  const ranked = lists.map(list => [...new Set(list.map(hit => hit.path))].map(path => documents.get(path)!));
  if (query) ranked.push(titleRanking(documents.values(), query));
  const exact = new Set(exactPaths);
  const ordered = fuse(...ranked).sort((a, b) => Number(exact.has(b.path)) - Number(exact.has(a.path)));
  // Weak matches in both lists can otherwise crowd out even the strongest
  // single-source result. Reserve slots without reordering the RRF consensus.
  const leaders = new Set(ranked.flatMap(list => list.slice(0, 1)));
  const selected = new Set<Hit>();
  for (const hit of ordered) {
    if (selected.size < limit && (exact.has(hit.path) || leaders.has(hit))) selected.add(hit);
  }
  for (const hit of ordered) {
    if (selected.size >= limit) break;
    selected.add(hit);
  }
  return ordered.filter(hit => selected.has(hit));
}
