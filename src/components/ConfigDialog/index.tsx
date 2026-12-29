import { openFeedback, useFeedbackFlag } from "@/components/feedback/preferences"
import { lazy, Suspense, useState, useCallback, useEffect } from "react"
import {
  Puzzle,
  FolderOpen,
  CheckCircle,
  XCircle,
  Loader2,
  TerminalSquare,
  Code2,
  PanelsTopLeft,
  SquareTerminal,
} from "lucide-react"
import { Dialog, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { AppearanceSettings } from "@/components/ThemeSelectorModal"
import { ShortcutSettings } from "@/components/KeyboardShortcutsDialog"
import type { ThemeContext } from "@/contexts/AppContext"
import { SettingsLayout, type SettingsTab } from "./SettingsLayout"
import { Input } from "@/components/ui/input"
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { useConfigValidation } from "@/hooks/useConfigValidation"
import { useReportFeature } from "@/hooks/useReportFeature"
import { authFetch } from "@/lib/auth"
import { useCan } from "@/hooks/useCapability"
import { useIsRemoteDevice } from "@/contexts/DevicePaneContext"
import { NetworkAccessSection } from "./NetworkAccessSection"
import { ExecutableSection } from "./ExecutableSection"
import { AccountSection } from "./AccountSection"
import { SearchSection } from "./SearchSection"
import { SlackSection } from "./SlackSection"
import { ScreenSharingSection } from "./ScreenSharingSection"
import { AgentsSection } from "./AgentsSection"
import {
  DEFAULT_EXECUTABLE_CHOICE,
  parseExecutableChoice,
  type ExecutableChoice,
} from "../../../shared/contracts/agentExecutable"
import { allDescriptors } from "../../../shared/session/agent-descriptors"
import { PASSWORD_MIN_LENGTH } from "../../../shared/contracts/password"
import { useRuntimePlugins } from "@/plugins/useRuntimePlugins"

const PluginsDialog = lazy(() =>
  import("@/plugins/PluginsDialog").then((module) => ({ default: module.PluginsDialog }))
)

/** Agents with more than one binary on offer, so a picker is worth showing. */
const EXECUTABLE_CHOICE_KINDS = allDescriptors()
  .filter((descriptor) => descriptor.cli.bundledBySdk)
  .map((descriptor) => descriptor.kind)

const ACCOUNT_SWITCHING_KINDS = allDescriptors()
  .filter((descriptor) => descriptor.capabilities.accountSwitching)
  .map((descriptor) => descriptor.kind)

const CODE_MODE_DESCRIPTORS = allDescriptors().filter((descriptor) => descriptor.cli.codeMode !== null)
/** Agents whose sessions can start in Code Mode, as one list of names. */
const CODE_MODE_AGENTS = new Intl.ListFormat("en", { type: "disjunction" }).format(
  CODE_MODE_DESCRIPTORS.map((descriptor) => descriptor.displayName)
)
const CODE_MODE_REQUIREMENTS = CODE_MODE_DESCRIPTORS.map((descriptor) => descriptor.cli.codeMode?.requirement).join(" ")

function sameChoice(a: ExecutableChoice, b: ExecutableChoice): boolean {
  return a.source === b.source && (a.source !== "custom" || a.path === b.path)
}

function ValidationStatus({ status, error }: { status: string; error: string | null }) {
  if (status === "validating") {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 data-icon="inline-start" className="size-3.5 animate-spin" />
        Checking path...
      </div>
    )
  }
  if (status === "valid") {
    return (
      <div className="flex items-center gap-2 text-sm text-success">
        <CheckCircle data-icon="inline-start" className="size-3.5" />
        Folder found
      </div>
    )
  }
  if (status === "invalid" && error) {
    return (
      <div className="flex items-center gap-2 text-sm text-destructive">
        <XCircle data-icon="inline-start" className="size-3.5" />
        {error}
      </div>
    )
  }
  return null
}

interface ConfigDialogProps {
  open: boolean
  theme: ThemeContext
  currentPath: string
  onClose: () => void
  onSaved: (newPath: string) => void
}

