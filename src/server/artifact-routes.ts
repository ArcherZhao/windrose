// Shared by the workstation routes and the local relay, which forwards these bytes as-is.
export const artifactListPath = "/api/tasks/:id/results/:resultId/artifacts";
export const artifactContentPath = "/api/tasks/:id/results/:resultId/artifacts/content";
export const artifactContentLimit = 20 * 1024 * 1024;
export const artifactContentTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml",
  "text/plain; charset=utf-8"]);
export const artifactContentPolicy = "default-src 'none'; sandbox; frame-ancestors 'none'";
