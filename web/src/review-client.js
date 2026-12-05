import { selectReviewTool } from "../../src/review-tool-selection.ts";

export const reviewMutation = path => /^\/api\/tasks\/[^/]+\/assignments\/[^/]+\/(?:review|verdict)$/.test(path);
export const reviewableDispatch = path => typeof path === "string" && path.endsWith("/reviewable");

export function defaultReviewTool(defaults, tools, executor) {
  return selectReviewTool(tools.filter(tool => tool.available).map(tool => tool.id), defaults, executor) ?? "";
}
