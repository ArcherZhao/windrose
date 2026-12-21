import { createSignal, createMemo, For, Show, flush } from "solid-js";
import { render } from "@solidjs/web";
import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { Archive, Ellipsis, Pin, PinOff } from "@lucide/solid";
import { overviewStatusNames, queuedSessionBlocker } from "../../web/src/workspace-overview.js";
import "./style.css";

const fullFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "medium" });
const clockFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const dayFormat = new Intl.DateTimeFormat(undefined, { month: "numeric", day: "numeric" });
const yearDayFormat = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "numeric", day: "numeric" });

const nextSteps = {
  needs_check: "工作机尚未确认旧执行已停止。",
  failed: "派发失败 · 打开任务查看错误后重试",
  interrupted: "执行中断 · 打开任务继续或改派",
};

function RowTime(props) {
  const date = createMemo(() => new Date(props.value));
  const valid = () => Number.isFinite(date().getTime());
  const label = () => valid() ? fullFormat.format(date()) : "";
  const short = () => {
    if (!valid()) return "";
    const now = new Date(props.day + "T00:00:00");
    const clock = clockFormat.format(date());
    if (date().toDateString() === now.toDateString()) return clock;
    const day = (date().getFullYear() === now.getFullYear() ? dayFormat : yearDayFormat).format(date());
    return `${day} ${clock}`;
  };
  return <time dateTime={props.value} title={label()}>{short()}</time>;
}

function TaskLink(props) {
  function follow(event) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    props.actions.open(JSON.stringify([props.workstationKey, props.taskId]));
  }
  return <a class="overview-task-link"
    href={`/?workstation=${encodeURIComponent(props.workstationKey)}&task=${encodeURIComponent(props.taskId)}${props.anchor}`}
    onClick={follow}>{props.children}</a>;
}

