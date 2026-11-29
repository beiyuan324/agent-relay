import { createContext, memo, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { AlertCircle, Blocks, ChevronRight, FileCode2, ListChecks, Loader2, MessageSquare, X } from "lucide-react";
import type { Json } from "./relay-types";
import { displayText as output, messageBody, messageLinks, referenceKind, type MessageReference } from "./message-text";
import { HistoryOutputContext, ToolActivityGroup } from "./ToolActivity";
import { message } from "./presentation";
import type { SearchHit } from "./thread-history";

const PlanContext = createContext<((plan: string) => void) | undefined>(undefined);
const ReferenceContext = createContext<((reference: MessageReference) => void) | undefined>(undefined);
function ReferenceLink({ href, label, children }: MessageReference & { children?: ReactNode }) {
  const open = useContext(ReferenceContext);
  const kind = referenceKind(href);
  if (!kind) return href && defaultUrlTransform(href) ? <a href={href} target="_blank" rel="noreferrer noopener">{children || label}</a> : <>{children || label}</>;
  if (kind === "web") return <a className="message-link" href={href} target="_blank" rel="noreferrer noopener">{children || label}</a>;
  const icon = kind === "thread" ? <MessageSquare size={13} aria-hidden="true" /> : kind === "plugin" || kind === "app" ? <Blocks size={13} aria-hidden="true" /> : <FileCode2 size={13} aria-hidden="true" />;
  const content = <>{icon}<span>{children || label}</span></>;
  if (!open) return <span className="message-reference" title={href}>{content}</span>;
  return <a className="message-reference" href={href} title={kind === "thread" ? "打开引用会话：" + label : "查看引用：" + label} onClick={event => { event.preventDefault(); open({ href, label }); }}>{content}</a>;
}
function linkedText(text: string, key: string): ReactNode[] {
  return messageLinks(text).map((part, index) => typeof part === "string" ? part : <ReferenceLink key={key + ":" + index} {...part} />);
}
const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml
    urlTransform={url => referenceKind(url) ? url : defaultUrlTransform(url)}
    components={{
      a: ({ children, href }) => <ReferenceLink href={href || ""} label={typeof children === "string" ? children : href || "引用"}>{children}</ReferenceLink>,
      pre: ({ children }) => <pre tabIndex={0} aria-label="代码块">{children}</pre>,
      table: ({ children }) => <div className="markdown-table" tabIndex={0} role="region" aria-label="消息表格"><table>{children}</table></div>,
    }}>{text}</ReactMarkdown></div>;
});
function UserText({ part }: { part: Json }) {
  const text = part.text as string;
  const body = messageBody(text);
  const elements = part.text_elements || part.textElements;
  const encoder = new TextEncoder(), bytes = encoder.encode(text), decoder = new TextDecoder(), content: ReactNode[] = [];
  const ranges: Json[] = Array.isArray(elements) ? [...elements].sort((a, b) => (a.byte_range || a.byteRange)?.start - (b.byte_range || b.byteRange)?.start) : [];
  // Ranges refer to the original UTF-8 message, including any hidden context.
  let cursor = encoder.encode(text.slice(0, body.offset)).length;
  for (const element of ranges) {
    const range = element.byte_range || element.byteRange;
    if (!range || !Number.isInteger(range.start) || !Number.isInteger(range.end) || range.start < cursor || range.end <= range.start || range.end > bytes.length) continue;
    if (range.start > cursor) content.push(...linkedText(decoder.decode(bytes.subarray(cursor, range.start)), "text:" + cursor));
    const literal = decoder.decode(bytes.subarray(range.start, range.end));
    const links = messageLinks(literal);
    const link = links.length === 1 && typeof links[0] !== "string" ? links[0] : null;
    const label = typeof element.placeholder === "string" ? element.placeholder : link?.label || literal;
    const binding = (part.bindings as Json[] | undefined)?.find(binding => label === "@" + binding.name || label === "$" + binding.name);
    const reference = link ? { ...link, label } : binding?.path && referenceKind(binding.path) ? { href: binding.path as string, label } : null;
    content.push(reference ? <ReferenceLink key={range.start} {...reference} /> : <span className="message-mention" key={range.start} title={literal}>{label}</span>);
    cursor = range.end;
  }
  if (cursor < bytes.length) content.push(...linkedText(decoder.decode(bytes.subarray(cursor)), "text:" + cursor));
  return <div className="user-text-part">{content}{body.context && <details className="message-context"><summary>引用上下文</summary><pre>{body.context}</pre></details>}</div>;
}
const Item = memo(function Item({ item, active = false, timing }: { item: Json; active?: boolean; timing?: ReactNode }) {
  const implementPlan = useContext(PlanContext);
  switch (item.type) {
    case "userMessage": {
      const content: Json[] = item.content || [];
      const richText = content.some(part => part.text_elements?.length || part.textElements?.length);
      const text = content.map(part => part.text || "").join("\n");
      return <div className="message user-message"><div className="message-label">你</div><div className="user-bubble">{content.map((part, i) => {
        if (typeof part.text === "string") return <UserText key={i} part={{ ...part, bindings: content.filter(binding => binding.type === "mention" || binding.type === "skill") }} />;
        if (part.type === "mention" || part.type === "skill") return richText || text.includes("@" + part.name) || text.includes("$" + part.name) ? null : <ReferenceLink key={i} href={part.path || ""} label={(part.type === "skill" ? "$" : "@") + part.name} />;
        return <span className="muted" key={i}>[{part.type || "附件"}]</span>;
      })}</div></div>;
    }
    case "agentMessage":
      return <div className="message agent-message"><div className="message-label"><span className="codex-mark">✳</span> Codex{timing}</div><Markdown text={item.text || ""} /></div>;
    case "plan":
      return <section className="message plan-message" aria-label="Codex 计划"><div className="message-label"><ListChecks size={15} />计划{timing}</div><Markdown text={typeof item.text === "string" ? item.text : ""} />{!active && item.text?.trim() && implementPlan && <div className="plan-actions"><button type="button" className="primary small" onClick={() => implementPlan(item.text)}>实施此计划</button></div>}</section>;
    case "contextCompaction":
      return <div className="command-transcript-note"><span role="status">{active ? "正在压缩会话上下文…" : "会话上下文已压缩"}</span>{timing}</div>;
    case "exitedReviewMode":
      return <section className="message agent-message"><div className="message-label">代码审查结果{timing}</div><Markdown text={item.review || "审查已结束。"} /></section>;
  }
});
function ProcessItems({ items, active }: { items: Json[]; active: boolean }) {
  const groups: { tools: boolean; items: Json[]; key: string }[] = [];
  for (const [index, item] of items.entries()) {
    const tools = item.type !== "agentMessage";
    const previous = groups[groups.length - 1];
    if (tools && previous?.tools) previous.items.push(item);
    else groups.push({ tools, items: [item], key: `${tools ? "tools" : "item"}:${item.id ?? index}` });
  }
  return <>{groups.map(group => group.tools
    ? <ToolActivityGroup key={group.key} items={group.items} active={active} />
    : <Item key={group.key} item={group.items[0]} active={active} />)}</>;
}
function finiteMilliseconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
function turnTimestamp(ms: unknown, seconds: unknown): number | null {
  const precise = finiteMilliseconds(ms), unix = finiteMilliseconds(seconds);
  return precise ?? (unix == null ? null : unix * 1000);
}
function elapsedTime(turn: Json, active: boolean, now: number): { ms: number | null; estimated: boolean } {
  const duration = finiteMilliseconds(turn.durationMs);
  if (!active && duration != null) return { ms: duration, estimated: false };
  const start = turnTimestamp(turn.startedAtMs, turn.startedAt);
  const end = turnTimestamp(turn.completedAtMs, turn.completedAt);
  if (start != null && end != null && end >= start) return { ms: end - start, estimated: false };
  const observedStart = finiteMilliseconds(turn.relayTiming?.startedAtMs);
  const observedEnd = finiteMilliseconds(turn.relayTiming?.completedAtMs);
  if (observedStart != null && observedEnd != null && observedEnd >= observedStart) return { ms: observedEnd - observedStart, estimated: true };
  const liveStart = observedStart ?? start;
  if (active && liveStart != null) return { ms: Math.max(0, now - liveStart), estimated: true };
  return { ms: null, estimated: false };
}
function formatElapsed(ms: number): string {
  if (ms < 1000) return "<1s";
  const total = Math.floor(ms / 1000), hours = Math.floor(total / 3600), minutes = Math.floor(total / 60) % 60, seconds = total % 60;
  return [hours ? `${hours}h` : "", minutes ? `${minutes}m` : "", seconds || (!hours && !minutes) ? `${seconds}s` : ""].filter(Boolean).join(" ");
}
const Turn = memo(function Turn({ turn, running, hitItem, loadItems, loadOutput, offline }: {
  turn: Json; running: boolean; hitItem?: string; offline: boolean;
  loadItems?: (turnId: string, cursor: string | null) => Promise<void>;
  loadOutput?: (turnId: string, itemId: string) => Promise<void>;
}) {
  const active = running && turn.status === "inProgress";
  const [expanded, setExpanded] = useState(active);
  const [now, setNow] = useState(Date.now);
  const [loadingItems, setLoadingItems] = useState(false);
  const [itemError, setItemError] = useState("");
  const partial = turn.relayHasItemHistory && turn.status !== "inProgress" && turn.relayItemCursor !== null;
  useEffect(() => { if (turn.status !== "inProgress") setExpanded(false); }, [turn.status]);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  // Hide reasoning before grouping so it neither splits tool calls nor creates empty process sections.
  const items: Json[] = (turn.items || []).filter((item: Json) => item.type !== "reasoning");
  const users = items.filter(item => item.type === "userMessage");
  const answers = new Set(items.filter(item => (item.type === "agentMessage" && item.id === hitItem) || item.type === "plan" || item.type === "contextCompaction" || item.type === "exitedReviewMode" || (
    item.type === "agentMessage" && ["partial_answer", "final_answer", "final"].includes(item.phase)
  )));
  // Older history may omit phase. Only promote a trailing reply after successful completion.
  if (!items.some(item => item.type === "agentMessage" && ["partial_answer", "final_answer", "final"].includes(item.phase)) && turn.status === "completed") {
    const last = items[items.length - 1];
    if (last?.type === "agentMessage" && !last.phase && typeof last.text === "string" && last.text.trim()) answers.add(last);
  }
  const process = items.filter(item => item.type !== "userMessage" && !answers.has(item));
  const results = items.filter(item => answers.has(item));
  const elapsed = elapsedTime(turn, active, now);
  const duration = elapsed.ms == null ? "用时未知" : `${elapsed.estimated ? "约 " : ""}${formatElapsed(elapsed.ms)}`;
  const label = turn.status === "inProgress" && !running ? "状态待同步"
    : active ? `处理中${elapsed.ms == null ? "" : ` · ${duration}`}`
    : elapsed.ms == null ? (process.length ? `处理过程 · ${duration}` : duration)
    : `用时 ${duration}`;
  const timingHint = elapsed.ms == null ? "此记录未提供完整计时数据" : elapsed.estimated ? "按本次连接收到的开始和结束时间估算" : "使用会话返回的处理用时";
  const timing = !process.length ? <span className="turn-timing" title={timingHint}>{active && <Loader2 size={12} className="spin" aria-hidden="true" />}{label}</span> : undefined;
  const renderMessage = (item: Json, itemTiming?: ReactNode) => item.id === hitItem
    ? <div key={item.id} data-search-hit className="transcript-search-hit"><Item item={item} active={active} timing={itemTiming} /></div>
    : <Item key={item.id} item={item} active={active} timing={itemTiming} />;
  return <HistoryOutputContext.Provider value={offline || !loadOutput ? undefined : itemId => loadOutput(turn.id, itemId)}><section className="turn">
    {users.map(item => renderMessage(item))}
    {Array.isArray(turn.plan) && !!turn.plan.length && <div className="turn-plan"><strong>执行计划</strong>{turn.planExplanation && <p>{turn.planExplanation}</p>}<ol>{turn.plan.map((step: Json, index: number) => <li key={index} data-status={step.status}>{step.step}{step.status === "inProgress" ? " · 进行中" : ""}</li>)}</ol></div>}
    {process.length > 0 ? <details className="turn-process" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="turn-process-summary" title={`${timingHint}；点击展开或收起处理过程`}><span>{active && <Loader2 size={14} className="spin" />}{label}</span><ChevronRight size={14} className="turn-process-chevron" /></summary>
      {expanded && <div className="turn-process-body"><ProcessItems items={process} active={active} /></div>}
    </details> : !results.length && <div className="turn-status">{timing}</div>}
    {results.map((item, index) => renderMessage(item, index === results.length - 1 ? timing : undefined))}
    {partial && loadItems && <div className="history-item-actions"><button type="button" className="secondary small" disabled={offline || loadingItems} onClick={async () => {
      setLoadingItems(true);
      setItemError("");
      try {
        await loadItems(turn.id, turn.relayItemCursor ?? null);
        setExpanded(true);
      } catch (error) { setItemError(message(error)); }
      finally { setLoadingItems(false); }
    }}>{loadingItems ? "正在读取条目…" : turn.relayItemCursor ? "加载更多回合条目" : "加载回合条目"}</button>{itemError && <span role="alert">{itemError}</span>}</div>}
    {turn.status === "completed" && !partial && !results.length && !!process.length && <div className="turn-note">此回合没有最终答复，可展开处理过程查看。</div>}
    {turn.error && <div className="inline-error"><AlertCircle size={15} /><span>{turn.error.message || output(turn.error)}</span></div>}
    {turn.status === "failed" && !turn.error && <div className="inline-error"><AlertCircle size={15} />此回合执行失败，可展开处理过程查看详情。</div>}
    {turn.status === "interrupted" && <div className="turn-note">此回合已停止或连接已结束。</div>}
  </section></HistoryOutputContext.Provider>;
});
export function Transcript({ conversationKey, scrollPositions, thread, running, older, hasOlder, loading, offline = false, onReference, onImplementPlan,
  hit, returnToLatest, loadItems, loadOutput, emptyMessage }: {
  conversationKey: string;
  scrollPositions: Map<string, number>;
  thread: Json;
  running: boolean;
  older: () => void;
  hasOlder: boolean;
  loading: boolean;
  offline?: boolean;
  emptyMessage?: string;
  hit?: SearchHit | null;
  returnToLatest?: () => void;
  loadItems?: (turnId: string, cursor: string | null) => Promise<void>;
  loadOutput?: (turnId: string, itemId: string) => Promise<void>;
  onReference?: (reference: MessageReference) => void;
  onImplementPlan?: (plan: string) => void;
}) {
  const bottom = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const displayed = useRef<{ key: string; restoring: boolean } | null>(null);
  const olderAnchor = useRef<{ height: number; top: number } | null>(null);
  const [away, setAway] = useState(false);
  const positionedHit = useRef<SearchHit | null>(null);
  const rememberPosition = (top?: number) => {
    if (top === undefined) scrollPositions.delete(conversationKey);
    else scrollPositions.set(conversationKey, top);
    setAway(top !== undefined);
  };
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    if (displayed.current?.key !== conversationKey) {
      displayed.current = { key: conversationKey, restoring: true };
      olderAnchor.current = null;
    }
    if (!hit) positionedHit.current = null;
    if (hit && positionedHit.current !== hit) {
      const target = el.querySelector("[data-search-hit]");
      if (!target) return;
      positionedHit.current = hit;
      displayed.current.restoring = false;
      olderAnchor.current = null;
      target.scrollIntoView({ block: "center", behavior: "auto" });
      return;
    }
    if (displayed.current.restoring) {
      const top = scrollPositions.get(conversationKey);
      setAway(top !== undefined);
      if (top !== undefined && loading && top > el.scrollHeight - el.clientHeight) return;
      displayed.current.restoring = false;
      if (top !== undefined) {
        el.scrollTop = top;
        return;
      }
    }
    const anchor = olderAnchor.current;
    if (anchor) {
      if (loading) return;
      olderAnchor.current = null;
      el.scrollTop = anchor.top + el.scrollHeight - anchor.height;
      scrollPositions.set(conversationKey, el.scrollTop);
    } else if (!hit && !scrollPositions.has(conversationKey)) {
      bottom.current?.scrollIntoView({ block: "end", behavior: "auto" });
    }
  }, [conversationKey, scrollPositions, thread, loading, hit]);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!hit && !scrollPositions.has(conversationKey)) bottom.current?.scrollIntoView({ block: "end", behavior: "auto" });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [conversationKey, scrollPositions, hit]);
  const latest = () => {
    if (displayed.current) displayed.current.restoring = false;
    olderAnchor.current = null;
    rememberPosition();
    if (hit && returnToLatest) { returnToLatest(); return; }
    bottom.current?.scrollIntoView({ block: "end", behavior: "auto" });
  };
  return <ReferenceContext.Provider value={onReference}><PlanContext.Provider value={onImplementPlan}><div className="transcript-wrapper"><div className="transcript" ref={scroll} onScroll={event => {
    if (hit || displayed.current?.restoring) return;
    const { scrollHeight, clientHeight, scrollTop } = event.currentTarget;
    rememberPosition(scrollHeight - clientHeight - scrollTop < 100 ? undefined : scrollTop);
  }}>
    <div className="transcript-inner">
      {hasOlder && <button className="load-older" disabled={offline || loading} title={offline ? "连接恢复后可加载更早的回合" : undefined} onClick={() => {
        const el = scroll.current;
        if (el) {
          olderAnchor.current = { height: el.scrollHeight, top: el.scrollTop };
          rememberPosition(el.scrollTop);
        }
        older();
      }}>{loading ? "正在读取…" : "加载更早的回合"}</button>}
      {emptyMessage && !loading && !running && !hasOlder && !thread.interrupted && !thread.turns?.length && <p className="transcript-empty">{emptyMessage}</p>}
      {(thread.turns || []).map((turn: Json) => <Turn key={`${conversationKey}:${turn.id}`} turn={turn} running={running && turn.status === "inProgress"} hitItem={hit?.turnId === turn.id ? hit?.itemId : undefined} offline={offline || loading} loadItems={loadItems} loadOutput={loadOutput} />)}
      {running && !(thread.turns || []).some((turn: Json) => turn.status === "inProgress") && <div className="working-indicator"><span className="pulse-dot" />Codex 正在处理</div>}
      {thread.interrupted && <div className="inline-error"><AlertCircle size={15} />进程连接已结束，请刷新会话确认最终状态。</div>}
      <div ref={bottom} />
    </div>
  </div>{(away || hit) && <button className="jump-latest" disabled={!!hit && (offline || loading)} onClick={latest} aria-label="回到最新消息">回到最新消息 ↓</button>}</div></PlanContext.Provider></ReferenceContext.Provider>;
}

export function Inspector({ thread, close }: { thread: Json | undefined; close: () => void }) {
  const changes: Json[] = (thread?.turns || []).flatMap((turn: Json) => (turn.items || []).filter((item: Json) => item.type === "fileChange").flatMap((item: Json) => item.changes || []));
  const diffs: string[] = (thread?.turns || []).filter((turn: Json) => turn.diff).map((turn: Json) => turn.diff);
  return <aside className="inspector" id="file-inspector" aria-label="文件变更"><div className="inspector-heading"><h2>文件变更</h2><span className="count">{changes.length}</span><button className="icon-button" title="关闭文件变更" aria-label="关闭文件变更" onClick={close}><X size={17} /></button></div>{!changes.length && !diffs.length ? <div className="inspector-empty"><FileCode2 size={26} strokeWidth={1.3} /><p>暂无文件变更</p></div> : <div className="inspector-content">{changes.map((change, i) => <details key={i}><summary><FileCode2 size={14} /><span title={change.path}>{change.path}</span></summary><pre className="diff">{change.diff || output(change.kind)}</pre></details>)}{diffs.map((diff, i) => <details key={`diff-${i}`}><summary>回合差异 {i + 1}</summary><pre className="diff">{diff}</pre></details>)}</div>}</aside>;
}
