// ── What edition UI may use of core ─────────────────────────────────────
//
// Besides the seam itself (src/edition/), the shadcn primitives
// (src/components/ui/) and the shared contracts, edition UI reaches core only
// through these exports. Each one is a promise to a package that core's own
// CI cannot build, so the list is pinned by __tests__/sdk.test.ts: a rename
// or removal here breaks the edition, and changing the list is deliberate.

export { agentKindForDirName } from "@/lib/agents"
export { agentProjectBadge } from "@/lib/agents/presentation"
export { authFetch, jsonFetch } from "@/lib/auth"
export { clearSessionListCache } from "@/lib/sessionListCache"
export { devicePathPrefix, deviceScopedKey, isRemoteDeviceActive, LOCAL_DEVICE_ID, switchDevice } from "@/lib/device"
export { useDeviceId, useDeviceScopedKey, useIsRemoteDevice } from "@/contexts/DevicePaneContext"
export { dirNameToPath, formatCost, formatRelativeTime, formatTokenCount } from "@/lib/format"
export { readJson } from "@/lib/httpJson"
export { revealSessionById } from "@/lib/revealSession"
export { publishListsStale, publishSessionAccess, sessionAccessTicket } from "@/lib/sessionAccess"
export { cn } from "@/lib/utils"
export { can, getCurrentUser, subscribeCapabilities } from "@/lib/capabilities"
export { useCan, useCapability } from "@/hooks/useCapability"
export { useCurrentUser } from "@/hooks/useCurrentUser"
export { useDevices } from "@/hooks/useDevices"
export { useProjectNames } from "@/hooks/useProjectNames"
export { useSessionControls } from "@/contexts/SessionContext"
export { HeaderIconButton } from "@/components/header-shared"
export { projectGroupKey } from "@/components/LiveSessions/sessionListView"
export { useProjectList } from "@/components/ProjectSwitcherList"
export { ConfirmActionDialog } from "@/components/shared/ConfirmActionDialog"
export { InlineEditPanel } from "@/components/shared/InlineEditPanel"
export { ChoiceCards, type Choice } from "@/components/shared/ChoiceCards"
export { DialogForm, ScrollingDialog } from "@/components/shared/DialogForm"
export { PanelError, PanelLoading } from "@/components/shared/PanelStatus"
export { requestJson, type JsonResult } from "@/lib/jsonRequest"
export { useJsonMutation } from "@/hooks/useJsonMutation"
export { useJsonResource, type JsonResource } from "@/hooks/useJsonResource"
export { disconnectPerson } from "@/components/connections/api"
export { announceConnectionsChanged, useMyConnections } from "@/components/connections/changes"
export { awaitsCaller, hasExpired } from "@/components/connections/model"
export { CONNECTIONS_VIEW_ID } from "@/components/connections/registration"
