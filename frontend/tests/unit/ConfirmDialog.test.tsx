/** @vitest-environment jsdom */
/**
 * ConfirmDialog primitive — the dialog title is a heading at the dialog
 * level (h2 beside the page H1, matching Modal's default), named by the
 * title prop, and the dialog is named by it through aria-labelledby.
 */
import type { ReactNode } from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";

import ConfirmDialog from "../../src/components/ui/ConfirmDialog";

afterEach(cleanup);

describe("ConfirmDialog — title heading", () => {
  it("titles the dialog with an h2 by default", () => {
    render(
      <ConfirmDialog
        open
        title="Delete token"
        message="This cannot be undone."
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const title = screen.getByRole("heading", { level: 2, name: "Delete token" });
    expect(title).toHaveClass("confirm-dialog-title");
    expect(screen.queryByRole("heading", { level: 3, name: "Delete token" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Delete token" })).toBeInTheDocument();
  });
});

describe("ConfirmDialog — Tab stays in the dialog", () => {
  const dialog = (message: ReactNode = "Sure?") =>
    render(<ConfirmDialog open title="Remove" message={message} confirmLabel="Remove it" cancelLabel="Keep it" onConfirm={vi.fn()} onCancel={vi.fn()} />);

  it("brings the focus back to the first button when it is outside the card and Tab is pressed", () => {
    dialog();
    (document.activeElement as HTMLElement).blur();
    expect(document.body).toHaveFocus();

    fireEvent.keyDown(document, { key: "Tab" });

    expect(screen.getByRole("button", { name: "Keep it" })).toHaveFocus();
  });

  it("brings the focus back to the last button for Shift+Tab from outside the card", () => {
    dialog();
    (document.activeElement as HTMLElement).blur();

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });

    expect(screen.getByRole("button", { name: "Remove it" })).toHaveFocus();
  });

  it("wraps Shift+Tab from the card itself and from a message that took the focus to the last button", () => {
    dialog(<div tabIndex={-1} data-testid="notice">Not removed</div>);
    for (const start of [screen.getByRole("dialog"), screen.getByTestId("notice")]) {
      start.focus();
      fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
      expect(screen.getByRole("button", { name: "Remove it" })).toHaveFocus();
    }
  });

  it("leaves Tab from a message to the browser, which moves on to the next button", () => {
    dialog(<div tabIndex={-1} data-testid="notice">Not removed</div>);
    screen.getByTestId("notice").focus();

    const defaultPrevented = !fireEvent.keyDown(document, { key: "Tab" });

    expect(defaultPrevented).toBe(false);
  });
});
