import { registerSessionStartupRoutes } from "./routes/session-startups"
import { compressionMiddleware } from "./compression"
import { catchAsyncErrors, type UseFn } from "./http"
import { createHubProxyHandler } from "./hub/proxy"
import { registerAgentPromptRoutes } from "./routes/agent-prompts"
import { registerAskUserRoutes } from "./routes/ask-user"
import { registerBrowserRoutes } from "./routes/browser"
import { registerPluginRoutes } from "./routes/plugins"
import { registerViewRoutes } from "./routes/views"
import { registerLibraryRoutes } from "./routes/library"
import { registerAgentRuntimeRoutes } from "./routes/agent-runtime"
import { registerCopilotHistoryRoutes } from "./routes/copilot-history"
import { registerSessionManageRoutes } from "./routes/session-manage"
import { registerSessionNewRoutes } from "./routes/session-new"
import { registerSessionSendRoutes } from "./routes/session-send"
import { registerSessionCommandRoutes } from "./routes/session-commands"
import { registerCodexThreadRoutes } from "./routes/codex-threads"
import { registerConfigBrowserRoutes } from "./routes/config-browser"
import { registerConfigRoutes } from "./routes/config"
import { registerFeedbackRoutes } from "./routes/feedback"
import { registerTelemetryRoutes } from "./routes/telemetry"
import { telemetryFeatures } from "./telemetry/features"
import { registerDeviceRoutes } from "./routes/devices"
import { registerEditionRoutes } from "./routes/edition"
import { registerEditorRoutes } from "./routes/editor"
import {
  registerFileContentRoutes,
  registerGitDiffRoutes,
  registerGitStatusRoutes,
  registerLocalFileRoutes,
  registerProjectFileContentRoutes,
  registerProjectFileRoutes,
} from "./routes/core-files"
import { registerFileWatchRoutes } from "./routes/files-watch"
import { registerToolResultRoutes } from "./routes/tool-result"
import { registerAutomationRoutes } from "./routes/automations"
import { registerFileRoutes } from "./routes/files"
import { registerFolderRoutes } from "./routes/folders"
import { registerGitHubRoutes } from "./routes/github"
import { registerVercelDeploymentRoutes } from "./routes/vercel-deployments"
import { registerVoiceRoutes } from "./routes/voice"
import { registerClickUpRoutes } from "./routes/clickup"
import { registerProjectIconRoutes } from "./routes/project-icon"
import { registerHelloRoutes, type HubMode } from "./routes/hello"
import { registerAppearanceRoutes } from "./routes/appearance"
import { registerMcpRoutes } from "./routes/mcp"
import { registerConnectionRoutes } from "./routes/connections"
import { registerMemoryEmbeddingRoutes } from "./routes/memory-embeddings"
import { registerMissionControlRoutes } from "./routes/mission-control"
import { registerModelRoutes } from "./routes/models"
import { registerNotificationRoutes } from "./routes/notifications"
import { registerPerformanceRoutes } from "./routes/performance"
import { registerPermissionRoutes } from "./routes/permissions"
import { registerPortRoutes } from "./routes/ports"
import { registerProjectRoutes } from "./routes/projects"
import { registerProviderUpdateRoutes } from "./routes/provider-updates"
import { registerAgentExecutableRoutes } from "./routes/agent-executable"
import { registerAgentAccountRoutes } from "./routes/agent-accounts"
import { registerAgentCheckRoutes } from "./routes/agent-check"
import { registerScriptRoutes } from "./routes/scripts"
import { registerScreenRoutes } from "./routes/screen"
import { registerSessionAccessRoutes } from "./routes/session-access"
import { registerSessionArchiveRoutes } from "./routes/session-archive"
import { registerSessionConfigRoutes } from "./routes/session-config"
import { registerSessionContextRoutes } from "./routes/session-context"
import { registerSessionFileChangesRoutes } from "./routes/session-file-changes"
import { registerSessionOrchestrationRoutes } from "./routes/session-orchestration"
import { registerCrewChatRoutes } from "./routes/crew-chat"
import { registerSessionBoardRoutes } from "./routes/session-boards"
import { registerSessionStatusRoutes } from "./routes/session-status"
import { registerSessionSearchRoutes } from "./routes/session-search"
import { registerShareGuestRoutes } from "./routes/share-guest"
import { registerShareRoutes } from "./routes/shares"
import { registerSlackRoutes } from "./routes/slack"
import { registerSlashSuggestionRoutes } from "./routes/slash-suggestions"
import { registerTeamSessionRoutes } from "./routes/team-session"
import { registerTeamRoutes } from "./routes/teams"
import { registerUndoRoutes } from "./routes/undo"
import { registerUsageCostRoutes } from "./routes/usage-cost"
import { registerUsageRoutes } from "./routes/usage"
import { registerWorkflowRoutes } from "./routes/workflows"
import { registerWorktreeRoutes } from "./routes/worktrees"
import { registerWorkspaceRoutes } from "./routes/workspaces"

export interface ApiRouteContext {
  mode: HubMode
}

interface ApiRouteDefinition {
  readonly id: string
  readonly register: (use: UseFn, context: ApiRouteContext) => void
}

/** Drops the context on purpose; api-routes.test.ts guards it. */
function apiRoute(
  id: string,
  register: (use: UseFn) => void,
): ApiRouteDefinition {
  return {
    id,
    register: (use) => register(use),
  }
}

/**
 * Canonical API middleware order shared by Vite, Electron, and standalone.
 *
 * This preserves the original Vite development order. Order is intentional:
 * public device discovery and the hub proxy precede performance monitoring,
 * followed by configuration, domain APIs, and agent runtime controls.
 * Add every new route group here so all server entry points stay in parity.
 *
 * Ids name the concern, not an agent: `session-send`, `session-new` and
 * `session-manage` serve all three CLIs, and only a genuinely single-agent
 * capability (`codex-threads`, `copilot-history`) may carry an agent's name.
 * An edition that authorizes by route may key its policy on these ids, so a
 * new one belongs in that policy too. `edition` is where the running edition
 * registers its own routes.
 */
