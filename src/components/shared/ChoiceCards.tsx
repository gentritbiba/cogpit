import { Radio } from "@base-ui/react/radio"
import { RadioGroup } from "@base-ui/react/radio-group"
import { cn } from "@/lib/utils"

export interface Choice<Value extends string> {
  value: Value
  title: string
  description?: string
}

interface ChoiceCardsProps<Value extends string> {
  value: Value
  onChange: (value: Value) => void
  choices: readonly Choice<Value>[]
  disabled?: boolean
  "aria-labelledby": string
}

/** One choice of a few, each with what it means. */
export function ChoiceCards<Value extends string>({ value, onChange, choices, disabled, ...aria }: ChoiceCardsProps<Value>) {
  return (
    <RadioGroup
      value={value}
      onValueChange={(next) => onChange(next as Value)}
      disabled={disabled}
      className={cn("grid gap-2", choices.length === 2 ? "sm:grid-cols-2" : "sm:grid-cols-3")}
      {...aria}
    >
      {choices.map((choice) => (
        <Radio.Root
          key={choice.value}
          value={choice.value}
          className="flex min-w-0 cursor-pointer flex-col gap-0.5 rounded-lg border border-input bg-background px-3 py-2 text-left outline-none transition-colors duration-100 hover:bg-accent/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 data-checked:border-primary/60 data-checked:bg-primary/5 data-disabled:pointer-events-none data-disabled:opacity-50"
        >
          <span className="text-sm font-medium">{choice.title}</span>
          {choice.description && <span className="text-xs/relaxed text-muted-foreground">{choice.description}</span>}
        </Radio.Root>
      ))}
    </RadioGroup>
  )
}