function TaskCard(props) {
  const item = () => props.row.item;
  const workstation = () => props.row.workstation;
  const staleAt = () => props.row.staleAt;
  const key = () => props.row.key;
  const label = () => overviewStatusNames[item().state] ?? item().state;
  const state = () => staleAt() ? undefined : item().state;
  const blocker = createMemo(() => staleAt() ? null : queuedSessionBlocker(item()));
  const reason = () => item().state === "queued" ? blocker()?.reason ?? "等待调度" : nextSteps[item().state];
  const disabled = () => props.busy || item().pinnedSummaryStale || item().canArchive === false;
  const archiveLabel = () => item().canArchive === false ? "归档（有待处理项）" : "归档";
  const pinLabel = () => item().pinned ? "取消置顶" : "置顶";
  const archive = () => props.actions.archive(key());
  const pin = () => props.actions.pin(key());
  const open = () => props.expanded === key();
  const setOpen = expanded => props.onExpanded(expanded ? key() : null);
  const [gesture, suppress] = [ { current: null }, { current: false } ];
  function start(event) {
    suppress.current = false;
    if (!event.isPrimary || event.button !== 0 || !window.matchMedia("(max-width: 760px)").matches) return;
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, axis: null };
  }
  function move(event) {
    const drag = gesture.current;
    if (!drag || drag.id !== event.pointerId || drag.axis) return;
    const dx = Math.abs(event.clientX - drag.x);
    const dy = Math.abs(event.clientY - drag.y);
    if (Math.max(dx, dy) < 12) return;
    drag.axis = dx > dy ? "horizontal" : "vertical";
    if (drag.axis === "horizontal") event.currentTarget.setPointerCapture(event.pointerId);
  }
  function finish(event) {
    const drag = gesture.current;
    if (!drag || drag.id !== event.pointerId) return;
    gesture.current = null;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (drag.axis === "vertical" || (!drag.axis && Math.abs(dx) <= Math.abs(dy))) return;
    if (drag.axis === "horizontal" || Math.abs(dx) >= 12) suppress.current = true;
    if (dx <= -40) setOpen(true);
    else if (dx >= 40) setOpen(false);
  }
  return <li class="overview-task" data-key={key()}>
    <div class="task-list-row" data-sidebar-actions="" data-archive-open={open() ? true : undefined}
      onKeyDown={event => {
        if (event.key === "Escape" && open()) {
          event.stopPropagation();
          setOpen(false);
          event.currentTarget.querySelector("a")?.focus();
        }
      }}
      ref={element => {
        element.addEventListener("pointerdown", () => { suppress.current = false; }, true);
        element.addEventListener("click", event => {
          if (!suppress.current || !event.detail) return;
          suppress.current = false;
          event.preventDefault();
          event.stopPropagation();
        }, true);
      }}>
      <div class="task-list-row-link" onPointerDown={start} onPointerMove={move} onPointerUp={finish}
        onPointerCancel={() => { gesture.current = null; }}
        onDragStart={event => { if (gesture.current) event.preventDefault(); }}>
        <TaskLink workstationKey={workstation().key} taskId={item().taskId}
          anchor={item().resultId ? `#result-${item().resultId}` : `#assignment-${item().assignmentId}`}
          actions={props.actions}>
          <span class="overview-task-icon" aria-hidden="true">
            <span class={`task-status-dot ${state() ?? ""}`} />
          </span>
          <strong class="overview-task-title">{item().title ?? item().objective}</strong>
          <span class="overview-task-state" data-state={state()}>
            {staleAt() && "上次状态："}{label()}
          </span>
          <span class="muted overview-task-meta">
            {[workstation().name, item().projectName ?? item().projectId, item().toolName ?? item().toolId].filter(Boolean).join(" · ")}
            {!staleAt() && item().queuePosition != null && ` · 队列第 ${item().queuePosition} 位（${props.row.queuedCount} 条等待）`}
            <Show when={item().updatedAt}>{" · "}<RowTime value={item().updatedAt} day={props.day} /></Show>
          </span>
          <Show when={staleAt() || reason()}>
            <span class="overview-task-reason" data-state={state()}>
              <Show when={staleAt()} fallback={reason()}>上次同步 · <RowTime value={staleAt()} day={props.day} /></Show>
            </span>
          </Show>
        </TaskLink>
      </div>
      <div class="task-list-row-actions">
        <button type="button" class="quiet pin" aria-label={pinLabel()} title={pinLabel()} onClick={pin}>
          <Show when={item().pinned} fallback={<Pin size={15} aria-hidden="true" />}><PinOff size={15} aria-hidden="true" /></Show>
        </button>
        <button type="button" class="quiet" disabled={disabled()} onClick={archive}
          aria-label={archiveLabel()} title={archiveLabel()}><Archive size={15} aria-hidden="true" /></button>
      </div>
      <button type="button" class="task-list-row-archive" disabled={disabled()} onClick={archive}
        aria-label={item().canArchive === false ? "归档（有待处理派发）" : "归档"}>
        归档<Show when={item().canArchive === false}><small>有待处理项</small></Show>
      </button>
      <DropdownMenu modal={false} placement="bottom-end" gutter={4}>
        <DropdownMenu.Trigger type="button" class="task-list-row-menu quiet" aria-label="任务操作">
          <Ellipsis size={16} aria-hidden="true" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content data-slot="dropdown-menu-content">
            <DropdownMenu.Item data-slot="dropdown-menu-item" onSelect={pin}>{pinLabel()}</DropdownMenu.Item>
            <DropdownMenu.Item data-slot="dropdown-menu-item" disabled={disabled()} onSelect={archive}>{archiveLabel()}</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu>
    </div>
    <Show when={blocker()}>
      <div class="overview-blocker" data-state={blocker().state}>
        <TaskLink workstationKey={workstation().key} taskId={blocker().taskId} anchor={`#${blocker().anchor}`} actions={props.actions}>
          {blocker().action}
        </TaskLink>
      </div>
    </Show>
  </li>;
}

function Overview(props) {
  const [filter, setFilter] = createSignal("");
  const [expanded, setExpanded] = createSignal(null);
  const query = createMemo(() => filter().toLocaleLowerCase());
  const rows = createMemo(() => props.snapshot.rows.filter(({ item }) =>
    (item.title ?? item.objective).toLocaleLowerCase().includes(query())));
  return <main class="workspace-overview bench-overview">
    <h1>任务总览</h1>
    <label class="bench-filter" for="filter">
      筛选任务
      <input id="filter" value={filter()} onInput={event => setFilter(event.currentTarget.value)} />
    </label>
    <ul class="overview-list">
      <For each={rows()} keyed={row => row.key}>
        {row => <TaskCard row={row()} day={props.snapshot.day} busy={props.snapshot.busy}
          actions={props.actions} expanded={expanded()} onExpanded={setExpanded} />}
      </For>
    </ul>
  </main>;
}

export function mount(root, initial, actions) {
  const [snapshot, setSnapshot] = createSignal(initial);
  render(() => <Overview snapshot={snapshot()} actions={actions} />, root);
  flush();
  return (next, sync = false) => {
    setSnapshot(next);
    if (sync) flush();
  };
}
