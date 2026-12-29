import type { useAccountChoice } from "@/hooks/useAccountChoice"

export function AccountSelect({ choice, className, disabled, onChoose }: {
  choice: ReturnType<typeof useAccountChoice>
  className: string
  disabled?: boolean
  onChoose: (id: string) => void
}) {
  const { instanceId, accounts, failed } = choice
  const listed = instanceId === "default" || accounts.some((account) => account.id === instanceId)
  return (
    <select className={className} value={instanceId ?? ""} disabled={disabled} onChange={(event) => onChoose(event.target.value)}>
      {!listed && (
        <option value={instanceId ?? ""} disabled>
          {instanceId === undefined ? "Choose an account" : failed ? "Account unavailable" : "Checking account…"}
        </option>
      )}
      <option value="default">System login</option>
      {accounts.map((account) => <option key={account.id} value={account.id}>{account.label}{account.retired ? " (removed)" : ""}</option>)}
    </select>
  )
}
