/** @vitest-environment jsdom */
/**
 * The "Agent" tag on a comment carries its extra words as visually hidden
 * text: an aria-label on a role-less span is ignored by assistive tech.
 */
import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import CommentList from "../../src/components/task-detail/CommentList";
import type { Comment } from "../../src/lib/api";

function comment(over: Partial<Comment>): Comment {
  return {
    id: "c-1",
    taskId: "t-1",
    content: "hello",
    createdAt: "2026-01-01T00:00:00.000Z",
    authorUser: null,
    authorAgent: null,
    ...over,
  } as Comment;
}

describe("CommentList agent tag", () => {
  it("reads as 'Agent author' through hidden text, without an aria-label", () => {
    const { container } = render(
      <CommentList
        comments={[comment({ authorAgent: { id: "a-1", name: "bot" } } as Partial<Comment>)]}
        user={null}
        sectionLevel={3}
        canWrite
        onConfirmDelete={() => {}}
      />,
    );
    const tag = container.querySelector(".td-agent-tag");
    expect(tag).not.toBeNull();
    expect(tag).toHaveTextContent("Agent author");
    expect(tag).not.toHaveAttribute("aria-label");
    expect(tag!.querySelector(".sr-only")).toHaveTextContent("author");
  });

  it("renders no tag for a human author", () => {
    const { container } = render(
      <CommentList
        comments={[comment({ authorUser: { id: "u-2", login: "x", name: "X" } } as Partial<Comment>)]}
        user={null}
        sectionLevel={3}
        canWrite
        onConfirmDelete={() => {}}
      />,
    );
    expect(container.querySelector(".td-agent-tag")).toBeNull();
  });
});
