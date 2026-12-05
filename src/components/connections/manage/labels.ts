import type {
  ConnectorKind,
  ConnectorPreset,
  ConnectorToolPolicy,
  ProviderId,
  SignInApp,
  SignInServiceSetting,
} from "../../../../shared/contracts/connections"

export const KIND_LABEL: Record<ConnectorKind, string> = { personal: "Personal", shared: "Shared" }

export const PROVIDER_LABEL: Record<ProviderId, string> = { google: "Google", slack: "Slack" }

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

export function toolsLabel(tools: ConnectorToolPolicy): string {
  switch (tools.mode) {
    case "all": return "All tools"
    case "read": return "Read only"
    case "only": return count(tools.tools.length, "tool", "tools")
  }
}

/** The provider whose sign-in app a preset needs; null when it needs none. */
export function providerOf(preset: ConnectorPreset | null): ProviderId | null {
  return preset?.auth.type === "oauth" ? preset.auth.provider : null
}

/** Whether a provider waits for a sign-in app of yours before anyone signs in: Google needs none where the server has a sign-in service. */
export function needsSignInApp(provider: ProviderId | null, apps: readonly SignInApp[], signInService: SignInServiceSetting | undefined): boolean {
  if (provider === null || apps.some((app) => app.provider === provider)) return false
  return provider !== "google" || !signInService?.url
}

export function presetOf(presets: readonly ConnectorPreset[], id: string | null): ConnectorPreset | null {
  return presets.find((preset) => preset.id === id) ?? null
}

/** What everything a provider's sign-in app is for may ask of an account. */
export function providerScopes(presets: readonly ConnectorPreset[], provider: ProviderId): string[] {
  return [...new Set(presets.flatMap(({ auth }) => auth.type === "oauth" && auth.provider === provider ? auth.scopes : []))]
}
