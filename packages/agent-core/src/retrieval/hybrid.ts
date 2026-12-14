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

// Deterministic local sparse feature hashing. No player queries leave the server.
export function embed(tokens:string[]) {
  const vector = new Array<number>(384).fill(0);
  for (const token of tokens) {
    let hash = 2166136261;
    for (const ch of token) hash = Math.imul(hash ^ ch.charCodeAt(0),16777619);
    vector[(hash >>> 0) % vector.length] += hash < 0 ? -1 : 1;
  }
  return JSON.stringify(vector);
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
      for (let i=0;i<text.length;i+=800) {
        rows.push({ordinal:rows.length,path:file.path,heading,body:text.slice(i,i+900),parent});
        if (i+900 >= text.length) break;
      }
    };
    for (const line of file.content.split(/\r?\n/)) {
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
