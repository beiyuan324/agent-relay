import { createRef, useState } from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MentionComposer } from "../src/MentionComposer";
import type { ComposerDraft } from "../src/mentions";

vi.mock("../src/api", () => ({ android: false, call: vi.fn(async () => ({ data: [] })) }));
afterEach(cleanup);
function setup(compact: boolean) {
  const onSend = vi.fn();
  const inputRef = createRef<HTMLTextAreaElement>();
  function Composer({ compact }: { compact: boolean }) {
    const [draft, onChange] = useState<ComposerDraft>({ text: "中文消息", mentions: [] });
    return <MentionComposer compact={compact} device="peer" threadId="thread" cwd="/fixture" deviceName="验收电脑" enabled draft={draft} onChange={onChange} inputRef={inputRef} onSend={onSend} placeholder="发送消息" />;
  }
  const view = render(<Composer compact={compact} />);
  return { input: inputRef.current!, onSend, changeLayout: (compact: boolean) => view.rerender(<Composer compact={compact} />) };
}
it("lets a phone keyboard insert a newline and reserves Ctrl+Enter for sending", () => {
  const { input, onSend } = setup(true);
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  fireEvent(input, enter);
  expect(enter.defaultPrevented).toBe(false);
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  expect(onSend).toHaveBeenCalledTimes(1);
});
it("preserves desktop Enter and Shift+Enter behavior", () => {
  const { input, onSend } = setup(false);
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onSend).toHaveBeenCalledTimes(1);
});
it("uses the current layout for both textarea sizing and the send shortcut", () => {
  const { input, onSend, changeLayout } = setup(false);
  expect(input.rows).toBe(2);
  changeLayout(true);
  expect(input.rows).toBe(1);
  expect(input.value).toBe("中文消息");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onSend).not.toHaveBeenCalled();
});
it("does not send while a Chinese input method is composing", () => {
  const { input, onSend } = setup(true);
  fireEvent.compositionStart(input);
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, isComposing: true, keyCode: 229 });
  expect(onSend).not.toHaveBeenCalled();
});
