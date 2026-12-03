import { useMemo } from "react"
import { CONNECTIONS_VIEW } from "@/components/connections/registration"
import type { EditionMainView } from "@/edition/contract"
import { useEditionIdentity, useEditionUi } from "@/edition/hooks"

/** Core's own main views. Each has a button in the desktop rail; an edition's are reached from its own controls. */
const CORE_MAIN_VIEWS: readonly EditionMainView[] = [CONNECTIONS_VIEW]
const NO_MAIN_VIEWS: readonly EditionMainView[] = []

/** The main views the active identity may open: the installed edition's, then core's own. */
export function useMainViews(): readonly EditionMainView[] {
  const { mainViews = NO_MAIN_VIEWS } = useEditionUi()
  const identity = useEditionIdentity()
  return useMemo(
    () => [...mainViews, ...CORE_MAIN_VIEWS].filter((view) => view.isAvailable(identity)),
    [mainViews, identity],
  )
}

/** Core's own main views the active identity may open, for the desktop rail. */
export function useCoreMainViews(): readonly EditionMainView[] {
  const identity = useEditionIdentity()
  return useMemo(() => CORE_MAIN_VIEWS.filter((view) => view.isAvailable(identity)), [identity])
}

/** The main view `id` names, while the active identity may open it; else null. */
export function useMainView(id: string | null): EditionMainView | null {
  const mainViews = useMainViews()
  return id === null ? null : mainViews.find((view) => view.id === id) ?? null
}
