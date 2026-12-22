import { parseApprovalLink } from "../public/pwa/common.mjs";

export { parseApprovalLink, uuidPattern } from "../public/pwa/common.mjs";

export function approvalLoginHref(currentUrl) {
  const url = new URL(currentUrl);
  const link = parseApprovalLink(url);
  if (link && !link.invalid) url.searchParams.set("assignment", link.assignmentId);
  url.hash = "";
  // An invalid fragment must remain invalid even if the login round trip strips it.
  if (link?.invalid && !parseApprovalLink(url)?.invalid) url.searchParams.set("assignment", "");
  return url.pathname + url.search;
}
