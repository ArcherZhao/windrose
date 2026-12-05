import { matchesGlob } from "node:path";
import type { MemoryIndexer } from "./indexer.ts";
import { ineffectiveness } from "./markdown-store.ts";
import { codeTerms } from "./tokenizer.ts";
import type { MemoryItem, MemoryProject } from "./types.ts";

type RetrievalOptions = { query: string; scope?: string; project: MemoryProject; toolId: string; now: string;
  relations: Map<string, Set<string>>; activityPaths: string[]; threshold: number };
type Candidate = { item: MemoryItem; reason?: "ineffective" | "untrusted" | "lowRelevance"; detail?: string; score: number };

function globMatches(paths: string[], glob: string) {
  return glob.length <= 512 && !glob.includes("\u0000") && paths.some(path => matchesGlob(path, glob));
}

function matchesIntention(item: MemoryItem, options: RetrievalOptions, paths: string[]) {
  const trigger = item.intentionTrigger;
  if (!trigger) return false;
  if (trigger.type === "after_date") return Date.parse(options.now) >= Date.parse(trigger.value!);
  if (trigger.type === "keyword") return options.query.toLowerCase().includes(trigger.value!.toLowerCase());
  if (trigger.type === "file_touch") return globMatches(paths, trigger.value!);
  return !trigger.value || [options.project.id, options.scope, options.scope?.slice(8), "*"].includes(trigger.value);
}

function passesSkillTrigger(item: MemoryItem, options: RetrievalOptions, paths: string[]) {
  const trigger = item.triggers;
  if (!trigger) return false;
  if (trigger.tools.length && !trigger.tools.includes(options.toolId)) return false;
  const query = options.query.toLowerCase();
  if (!trigger.keywords.length && !trigger.paths.length) return trigger.tools.length > 0;
  return trigger.keywords.some(keyword => query.includes(keyword.toLowerCase())) ||
    trigger.paths.some(glob => globMatches(paths, glob));
}

function reciprocalRanks(scores: Map<string, number>) {
  return new Map([...scores].filter(([, score]) => score > 0)
    .sort(([leftId, left], [rightId, right]) => right - left || leftId.localeCompare(rightId, "en"))
    .map(([id], rank) => [id, 60 / (61 + rank)]));
}

const asciiTag = /^[\x20-\x7e]+$/u;
const asciiWordCharacter = /[a-z0-9_]/u;

function matchesTag(query: string, value: string) {
  const normalized = value.trim().toLowerCase();
  if ([...normalized].length < 2) return false;
  if (!asciiTag.test(normalized)) return query.includes(normalized);
  for (let index = query.indexOf(normalized); index !== -1; index = query.indexOf(normalized, index + 1)) {
    const before = query.charAt(index - 1);
    const after = query.charAt(index + normalized.length);
    if (!asciiWordCharacter.test(before) && !asciiWordCharacter.test(after)) return true;
  }
  return false;
}

export function retrieveMemory(indexer: MemoryIndexer, items: MemoryItem[], options: RetrievalOptions) {
  const eligible = items.filter(item => !item.staticName && !ineffectiveness(item, options.now) && item.trust !== "external_web");
  const { lexical, vector, exact } = indexer.ranks(eligible, options.query, options.scope);
  const vectorRanks = reciprocalRanks(new Map([...vector].filter(([, similarity]) => similarity >= 0.18)));
  const lexicalRanks = reciprocalRanks(lexical);
  const words = codeTerms(options.query);
  const paths = [...new Set([...options.activityPaths, ...words.filter(word => word.includes("/") || word.includes("."))])];
  const query = options.query.toLowerCase();
  const matchesEntity = (value: string) => query.includes(value.toLowerCase());
  const tagMatches = new Map<string, boolean>();
  const matchesQueryTag = (tag: string) => {
    const cached = tagMatches.get(tag);
    if (cached !== undefined) return cached;
    const matched = matchesTag(query, tag);
    tagMatches.set(tag, matched);
    return matched;
  };
  const related = new Set([...options.relations].filter(([entity]) => matchesEntity(entity))
    .flatMap(([, adjacent]) => [...adjacent]));
  const scoreItem = (item: MemoryItem) => {
    const pathOverlap = item.paths.some(path => paths.includes(path.toLowerCase()));
    const entityOverlap = item.entities.some(matchesEntity);
    const tagOverlap = item.tags.some(matchesQueryTag);
    const oneHop = item.entities.some(entity => related.has(entity.toLowerCase()));
    const triggered = matchesIntention(item, options, paths) || passesSkillTrigger(item, options, paths);
    const similarity = Math.max(vector.get(item.id) ?? 0, 0);
    const vectorScore = (vectorRanks.get(item.id) ?? 0) * similarity;
    const score = (lexical.get(item.id) ?? 0) * 0.45 + (lexicalRanks.get(item.id) ?? 0) * 0.1 +
      vectorScore * 0.18 +
      ((exact.get(item.id) ?? 0) >= 2 ? 0.07 : 0) + (pathOverlap ? 0.38 : 0) +
      (entityOverlap ? 0.2 : 0) + (tagOverlap ? 0.12 : 0) + (oneHop ? 0.37 : 0) +
      (item.validFrom ? 0.03 * Math.exp(-Math.max(Date.parse(options.now) - Date.parse(item.validFrom), 0) / 2.592e9) : 0) +
      (item.scope === options.scope ? 0.03 : 0);
    if (item.kind === "skill" || item.kind === "intention") return triggered ? Math.max(score, 0.85) : 0;
    // Strong vector results can clear the gate alone. Weak hash overlap only contributes to a mixed match.
    return similarity >= 0.75 ? Math.max(score, vectorScore * 0.5) : score;
  };
  const candidates = items.map((item): Candidate => {
    const detail = ineffectiveness(item, options.now);
    if (detail) return { item, reason: "ineffective", detail, score: 0 };
    if (item.trust === "external_web") return { item, reason: "untrusted", score: 0 };
    const score = scoreItem(item);
    if (!item.staticName && (score === 0 || score < options.threshold)) return { item, reason: "lowRelevance", score };
    return { item, score };
  });
  return candidates.sort((left, right) => right.score - left.score || left.item.id.localeCompare(right.item.id, "en"));
}
