import { useState } from "react";
import { Copy, Loader2 } from "lucide-react";
import { copyText } from "./api";
import { Modal } from "./Modal";
import { message } from "./presentation";
import type { Json } from "./relay-types";
import { commandText, HistoryOutputContext, ToolActivity } from "./ToolActivity";
import { Markdown } from "./Transcript";
import { elapsedLabel, elapsedTime, incompleteTurn, turnReplies } from "./turn-evidence";

const statusLabels: Record<string, string> = { completed: "已完成", failed: "失败", interrupted: "已中断" };

function deliveryEvidence(turn: Json) {
  const items: Json[] = (turn.items ?? []).filter((item: Json) => item.type !== "reasoning");
  const reply = turnReplies(turn, items)
    .filter(item => item.phase !== "partial_answer" && typeof item.text === "string" && item.text.trim())
    .map(item => item.text as string);
  const files = items.filter(item => item.type === "fileChange");
  const paths = [...new Set(files.flatMap(item => (item.changes as Json[] | undefined) ?? [])
    .flatMap(change => typeof change.path === "string" && change.path ? [change.path] : []))];
  const commands = items.filter(item => item.type === "commandExecution").map(item => ({
    item, command: commandText(item) || "未记录",
    result: typeof item.exitCode === "number" ? `退出码 ${item.exitCode}`
      : typeof item.status === "string" && item.status ? `状态 ${item.status}` : "结果未记录",
  }));
  return { status: statusLabels[turn.status], duration: elapsedLabel(elapsedTime(turn, false, 0)), partial: incompleteTurn(turn),
    reply, files, paths, commands, diff: typeof turn.diff === "string" ? turn.diff : "" };
}

function fenced(text: string) {
  let length = 3;
  for (const run of text.matchAll(/~+/g)) length = Math.max(length, run[0].length + 1);
  const fence = "~".repeat(length);
  return [fence, text, fence].join("\n");
}

function deliveryMarkdown(evidence: ReturnType<typeof deliveryEvidence>) {
  const { status, duration, partial, reply, paths, commands } = evidence;
  const sections = [`# 回合交付卡\n\n${status} · ${duration}`];
  if (partial) sections.push("> 条目未加载完整");
  if (reply.length) sections.push("## 最终答复\n\n" + reply.join("\n\n"));
  if (paths.length) sections.push("## 文件变更\n\n" + fenced(paths.join("\n")));
  if (commands.length) sections.push("## 执行命令\n\n" + commands.map(({ command, result }) =>
    `- ${result.replace(/[\r\n]/g, " ")}\n\n${fenced(command).split("\n").map(line => "  " + line).join("\n")}`).join("\n\n"));
  return sections.join("\n\n");
}

export function TurnDeliveryCard({ turn, subtitle, offline, busy, loadItems, loadOutput, close }: {
  turn: Json;
  subtitle: string;
  offline: boolean;
  busy: boolean;
  loadItems: (id: string, cursor: string | null) => Promise<void>;
  loadOutput: (id: string, itemId: string) => Promise<void>;
  close: () => void;
}) {
  const evidence = deliveryEvidence(turn);
  const { status, duration, partial, reply, files, paths, commands, diff } = evidence;
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [copyState, setCopyState] = useState("");
  const markdown = deliveryMarkdown(evidence);
  const [copyError, setCopyError] = useState("");
  const loadMore = async () => {
    setLoading(true);
    setLoadError("");
    setCopyState("");
    try { await loadItems(turn.id, turn.relayItemCursor ?? null); }
    catch (error) { setLoadError(message(error)); }
    finally { setLoading(false); }
  };
  const copy = async () => {
    setCopyState("");
    setCopyError("");
    try { await copyText(markdown); setCopyState(markdown); }
    catch (error) { setCopyError(message(error)); }
  };
  return <Modal title="回合交付卡" subtitle={subtitle} close={close} wide
    footer={<><span role="status">{copyState && copyState === markdown && "已复制"}</span><button className="secondary" disabled={loading} onClick={() => void copy()}><Copy size={15} />复制为 Markdown</button></>}>
    <div className="delivery-meta"><strong>{status}</strong><span>{duration}</span></div>
    {partial && <div className="delivery-incomplete">
      <span role="status">{offline ? "条目未加载完整，连接恢复后可继续读取。" : "条目未加载完整"}</span>
      <button className="secondary small" onClick={() => void loadMore()} disabled={offline || busy || loading}>
        {loading && <Loader2 className="spin" size={14} aria-hidden="true" />}{loading ? "正在读取…" : "继续读取条目"}
      </button>
    </div>}
    {loadError && <p role="alert" className="error-text">{loadError}</p>}
    {copyError && <p role="alert" className="error-text">{copyError}</p>}
    <HistoryOutputContext.Provider value={offline || busy ? undefined : itemId => loadOutput(turn.id, itemId)}>
      {(reply.length > 0 || !partial) && <section className="delivery-section">
        <h3>最终答复</h3>
        {reply.length ? reply.map((text, index) => <Markdown key={index} text={text} />) : <p className="muted">未记录最终答复。</p>}
      </section>}
      {(files.length > 0 || diff || !partial) && <section className="delivery-section">
        <h3>文件变更</h3>
        {!!paths.length && <ul className="delivery-paths">{paths.map(path => <li key={path}>{path}</li>)}</ul>}
        {files.map(item => <ToolActivity key={item.id} item={item} active={false} />)}
        {diff && <details className="delivery-diff"><summary>回合差异</summary><pre className="diff">{diff}</pre></details>}
        {!files.length && !diff && <p className="muted">未记录文件变更。</p>}
      </section>}
      {(commands.length > 0 || !partial) && <section className="delivery-section">
        <h3>执行命令</h3>
        {commands.length ? <ol className="delivery-commands">{commands.map(({ item, result }) => <li key={item.id}>
          <span className="muted micro">{result}</span><ToolActivity item={item} active={false} />
        </li>)}</ol> : <p className="muted">未记录执行命令。</p>}
      </section>}
    </HistoryOutputContext.Provider>
  </Modal>;
}