export const API_ROUTE_REGISTRY = [
  { id: "hello", register: registerHelloRoutes },
  apiRoute("devices", registerDeviceRoutes),
  apiRoute("hub", (use) => use("/hub", createHubProxyHandler())),
  apiRoute("performance", registerPerformanceRoutes),
  apiRoute("config", registerConfigRoutes),
  apiRoute("appearance", registerAppearanceRoutes),
  apiRoute("telemetry", registerTelemetryRoutes),
  apiRoute("feedback", registerFeedbackRoutes),
  apiRoute("edition", registerEditionRoutes),
  apiRoute("projects", registerProjectRoutes),
  apiRoute("session-send", registerSessionSendRoutes),
  apiRoute("session-commands", registerSessionCommandRoutes),
  apiRoute("session-new", registerSessionNewRoutes),
  apiRoute("folders", registerFolderRoutes),
  apiRoute("session-manage", registerSessionManageRoutes),
  apiRoute("ports", registerPortRoutes),
  apiRoute("teams", registerTeamRoutes),
  apiRoute("team-session", registerTeamSessionRoutes),
  apiRoute("workflows", registerWorkflowRoutes),
  apiRoute("undo", registerUndoRoutes),
  apiRoute("files", registerFileRoutes),
  apiRoute("files-watch", registerFileWatchRoutes),
  apiRoute("tool-result", registerToolResultRoutes),
  apiRoute("automations", registerAutomationRoutes),
  apiRoute("session-file-changes", registerSessionFileChangesRoutes),
  apiRoute("session-access", registerSessionAccessRoutes),
  apiRoute("session-archive", registerSessionArchiveRoutes),
  apiRoute("session-config", registerSessionConfigRoutes),
  apiRoute("session-context", registerSessionContextRoutes),
  apiRoute("session-status", registerSessionStatusRoutes),
  apiRoute("session-search", registerSessionSearchRoutes),
  apiRoute("memory-embeddings", registerMemoryEmbeddingRoutes),
  apiRoute("session-orchestration", registerSessionOrchestrationRoutes),
  apiRoute("crew-chat", registerCrewChatRoutes),
  apiRoute("session-boards", registerSessionBoardRoutes),
  apiRoute("shares", registerShareRoutes),
  apiRoute("share-guest", registerShareGuestRoutes),
  apiRoute("editor", registerEditorRoutes),
  apiRoute("worktrees", registerWorktreeRoutes),
  apiRoute("session-startups", registerSessionStartupRoutes),
  apiRoute("workspaces", registerWorkspaceRoutes),
  apiRoute("usage", registerUsageRoutes),
  apiRoute("usage-cost", registerUsageCostRoutes),
  apiRoute("slash-suggestions", registerSlashSuggestionRoutes),
  apiRoute("config-browser", registerConfigBrowserRoutes),
  apiRoute("local-file", registerLocalFileRoutes),
  apiRoute("file-content", registerFileContentRoutes),
  apiRoute("project-files", registerProjectFileRoutes),
  apiRoute("project-file", registerProjectFileContentRoutes),
  apiRoute("git-status", registerGitStatusRoutes),
  apiRoute("github", registerGitHubRoutes),
  apiRoute("vercel-deployments", registerVercelDeploymentRoutes),
  apiRoute("clickup", registerClickUpRoutes),
  apiRoute("voice", registerVoiceRoutes),
  apiRoute("project-icon", registerProjectIconRoutes),
  apiRoute("git-diff", registerGitDiffRoutes),
  apiRoute("mcp", registerMcpRoutes),
  apiRoute("connections", registerConnectionRoutes),
  apiRoute("notifications", registerNotificationRoutes),
  apiRoute("slack", registerSlackRoutes),
  apiRoute("scripts", registerScriptRoutes),
  apiRoute("permissions", registerPermissionRoutes),
  apiRoute("mission-control", registerMissionControlRoutes),
  apiRoute("ask-user", registerAskUserRoutes),
  apiRoute("copilot-history", registerCopilotHistoryRoutes),
  apiRoute("agent-prompts", registerAgentPromptRoutes),
  apiRoute("models", registerModelRoutes),
  apiRoute("codex-threads", registerCodexThreadRoutes),
  apiRoute("agent-runtime", registerAgentRuntimeRoutes),
  apiRoute("provider-updates", registerProviderUpdateRoutes),
  apiRoute("agent-executable", registerAgentExecutableRoutes),
  apiRoute("agent-accounts", registerAgentAccountRoutes),
  apiRoute("agent-check", registerAgentCheckRoutes),
  apiRoute("browser", registerBrowserRoutes),
  apiRoute("screen", registerScreenRoutes),
  apiRoute("plugins", registerPluginRoutes),
  apiRoute("views", registerViewRoutes),
  apiRoute("library", registerLibraryRoutes),
] as const satisfies readonly ApiRouteDefinition[]

export function registerApiRoutes(use: UseFn, context: ApiRouteContext): void {
  const safeUse: UseFn = (path, handler) => use(path, catchAsyncErrors(handler))
  // Registered before every route so single-shot JSON/text responses gzip for
  // remote clients (tunnel/LAN); streaming responses pass through untouched.
  safeUse("/api", compressionMiddleware)
  // Counts the features people use; it only watches, never answers.
  safeUse("/api", telemetryFeatures)
  for (const route of API_ROUTE_REGISTRY) {
    route.register(safeUse, context)
  }
}
