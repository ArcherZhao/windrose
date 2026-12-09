import { isDeepStrictEqual } from "node:util";
import { stringify } from "yaml";
import { sameReviewContent, type ReadyReview } from "./dream-review.ts";
import { splitMemoryMarkdown } from "./markdown-store.ts";
import type { MemoryItem } from "./types.ts";

const highRiskPatterns = [
  /(?:生产(?:环境|系统)?\s*(?:上线|发版|发布|放行|验收|部署|准入)|上线\s*(?:发布|放行|批准|许可)|正式\s*(?:发布|放行|数据资格|数据准入))/u,
  /(?:权限|授权|凭据|口令|密码|密钥|API\s*密钥|安全策略|审批放行|审批通过|账务口径|核算口径|数据资格|时点状态|进度快照)/iu,
  /\b(?:production|prod)[\s_-]+(?:environment[\s_-]+)?(?:releas\w+|deploy\w+|acceptance|approval|sign[\s_-]*off|roll[\s_-]*out|go[\s_-]*live)\b/iu,
  /\b(?:go[\s_-]*live|credentials?|passwords?|api[\s_-]*keys?|private[\s_-]+keys?|access[\s_-]+tokens?|permissions?|authorization|security[\s_-]+polic(?:y|ies)|release[\s_-]+approval|data[\s_-]+eligibility|accounting[\s_-]+(?:criteria|policy)|progress[\s_-]+snapshot|point[\s_-]+in[\s_-]+time)\b/iu,
];

export function isAutoApprovalRecord(proposal: MemoryItem) {
  return (proposal.kind === "fact" || proposal.kind === "pitfall") && proposal.scope.startsWith("project:") &&
    /^[a-z0-9._-]+$/u.test(proposal.id) && proposal.path === `projects/${proposal.scope.slice(8)}/facts/${proposal.id}.md`;
}

export function eligibleAutoApproval(proposal: MemoryItem, review: ReadyReview) {
  if (!isAutoApprovalRecord(proposal) ||
      review.recommendation !== "approve" || review.riskTier !== "low" || review.riskFlags?.length ||
      !review.citations?.length || !review.compared || review.related?.length ||
      !review.citations.every(citation => proposal.evidenceRefs.includes(citation.ref))) return false;
  return [proposal.title, proposal.body, ...review.citations.map(({ claim }) => claim)]
    .every(text => !highRiskPatterns.some(pattern => pattern.test(text.normalize("NFKC"))));
}

export function sameAutoRevisionMetadata(original: MemoryItem, revised: MemoryItem) {
  const { title: _originalTitle, ...originalMetadata } = splitMemoryMarkdown(original.content).metadata;
  const { title: _revisedTitle, ...revisedMetadata } = splitMemoryMarkdown(revised.content).metadata;
  return isDeepStrictEqual(originalMetadata, revisedMetadata);
}

export function autoApprovalComparisonsCurrent(proposal: MemoryItem, review: ReadyReview,
  related: MemoryItem[], etag: (path: string) => string | null) {
  if (!review.compared?.every(item => etag(item.path) === item.etag)) return false;
  const comparedPaths = new Set(review.compared.map(({ path }) => path));
  return related.every(item => comparedPaths.has(item.path) && !sameReviewContent(item, proposal));
}

export function autoApprovalContent(proposal: MemoryItem, model: string) {
  const { metadata, body } = splitMemoryMarkdown(proposal.content);
  return `---\n${stringify({ ...metadata, trust: "tool_output", confidence: 0.65,
    admitted_by: "auto_review", admitted_model: model })}---\n${body}`;
}
