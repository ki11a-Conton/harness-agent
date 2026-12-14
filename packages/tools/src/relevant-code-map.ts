import { buildSyntaxIndex } from "./syntax-index.js";

export interface RelevantCodeMap {
  query: string;
  /** Explicit subset, when requested. Files and fingerprint cover this scope only. */
  scope?: string;
  indexer: "tree-sitter-wasm-v1"; semantic: false;
  fingerprint: string; filesIndexed: number; complete: boolean; truncated: boolean;
  files: { path: string; sha256: string; score: number; symbols: { name: string; line: number; endLine: number; text: string; truncated?: true }[] }[];
  edges: { from: string; to: string; weight: number }[];
}

/** Personalized PageRank over sparse adjacency maps. Nodes without outgoing
 * references redistribute their combined mass using the same query prior. */
export function rankRelevantFiles(seed: readonly number[], links: readonly ReadonlyMap<number, number>[]): number[] {
  const sum = seed.reduce((total, value) => total + value, 0) || 1;
  const prior = seed.map(value => value / sum);
  const damping = 0.85;
  const transitions = links.map(targets => {
    const weights = [...targets].map(([target, count]) => ({ target, weight: Math.sqrt(count) }));
    const total = weights.reduce((sum, edge) => sum + edge.weight, 0);
    return weights.map(({ target, weight }) => ({ target, share: damping * weight / total }));
  });
  const dangling = transitions.flatMap((edges, i) => edges.length === 0 ? [i] : []);
  let rank = [...prior];
  for (let iteration = 0; iteration < 12; iteration++) {
    const danglingMass = dangling.reduce((mass, i) => mass + rank[i]!, 0);
    const priorWeight = 0.15 + damping * danglingMass;
    const next = prior.map(value => priorWeight * value);
    transitions.forEach((edges, source) => {
      for (const { target, share } of edges) next[target]! += rank[source]! * share;
    });
    rank = next;
  }
  return rank.map((value, i) => value + prior[i]!);
}

/** Aider-inspired design, independently implemented: syntax tags, a candidate
 * reference graph and query-personalized ranking under an explicit budget. */
