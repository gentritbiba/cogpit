import { Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { FieldError } from "@/components/ui/field"
import { KeyDialog } from "./KeyDialog"
import { presetKeyHelp } from "./manage/sharedTarget"
import { SignInAppDialog } from "./manage/SignInAppDialog"
import type { PresetConnect } from "./usePresetConnect"

/** Adds the service and connects it, in one click. */
export function PresetConnectButton({ connect }: { connect: PresetConnect }) {
  const { preset, busy } = connect
  return (
    <Button size="sm" disabled={busy} aria-label={`Connect ${preset.name}`} onClick={connect.connect}>
      {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
      Connect
    </Button>
  )
}

/** What goes with the button: why it failed, and the setup or the key it asks for first. */
export function PresetConnectProgress({ connect, className }: { connect: PresetConnect; className?: string }) {
  const { preset, setup, provider, error, step } = connect
  return (
    <>
      {error && <FieldError className={className}>{error}</FieldError>}
      {provider !== null && (
        <SignInAppDialog
          open={step === "app"}
          onOpenChange={(open) => (open ? connect.setStep("app") : connect.closeStep())}
          setup={{ provider, app: null, additional: false }}
          apps={setup.apps}
          presets={setup.presets}
          callbackUrl={setup.callbackUrl}
          shared={setup.shared}
          onSaved={(appId) => void connect.addAndSignIn(appId)}
        />
      )}
      {preset.auth.type === "key" && (
        <KeyDialog
          target={{ name: preset.name, keyHelp: presetKeyHelp(preset), save: connect.saveKeyFor }}
          open={step === "key"}
          onOpenChange={(open) => (open ? connect.setStep("key") : connect.closeStep())}
        />
      )}
    </>
  )
}
