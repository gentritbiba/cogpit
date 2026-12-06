import type { ThemeId } from "@/lib/themes"
import { createContext, useContext, type Dispatch, type ReactNode } from "react"
import type { SessionShellState, SessionAction } from "@/hooks/useSessionState"
import type { AgentKind } from "@/lib/agents"

// ── App Config ──────────────────────────────────────────────────────────────

export interface AppConfig {
  configLoading: boolean
  configError: string | null
  claudeDir: string | null
  /** Provider used for provider-neutral dashboard controls when no thread is open. */
  defaultAgentKind: AgentKind
  /** The server started on a machine with no earlier Cogpit data, so new-install defaults apply. */
  freshInstall: boolean
  showConfigDialog: boolean
  openConfigDialog: () => void
  handleCloseConfigDialog: () => void
  handleConfigSaved: (newPath: string) => void
  retryConfig: () => void
  networkUrl: string | null
  networkAccessDisabled: boolean
}

// ── Theme ───────────────────────────────────────────────────────────────────

export interface ThemeContext {
  theme: ThemeId
  activeTheme: ThemeId
  setTheme: (id: ThemeId) => void
  setPreview: (id: ThemeId | null) => void
}

// ── Combined App Context ────────────────────────────────────────────────────

export interface AppContextValue {
  state: SessionShellState
  dispatch: Dispatch<SessionAction>
  config: AppConfig
  theme: ThemeContext
  isMobile: boolean
}

const AppContext = createContext<AppContextValue | null>(null)

// ── Provider ────────────────────────────────────────────────────────────────

interface AppProviderProps {
  value: AppContextValue
  children: ReactNode
}

export function AppProvider({ value, children }: AppProviderProps): ReactNode {
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}

// ── Hooks ───────────────────────────────────────────────────────────────────

export function useAppContext(): AppContextValue {
  const ctx = useContext(AppContext)
  if (!ctx) {
    throw new Error("useAppContext must be used within an AppProvider")
  }
  return ctx
}

/** Null outside the app, such as a composer rendered on its own. */
export function useAppContextOptional(): AppContextValue | null {
  return useContext(AppContext)
}
