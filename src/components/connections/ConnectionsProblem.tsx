import { Plug } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { PanelError } from "@/components/shared/PanelStatus"
import type { JsonResource } from "@/hooks/useJsonResource"

interface ConnectionsProblemProps {
  /** What could not load, for an error worth retrying. */
  title: string
  resource: Pick<JsonResource<unknown>, "error" | "unavailable" | "refresh">
}

/** Why connections could not load: the server's own word when it has none to offer right now, else the error and a retry. */
export function ConnectionsProblem({ title, resource }: ConnectionsProblemProps) {
  const { error, unavailable, refresh } = resource
  if (error === null) return null
  if (!unavailable) return <PanelError title={title} message={error} onRetry={refresh} />
  return (
    <Empty className="py-12">
      <EmptyHeader>
        <EmptyMedia variant="icon"><Plug /></EmptyMedia>
        <EmptyTitle>Connections are not available</EmptyTitle>
        <EmptyDescription>{error}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" size="sm" onClick={refresh}>Try again</Button>
      </EmptyContent>
    </Empty>
  )
}
