import { Check, Copy } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useCopyWithFeedback } from "@/hooks/useCopyWithFeedback"

interface CopyFieldProps {
  /** What is being copied, for the button's name. */
  label: string
  value: string
}

export function CopyField({ label, value }: CopyFieldProps) {
  const [copied, copy] = useCopyWithFeedback()
  return (
    <div className="flex min-w-0 items-start gap-2 rounded-lg border bg-muted/40 p-1.5 pl-2.5">
      <code className="max-h-16 min-w-0 flex-1 self-center overflow-y-auto font-mono text-xs [overflow-wrap:anywhere]">{value}</code>
      <Button
        type="button"
        variant="outline"
        size="xs"
        aria-label={copied ? `${label} copied` : `Copy ${label}`}
        onClick={() => copy(value)}
      >
        {copied ? <Check data-icon="inline-start" className="text-success" /> : <Copy data-icon="inline-start" />}
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  )
}
