import { useId } from "react"
import { Field, FieldLabel } from "@/components/ui/field"
import type { ConnectorToolPolicy } from "../../../../shared/contracts/connections"
import { ChoiceCards, type Choice } from "@/components/shared/ChoiceCards"
import { toolsLabel } from "./labels"
import { ToolChecklist } from "./ToolChecklist"

const ALL: Choice<"all"> = { value: "all", title: "Everything", description: "Look things up and make changes." }
const READ: Choice<"read"> = { value: "read", title: "Read only", description: "Look things up, change nothing." }
const CHOOSE: Choice<"only"> = { value: "only", title: "Choose tools", description: "Pick them one by one." }

type Only = Extract<ConnectorToolPolicy, { mode: "only" }>

interface ToolsFieldProps {
  value: ConnectorToolPolicy
  onChange: (tools: ConnectorToolPolicy) => void
  /** A preset's own pick, offered before the connection exists and its tools can be listed. */
  recommended?: Only
  /** An existing connection, whose tools can be picked one by one. */
  connectorId?: string
  services?: readonly { slug: string; label: string }[]
}

export function ToolsField({ value, onChange, recommended, connectorId, services = [] }: ToolsFieldProps) {
  const id = useId()
  const picks = recommended ?? (value.mode === "only" ? value : { mode: "only" as const, tools: [] })
  const third = connectorId !== undefined
    ? [CHOOSE]
    : recommended ? [{ value: "only" as const, title: "Recommended", description: toolsLabel(recommended) }] : []

  return (
    <Field>
      <FieldLabel id={id}>What agents can do</FieldLabel>
      <ChoiceCards
        aria-labelledby={id}
        value={value.mode}
        onChange={(mode) => onChange(mode === "only" ? picks : { mode })}
        choices={[ALL, READ, ...third]}
      />
      {connectorId !== undefined && value.mode === "only" && (
        <ToolChecklist
          connectorId={connectorId}
          services={services}
          selected={value.tools}
          onChange={(tools) => onChange({ mode: "only", tools })}
        />
      )}
    </Field>
  )
}
