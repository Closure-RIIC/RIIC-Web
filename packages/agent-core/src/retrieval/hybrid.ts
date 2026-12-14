export type Document = { path:string; content:string };
export type Hit = { ordinal:number; path:string; heading:string; body:string; parent:string };

export function terms(text:string) {
  const tokens:string[] = [];
  for (const [word] of text.normalize("NFKC").toLowerCase().matchAll(/\p{Script=Han}+|[a-z0-9]+/gu)) {
    if (!/\p{Script=Han}/u.test(word) || word.length < 2) tokens.push(word.slice(0,100));
    else for (let i=1;i<word.length;i++) tokens.push(word.slice(i-1,i+1));
  }
  return tokens;
}

export type Encoder = {
  id: string;
  encode(texts: string[], type: "query" | "document"): Promise<number[][]>;
};

export function vectorLiteral(vector: number[]) {
  if (vector.length !== 512 || !vector.every(Number.isFinite) || !vector.some(value => value !== 0)) {
    throw new Error("Invalid semantic vector");
  }
  return JSON.stringify(vector.map(Math.fround));
}

export function chunks(files:Document[]) {
  const rows:Hit[] = [];
  for (const file of files) {
    if (!file.path.startsWith("docs/") || !file.path.endsWith(".md")) continue;
    const stack:{ level:number; title:string; intro:string }[] = [];
    let buffer:string[] = [];
    let fence = "";
    const flush = () => {
      const text = buffer.join("\n").trim();
      buffer = [];
      if (!text) return;
      const current = stack.at(-1);
      if (current) current.intro = text.slice(0,400);
      const parent = stack.slice(0,-1).map(s=>s.intro).filter(Boolean).join("\n").slice(-700);
      const heading = stack.map(s=>s.title).join(" / ") || file.path;
      for (let i=0;i<text.length;i+=320) {
        rows.push({ordinal:rows.length,path:file.path,heading,body:text.slice(i,i+380),parent});
        if (i+380 >= text.length) break;
      }
    };
    const markdown = file.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
    for (const line of markdown.split(/\r?\n/)) {
      const marker = /^\s*(```|~~~)/.exec(line)?.[1];
      if (marker) fence = fence ? (marker === fence ? "" : fence) : marker;
      const title = !fence && /^(#{1,6})\s+(.+)$/.exec(line);
      if (!title) { buffer.push(line); continue; }
      flush();
      const level=title[1].length;
      while (stack.length && stack[stack.length-1].level >= level) stack.pop();
      stack.push({level,title:title[2],intro:""});
    }
    flush();
  }
  return rows;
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

export function distinctPassages(lists: Hit[][], limit = 5) {
  const best = fuse(...lists);
  const documents = new Map<string, Hit>();
  for (const hit of best) if (!documents.has(hit.path)) documents.set(hit.path, hit);
  // Collapse repeated chunks per ranker before fusing document ranks. A long
  // article gets one vote per source, while the snippet is its strongest hit.
  const ranked = lists.map(list => [...new Set(list.map(hit => hit.path))].map(path => documents.get(path)!));
  return fuse(...ranked).slice(0, limit);
}