export function ConfigDialog({ open, theme, currentPath, onClose, onSaved }: ConfigDialogProps) {
  const can = useCan()
  const [hidden, setHidden] = useFeedbackFlag("hidden")
  const [tab, setTab] = useState<SettingsTab>("General")
  useReportFeature("keyboard_shortcuts.open", open && tab === "Shortcuts")
  useReportFeature("settings.open", open)
  const [path, setPath] = useState(currentPath)
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading")
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const { status, error, debouncedValidate, reset, save } = useConfigValidation()
  // Editing a remote device's network access through the proxy could rotate its
  // password or disable its network access — either one locks this hub out.
  const remoteDevice = useIsRemoteDevice()
  // An account without configWrite gets a read-only view (the server refuses writes anyway).
  const canWriteConfig = can("configWrite")
  const [pluginsOpen, setPluginsOpen] = useState(false)
  const runtimePlugins = useRuntimePlugins(open && pluginsOpen && canWriteConfig)

  // Network access state
  const [networkAccess, setNetworkAccess] = useState(false)
  const [networkPassword, setNetworkPassword] = useState("")
  const [showNetworkPassword, setShowNetworkPassword] = useState(false)

  // Terminal app
  const [terminalApp, setTerminalApp] = useState("")
  const [initialTerminalApp, setInitialTerminalApp] = useState("")

  // Editor app
  const [editorApp, setEditorApp] = useState("")
  const [initialEditorApp, setInitialEditorApp] = useState("")

  // Route "open in editor" to Cogpit's own file workspace instead
  const [useBuiltInEditor, setUseBuiltInEditor] = useState(false)
  const [initialUseBuiltInEditor, setInitialUseBuiltInEditor] = useState(false)

  const [codeMode, setCodeMode] = useState(false)
  const [initialCodeMode, setInitialCodeMode] = useState(false)

  const [agentExecutable, setAgentExecutable] = useState<ExecutableChoice>(DEFAULT_EXECUTABLE_CHOICE)
  const [executableReportVersion, setExecutableReportVersion] = useState(0)
  const [initialAgentExecutable, setInitialAgentExecutable] = useState<ExecutableChoice>(DEFAULT_EXECUTABLE_CHOICE)

  // Track whether network settings changed (to enable save without path change)
  const [initialNetworkAccess, setInitialNetworkAccess] = useState(false)
  const [hasExistingPassword, setHasExistingPassword] = useState(false)

  // Connected devices
  const [connectedDevices, setConnectedDevices] = useState<
    Array<{ ip: string; deviceName: string; lastActivity: number }>
  >([])

  // Reset when dialog opens
  useEffect(() => {
    if (open) {
      setTab("General")
      setLoadState("loading")
      setPath(currentPath)
      setShowNetworkPassword(false)
      reset()
      // Fetch current network settings
      authFetch("/api/config")
        .then((res) => {
          if (!res.ok) throw new Error("Could not load settings")
          return res.json()
        })
        .then((data) => {
          setLoadState("ready")
          const access = data?.networkAccess || false
          setNetworkAccess(access)
          setInitialNetworkAccess(access)
          setHasExistingPassword(!!data?.networkPassword)
          setNetworkPassword("")
          const term = data?.terminalApp || ""
          setTerminalApp(term)
          setInitialTerminalApp(term)
          const editor = data?.editorApp || ""
          setEditorApp(editor)
          setInitialEditorApp(editor)
          const builtIn = data?.useBuiltInEditor === true
          setUseBuiltInEditor(builtIn)
          setInitialUseBuiltInEditor(builtIn)
          const startsInCodeMode = data?.codeMode === true
          setCodeMode(startsInCodeMode)
          setInitialCodeMode(startsInCodeMode)
          const executable = parseExecutableChoice(data?.agentExecutable) ?? DEFAULT_EXECUTABLE_CHOICE
          setAgentExecutable(executable)
          setInitialAgentExecutable(executable)
          // Fetch connected devices if network is active
          if (access && data?.networkPassword && !remoteDevice) {
            authFetch("/api/connected-devices")
              .then((r) => r.json())
              .then((d) => setConnectedDevices(d?.devices || []))
              .catch(() => {})
          } else {
            setConnectedDevices([])
          }
        })
        .catch(() => setLoadState("error"))
    }
  }, [open, currentPath, reset, remoteDevice])

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const value = e.target.value
      setPath(value)
      debouncedValidate(value)
    },
    [debouncedValidate]
  )

  const handleSave = useCallback(async () => {
    setSaving(true)
    setSaveError(null)
    const result = await save(path, {
      // Remote device: echo its current setting untouched — omitting the field
      // would disable its network access server-side and cut this hub off.
      networkAccess: remoteDevice ? initialNetworkAccess : networkAccess,
      // Only send password if user typed one (blank = keep existing)
      networkPassword: !remoteDevice && networkAccess && networkPassword.length > 0 ? networkPassword : undefined,
      terminalApp: terminalApp.trim() || undefined,
      editorApp: editorApp.trim() || undefined,
      useBuiltInEditor,
      codeMode,
      agentExecutable,
    })
    if (result.success && result.claudeDir) {
      setExecutableReportVersion((version) => version + 1)
      onSaved(result.claudeDir)
    } else if (!result.success) {
      setSaveError(`Could not save: ${result.error ?? "try again"}`)
    }
    setSaving(false)
  }, [
    path,
    networkAccess,
    networkPassword,
    terminalApp,
    editorApp,
    useBuiltInEditor,
    codeMode,
    agentExecutable,
    save,
    onSaved,
    remoteDevice,
    initialNetworkAccess,
  ])

  const dirty: SettingsTab[] = []
  if (
    terminalApp !== initialTerminalApp ||
    editorApp !== initialEditorApp ||
    useBuiltInEditor !== initialUseBuiltInEditor
  ) {
    dirty.push("General")
  }
  if (path !== currentPath || !sameChoice(agentExecutable, initialAgentExecutable) || codeMode !== initialCodeMode) {
    dirty.push("Agents")
  }
  if (!remoteDevice && (networkAccess !== initialNetworkAccess || (networkAccess && networkPassword))) {
    dirty.push("Sharing")
  }

  const needsPassword = !remoteDevice && networkAccess && (!hasExistingPassword || networkPassword.length > 0)
  const problem =
    (path !== currentPath && status !== "valid" && (error || "Check the directory in Agents")) ||
    (agentExecutable.source === "custom" && !agentExecutable.path?.trim() && "Enter an executable path in Agents") ||
    (needsPassword && networkPassword.length < PASSWORD_MIN_LENGTH && "Check the password in Sharing")
  const canSave = loadState === "ready" && canWriteConfig && dirty.length > 0 && !problem && !saving

  const panels = {
    General: (
      <FieldGroup className="gap-6">
        <Field orientation="horizontal" className="rounded-xl border bg-muted/25 p-4">
          <Switch
            className="order-last"
            id="use-built-in-editor"
            checked={useBuiltInEditor}
            onCheckedChange={setUseBuiltInEditor}
            disabled={!canWriteConfig}
          />
          <FieldContent>
            <FieldLabel htmlFor="use-built-in-editor">
              <PanelsTopLeft data-icon="inline-start" className="size-4 text-muted-foreground" />
              Open files in Cogpit
            </FieldLabel>
            <FieldDescription>Keep files and diffs in the workspace.</FieldDescription>
          </FieldContent>
        </Field>

        <Field>
          <FieldLabel htmlFor="editor-application">
            <Code2 data-icon="inline-start" className="size-4 text-muted-foreground" />
            Editor application
          </FieldLabel>
          <FieldDescription>
            {useBuiltInEditor
              ? "Not used while files open in Cogpit."
              : "Leave blank to use $VISUAL or automatic detection."}
          </FieldDescription>
          <Input
            id="editor-application"
            value={editorApp}
            onChange={(e) => setEditorApp(e.target.value)}
            placeholder="cursor, code, zed, or /path/to/binary"
            disabled={!canWriteConfig || useBuiltInEditor}
          />
        </Field>

        <Field className="border-t pt-6">
          <FieldLabel htmlFor="terminal-application">
            <TerminalSquare data-icon="inline-start" className="size-4 text-muted-foreground" />
            Terminal application
          </FieldLabel>
          <FieldDescription>Leave blank to use the system default for Ctrl+Cmd+T.</FieldDescription>
          <Input
            id="terminal-application"
            value={terminalApp}
            onChange={(e) => setTerminalApp(e.target.value)}
            placeholder="Ghostty, iTerm, or /path/to/binary"
            disabled={!canWriteConfig}
          />
        </Field>
        <Field orientation="horizontal" className="border-t pt-6">
          <FieldContent>
            <FieldLabel htmlFor="hide-feedback">Hide feedback links</FieldLabel>
            <FieldDescription>Hide suggestions on Home and during setup.</FieldDescription>
          </FieldContent>
          <Switch id="hide-feedback" checked={hidden} onCheckedChange={setHidden} />
        </Field>
        <Button type="button" variant="outline" className="w-fit" onClick={openFeedback}>Talk to the developer</Button>
      </FieldGroup>
    ),
    Appearance: tab === "Appearance" && (
      <AppearanceSettings currentTheme={theme.theme} onSelectTheme={theme.setTheme} onPreviewTheme={theme.setPreview} />
    ),
    Shortcuts: tab === "Shortcuts" && <ShortcutSettings />,
    Agents: (
      <FieldGroup>
        {/* Close for the sign-in terminal, unless that would drop unsaved settings. */}
        <AgentsSection active={open && tab === "Agents"} onSignInStarted={dirty.length ? undefined : onClose} />

        {ACCOUNT_SWITCHING_KINDS.map((kind) => (
          <AccountSection key={kind} kind={kind} disabled={!canWriteConfig} onSignInStarted={dirty.length ? undefined : onClose} />
        ))}

        {CODE_MODE_AGENTS && (
          <Field orientation="horizontal">
            <Switch
              className="order-last"
              id="run-in-code-mode"
              checked={codeMode}
              onCheckedChange={setCodeMode}
              disabled={!canWriteConfig}
            />
            <FieldContent>
              <FieldLabel htmlFor="run-in-code-mode">
                <SquareTerminal data-icon="inline-start" className="size-4 text-muted-foreground" />
                Run {CODE_MODE_AGENTS} sessions in Code Mode
              </FieldLabel>
              <FieldDescription>
                New sessions can call tools through JavaScript. Turn this off and existing Code Mode sessions lose that
                ability. Other sessions keep their tools.
                {` ${CODE_MODE_REQUIREMENTS}`}
              </FieldDescription>
            </FieldContent>
          </Field>
        )}

        <Field>
          <FieldLabel htmlFor="claude-directory">Claude directory</FieldLabel>
          <FieldDescription>The directory containing your Claude configuration.</FieldDescription>
          <InputGroup>
            <InputGroupAddon>
              <FolderOpen data-icon="inline-start" />
            </InputGroupAddon>
            <InputGroupInput
              id="claude-directory"
              value={path}
              onChange={handleChange}
              placeholder="/Users/you/.claude"
              disabled={!canWriteConfig}
              onKeyDown={(e) => {
                if (e.key === "Enter" && canSave) handleSave()
              }}
            />
          </InputGroup>
          <div aria-live="polite">
            <ValidationStatus status={status} error={error} />
          </div>
        </Field>

        {EXECUTABLE_CHOICE_KINDS.map((kind) => (
          <ExecutableSection
            key={kind}
            kind={kind}
            value={agentExecutable}
            onChange={setAgentExecutable}
            disabled={!canWriteConfig}
            reportVersion={executableReportVersion}
          />
        ))}
      </FieldGroup>
    ),
    Integrations: (
      <FieldGroup className="empty:after:text-sm empty:after:text-muted-foreground empty:after:content-['No_integrations_available']">
        {canWriteConfig && (
          <Field orientation="responsive" className="rounded-xl border bg-muted/25 p-4">
            <FieldContent>
              <FieldLabel><Puzzle className="size-4 text-muted-foreground" /> Plugins</FieldLabel>
              <FieldDescription>Configure plugins and connect services.</FieldDescription>
            </FieldContent>
            <Button type="button" variant="outline" onClick={() => setPluginsOpen(true)}>
              Manage plugins
            </Button>
          </Field>
        )}
        <SearchSection disabled={!canWriteConfig} />

        <SlackSection disabled={!canWriteConfig} />
      </FieldGroup>
    ),
    Sharing:
      remoteDevice || !canWriteConfig ? null : (
        <FieldGroup>
          <NetworkAccessSection
            networkAccess={networkAccess}
            setNetworkAccess={setNetworkAccess}
            networkPassword={networkPassword}
            setNetworkPassword={setNetworkPassword}
            showNetworkPassword={showNetworkPassword}
            setShowNetworkPassword={setShowNetworkPassword}
            hasExistingPassword={hasExistingPassword}
            initialNetworkAccess={initialNetworkAccess}
            connectedDevices={connectedDevices}
            minPasswordLength={PASSWORD_MIN_LENGTH}
          />
          <ScreenSharingSection />
        </FieldGroup>
      ),
  }

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(o) => {
          if (!o) onClose()
        }}
      >
        <DialogContent className="h-[min(40rem,calc(100dvh-2rem))] grid-rows-[minmax(0,1fr)] overflow-hidden rounded-2xl p-0 shadow-2xl sm:max-w-[min(55rem,calc(100vw-2rem))]">
          <SettingsLayout
            active={tab}
            onSelect={setTab}
            panels={panels}
            dirty={dirty}
            footer={
              <DialogFooter className="flex-row items-center justify-end border-t px-5 py-4 md:px-8">
                {loadState === "error" ? (
                  <span role="alert" className="mr-auto text-xs text-destructive">
                    Could not load settings. Reopen to retry.
                  </span>
                ) : (
                  dirty.length > 0 && (
                    <span role="status" className="mr-auto text-xs text-muted-foreground">
                      {problem || saveError || "Unsaved changes"}
                    </span>
                  )
                )}
                <Button variant="ghost" onClick={onClose}>
                  {dirty.length ? "Cancel" : "Done"}
                </Button>
                {canWriteConfig && (dirty.length > 0 || tab === "General" || tab === "Agents" || tab === "Sharing") && (
                  <Button disabled={!canSave} onClick={handleSave}>
                    {saving ? (
                      <>
                        <Loader2 data-icon="inline-start" className="size-4 animate-spin" />
                        Saving...
                      </>
                    ) : (
                      "Save"
                    )}
                  </Button>
                )}
              </DialogFooter>
            }
          />
        </DialogContent>
      </Dialog>
      {open && pluginsOpen && canWriteConfig && (
        <Suspense fallback={null}>
          <PluginsDialog
            client={runtimePlugins.client}
            state={runtimePlugins}
            currentPath={null}
            onClose={() => setPluginsOpen(false)}
          />
        </Suspense>
      )}
    </>
  )
}
