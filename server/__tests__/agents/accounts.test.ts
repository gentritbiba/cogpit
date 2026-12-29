// @vitest-environment node
import { expect, it, vi } from "vitest"
import { agentAccounts } from "../../agents/accounts"

const describeRuntime = vi.hoisted(() => vi.fn())
vi.mock("../../agents/runtimes", () => ({ runtimeFor: () => ({ describeRuntime }) }))

it("only requests quota on demand for administrators and projects safe fields", async () => {
  await agentAccounts("codex", false, true)
  await agentAccounts("codex", true)
  expect(describeRuntime).not.toHaveBeenCalled()
  describeRuntime.mockResolvedValue({ available: true, account: { account: { email: "a@example.com", secret: "hidden" } }, rateLimits: { rateLimits: { secondary: { usedPercent: 17 } } } })
  const result = await agentAccounts("codex", true, true)
  expect(result.accounts[0]).toMatchObject({ email: "a@example.com", usage: { sevenDay: { utilization: 17 } } })
  expect(JSON.stringify(result)).not.toContain("hidden")
  describeRuntime.mockRejectedValue(new Error("offline"))
  expect((await agentAccounts("claude", true, true)).accounts[0]).toMatchObject({ id: "default", usage: null })
})
