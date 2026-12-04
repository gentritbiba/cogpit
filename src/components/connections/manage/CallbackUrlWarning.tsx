import { TriangleAlert } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"

/** Services send people back to the server after they sign in, so it needs an address they can reach. */
export function CallbackUrlWarning() {
  return (
    <Alert role="note" className="border-warning/40 bg-warning/5">
      <TriangleAlert className="text-warning" />
      <AlertTitle>This server needs its public address first</AlertTitle>
      <AlertDescription>
        Nobody can sign in to a service until then. Set <code className="font-mono text-xs">COGPIT_PUBLIC_URL</code> to
        the https address your team opens Cogpit at, and restart the server.
      </AlertDescription>
    </Alert>
  )
}
