import type { ConnectorPreset, PresetService } from "../../shared/contracts/connections"
import { GOOGLE_API, GOOGLE_SERVICE_SCOPES } from "../../shared/googleScopes"
import { SLACK_SCOPES } from "../../shared/slackScopes"
import { FIGMA_API } from "./vault/figma"

/** The services an admin adds without typing an address. Any other is a custom address. */

function google(slug: string, label: string, url: string, scopes: readonly string[], chosen = true): PresetService {
  return { slug, label, url, scopes: scopes.map((scope) => GOOGLE_API + scope), default: chosen }
}

function single(slug: string, label: string, url: string): PresetService[] {
  return [{ slug, label, url, scopes: [], default: true }]
}

const SELF_REGISTERING: ConnectorPreset["auth"] = { type: "oauth", provider: null, scopes: [] }
const EVERY_TOOL = { mode: "all" } as const
const READ_ONLY = { mode: "read" } as const

export const PRESETS: readonly ConnectorPreset[] = [
  {
    id: "google",
    name: "Google",
    group: "Google",
    description: "Gmail, Calendar, Drive, Docs, Sheets and more, with each person's own Google account.",
    kind: "personal",
    tools: EVERY_TOOL,
    auth: { type: "oauth", provider: "google", scopes: [] },
    services: [
      google("gmail", "Gmail", "https://gmailmcp.googleapis.com/mcp/v1", GOOGLE_SERVICE_SCOPES.gmail),
      google("calendar", "Calendar", "https://calendarmcp.googleapis.com/mcp/v1", GOOGLE_SERVICE_SCOPES.calendar),
      google("drive", "Drive", "https://drivemcp.googleapis.com/mcp/v1", GOOGLE_SERVICE_SCOPES.drive),
      google("docs", "Docs", "https://docsmcp.googleapis.com/mcp/v1", GOOGLE_SERVICE_SCOPES.docs),
      google("sheets", "Sheets", "https://sheetsmcp.googleapis.com/mcp/v1", GOOGLE_SERVICE_SCOPES.sheets),
      google("slides", "Slides", "https://slidesmcp.googleapis.com/mcp/v1", GOOGLE_SERVICE_SCOPES.slides, false),
      google("tasks", "Tasks", "https://tasksmcp.googleapis.com/mcp/v1", GOOGLE_SERVICE_SCOPES.tasks, false),
      google("contacts", "Contacts", "https://people.googleapis.com/mcp/v1", GOOGLE_SERVICE_SCOPES.contacts, false),
    ],
  },
  {
    id: "google-analytics",
    name: "Google Analytics",
    group: "Google",
    description: "Website reports, read only. Usually one team account.",
    kind: "shared",
    tools: READ_ONLY,
    auth: { type: "oauth", provider: "google", scopes: [] },
    services: [
      google("reports", "Reports", "https://analyticsdata.googleapis.com/mcp/v1", GOOGLE_SERVICE_SCOPES.analytics),
      google("properties", "Accounts and properties", "https://analyticsadmin.googleapis.com/mcp", GOOGLE_SERVICE_SCOPES.analytics),
    ],
  },
  {
    id: "google-search-console",
    name: "Google Search Console",
    group: "Google",
    description: "Search performance of your sites, read only. Usually one team account.",
    kind: "shared",
    tools: READ_ONLY,
    auth: { type: "oauth", provider: "google", scopes: [] },
    services: [google("search", "Search Console", "https://searchconsole.googleapis.com/mcp", GOOGLE_SERVICE_SCOPES.searchConsole)],
  },
  {
    id: "slack",
    name: "Slack",
    group: "Work",
    description: "Read and search channels, and send messages as the person who asked.",
    kind: "personal",
    tools: EVERY_TOOL,
    auth: { type: "oauth", provider: "slack", scopes: [...SLACK_SCOPES] },
    services: single("slack", "Slack", "https://mcp.slack.com/mcp"),
  },
  {
    id: "clickup",
    name: "ClickUp",
    group: "Work",
    description: "Tasks, docs, comments and time tracking.",
    kind: "personal",
    tools: EVERY_TOOL,
    auth: SELF_REGISTERING,
    services: single("clickup", "ClickUp", "https://mcp.clickup.com/mcp"),
  },
  {
    id: "notion",
    name: "Notion",
    group: "Work",
    description: "Pages, databases and search.",
    kind: "personal",
    tools: EVERY_TOOL,
    auth: SELF_REGISTERING,
    services: single("notion", "Notion", "https://mcp.notion.com/mcp"),
  },
  {
    id: "linear",
    name: "Linear",
    group: "Work",
    description: "Issues, projects and cycles.",
    kind: "personal",
    tools: EVERY_TOOL,
    auth: SELF_REGISTERING,
    services: single("linear", "Linear", "https://mcp.linear.app/mcp"),
  },
  {
    id: "atlassian",
    name: "Jira and Confluence",
    group: "Work",
    description: "Issues, boards and pages.",
    kind: "personal",
    tools: EVERY_TOOL,
    auth: SELF_REGISTERING,
    services: single("atlassian", "Jira and Confluence", "https://mcp.atlassian.com/v1/mcp"),
  },
  {
    id: "figma-files",
    name: "Figma Files",
    group: "Design and code",
    description: "Read designs, components and screenshots from Figma links with a personal access token.",
    kind: "personal",
    tools: READ_ONLY,
    auth: {
      type: "key", header: "X-Figma-Token", prefix: "",
      help: "In Figma, open Settings → Security and generate a personal access token with current_user:read and file_content:read.",
      helpUrl: "https://www.figma.com/settings",
    },
    services: single("figma", "Figma Files", FIGMA_API),
  },
  {
    id: "figma",
    name: "Figma",
    group: "Design and code",
    description: "Remote MCP requires Figma approval for Cogpit. For read-only access, choose Figma Files.",
    kind: "personal",
    tools: EVERY_TOOL,
    auth: SELF_REGISTERING,
    services: single("figma", "Figma", "https://mcp.figma.com/mcp"),
  },
  {
    id: "sentry",
    name: "Sentry",
    group: "Design and code",
    description: "Errors and performance issues.",
    kind: "personal",
    tools: EVERY_TOOL,
    auth: SELF_REGISTERING,
    services: single("sentry", "Sentry", "https://mcp.sentry.dev/mcp"),
  },
  {
    id: "dataslayer",
    name: "Dataslayer",
    group: "Marketing",
    description: "Marketing data from Analytics, Ads and social. Usually one team account with a daily query limit.",
    kind: "shared",
    tools: EVERY_TOOL,
    auth: SELF_REGISTERING,
    services: single("dataslayer", "Dataslayer", "https://agents.dataslayer.ai/mcp"),
  },
  {
    id: "keywordtool",
    name: "Keyword Tool",
    group: "Marketing",
    description: "Keyword ideas, search volume and competitor keywords.",
    kind: "shared",
    tools: EVERY_TOOL,
    auth: { type: "key", header: "Authorization", prefix: "Bearer ", help: "Copy the API key from your Keyword Tool account.", helpUrl: "https://keywordtool.io" },
    services: single("keywordtool", "Keyword Tool", "https://mcp.keywordtool.io"),
  },
]

