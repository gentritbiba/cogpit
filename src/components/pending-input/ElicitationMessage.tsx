import ReactMarkdown, { type Components } from "react-markdown"
import { markdownComponents, markdownPlugins } from "@/components/timeline/markdown-components"

/**
 * A service wrote this text, often around content from outside such as a mail
 * being sent: it is read, so it gets no media and no code that runs.
 */
const PROMPT_MARKDOWN: Components = {
  ...markdownComponents,
  code: ({ children }) => (
    <code className="rounded-[4px] bg-muted px-1 py-px font-mono text-[0.9em] whitespace-pre-wrap text-foreground/85">
      {children}
    </code>
  ),
}

export function ElicitationMessage({ text, markdown }: { text: string; markdown?: boolean }) {
  if (!markdown) return <p className="text-sm leading-relaxed text-foreground">{text}</p>
  return (
    <div className="max-h-72 overflow-y-auto text-sm [overflow-wrap:anywhere]" tabIndex={0} role="group" aria-label="Request">
      <ReactMarkdown components={PROMPT_MARKDOWN} remarkPlugins={markdownPlugins} disallowedElements={["img"]}>
        {text}
      </ReactMarkdown>
    </div>
  )
}
