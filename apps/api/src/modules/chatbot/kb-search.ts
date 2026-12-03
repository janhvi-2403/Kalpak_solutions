/**
 * Finds the help articles that best answer a question. Plain keyword scoring (no paid AI or
 * embeddings): title and company keywords count most, rare words count more than common ones,
 * and simple word endings are ignored ("pumps", "pumping" → "pump").
 */

export interface SearchDoc {
  id: string;
  title: string;
  body: string;
  keywords?: string[];
  /** "product" docs are built from the company's product catalogue */
  kind?: 'article' | 'product';
}

export interface SearchHit {
  doc: SearchDoc;
  score: number;
  matched: string[];
}

const STOPWORDS = new Set(
  (
    'a an and are as at be but by can could do does did for from has have how i if in into is it its me my of on or our ' +
    'please should so that the their them then there these this to us was we were what when where which who why will with ' +
    'would you your hi hello hey sir madam need want help tell know about any some get got am not no yes ok okay thanks thank ' +
    'kya hai ka ki ke ko se mein mera meri'
  ).split(' '),
);

export function stem(word: string): string {
  let w = word;
  for (const suffix of ['ing', 'ed', 'es', 's']) {
    if (w.length > suffix.length + 3 && w.endsWith(suffix)) {
      w = w.slice(0, -suffix.length);
      break;
    }
  }
  return w;
}

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= 2 && !STOPWORDS.has(w)).map(stem);
}

/** The paragraph of the article that best matches the question (for short answers). */
export function bestExcerpt(body: string, query: string, max = 700): string {
  const q = new Set(tokenize(query));
  const paragraphs = body
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) return '';
  let best = paragraphs[0]!;
  let bestScore = -1;
  for (const p of paragraphs) {
    const score = tokenize(p).filter((t) => q.has(t)).length;
    if (score > bestScore) {
      best = p;
      bestScore = score;
    }
  }
  // Short articles: show the whole thing
  const whole = paragraphs.join('\n\n');
  const text = whole.length <= max ? whole : best;
  return text.length <= max ? text : `${text.slice(0, max).replace(/\s+\S*$/, '')}…`;
}

export function searchDocs(query: string, docs: SearchDoc[], limit = 3): SearchHit[] {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0 || docs.length === 0) return [];

  const indexed = docs.map((doc) => ({
    doc,
    title: new Set(tokenize(doc.title)),
    keywords: new Set((doc.keywords ?? []).flatMap((k) => tokenize(k))),
    body: tokenize(doc.body),
  }));
  const df = new Map<string, number>();
  for (const d of indexed) {
    for (const t of new Set([...d.title, ...d.keywords, ...d.body])) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const n = indexed.length;
  const idf = (t: string) => Math.log(1 + (n + 1) / ((df.get(t) ?? 0) + 0.5));

  const hits: SearchHit[] = [];
  for (const d of indexed) {
    const bodyCounts = new Map<string, number>();
    for (const t of d.body) bodyCounts.set(t, (bodyCounts.get(t) ?? 0) + 1);
    let score = 0;
    const matched: string[] = [];
    for (const t of terms) {
      let s = 0;
      if (d.keywords.has(t)) s += 4;
      if (d.title.has(t)) s += 3;
      const c = bodyCounts.get(t) ?? 0;
      if (c > 0) s += Math.min(2, 0.8 + 0.4 * Math.log(c));
      if (s > 0) {
        score += s * idf(t);
        matched.push(t);
      }
    }
    if (score === 0) continue;
    // Share of the question covered: "pump noise" matching both words beats matching one
    score *= 0.5 + 0.5 * (matched.length / terms.length);
    if (d.doc.kind === 'product') score *= 0.8;
    hits.push({ doc: d.doc, score: Math.round(score * 100) / 100, matched });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Good enough to answer without a person? (tuned so one shared common word is not enough) */
export function isConfident(hit: SearchHit | undefined, query: string): boolean {
  if (!hit) return false;
  const terms = new Set(tokenize(query));
  const coverage = hit.matched.length / Math.max(1, terms.size);
  return hit.score >= 4 && (coverage >= 0.5 || hit.matched.length >= 2);
}
