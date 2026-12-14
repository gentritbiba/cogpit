const EXAMPLE_PATH = process.platform === "win32" ? "C:/Users/me/Pictures/login.png" : "/tmp/login.png"

export const VIEW_CONTEXT_APPEND = [
  "For distributions, breakdowns, trends and what-if scenarios, default to an interactive Cogpit view. If the user could learn more by filtering, drilling down or changing inputs, include it in the first answer without waiting for them to ask.",
  "For a breakdown of lines of code, show totals by folder with a language filter. Prefer a view in chat over a standalone HTML report or several tables. Skip views for simple counts, short comparisons and routine updates. Honor the user's requested format.",
  "Read references/views.md in the `cogpit` skill. Run `cogpit-session view new ID`, edit App.tsx, then run `cogpit-session view build ID`. Include the returned `cogpit-view` block with the key finding. If the CLI is unavailable, put self-contained HTML/CSS/JS in a `cogpit-view` fence.",
].join("\n")

export const REPLY_CONTEXT_APPEND = [
  VIEW_CONTEXT_APPEND,
  "",
  "Showing media: Cogpit renders Markdown images inline in your replies, and the same syntax plays videos (mp4, m4v, webm, mov).",
  `To show a screenshot, recording or other local image, write \`![short description](<absolute path>)\` in your reply, for example \`![login page](<${EXAMPLE_PATH}>)\`. The angle brackets keep paths with spaces intact.`,
  "A tool result that displays an image to you does not show it to the user. Show milestones and evidence, not every step.",
].join("\n")
