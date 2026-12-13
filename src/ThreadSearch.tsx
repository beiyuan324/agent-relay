import { useEffect, useRef, useState, type ReactNode } from "react";
import { Modal } from "./Modal";
import { message, threadTitle } from "./presentation";
import type { Json } from "./relay-types";
import { searchOccurrences, searchThreads, type Occurrence, type SearchHit, type SearchPage } from "./thread-history";

function useSearchPage<T>(load: (cursor: string | null) => Promise<SearchPage<T>>) {
  const [rows, setRows] = useState<T[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const reload = useRef<(cursor: string | null) => void>(() => {});
  const read = useRef(load);
  read.current = load;
  useEffect(() => {
    let current = true;
    let busy = false;
    const seen = new Set<string>();
    reload.current = async cursor => {
      if (!current || busy) return;
      busy = true;
      if (cursor === null) seen.clear();
      setLoading(true);
      setError("");
      try {
        const { data, nextCursor } = await read.current(cursor);
        if (!current) return;
        setRows(previous => cursor ? [...previous, ...data] : data);
        if (nextCursor && seen.has(nextCursor)) {
          setNext(null);
          setError("Codex 返回了重复的搜索游标");
        } else {
          if (nextCursor) seen.add(nextCursor);
          setNext(nextCursor);
        }
      } catch (failure) {
        if (current) setError(message(failure));
      } finally {
        busy = false;
        if (current) setLoading(false);
      }
    };
    reload.current(null);
    return () => { current = false; };
  }, []);
  return { rows, next, loading, error, loadMore: () => reload.current(next) };
}

function SearchResults<T>({ load, render, empty }: {
  load: (cursor: string | null) => Promise<SearchPage<T>>;
  render: (row: T, index: number) => ReactNode;
  empty: string;
}) {
  const { rows, next, loading, error, loadMore } = useSearchPage(load);
  return <div className="body-search-results" aria-busy={loading}>
    {rows.map(render)}
    {loading && <p role="status">正在搜索…</p>}
    {!loading && !rows.length && !error && <p>{empty}</p>}
    {error && <p role="alert">{error}</p>}
    {(next || error) && <button type="button" className="secondary small" disabled={loading} onClick={loadMore}>{error ? "重试搜索" : "加载更多结果"}</button>}
  </div>;
}

function Snippet({ hit }: { hit: Occurrence }) {
  const { snippet, snippetMatchRange: range } = hit;
  if (!range || !Number.isInteger(range.start) || !Number.isInteger(range.end)
    || range.start < 0 || range.start >= range.end || range.end > snippet.length) return <span>{snippet}</span>;
  return <span>{snippet.slice(0, range.start)}<mark>{snippet.slice(range.start, range.end)}</mark>{snippet.slice(range.end)}</span>;
}

export function ThreadSearch({ device, deviceName, initialTerm, close, select }: {
  device: string;
  deviceName: string;
  initialTerm: string;
  close: () => void;
  select: (thread: Json, archived: boolean, hit?: SearchHit) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(initialTerm.slice(0, 512));
  const [archived, setArchived] = useState(false);
  const [submitted, setSubmitted] = useState(() => ({ term: text.trim(), revision: 0 }));
  const query = submitted.term;
  const [thread, setThread] = useState<Json | null>(null);
  const selectedResult = useRef<HTMLButtonElement>(null);
  const submitSearch = () => {
    setThread(null);
    setSubmitted(previous => ({ term: text.trim(), revision: previous.revision + 1 }));
  };
  return <Modal title="搜索对话正文" subtitle={deviceName} close={close} initialFocus={input} wide>
    <form className="body-search-form" onSubmit={event => {
      event.preventDefault();
      submitSearch();
    }}>
      <div className="body-search-input"><input ref={input} type="search" aria-label="搜索对话正文" placeholder="输入消息中的文字" value={text} maxLength={512} onChange={event => setText(event.target.value)} /><button type="submit" className="primary" disabled={!text.trim()}>搜索</button></div>
      <label><input type="checkbox" checked={archived} onChange={event => { setArchived(event.target.checked); submitSearch(); }} />在已归档会话中搜索</label>
    </form>
    {query && text.trim() !== query && <p className="group-note" role="status">当前结果对应“{query}”</p>}
    {query && <div hidden={!!thread}><SearchResults key={JSON.stringify([archived, submitted.revision])}
      load={cursor => searchThreads(device, query, archived, cursor)}
      empty="没有找到匹配的会话。"
      render={row => <button type="button" className="body-search-result" key={row.thread.id} onClick={event => { selectedResult.current = event.currentTarget; setThread(row.thread); }}><strong>{threadTitle(row.thread)}</strong><span>{row.snippet}</span></button>}
    /></div>}
    {thread && <section aria-label="会话内匹配消息">
      <div className="body-search-heading"><button type="button" className="secondary small" autoFocus onClick={() => { setThread(null); requestAnimationFrame(() => selectedResult.current?.focus()); }}>返回搜索结果</button><strong>{threadTitle(thread)}</strong><button type="button" className="secondary small" onClick={() => select(thread, archived)}>打开会话</button></div>
      {thread.historyMode === "legacy" ? <p>此会话使用旧式历史，无法定位到具体消息。</p>
        : <SearchResults key={thread.id}
          load={cursor => searchOccurrences(device, thread.id, query, cursor)}
          empty="没有可定位的消息匹配。"
          render={(row, index) => <button type="button" className="body-search-result" key={`${row.itemId}:${index}`} onClick={() => select(thread, archived, row)}><Snippet hit={row} /></button>}
        />}
    </section>}
  </Modal>;
}