/** Asked after a sign-in that does not say whose account it is. */
const IDENTIFY: Readonly<Record<string, { service: string; tool: string; args: Record<string, unknown> }>> = {
  clickup: { service: "clickup", tool: "clickup_get_user", args: {} },
  notion: { service: "notion", tool: "notion-get-users", args: { user_id: "self" } },
  linear: { service: "linear", tool: "get_user", args: { query: "me" } },
  atlassian: { service: "atlassian", tool: "atlassianUserInfo", args: {} },
  "figma-files": { service: "figma", tool: "whoami", args: {} },
  figma: { service: "figma", tool: "whoami", args: {} },
  sentry: { service: "sentry", tool: "whoami", args: {} },
}

export function presetById(id: string | null): ConnectorPreset | null {
  return PRESETS.find((preset) => preset.id === id) ?? null
}

export function identifyFor(presetId: string | null): { service: string; tool: string; args: Record<string, unknown> } | null {
  return (presetId !== null && IDENTIFY[presetId]) || null
}

/** What a preset asks of an account for `chosen` of its services. */
export function presetScopes(preset: ConnectorPreset, chosen: readonly Pick<PresetService, "scopes">[]): string[] {
  const own = preset.auth.type === "oauth" ? preset.auth.scopes : []
  return [...new Set([...own, ...chosen.flatMap(({ scopes }) => scopes)])]
}
