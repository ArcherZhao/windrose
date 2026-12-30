import { PA_TOOL_LIMIT, PaToolRejection, runPaTurn } from "../pa/runtime.ts";
import { jsonBytes, paContextBudget } from "../pa/context.ts";
import { isPaMemoryTool } from "../pa/tools.ts";
import type { PersonalAgent } from "./pa-service.ts";
import { check, digest } from "./storage/pa.ts";
import { writeTransaction } from "./storage/sqlite.ts";
import { paMemoryContext, runPaMemoryTool } from "./pa-memory.ts";
import { readPaTask } from "./pa-reader.ts";
import { RequestError } from "./request-error.ts";

type Row = Record<string, any>;

function rejectExpected(error: unknown): never {
  if (error instanceof RequestError) throw new PaToolRejection(error.message);
  throw error;
}

/** A claim owns one model turn. Host writes still validate the lease. */
export async function runClaim(pa: PersonalAgent, event: Row, signal: AbortSignal) {
  const config = { ...pa.config };
  const configVersion = digest(config);
  const apiKey = process.env[config.apiKeyEnv];
  const data = JSON.parse(event.data);
  const guard = () => {
    check(!signal.aborted && !pa.closed, "PA 请求已取消");
    check(pa.config.enabled && event.recipient === pa.recipient && digest(pa.config) === configVersion &&
      process.env[config.apiKeyEnv] === apiKey && !!apiKey?.trim(), "PA 模型接收方已变化");
    check(Date.now() < event.deadline, "PA 整轮请求超时");
    const row = pa.get("SELECT status,lease,expires,scope,mandateId FROM pa_events WHERE id=?", event.id);
    check(row?.status === "running" && row.lease === event.lease && row.expires > Date.now(), "PA 领取已失效");
    return row;
  };

  const { memory } = pa.host;
  const memoryAccess = !memory ? undefined : pa.host.memoryWritable ? "write" : "read";
  const memoryProjects = () => pa.host.projects.listDispatchTargets();
  const budget = paContextBudget(config);
  guard();
  const context: Record<string, unknown> = {
    workstationTime: new Date().toString(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    dateRange: "日期按工作机当地时间，from 含起点，to 不含终点。上周从上周一到本周一。",
    conversation: pa.all(`SELECT type,text,error FROM pa_events
      WHERE scope=? AND id<>? AND mandateId IS ? AND text<>''
        AND ((type='input' AND status IN ('done','failed') AND rowid<(SELECT rowid FROM pa_events WHERE id=?))
          OR (type='answer' AND status='done'))
      ORDER BY rowid DESC LIMIT 100`, event.scope, event.id, event.mandateId, event.id).reverse(),
    tools: pa.tools(),
  };
  const conversation = context.conversation as Row[];
  while (conversation.length && jsonBytes(conversation) > budget.chatHistoryBytes) conversation.shift();
  if (event.mandateId) {
    const { id, title, status, card, used, reason, question } = pa.mandateView(event.mandateId);
    context.mandate = { id, title, status, card, used, reason, question };
  }
  if (data.reference) context.reference = data.reference;
  if (data.quoteId) {
    context.quotedMessage = pa.get(`SELECT type,text,error FROM pa_events
      WHERE id=? AND text<>''`, data.quoteId) ?? { error: "所引用的消息已不可读" };
  }
  if (memory) context.memory = paMemoryContext(memory, memoryProjects());

  const complete = (answer: string, usage: unknown) => {
    const current = guard();
    pa.event(current.scope, current.mandateId, "answer", answer);
    check(pa.run(`UPDATE pa_events SET status='done',lease=NULL,usage=?,error=NULL
      WHERE id=? AND lease=? AND status='running'`, JSON.stringify(usage), event.id, event.lease).changes === 1,
    "PA 领取已失效");
  };
  const revision=pa.chatRevision;
  const result = await runPaTurn({
    historyCleared:()=>pa.chatRevision!==revision,
    config, apiKey, signal, text: event.text, context, memory: memoryAccess, deadlineAt: event.deadline,
    beforeRequest: () => writeTransaction(pa.db, () => {
      guard();
      pa.run("UPDATE pa_events SET requests=requests+1 WHERE id=? AND lease=?", event.id, event.lease);
    }),
    beforeTool: () => writeTransaction(pa.db, () => {
      guard();
      check(pa.run("UPDATE pa_events SET calls=calls+1 WHERE id=? AND lease=? AND calls<?", event.id, event.lease, PA_TOOL_LIMIT).changes === 1,
        "PA 工具调用额度已用完");
    }),
    onToolRejected: (name, reason) => pa.host.log?.warn(`PA 输入 ${event.id} 的工具 ${name} 未执行或未完成，${reason}`),
    query: async (name, args, maxBytes) => {
      guard();
      try {
        if (isPaMemoryTool(name) && memory) {
          return runPaMemoryTool(memory, name, args, { projects: memoryProjects(), pageChars: budget.pageChars });
        }
        if (name !== "listTargets") {
          return await readPaTask(pa.host.store, name, args, maxBytes);
        }
        const targets = pa.targets();
        const from = args.cursor === undefined ? 0 : targets.findIndex(item => item.projectId === args.cursor) + 1;
        if (args.cursor !== undefined && from === 0) throw new PaToolRejection("目标列表游标已失效");
        const limit = Number(args.limit ?? 20);
        const items = targets.slice(from, from + limit).map(item => ({ ...item, cursor: item.projectId }));
        return { items, nextCursor: from + limit < targets.length ? items.at(-1)?.cursor : undefined };
      } catch (error) {
        rejectExpected(error);
      }
    },
    propose: (name, args) => writeTransaction(pa.db, () => {
      guard();
      try {
        if (name === "proposeDispatch") {
          const draft = pa.draft(event.id, args);
          complete("已保存派发草稿，请核对并确认。", null);
          return draft;
        }
        if (name === "proposeTaskAction") {
          const draft = pa.draftTaskAction(event.id, args);
          complete("已保存任务操作草稿，请核对并确认。", null);
          return draft;
        }
        const watch = name === "watchTask";
        const draft = pa.proposeMandate(event.id, args, watch);
        complete(watch ? "已开始跟进任务，任务结束后验收。" : "已保存委托草稿，请核对并确认。", null);
        return draft;
      } catch (error) {
        rejectExpected(error);
      }
    }),
  });
  writeTransaction(pa.db, () => {
    if (result.proposal) {
      pa.run("UPDATE pa_events SET usage=? WHERE id=? AND status='done'", JSON.stringify(result.usage), event.id);
    } else complete(result.text, result.usage);
  });
}
