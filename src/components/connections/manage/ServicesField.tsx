import { useId } from "react"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import type { PresetService } from "../../../../shared/contracts/connections"

interface ServicesFieldProps {
  services: readonly PresetService[]
  selected: readonly string[]
  onChange: (slugs: string[]) => void
  /** People already signed in without the ones added now. */
  hint?: string
}

export function ServicesField({ services, selected, onChange, hint }: ServicesFieldProps) {
  const id = useId()
  return (
    <Field>
      <FieldLabel id={id}>Included</FieldLabel>
      <div role="group" aria-labelledby={id} className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">
        {services.map(({ slug, label }) => (
          <label key={slug} htmlFor={`${id}-${slug}`} className="flex w-fit cursor-pointer items-center gap-2 text-sm">
            <Checkbox
              id={`${id}-${slug}`}
              checked={selected.includes(slug)}
              onCheckedChange={(checked) =>
                // Kept in the preset's order, so the same choice is always the same list.
                onChange(services.map((service) => service.slug).filter((other) =>
                  other === slug ? checked === true : selected.includes(other)))}
            />
            {label}
          </label>
        ))}
      </div>
      {hint && <FieldDescription>{hint}</FieldDescription>}
    </Field>
  )
}
