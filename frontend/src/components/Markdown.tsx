// Markdown: wraps ReactMarkdown with remark-gfm (tables, task lists,
// strikethrough) and rehype-sanitize (XSS guard). The sanitize schema is
// extended to render GFM task-list checkboxes as disabled <input> elements.
//
// Use this component everywhere a markdown string should render instead of
// calling ReactMarkdown directly.

import { createContext, useContext } from "react";
import type { ComponentPropsWithoutRef } from "react";
import ReactMarkdown from "react-markdown";
import type { Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import type { Options } from "rehype-sanitize";

// The default sanitize schema blocks all <input> elements. We extend it to
// allow read-only checkboxes produced by GFM task-list syntax (- [x] / - [ ]).
// The checked and disabled attributes are preserved so rendered checkboxes
// reflect the markdown state without becoming interactive.
const sanitizeSchema: Options = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), "input"],
  attributes: {
    ...defaultSchema.attributes,
    input: ["type", "checked", "disabled"],
  },
};

// GFM task-list checkboxes are emitted without a label. The enclosing task-list
// item gives its text to the checkbox as aria-label, so the control has an
// accessible name; checked state stays the native one on the input.
const TaskItemLabel = createContext<string | undefined>(undefined);

interface HastNode {
  type?: string;
  tagName?: string;
  value?: string;
  children?: HastNode[];
}

// Text of a list item without nested lists (their items label themselves)
// and without the checkbox itself.
function itemText(node: HastNode): string {
  if (node.type === "text") return node.value ?? "";
  if (node.type === "element" && (node.tagName === "ul" || node.tagName === "ol" || node.tagName === "input")) {
    return "";
  }
  return (node.children ?? []).map(itemText).join("");
}

function TaskCheckbox(allProps: ComponentPropsWithoutRef<"input"> & { node?: unknown }) {
  const { node, ...props } = allProps;
  void node;
  const label = useContext(TaskItemLabel);
  return <input {...props} aria-label={label} />;
}

const components: Components = {
  li({ node, className, children, ...props }) {
    const isTask = typeof className === "string" && className.split(" ").includes("task-list-item");
    const li = (
      <li className={className} {...props}>
        {children}
      </li>
    );
    if (!isTask) return li;
    const label = itemText(node as HastNode).replace(/\s+/g, " ").trim();
    return <TaskItemLabel.Provider value={label || "Task item"}>{li}</TaskItemLabel.Provider>;
  },
  input: TaskCheckbox,
};

interface MarkdownProps {
  children: string;
  className?: string;
}

export default function Markdown({ children, className }: MarkdownProps) {
  return (
    <div className={["prose-markdown", className].filter(Boolean).join(" ")}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeSanitize, sanitizeSchema]]}
        components={components}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
