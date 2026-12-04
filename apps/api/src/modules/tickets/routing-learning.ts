/**
 * Learning from corrections: when people keep moving automatically routed tickets to the same
 * department, the words those tickets share are good keywords for that department. Kalpak
 * suggests them to the admin (who accepts or dismisses) — the rules improve per company, for
 * free, and stay explainable. Pure functions, no database access.
 */

/** A word must appear in at least this many corrected tickets to be suggested. */
export const MIN_TICKETS_FOR_SUGGESTION = 3;
/** ...and be at least this many times more common in tickets moved to this department than elsewhere. */
const MIN_PRECISION_RATIO = 3;

const STOPWORDS = new Set(
  [
    // English
    'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'had', 'her', 'was', 'one', 'our', 'out', 'has',
    'have', 'him', 'his', 'how', 'its', 'may', 'new', 'now', 'old', 'see', 'two', 'way', 'who', 'did', 'get', 'got', 'let',
    'say', 'she', 'too', 'use', 'this', 'that', 'with', 'from', 'they', 'will', 'would', 'there', 'their', 'what', 'about',
    'which', 'when', 'make', 'like', 'time', 'just', 'know', 'take', 'into', 'your', 'some', 'could', 'them', 'than', 'then',
    'look', 'only', 'come', 'over', 'also', 'back', 'after', 'work', 'first', 'well', 'even', 'want', 'because', 'these',
    'give', 'most', 'very', 'please', 'kindly', 'sir', 'madam', 'hello', 'dear', 'thanks', 'thank', 'regards', 'team',
    'issue', 'problem', 'help', 'need', 'urgent', 'asap', 'today', 'yesterday', 'again', 'since', 'still', 'being', 'been',
    'were', 'does', 'doing', 'done', 'should', 'shall', 'here', 'where', 'why', 'while', 'same', 'other', 'more', 'less',
    'request', 'ticket', 'support', 'service', 'customer', 'company', 'working', 'not', 'cannot', "can't", 'dont', "don't",
    'able', 'unable', 'showing', 'shows', 'getting', 'giving', 'happening', 'happened', 'every', 'day', 'days', 'hours',
    // Hinglish / Marathi in English letters
    'hai', 'hain', 'ho', 'hua', 'hui', 'gaya', 'gayi', 'gaye', 'nahi', 'nahin', 'kar', 'karo', 'kare', 'raha', 'rahi', 'rahe',
    'kya', 'kyu', 'kyon', 'bhi', 'aur', 'par', 'mein', 'mai', 'main', 'hum', 'ham', 'aap', 'apna', 'apne', 'abhi', 'jaldi',
    'baar', 'bar', 'phir', 'fir', 'wala', 'wali', 'kuch', 'koi', 'band', 'chalu', 'ahe', 'nahi', 'kara', 'zala', 'zali',
    'pan', 'ani', 'mala', 'amhi', 'tumhi', 'lavkar', 'parat',
  ].map((w) => w.toLowerCase()),
);

export function tokenize(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}-]+/u)
    .map((w) => w.replace(/^-+|-+$/g, ''))
    .filter((w) => w.length >= 3 && w.length <= 40 && !/^\d+$/.test(w) && !STOPWORDS.has(w));
  return new Set(words);
}

export interface CorrectionRow {
  toDepartmentId: string;
  text: string;
}

export interface KeywordSuggestion {
  departmentId: string;
  departmentName: string;
  keyword: string;
  /** Corrected tickets that contain the word */
  tickets: number;
  /** Another department that already has this keyword (it may be what routed them wrongly) */
  alsoKeywordOf: string | null;
}

export function suggestKeywords(
  corrections: CorrectionRow[],
  departments: Array<{ id: string; name: string; routingKeywords: string[] }>,
  dismissed: string[] = [],
  minTickets = MIN_TICKETS_FOR_SUGGESTION,
): KeywordSuggestion[] {
  const deptById = new Map(departments.map((d) => [d.id, d]));
  const dismissedSet = new Set(dismissed.map((d) => d.toLowerCase()));
  // word -> department -> number of corrected tickets
  const counts = new Map<string, Map<string, number>>();
  for (const c of corrections) {
    if (!deptById.has(c.toDepartmentId)) continue;
    for (const w of tokenize(c.text)) {
      const byDept = counts.get(w) ?? new Map<string, number>();
      byDept.set(c.toDepartmentId, (byDept.get(c.toDepartmentId) ?? 0) + 1);
      counts.set(w, byDept);
    }
  }

  const out: KeywordSuggestion[] = [];
  for (const [word, byDept] of counts) {
    for (const [deptId, n] of byDept) {
      if (n < minTickets) continue;
      const elsewhere = [...byDept.entries()].filter(([d]) => d !== deptId).reduce((sum, [, v]) => sum + v, 0);
      if (elsewhere * MIN_PRECISION_RATIO > n) continue;
      const dept = deptById.get(deptId)!;
      const has = (d: { routingKeywords: string[] }) => (d.routingKeywords ?? []).some((k) => k.trim().toLowerCase() === word);
      if (has(dept) || dismissedSet.has(`${deptId}:${word}`)) continue;
      const other = departments.find((d) => d.id !== deptId && has(d));
      out.push({ departmentId: deptId, departmentName: dept.name, keyword: word, tickets: n, alsoKeywordOf: other?.name ?? null });
    }
  }
  return out.sort((a, b) => b.tickets - a.tickets || a.keyword.localeCompare(b.keyword)).slice(0, 20);
}
