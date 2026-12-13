import { useSessionInventory } from "@/contexts/SessionInventoryContext"
import { sessionTitle } from "./LiveSessions/sessionListView"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "./ui/alert-dialog"
import { Button } from "./ui/button"
import type { useKillAll } from "@/hooks/useKillAll"

export function EmergencyStop({ review, machine, confirmStop, cancelStop }: ReturnType<typeof useKillAll>) {
  const { sessions } = useSessionInventory()
  if (!review) return null
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) cancelStop() }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Stop all agents on {machine}?</AlertDialogTitle>
          <AlertDialogDescription>
            This interrupts all Cogpit-managed work on this machine, including other projects, other users and sessions started since this list was loaded. Unfinished work may be lost.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="max-h-56 overflow-y-auto text-sm">
          {review.processes.map(({ sessionId, pid }) => {
            const session = sessions.find((entry) => entry.sessionId === sessionId)
            return <li key={pid} className="truncate py-1">{session ? sessionTitle(session) : sessionId} · PID {pid}</li>
          })}
          {!review.processes.length && <li>No tracked processes visible. Background turns may still be running.</li>}
        </ul>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button variant="destructive" onClick={confirmStop}>Stop all agents</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
