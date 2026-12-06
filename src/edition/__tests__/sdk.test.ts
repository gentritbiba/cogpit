import { describe, expect, it } from "vitest"
import * as sdk from "../sdk"

/**
 * The edition package imports these from core, and core's own CI never builds
 * it. Changing this list is a change to the package's API: update the package
 * in the same pair of commits.
 */
const PINNED = [
  "CONNECTIONS_VIEW_ID",
  "ChoiceCards",
  "ConfirmActionDialog",
  "DialogForm",
  "HeaderIconButton",
  "InlineEditPanel",
  "LOCAL_DEVICE_ID",
  "PanelError",
  "PanelLoading",
  "ScrollingDialog",
  "agentKindForDirName",
  "agentProjectBadge",
  "announceConnectionsChanged",
  "authFetch",
  "awaitsCaller",
  "can",
  "clearSessionListCache",
  "cn",
  "devicePathPrefix",
  "deviceScopedKey",
  "dirNameToPath",
  "disconnectPerson",
  "formatCost",
  "formatRelativeTime",
  "formatTokenCount",
  "getCurrentUser",
  "hasExpired",
  "isRemoteDeviceActive",
  "jsonFetch",
  "projectGroupKey",
  "publishListsStale",
  "publishSessionAccess",
  "readJson",
  "requestJson",
  "revealSessionById",
  "sessionAccessTicket",
  "subscribeCapabilities",
  "switchDevice",
  "useCan",
  "useCapability",
  "useCurrentUser",
  "useDeviceId",
  "useDeviceScopedKey",
  "useDevices",
  "useIsRemoteDevice",
  "useJsonMutation",
  "useJsonResource",
  "useMyConnections",
  "useProjectList",
  "useProjectNames",
  "useSessionControls",
]

describe("the edition SDK", () => {
  it("exports exactly the pinned slice of core", () => {
    expect(Object.keys(sdk).sort()).toEqual(PINNED)
  })

  it("exports nothing undefined", () => {
    for (const name of PINNED) expect(sdk[name as keyof typeof sdk], name).toBeDefined()
  })
})
