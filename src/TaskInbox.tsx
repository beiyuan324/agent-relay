import { ChevronRight, RefreshCw } from "lucide-react";
import { Modal } from "./Modal";
import { approvalLabel } from "./approvals";
import type { NativeWorkbenchSnapshot } from "./native-workbench";
import { threadTitle } from "./presentation";
import { projectForThread, type ProjectCatalog } from "./projects";
import type { Json } from "./relay-types";

export type InboxTarget = { device: string; threadId?: string; requestId?: string; queue?: boolean };

export function TaskInbox({ devices, reachable, approvals, queues, catalogs, findThread, refresh, refreshAll, select, close }: {
  devices: ReadonlyMap<string, string>;
  reachable: ReadonlySet<string>;
  approvals: Partial<Record<string, { requests: Json[]; loading: boolean; error?: string }>>;
  queues: NativeWorkbenchSnapshot["queues"];
  catalogs: Partial<Record<string, ProjectCatalog>>;
  findThread: (device: string, id: string) => Json | undefined;
  refresh: (device: string) => void;
  refreshAll: () => void;
  select: (target: InboxTarget) => void;
  close: () => void;
}) {
  const groups = [...new Set([...reachable, ...Object.values(queues).map(queue => queue.device)])].flatMap(device => {
    const online = reachable.has(device);
    const pending = online ? approvals[device] : undefined;
    const approvalsForDevice = (pending?.requests ?? []).map(request => {
      const id = String(request.id);
      const threadId = typeof request.params?.threadId === "string" ? request.params.threadId : undefined;
      const reason = [request.params?.reason, request.params?.message].find(value => typeof value === "string" && value.trim());
      return { key: "approval:" + id, title: approvalLabel(request.method), reason, target: { device, threadId, requestId: id }, thread: { id: threadId, cwd: request.params?.cwd } };
    });
    const queuesForDevice = Object.values(queues).filter(queue => queue.device === device).flatMap(queue => {
      const failed = queue.items.filter(item => item.status === "failed");
      if (!queue.items.length || (!failed.length && !queue.paused)) return [];
      const errors = [...new Set(failed.map(item => item.error).filter(Boolean))];
      return [{
        key: "queue:" + queue.threadId,
        title: [failed.length ? `${failed.length} 条消息发送未确认` : "", queue.paused ? "队列已暂停" : ""].filter(Boolean).join(" · "),
        reason: [...new Set([queue.paused, ...errors].filter(Boolean))].join(" · "),
        target: { device, threadId: queue.threadId, queue: true },
        thread: queue.thread,
      }];
    });
    const rows = [...approvalsForDevice, ...queuesForDevice];
    return rows.length || pending?.error || pending?.loading ? [{ device, online, pending, rows }] : [];
  });

  return <Modal title="任务收件箱" wide close={close} footer={<button className="secondary" disabled={!reachable.size} onClick={refreshAll}><RefreshCw size={15} />刷新收件箱</button>}>
    {!groups.length && <p className="muted">{reachable.size ? "暂无待处理任务。" : "当前没有可访问的执行设备。"}</p>}
    {groups.map(({ device, online, pending, rows }) => <section className="inbox-group" key={device}>
      <h3>{devices.get(device) ?? device}{!online && <small>离线</small>}</h3>
      {pending?.loading && <p className="muted micro" role="status">正在读取待审批…</p>}
      {pending?.error && <div className="inbox-error" role="status"><span>无法读取待审批。{pending.error}</span><button className="secondary small" onClick={() => refresh(device)}>重试此设备</button></div>}
      {rows.map(row => {
        const id = row.target.threadId;
        const thread: Json = { ...row.thread, ...(id ? findThread(device, id) : undefined) };
        const catalog = catalogs[device];
        const project = id && catalog ? projectForThread(thread, catalog)?.name : undefined;
        const context = [thread.name || thread.title || thread.preview ? threadTitle(thread) : id || "未关联会话", project].filter(Boolean).join(" · ");
        return <button className="inbox-row" key={row.key} disabled={!online} onClick={() => select(row.target)}>
          <span><strong>{row.title}</strong><small>{context}</small>{row.reason && <small>{row.reason}</small>}</span><ChevronRight size={16} aria-hidden="true" />
        </button>;
      })}
    </section>)}
  </Modal>;
}
