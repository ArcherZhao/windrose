import assert from "node:assert/strict";
import test from "node:test";
import { approvalLoginHref, parseApprovalLink } from "./approval-link.js";

const origin = "https://windrose.example";
const taskId = "12345678-abcd-4abc-babc-123456789012";
const requestId = "12345678-abcd-4abc-babc-123456789013";
const assignmentId = "12345678-abcd-4abc-babc-123456789014";
const workstationUuid = "12345678-abcd-4abc-babc-123456789015";
const query = `?task=${taskId}&approval=${requestId}&assignment=${assignmentId}`;
const anchor = `#assignment-${assignmentId}`;
const read = path => parseApprovalLink(new URL(path, origin));

test("审批请求在登录丢失 URL 片段时仍按原派发、原请求定位", () => {
  const expected = { taskId, requestId, assignmentId };
  assert.deepEqual(read("/w/mac/" + query), expected);
  assert.deepEqual(read("/w/mac/" + query + anchor), expected);
  assert.deepEqual(read("/w/mac/" + query + `&workstation=${workstationUuid}`), { ...expected, workstationUuid });
  assert.deepEqual(read(`/w/mac/?task=${taskId}&approval=${requestId}${anchor}`), expected);
  assert.equal(read(`/?task=${taskId}#assignment-${assignmentId}`), null);
});

test("无效审批范围不会退化为普通任务", () => {
  for (const path of [
    `/?task=${taskId}&approval=${requestId}`,
    `/?task=${taskId}&assignment=${assignmentId}`,
    `/?task=${taskId}&workstation=${workstationUuid}`,
    `/?task=${taskId}&approval=${requestId}#result-${assignmentId}`,
    `/?task=${taskId}&approval=bad${anchor}`,
    `/?task=bad&approval=${requestId}${anchor}`,
    `/?approval=${requestId}&assignment=${assignmentId}`,
    `/${query}&approval=${requestId}`,
    `/${query}&task=${taskId}`,
    `/${query}&assignment=${assignmentId}`,
    `/${query}&workstation=${workstationUuid}&workstation=${workstationUuid}`,
    `/${query}&workstation=bad`,
    `/${query}&workstation=`,
    `/${query}#assignment-${requestId}`,
    `/${query}#result-${assignmentId}`,
    `/${query}&tools`,
    `/${query}&new`,
  ]) assert.deepEqual(read(path), { invalid: true }, path);
});

test("重新登录去除页内片段并保留原审批及工作机", () => {
  const path = "/w/mac/" + query + `&workstation=${workstationUuid}`;
  assert.equal(approvalLoginHref(new URL(path + anchor, origin)), path);
  assert.equal(approvalLoginHref(new URL(path, origin)), path);
  const legacy = `/w/mac/?task=${taskId}&approval=${requestId}`;
  assert.equal(approvalLoginHref(new URL(legacy + anchor, origin)), "/w/mac/" + query);
});

test("重新登录不会修正原来无效的审批链接", () => {
  for (const path of [
    `/w/mac/${query}#assignment-${requestId}`,
    `/w/mac/${query}#result-${requestId}`,
    `/w/mac/${query}&approval=${requestId}${anchor}`,
    `/w/mac/?task=${taskId}&approval=${requestId}`,
    `/w/mac/${query}&workstation=bad${anchor}`,
  ]) {
    const href = approvalLoginHref(new URL(path, origin));
    assert.equal(new URL(href, origin).hash, "");
    assert.deepEqual(read(href), { invalid: true }, href);
  }
});
