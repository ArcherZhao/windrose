import { randomUUID } from "node:crypto";
import type { PersonalAgent } from "./pa-service.ts";
import { assignmentStatus } from "./pa-results.ts";
import { check, digest } from "./storage/pa.ts";
import { text } from "./request-input.ts";
import { writeTransaction } from "./storage/sqlite.ts";
import { dispatchHistoryTurn } from "./task-history.ts";

type Row = Record<string, any>;
type Target = { taskId: string; assignmentId?: string; sessionId?: string };
type Card = {
  goal: string;
  criteria: string[];
  projectId: string;
  tool: string;
  mode?: string;
  modelId?: string;
  reasoningEffort?: string;
  rounds: number;
  targets: Target[];
};
type State = {
  id: string;
  title: string;
  status: string;
  revision: number;
  inputId: string;
  card: Card;
  used: number;
  snapshot?: string;
  reason?: string;
  question?: string;
  answer?: string;
  verdicts?: Row[];
  prior?: Row;
  waiting?: Row;
  last?: string;
  pendingFirst?: boolean;
  stalls: number;
  handled?: string[];
  alert?: string;
  beforePause?: string;
  seen?: string[];
};
const terminal = (s: string) => s === "completed" || s === "stopped";
const optional = (s: unknown) => (s ? text(s, "执行设置", 256) : undefined);
const busy = (r: Row) => ["queued", "starting", "running"].includes(r.state);
const targetIds = (m: State) => JSON.stringify(m.card.targets.map((t) => t.taskId));
function rows(pa: PersonalAgent, m: State, detail = false) {
  return pa.all(
    `SELECT a.id AS assignmentId,a.task_id AS taskId,a.tool_id AS tool,a.state,a.cancelled_at,
   a.settlement_kind,a.resolution,p.id AS actionId,s.session_id AS sessionId,EXISTS (SELECT 1 FROM assignment_reviews WHERE assignment_id=a.id) AS review,
   r.id AS resultId,t.lifecycle${detail ? ", t.title AS taskTitle,CASE WHEN t.lifecycle='deleted' THEN NULL WHEN p.id IS NULL THEN substr(a.instruction,1,200) ELSE a.instruction END AS instruction" : ""}
   FROM assignments a JOIN tasks t ON t.id=a.task_id LEFT JOIN pa_actions p ON p.assignmentId=a.id AND p.mandateId=?
   LEFT JOIN results r ON r.assignment_id=a.id LEFT JOIN assignment_sessions s ON s.assignment_id=a.id
   WHERE a.task_id IN (SELECT value FROM json_each(?)) AND ${dispatchHistoryTurn("a.")}
   AND p.status IS NOT 'obsolete' ORDER BY a.rowid`,
    m.id,
    targetIds(m),
  );
}
function get(pa: PersonalAgent, id: string): State {
  const row = pa.get("SELECT * FROM pa_mandates WHERE id=?", id);
  check(row, "未找到委托", 404);
  const { data, ...header } = row;
  return { ...JSON.parse(data), ...header };
}
function save(pa: PersonalAgent, m: State, status = m.status) {
  const notify = status !== m.status && (status === "needs_user" || status === "completed");
  m.revision++;
  m.status = status;
  const { id, title, revision, status: storedStatus, ...data } = m;
  pa.run(
    `INSERT INTO pa_mandates(id,title,revision,status,data) VALUES(?,?,?,?,?)
 ON CONFLICT(id) DO UPDATE SET title=excluded.title,revision=excluded.revision,status=excluded.status,data=excluded.data`,
    id,
    title,
    revision,
    storedStatus,
    JSON.stringify(data),
  );
  if (notify) {
    pa.host.store.push.enqueuePaMandateNotice(id, status, revision);
    setImmediate(() => pa.host.wakePush?.());
  }
}
function needs(pa: PersonalAgent, m: State, reason: string) {
  m.reason = reason;
  m.waiting = undefined;
  save(pa, m, "needs_user");
}
// For a fork the requested ID names the parent, never the selected branch.
const targetSession =
  "coalesce(s.session_id, CASE WHEN s.fork_from_assignment_id IS NULL THEN s.requested_session_id END)";