export async function buildRelevantCodeMap(input: { root: string; query: string; path?: string; maxTokens?: number; signal?: AbortSignal }): Promise<RelevantCodeMap> {
  if (typeof input.query !== "string" || !input.query.trim() || input.query.length > 512) throw new TypeError("invalid relevant code query");
  const maxTokens = input.maxTokens ?? 1600;
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 128 || maxTokens > 4000) throw new TypeError("invalid relevant code token budget");
  const index = await buildSyntaxIndex(input.root, input.path ?? ".", input.signal);
  const tokens = [...new Set((input.query.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[\p{L}\p{N}_$]+/gu) ?? []).filter(word => word.length >= 3))].slice(0, 40);
  // Keep the original spelling of identifiers the user explicitly names.
  // Bare prose remains on the existing graph ranking.
  const exactSymbols = new Set<string>();
  for (const [word, quoted] of input.query.matchAll(/`([\p{L}_$][\p{L}\p{N}_$]*)`|[\p{L}\p{N}_$]+/gu)) {
    if (quoted !== undefined) exactSymbols.add(quoted);
    else if (/\p{Ll}\p{Lu}|\p{Lu}{2}\p{Ll}|[_$]/u.test(word)) exactSymbols.add(word);
  }
  const definitions = new Map<string, Set<number>>();
  const exactTiers = index.files.map(() => 0);
  for (const [i, file] of index.files.entries()) for (const tag of file.tags) {
    if (exactSymbols.has(tag.name)) {
      exactTiers[i] = Math.max(exactTiers[i]!, tag.role === "definition" ? 2 : 1);
    }
    if (tag.role === "definition") {
      const key = tag.name.toLowerCase(); const targets = definitions.get(key) ?? new Set<number>(); targets.add(i); definitions.set(key, targets);
    }
  }
  const links = index.files.map(() => new Map<number, number>());
  const seed = index.files.map(file => 1 + tokens.reduce((score, token) => score
    + (file.file.toLowerCase().includes(token) ? 8 : 0)
    + file.tags.reduce((sum, tag) => sum + (tag.name.toLowerCase().includes(token) ? (tag.role === "definition" ? 6 : 1) : 0), 0), 0));
  let edgeCount = 0;
  let graphLimited = false;
  for (const [i, file] of index.files.entries()) {
    input.signal?.throwIfAborted();
    for (const tag of file.tags) {
      // JS/TS #private names cannot reference a declaration in another file.
      if (tag.role === "definition" || tag.name.length < 3 || tag.name.startsWith("#")) continue;
      const targets = definitions.get(tag.name.toLowerCase()); if (!targets || targets.size > 8) continue;
      for (const target of targets) if (target !== i) {
        const weight = links[i]!.get(target);
        if (weight === undefined) {
          if (edgeCount >= 20000) { graphLimited = true; continue; }
          edgeCount++;
        }
        links[i]!.set(target, (weight ?? 0) + 1);
      }
    }
  }
  const scores = rankRelevantFiles(seed, links);
  // The graph score sums two unit-mass distributions. A fixed bonus per
  // tier puts exact declarations ahead of exact usages, then partial names.
  // Graph scores and path tie-breaking still determine order within a tier.
  const ordered = index.files.map((file, i) => ({ file, score: scores[i]! + 2 * exactTiers[i]! }))
    .sort((a, b) => b.score - a.score || a.file.file.localeCompare(b.file.file, "en"));
  let truncated = graphLimited || ordered.length > 12;
  const files: RelevantCodeMap["files"] = [];
  const edges: RelevantCodeMap["edges"] = [];
  const tagPriority = (name: string) => {
    if (exactSymbols.has(name)) return 2;
    const normalized = name.toLowerCase();
    return tokens.some(token => normalized.includes(token)) ? 1 : 0;
  };
  for (const { file, score } of ordered.slice(0, 12)) {
    const definitions = file.tags.filter(tag => tag.role === "definition").sort((a, b) =>
      tagPriority(b.name) - tagPriority(a.name) || a.line - b.line);
    if (definitions.length > 8) truncated = true;
    const symbols = definitions.slice(0, 8).map(({ name, line, endLine, text, truncated: clipped }) =>
      ({ name, line, endLine, text, ...(clipped ? { truncated: clipped } : {}) }));
    files.push({ path: file.file, sha256: file.sha256, score, symbols });
  }
  const selected = new Set(files.map(file => file.path));
  for (const [i, targets] of links.entries()) {
    const from = index.files[i]!.file;
    if (!selected.has(from)) continue;
    for (const [j, weight] of targets) {
      const to = index.files[j]!.file;
      if (!selected.has(to)) continue;
      if (edges.length === 40) { truncated = true; break; }
      edges.push({ from, to, weight });
    }
  }
  const output: RelevantCodeMap = { query: input.query, ...(input.path === undefined ? {} : { scope: input.path }), indexer: index.indexer, semantic: false, fingerprint: index.fingerprint,
    filesIndexed: index.files.length, complete: index.complete && !truncated, truncated, files, edges };
  // Exact declarations form a prefix in each file. For cross-file queries,
  // budget their locations together, not eight helper excerpts at a time.
  const anchors = new Set(files.filter(file => file.symbols.some(s => exactSymbols.has(s.name))).map(file => file.path));
  const crossFile = exactSymbols.size > 1 && anchors.size > 1;
  while (Buffer.byteLength(JSON.stringify(output)) > maxTokens * 4) {
    output.truncated = true;
    output.complete = false;
    const edge = output.edges.findLastIndex(e => !crossFile || !anchors.has(e.from) || !anchors.has(e.to));
    if (edge >= 0) { output.edges.splice(edge, 1); continue; }
    const last = output.files.at(-1);
    if (crossFile && last && anchors.has(last.path)) {
      // Keep links between named files ahead of incidental symbols, but
      // drop those links before either endpoint can leave the result.
      const extra = output.files.findLast(file => file.symbols.length && !exactSymbols.has(file.symbols.at(-1)!.name));
      if (extra) { extra.symbols.pop(); continue; }
      if (output.edges.length) { output.edges.pop(); continue; }
    }
    if (!last) {
      if (output.query.length) { output.query = Array.from(output.query).slice(0, Math.floor(Array.from(output.query).length / 2)).join(""); continue; }
      throw new RangeError("maxCodeTokens is too small to retain the requested scope metadata");
    }
    if (last.symbols.length) last.symbols.pop(); else output.files.pop();
  }
  return output;
}
