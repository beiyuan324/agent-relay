import type { Json } from "./relay-types";

export const finishedTurn = (turn: Json) => typeof turn.id === "string" && ["completed", "failed", "interrupted"].includes(turn.status);
export const incompleteTurn = (turn: Json) => !!turn.relayHasItemHistory && turn.status !== "inProgress" && turn.relayItemCursor !== null;

export function turnReplies(turn: Json, items: Json[]): Json[] {
  const phased = items.filter(item => item.type === "agentMessage" && ["partial_answer", "final_answer", "final"].includes(item.phase));
  if (phased.length || turn.status !== "completed") return phased;
  // Older history may omit phase. Only promote a trailing reply after successful completion.
  const last = items.at(-1);
  return last?.type === "agentMessage" && !last.phase && typeof last.text === "string" && last.text.trim() ? [last] : [];
}

function finiteMilliseconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
function turnTimestamp(ms: unknown, seconds: unknown): number | null {
  const precise = finiteMilliseconds(ms), unix = finiteMilliseconds(seconds);
  return precise ?? (unix == null ? null : unix * 1000);
}
export function elapsedTime(turn: Json, active: boolean, now: number): { ms: number | null; estimated: boolean } {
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
export function elapsedLabel({ ms, estimated }: ReturnType<typeof elapsedTime>) {
  return ms == null ? "用时未知" : `${estimated ? "约 " : ""}${formatElapsed(ms)}`;
}