function normalize(pa: PersonalAgent, raw: Row, watch: boolean, id: string, ref?: Row): Card {
  const rounds = watch ? 0 : (raw.rounds ?? 3);
  check(Number.isInteger(rounds) && rounds >= 0 && rounds <= 10, "自动派发轮数须为 0 至 10");
  const targets: Target[] = [];
  let base: Row | undefined;
  let projectId = optional(raw.projectId);
  const selected = raw.targets ?? (raw.taskId ? [raw] : ref ? [ref] : []);
  check(Array.isArray(selected) && (selected.length || rounds > 0), "请选择要跟进的任务");
  for (const item of selected) {
    const taskId = text(item.taskId, "任务", 128);
    const selectedId = ref?.taskId === taskId ? ref.assignmentId : optional(item.assignmentId);
    const assignmentId = selectedId
      ? (pa.get("SELECT source_assignment_id AS source FROM assignment_reviews WHERE assignment_id=?", selectedId)
          ?.source ?? selectedId)
      : undefined;
    check(
      !pa.get(
        `SELECT 1 FROM pa_mandates m,json_each(m.data,'$.card.targets') j
      WHERE m.id<>? AND m.status NOT IN ('completed','stopped') AND json_extract(j.value,'$.taskId')=?`,
        id,
        taskId,
      ),
      "任务已在其他委托中",
    );
    // An edited first dispatch can leave its task with no usable turn.
    // Reuse only this mandate's own empty task, never the revoked assignment.
    if (
      !watch &&
      rounds > 0 &&
      selected.length === 1 &&
      pa.get(
        `SELECT 1 FROM pa_actions WHERE mandateId=? AND taskId=? AND status='obsolete'
       AND (? IS NULL OR assignmentId=?)`,
        id,
        taskId,
        assignmentId ?? null,
        assignmentId ?? null,
      )
    ) {
      const current = get(pa, id);
      if (current.pendingFirst && current.card.targets[0]?.taskId === taskId && !rows(pa, current).length) {
        check(pa.host.store.writableTask(taskId).projectId === projectId, "首派任务项目已变化");
        targets.push({ taskId });
        continue;
      }
    }
    const row = pa.get(
      `SELECT a.id,a.tool_id,a.instruction,t.project_id,${targetSession} AS sessionId FROM tasks t
    JOIN assignments a ON a.task_id=t.id LEFT JOIN assignment_sessions s ON s.assignment_id=a.id
    WHERE t.lifecycle='active' AND t.id=? AND (? IS NULL OR a.id=?) AND ${dispatchHistoryTurn("a.")}
    AND NOT EXISTS (SELECT 1 FROM assignment_reviews WHERE assignment_id=a.id) AND a.cancelled_at IS NULL
    ORDER BY a.rowid DESC LIMIT 1`,
      taskId,
      assignmentId ?? null,
      assignmentId ?? null,
    );
    check(row, "任务或目标轮次不可用");
    projectId ??= row.project_id;
    check(row.project_id === projectId && !targets.some((t) => t.taskId === taskId), "任务须同项目且不能重复");
    targets.push({ taskId, assignmentId: row.id, sessionId: row.sessionId ?? undefined });
    base ??= row;
  }
  check(projectId, "缺少项目");
  pa.host.projects.requireActive(projectId);
  const tool = text(raw.tool ?? base?.tool_id, "工具", 128);
  const sessionId = targets[0]?.sessionId;
  const latest = sessionId
    ? pa.get(
        `SELECT a.id FROM assignments a JOIN assignment_sessions s ON s.assignment_id=a.id
   WHERE a.task_id=? AND a.tool_id=? AND ${targetSession}=?
   AND a.cancelled_at IS NULL AND ${dispatchHistoryTurn("a.")} ORDER BY a.rowid DESC LIMIT 1`,
        targets[0].taskId,
        tool,
        sessionId,
      )
    : undefined;
  const settings = base && base.tool_id === tool ? pa.host.store.assignmentSettings(latest?.id ?? base.id) : undefined;
  const defaults = base && base.tool_id === tool ? settings : pa.host.store.toolPreferences(projectId, tool);
  const mode = optional(raw.mode) ?? settings?.sessionOptions?.mode ?? pa.host.requireTool(tool).defaultMode;
  const criteria = watch ? [base?.instruction] : raw.criteria;
  check(Array.isArray(criteria) && criteria.length >= 1 && criteria.length <= 10, "须有 1 至 10 条验收条件");
  const card = {
    projectId,
    tool,
    mode,
    modelId: optional(raw.modelId ?? defaults?.modelId),
    reasoningEffort: optional(raw.reasoningEffort ?? defaults?.reasoningEffort),
    goal: text(raw.goal ?? base?.instruction, "目标"),
    criteria: criteria.map((t) => text(t, "验收条件")),
    rounds,
    targets,
  };
  check(new Set(card.criteria).size === card.criteria.length, "验收条件不能重复");
  return card;
}
function scope(pa: PersonalAgent, m: State) {
  const { snapshot } = pa.prepare({ ...m.card, instruction: m.card.goal }, m.id);
  return digest(snapshot);
}
function revoke(pa: PersonalAgent, m: State) {
  m.waiting = undefined;
  for (const a of pa.all(
    `SELECT p.id,p.assignmentId,a.state FROM pa_actions p JOIN assignments a ON a.id=p.assignmentId
 LEFT JOIN assignment_execution_checkpoints c ON c.assignment_id=a.id
 WHERE p.mandateId=? AND p.status='accepted' AND (a.state IN ('queued','starting','running') OR (a.state='needs_check' AND a.settlement_kind='pa_recovering_unsent'))
 AND coalesce(c.prompt_attempted,0)=0 AND a.prompt_sent_at IS NULL AND a.prompt_accepted_at IS NULL`,
    m.id,
  )) {
    if (!pa.run("UPDATE pa_actions SET status='obsolete' WHERE id=? AND status='accepted'", a.id).changes) continue;
    if (a.state === "queued") pa.host.store.cancelQueued(a.assignmentId);
    m.used = Math.max(0, m.used - 1);
    if (m.prior) {
      const { verdicts, stalls, seen, question, answer, eventId } = m.prior;
      Object.assign(m, { verdicts, stalls, seen, question, answer, prior: undefined });
      if (eventId) pa.run("UPDATE pa_events SET text='补派已撤销，未发送',data='{}',status='done' WHERE id=?", eventId);
    }
    m.last = undefined;
    const target = m.card.targets.find((t) => t.assignmentId === a.assignmentId);
    if (target) {
      const saved = pa.get("SELECT snapshot FROM pa_actions WHERE id=?", a.id);
      const previous = JSON.parse(saved!.snapshot).continuation;
      target.assignmentId = previous?.assignmentId;
      target.sessionId = previous?.sessionId;
    }
    if (!m.used && !rows(pa, m).length) m.pendingFirst = true;
  }
}
export function manualTurn(pa: PersonalAgent, taskId: string) {
  for (const row of pa.all(
    `SELECT m.id FROM pa_mandates m,json_each(m.data,'$.card.targets') j
  WHERE m.status NOT IN ('completed','stopped') AND json_extract(j.value,'$.taskId')=?`,
    taskId,
  )) {
    const m = get(pa, row.id);
    revoke(pa, m);
    m.pendingFirst = false;
    save(pa, m);
  }
}
export function mandateView(pa: PersonalAgent, id: string) {
  const m = get(pa, id);
  const links = m.card
    ? rows(pa, m, true).map((r) => ({ ...r, automatic: !!r.actionId }))
    : pa.all("SELECT taskId,assignmentId FROM pa_task_links WHERE mandateId=?", id);
  const { snapshot, seen, waiting, prior, ...view } = m;
  return { ...view, links, waitingFor: waiting?.waitingFor };
}
export function proposeMandate(pa: PersonalAgent, inputId: string, args: Row, watch = false) {
  const event = pa.get("SELECT mandateId,data FROM pa_events WHERE id=?", inputId)!;
  const id = event.mandateId ?? randomUUID();
  const ref = JSON.parse(event.data).reference;
  if (ref && watch)
    check(
      args.targets?.some((t: Row) => t.taskId === ref.taskId),
      "请跟进用户引用的任务",
    );
  const card = normalize(pa, args, watch, id, ref);
  const m: State = event.mandateId
    ? get(pa, id)
    : {
        id,
        title: card.goal,
        status: "pending",
        revision: 0,
        inputId,
        card,
        used: 0,
        stalls: 0,
        pendingFirst: !card.targets.length,
      };
  if (event.mandateId) {
    check(!terminal(m.status) && !watch, "已结束委托不能变更");
    revoke(pa, m);

    m.card = card;
  }
  m.title = card.goal;
  save(pa, m, watch ? "active" : "pending");
  pa.run("UPDATE pa_events SET mandateId=?,scope=? WHERE id=?", id, id, inputId);
  return { mandateId: id };
}
export function control(pa: PersonalAgent, id: string, raw: Row) {
  const m = get(pa, id);
  check(m.revision === raw.revision, "委托已更新，请刷新");
  const op = raw.operation;
  if (op === "clear") {
    check(terminal(m.status), "只能清除已结束委托");
    pa.run(
      `UPDATE pa_events SET text='',error=NULL,data='{}',status='cleared' WHERE mandateId=?
    AND status NOT IN ('running','pending') AND id NOT IN (SELECT json_extract(data,'$.quoteId') FROM pa_events
     WHERE status IN ('running','pending') AND json_type(data,'$.quoteId')='text')`,
      id,
    );
    return { mandateId: id };
  }
  check(!terminal(m.status), "委托已结束");
  if (["pause", "stop", "complete", "edit"].includes(op)) {
    revoke(pa, m);

    if (op === "pause") {
      check(m.status !== "paused");
      m.beforePause = m.status;
    }
    save(pa, m, ({ pause: "paused", stop: "stopped", complete: "completed", edit: "pending" } as Row)[op]);
  } else if (op === "confirm") {
    check(m.status === "pending", "请先申请修改委托");
    const card = normalize(pa, raw.card ?? m.card, false, id);
    check(card.rounds >= m.used, "总轮数不能小于已派发轮数");
    if (!card.targets.length) check(m.used === 0, "请选择已派发的任务");
    m.card = card;
    m.title = card.goal;
    m.snapshot = card.rounds ? scope(pa, m) : undefined;
    m.pendingFirst = !card.targets.length || (card.targets.length === 1 && !card.targets[0].assignmentId);
    m.seen = undefined;
    m.last = undefined;
    m.verdicts = undefined;
    m.stalls = 0;
    m.reason = undefined;
    m.question = undefined;
    m.answer = undefined;
    m.alert = undefined;
    save(pa, m, "active");
  } else if (op === "resume") {
    check(m.status === "paused");
    save(pa, m, m.beforePause ?? "active");
  } else {
    check(m.status === "needs_user" && ["retry", "answer"].includes(op));
    if (op === "answer") {
      check(m.question, "没有待答问题");
      m.answer = text(raw.answer, "回答");
      m.stalls = 0;
      m.verdicts = undefined;
      m.seen = undefined;
      pa.event(id, id, "input", m.answer);
    } else check(!m.question || m.answer, "请先回答问题");
    m.reason = undefined;
    save(pa, m, "active");
  }
  return { mandateId: id, revision: m.revision };
}

