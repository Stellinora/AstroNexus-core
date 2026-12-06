/**
 * Lexical search planning shared by both store families.
 *
 * Two callers need two different kinds of tolerance, and conflating them was the original bug:
 *
 * - `planQuery` treats its input as a **query**: every word must appear somewhere in the row
 *   (word-order tolerant), while each word must still appear verbatim. `"TypeScript pnpm"`
 *   matches "User prefers TypeScript and pnpm"; `"8080"` does not match "3080".
 * - `planSituation` treats its input as a **situation description** (a whole user message used
 *   to look for similar experience). Requiring every word there returns nothing, so it degrades
 *   to any-3-gram overlap and lets bm25 rank the result.
 *
 * SQLite stores turn a plan into an FTS5 expression; in-memory stores implement the same intent
 * with plain substring tests (`matchQuery` / `looseMatchScore`).
 */

/** Length of one FTS5 trigram token. Shorter queries cannot use the trigram index. */
export const TRIGRAM_SIZE = 3;

/** Longest compact query considered; longer input is truncated from the head. */
export const MAX_QUERY_CHARS = 120;

/** Upper bound on FTS terms in one expression, to keep the query cheap. */
export const MAX_FTS_TERMS = 24;

/** Upper bound on words joined into one query expression. */
export const MAX_QUERY_WORDS = 12;

/**
 * Compact length above which a situation search switches from exact substring to trigram
 * overlap. Short inputs such as `"3080"` must stay exact, otherwise the shared `"080"` trigram
 * makes `"3080"` match `"8080"`.
 */
export const SITUATION_LOOSE_MIN_CHARS = 6;

export type SearchPlan =
  | { readonly kind: "fts"; readonly expression: string }
  | { readonly kind: "like"; readonly pattern: string }
  | { readonly kind: "none" };

const WORD_SPLIT = /[^\p{L}\p{N}]+/u;
const NON_WORD = /[^\p{L}\p{N}]+/gu;

/**
 * Letters and digits only, head-truncated to {@link MAX_QUERY_CHARS}.
 * Removing separators is what makes `"记忆 工厂"` and `"记忆工厂"` the same search.
 * @param text - raw user or model text.
 * @returns the compact form, possibly empty.
 */
export function compactText(text: string): string {
  const compact = text.replace(NON_WORD, "");
  return Array.from(compact).slice(0, MAX_QUERY_CHARS).join("");
}

/**
 * Escape the LIKE metacharacters so user text can never act as a wildcard.
 * Callers must pair the result with `ESCAPE '\'`.
 * @param text - literal text to match.
 * @returns the escaped text.
 */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * Quote one FTS5 term. Trigrams and words are alphanumeric, but quoting keeps a stray
 * punctuation character from being read as FTS syntax.
 * @param term - literal term.
 * @returns the quoted term.
 */
