import { useEffect } from "react"

/**
 * Claims the user's pastes while `focused`, for a remote surface that cannot
 * reach this machine's clipboard: the text is handed to `onText` instead. The
 * event lands on the document whether or not the surface is its target.
 */
export function useFocusedPaste(focused: boolean, onText: (text: string) => void): void {
  useEffect(() => {
    if (!focused) return
    const onPaste = (event: ClipboardEvent) => {
      const text = event.clipboardData?.getData("text/plain")
      if (!text) return
      event.preventDefault()
      onText(text)
    }
    document.addEventListener("paste", onPaste)
    return () => document.removeEventListener("paste", onPaste)
  }, [focused, onText])
}