function stateKey(turns: Row[]) {
  return digest(turns.map((t) => [t.assignmentId, t.state, t.resultId, t.settlement_kind, t.resolution, t.lifecycle]));
}
function inspect(pa: PersonalAgent, m: State, turns: Row[]) {
  if (!pa.targets().some((t) => t.projectId === m.card.projectId)) return "项目已归档或删除";
  if (turns.some((t) => t.lifecycle !== "active")) return "项目或任务不可用";
  if (turns.some((t) => t.state === "needs_check")) return "派发待核对";
  for (const r of turns.filter(busy)) {
    const live = pa.host.progress?.(r.assignmentId);
    if (live?.waiting) return "工具等待审批或回答";
    if (live && (pa.host.now?.() ?? Date.now()) - live.lastProgressAt >= 20 * 60_000) return "超过 20 分钟没有进展";
  }
  return undefined;
}
export function verifyAutomatic(pa: PersonalAgent, id: string, assignment: string) {
  const m = get(pa, id);
  const turns = rows(pa, m).filter((t) => t.assignmentId !== assignment);
  check(
    m.status === "active" && !turns.some(busy) && !inspect(pa, m, turns) && m.last === stateKey(turns),
    "委托或验收依据已变化，禁止发送",
  );
}
function deliver(pa: PersonalAgent, m: State, turns: Row[], decision: Row) {
  check(m.used < m.card.rounds, "自动派发轮数用完");
  check(scope(pa, m) === m.snapshot, "执行范围变化，请重新确认");
  const target =
    m.card.targets.find((t) => t.taskId === (decision.taskId ?? turns.at(-1)?.taskId)) ?? m.card.targets[0];
  let instruction = decision.instruction;
  const raw: Row = { ...m.card, instruction, taskId: target?.taskId };
  if (target) {
    const source = turns.find((t) => t.assignmentId === target.assignmentId);
    const session = target.sessionId ?? source?.sessionId;
    const recent = turns.findLast(
      (t) =>
        t.taskId === target.taskId &&
        !t.review &&
        t.sessionId === session &&
        t.tool === m.card.tool &&
        t.state === "succeeded",
    );
    if (session && recent) raw.assignmentId = recent.assignmentId;
    else if (!m.pendingFirst) {
      const last = pa.get(
        `SELECT r.text FROM results r JOIN assignments a ON r.assignment_id=a.id WHERE a.task_id=? ORDER BY a.rowid DESC LIMIT 1`,
        target.taskId,
      );
      if (last) raw.instruction = instruction += "\n\n上轮答复（仅供参考）：\n" + last.text.slice(0, 4000);
    }
  }
  const { snapshot } = pa.prepare(raw, m.id);
  const { continuation, ...base } = snapshot;
  check(digest(base) === m.snapshot, "执行范围变化，请重新确认");
  const occupied = pa.conflicts(snapshot);
  if (occupied.length) {
    if (m.waiting?.waitingFor !== occupied[0].taskId || m.waiting?.key !== stateKey(turns)) {
      m.waiting = { decision, waitingFor: occupied[0].taskId, key: stateKey(turns) };
      save(pa, m);
    }
    return;
  }
  const action = pa.draft(m.inputId, raw, m.id);
  const { taskId, assignmentId } = pa.action(action.actionId, { decision: "confirm", digest: action.digest }, false);
  pa.run(
    "INSERT INTO pa_task_links(mandateId,taskId,assignmentId,actionId) VALUES(?,?,?,?)",
    m.id,
    taskId,
    assignmentId,
    action.actionId,
  );
  if (target) {
    target.assignmentId = assignmentId;
    target.sessionId = continuation?.sessionId;
  } else m.card.targets.push({ taskId, assignmentId });
  m.prior = { verdicts: m.verdicts, stalls: m.stalls, seen: m.seen, question: m.question, answer: m.answer };
  if (decision.verdicts) {
    m.verdicts = decision.verdicts;
    m.stalls = decision.stalls;
    m.seen = turns.map((t) => t.assignmentId);
  }
  m.used++;
  m.pendingFirst = false;
  m.waiting = undefined;
  m.last = stateKey(turns);
  m.question = undefined;
  m.answer = undefined;
  m.prior.eventId = pa.event(
    m.id,
    m.id,
    "notice",
    `第 ${m.used}/${m.card.rounds} 轮${!continuation && turns.length ? "（新会话）" : ""}：${instruction.slice(0, 80)}`,
    { taskId, assignmentId, roundNumber: m.used, instruction },
  );
  if (decision.usage)
    pa.run("UPDATE pa_events SET usage=? WHERE id=?", JSON.stringify(decision.usage), m.prior.eventId);
  save(pa, m);
  setImmediate(() => {
    if (!pa.closed) pa.host.schedule();
  });
}
function attempt(pa: PersonalAgent, m: State, turns: Row[], decision: Row) {
  pa.db.exec("SAVEPOINT auto_dispatch");
  try {
    deliver(pa, m, turns, decision);
    pa.db.exec("RELEASE auto_dispatch");
  } catch (e) {
    pa.db.exec("ROLLBACK TO auto_dispatch; RELEASE auto_dispatch");
    needs(pa, get(pa, m.id), e instanceof Error ? e.message : "派发未完成");
  }
}
function conclude(pa: PersonalAgent, m: State, turns: Row[], decision: Row) {
  const missing = (items: Row[]) => items.filter((v) => v.status !== "pass").length;
  const stalls = m.verdicts && missing(decision.verdicts) >= missing(m.verdicts) ? m.stalls + 1 : 0;
  if (decision.next === "dispatch" && stalls < 2 && m.used < m.card.rounds)
    return attempt(pa, m, turns, { ...decision, stalls });
  const event = pa.event(
    m.id,
    m.id,
    "notice",
    decision.question ?? (decision.next === "done" ? "依据答复，验收通过" : "依据答复，仍有缺项"),
  );
  pa.run("UPDATE pa_events SET usage=? WHERE id=?", JSON.stringify(decision.usage ?? null), event);
  m.prior = undefined;
  m.stalls = stalls;
  m.verdicts = decision.verdicts;
  m.seen = turns.map((t) => t.assignmentId);
  m.reason = undefined;

  m.last = stateKey(turns);
  m.answer = undefined;
  m.question = decision.question;
  if (decision.next === "done") save(pa, m, "completed");
  else needs(pa, m, decision.question ?? (m.used >= m.card.rounds ? "自动派发轮数用完" : "连续两次验收没有进展"));
}
export class MandateRunner {
  current?: { id: string; revision: number; abort: AbortController; work: Promise<void> };
  tick(pa: PersonalAgent) {
    if (this.current) {
      const m = get(pa, this.current.id);
      if (m.revision !== this.current.revision) this.current.abort.abort();
      return;
    }
    for (const { id } of pa.all(
      "SELECT id FROM pa_mandates WHERE status='active' OR (status='needs_user' AND json_extract(data,'$.alert')='progress') ORDER BY rowid",
    )) {
      const job = writeTransaction(pa.db, () => {
        const m = get(pa, id);
        if (!m.card) return;
        if (m.status === "needs_user" && m.alert !== "progress") return;
        const turns = rows(pa, m);
        if (turns.some((t) => t.state === "needs_check" && t.settlement_kind === "pa_recovering_unsent")) return;
        const issue = inspect(pa, m, turns);
        if (issue) {
          if (m.status === "active") {
            if (issue.includes("等待") || issue.startsWith("超过")) m.alert = "progress";
            needs(pa, m, issue);
          }
          return;
        }
        if (m.alert === "progress") {
          m.alert = undefined;
          m.reason = undefined;
          save(pa, m, "active");
        }
        if (m.status !== "active" || turns.some(busy)) return;
        const key = stateKey(turns);
        if (m.waiting?.key === key) return attempt(pa, m, turns, m.waiting.decision);
        if (m.waiting) m.waiting = undefined;
        if (m.pendingFirst && !turns.length)
          return attempt(pa, m, turns, { instruction: m.card.goal + "\n验收条件：\n" + m.card.criteria.join("\n") });
        if (!turns.length) return needs(pa, m, "没有可验收的轮次");
        for (const t of m.card.targets) {
          if (!t.sessionId) t.sessionId = turns.find((r) => r.assignmentId === t.assignmentId)?.sessionId;
        }
        const seen = new Set(m.seen);
        const changed = turns.filter((t) => !seen.has(t.assignmentId));
        const failed: string[] = [];
        for (const latest of changed) {
          const status = assignmentStatus(pa, latest.assignmentId);
          if (!status || status.background === "unknown" || status.background === "pending")
            return needs(pa, m, "执行结果待核对");
          if (
            (status.stopped || latest.state !== "succeeded" || status.background === "timeout") &&
            !m.handled?.includes(latest.assignmentId)
          ) {
            failed.push(latest.assignmentId);
          }
        }
        if (failed.length) {
          m.handled = [...(m.handled ?? []), ...failed];
          return needs(pa, m, "派发失败或中断，请核对后重试");
        }
        if (!pa.info().ready) return needs(pa, m, "模型未配置");
        const preview = changed.map((t) =>
          pa.get(
            `SELECT a.task_id AS taskId,a.id AS assignmentId,substr(a.instruction,1,4000) AS instruction,
         substr(r.text,1,8000) AS result,a.error FROM assignments a LEFT JOIN results r ON r.assignment_id=a.id WHERE a.id=?`,
            t.assignmentId,
          ),
        );
        return {
          m,
          key,
          context: {
            turns: preview,
            lastVerdicts: m.verdicts,
            question: m.question,
            answer: m.answer,
            remaining: m.card.rounds - m.used,
          },
        };
      });
      if (!job) continue;
      const { m, key, context } = job;
      const abort = new AbortController();
      const finish = (decision?: Row, usage?: unknown, error?: unknown) => {
        if (pa.closed || abort.signal.aborted) return;
        writeTransaction(pa.db, () => {
          const current = get(pa, id),
            turns = rows(pa, current);
          if (
            current.status !== "active" ||
            current.revision !== m.revision ||
            key !== stateKey(turns) ||
            turns.some(busy) ||
            inspect(pa, current, turns)
          )
            return;
          current.card = m.card;
          if (!decision)
            return needs(
              pa,
              current,
              error instanceof Error && error.message.startsWith("PA ") ? error.message : "验收失败，请重试",
            );
          conclude(pa, current, turns, { ...decision, usage });
        });
      };
      const work = import("./pa-evaluate.ts")
        .then(({ evaluateMandate }) => evaluateMandate(pa, m.card, context, abort.signal))
        .then((result) => finish(result.decision, result.usage))
        .catch((err) => finish(undefined, undefined, err))
        .catch((err) => pa.host.log?.warn("委托验收写入失败：" + String(err)))
        .finally(() => {
          this.current = undefined;
          if (!pa.closed) setImmediate(() => pa.wake());
        });
      this.current = { id, revision: m.revision, abort, work };
      break;
    }
  }
}