export function quoteFtsTerm(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/**
 * Plan a **query**: per-word verbatim phrases joined with AND.
 * Words shorter than one trigram are dropped because the trigram index cannot match them;
 * when no word survives (for example a two-character Chinese query) this falls back to a
 * compact substring match, which is what the old implementation did as well.
 * @param text - query text from the model or a tool argument.
 * @returns the plan to execute.
 */
export function planQuery(text: string): SearchPlan {
  const words = text
    .toLowerCase()
    .split(WORD_SPLIT)
    .filter((word) => word !== "")
    .slice(0, MAX_QUERY_WORDS);
  const usable = words.filter((word) => Array.from(word).length >= TRIGRAM_SIZE);
  if (usable.length > 0) {
    return { kind: "fts", expression: usable.map(quoteFtsTerm).join(" AND ") };
  }
  const compact = compactText(text);
  if (compact === "") return { kind: "none" };
  return { kind: "like", pattern: `%${escapeLike(compact)}%` };
}

/**
 * Plan a **situation** search: any-shared-trigram overlap, tuned for recalling similar
 * experience from a whole message rather than for answering a precise query.
 * @param text - situation description.
 * @returns the plan to execute.
 */
export function planSituation(text: string): SearchPlan {
  const compact = compactText(text);
  if (compact === "") return { kind: "none" };
  if (Array.from(compact).length <= SITUATION_LOOSE_MIN_CHARS) {
    return { kind: "like", pattern: `%${escapeLike(compact)}%` };
  }
  const terms = sampleTrigrams(compact);
  if (terms.length === 0) return { kind: "like", pattern: `%${escapeLike(compact)}%` };
  return { kind: "fts", expression: terms.map(quoteFtsTerm).join(" OR ") };
}

/**
 * Trigrams covering the whole compact string, deduped and order-preserving.
 * Long inputs are stride-sampled instead of head-truncated so the tail still contributes.
 * @param compact - compact text of at least {@link TRIGRAM_SIZE} characters.
 * @returns distinct trigrams, at most {@link MAX_FTS_TERMS}.
 */
export function sampleTrigrams(compact: string): string[] {
  const chars = Array.from(compact);
  const total = chars.length - TRIGRAM_SIZE + 1;
  if (total <= 0) return [];
  const stride = total <= MAX_FTS_TERMS ? 1 : Math.ceil(total / MAX_FTS_TERMS);
  const seen = new Set<string>();
  const terms: string[] = [];
  const push = (start: number): void => {
    const term = chars.slice(start, start + TRIGRAM_SIZE).join("");
    if (seen.has(term)) return;
    seen.add(term);
    terms.push(term);
  };
  for (let index = 0; index + TRIGRAM_SIZE <= chars.length; index += stride) push(index);
  // Always include the final trigram so the sampled tail is represented.
  if (terms.length < MAX_FTS_TERMS) push(chars.length - TRIGRAM_SIZE);
  return terms.slice(0, MAX_FTS_TERMS);
}

/**
 * Reference implementation of {@link planQuery} for the in-memory stores: every usable word
 * must appear verbatim somewhere in the haystack, else the compact text must appear.
 * @param haystack - row text.
 * @param query - query text.
 * @returns number of matched words, or 0 for no match.
 */
export function matchQuery(haystack: string, query: string): number {
  const hay = haystack.toLowerCase();
  const words = query
    .toLowerCase()
    .split(WORD_SPLIT)
    .filter((word) => word !== "")
    .slice(0, MAX_QUERY_WORDS);
  const usable = words.filter((word) => Array.from(word).length >= TRIGRAM_SIZE);
  if (usable.length === 0) {
    const compact = compactText(query);
    if (compact === "") return 0;
    return hay.includes(compact) ? 1 : 0;
  }
  for (const word of usable) {
    if (!hay.includes(Array.from(word).slice(0, MAX_QUERY_CHARS).join(""))) return 0;
  }
  return usable.length;
}

/**
 * Reference implementation of {@link planSituation} for the in-memory stores.
 * @param haystack - row text.
 * @param needle - situation description.
 * @returns overlap score, or 0 for no match.
 */
export function looseMatchScore(haystack: string, needle: string): number {
  const hay = haystack.toLowerCase();
  const raw = needle.trim().toLowerCase();
  const compact = compactText(needle);
  if (compact === "") return 0;
  const exact = hay.includes(raw) ? countOccurrences(hay, raw) : 0;
  if (Array.from(compact).length <= SITUATION_LOOSE_MIN_CHARS) {
    return exact > 0 ? exact : hay.includes(compact) ? 1 : 0;
  }
  if (exact > 0) return exact;
  let hits = 0;
  for (const term of sampleTrigrams(compact)) if (hay.includes(term)) hits += 1;
  return hits;
}

/**
 * Count non-overlapping occurrences of a literal needle.
 * @param haystack - lowercased text.
 * @param needle - lowercased literal.
 * @returns the occurrence count.
 */
export function countOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}
