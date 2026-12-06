import type { FormEvent, ReactNode } from "react"
import { AlertCircle, ArrowLeft, Loader2 } from "lucide-react"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { cn } from "@/lib/utils"

interface ScrollingDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  wide?: boolean
  /** Mounted per open, so a form in it starts afresh each time. */
  children: ReactNode
}

/** A dialog that scrolls inside rather than growing past the window. */
export function ScrollingDialog({ open, onOpenChange, wide = false, children }: ScrollingDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={cn("max-h-[calc(100dvh-2rem)] overflow-y-auto", wide ? "sm:max-w-xl" : "sm:max-w-md")}>
        {children}
      </DialogContent>
    </Dialog>
  )
}

interface DialogFormProps {
  title: string
  description: ReactNode
  /** Why the last try failed. */
  error: string | null
  busy: boolean
  /** Something the form needs is still missing. */
  incomplete: boolean
  submitLabel: string
  onSubmit: () => Promise<void>
  /** Goes back a step instead of closing. */
  onBack?: () => void
  children: ReactNode
}

/** The form that fills a dialog: its heading, its fields, what went wrong, and the buttons. */
export function DialogForm({ title, description, error, busy, incomplete, submitLabel, onSubmit, onBack, children }: DialogFormProps) {
  function submit(event: FormEvent) {
    event.preventDefault()
    // A dialog opened from inside another form, such as the composer's, is still its child to React.
    event.stopPropagation()
    if (!incomplete) void onSubmit()
  }

  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-5">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      {children}
      {error && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <DialogFooter className={cn(onBack && "sm:justify-between")}>
        {onBack ? (
          <Button type="button" variant="ghost" onClick={onBack}>
            <ArrowLeft data-icon="inline-start" />
            Back
          </Button>
        ) : (
          <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
        )}
        <Button type="submit" disabled={busy || incomplete}>
          {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
          {submitLabel}
        </Button>
      </DialogFooter>
    </form>
  )
}
