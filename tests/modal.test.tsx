import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Modal } from "../src/Modal";

afterEach(cleanup);

it("labels a shared modal and handles its close interactions", () => {
  const close = vi.fn();
  const view = render(<Modal title="会话命令" subtitle="选择命令" close={close}><span>正文</span></Modal>);
  const dialog = view.getByRole("dialog", { name: "会话命令", description: "选择命令" });
  fireEvent.mouseDown(dialog);
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(dialog, { key: "Escape", bubbles: true });
  fireEvent.click(view.getByRole("button", { name: "关闭" }));
  fireEvent.mouseDown(dialog.parentElement!);
  expect(close).toHaveBeenCalledTimes(3);
});
