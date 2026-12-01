import { useId } from "react"
import { ChevronDown } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { ElicitationFieldOption, MissionControlElicitationField } from "../../../shared/contracts/agentPrompts"

export type ChoiceField = MissionControlElicitationField & { options: ElicitationFieldOption[] }

/** The field of a request that asks one question with a fixed set of answers; null for any other request. */
export function soleChoice(fields: readonly MissionControlElicitationField[]): ChoiceField | null {
  const [field] = fields
  if (fields.length !== 1 || field.type !== "enum" || !field.required || !field.options?.length) return null
  return { ...field, options: field.options }
}

/** Which of the choices is the refusal, where one is. */
const DENIAL = /^(?:deny|denied|decline)/i

interface ElicitationChoiceProps {
  field: ChoiceField
  /** One of the choices refuses the request, so declining it apart would say the same. */
  includesDecline: boolean
  declineLabel: string
  disabled: boolean
  onChoose: (value: string) => void
  onDecline: () => void
}

/** One answer per button: the first is the suggested one, and refusing the request stays apart. */
export function ElicitationChoice({ field, includesDecline, declineLabel, disabled, onChoose, onDecline }: ElicitationChoiceProps) {
  const labelId = useId()
  const denials = includesDecline ? field.options.filter((option) => DENIAL.test(option.value)) : []
  const [first, ...others] = field.options.filter((option) => !denials.includes(option))

  return (
    <div className="mt-3 flex flex-col gap-2">
      <p id={labelId} className="text-sm font-medium text-foreground">{field.label}</p>
      {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
      <div role="group" aria-labelledby={labelId} className="flex flex-wrap items-center gap-2">
        {first && (
          <div className="flex items-center">
            <Button
              size="sm"
              disabled={disabled}
              className={others.length > 1 ? "rounded-r-none" : undefined}
              onClick={() => onChoose(first.value)}
            >
              {first.label}
            </Button>
            {others.length > 1 && <MoreChoices options={others} disabled={disabled} onChoose={onChoose} />}
          </div>
        )}
        {others.length === 1 && (
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => onChoose(others[0].value)}>
            {others[0].label}
          </Button>
        )}
        {denials.map((option) => (
          <Button key={option.value} variant="ghost" size="sm" disabled={disabled} onClick={() => onChoose(option.value)}>
            {option.label}
          </Button>
        ))}
        {!includesDecline && (
          <Button variant="ghost" size="sm" disabled={disabled} onClick={onDecline}>{declineLabel}</Button>
        )}
      </div>
    </div>
  )
}

interface MoreChoicesProps {
  options: readonly ElicitationFieldOption[]
  disabled: boolean
  onChoose: (value: string) => void
}

function MoreChoices({ options, disabled, onChoose }: MoreChoicesProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            size="sm"
            disabled={disabled}
            aria-label="More choices"
            className="rounded-l-none border-l border-primary-foreground/20 px-2 has-[>svg]:px-2"
          />
        }
      >
        <ChevronDown />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-44">
        <DropdownMenuGroup>
          {options.map((option) => (
            <DropdownMenuItem key={option.value} onClick={() => onChoose(option.value)}>
              {option.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
