import { lazy, Suspense, useState, useCallback, useEffect } from "react"
import { FolderOpen, CheckCircle, XCircle, Loader2, TerminalSquare, Code2, PanelsTopLeft, SquareTerminal } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group"
import { useConfigValidation } from "@/hooks/useConfigValidation"
import { useCurrentUser } from "@/hooks/useCurrentUser"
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

const PluginsDialog = lazy(() => import("@/plugins/PluginsDialog").then(module => ({ default: module.PluginsDialog })))

/** Agents with more than one binary on offer, so a picker is worth showing. */
const EXECUTABLE_CHOICE_KINDS = allDescriptors()
  .filter((descriptor) => descriptor.cli.bundledBySdk)
  .map((descriptor) => descriptor.kind)

const ACCOUNT_SWITCHING_KINDS = allDescriptors()
  .filter((descriptor) => descriptor.capabilities.accountSwitching)
  .map((descriptor) => descriptor.kind)

const CODE_MODE_DESCRIPTORS = allDescriptors().filter((descriptor) => descriptor.cli.codeMode !== null)
/** Agents whose sessions can start in Code Mode, as one list of names. */
const CODE_MODE_AGENTS = new Intl.ListFormat("en", { type: "disjunction" }).format(CODE_MODE_DESCRIPTORS.map((descriptor) => descriptor.displayName))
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
  currentPath: string
  onClose: () => void
  onSaved: (newPath: string) => void
}

export function ConfigDialog({ open, currentPath, onClose, onSaved }: ConfigDialogProps) {
  const can = useCan()
  useReportFeature("settings.open", open)
  const [path, setPath] = useState(currentPath)
  const [saving, setSaving] = useState(false)
  const { status, error, debouncedValidate, reset, save } = useConfigValidation()
  // Editing a remote device's network access through the proxy could rotate its
  // password or disable its network access — either one locks this hub out.
  const remoteDevice = useIsRemoteDevice()
  // An account without configWrite gets a read-only view (the server refuses writes anyway).
  const canWriteConfig = can("configWrite")
  // A server that controls who owns each session refuses terminal-started ones.
  const enforcesSessionAccess = useCurrentUser().enforcesSessionAccess !== false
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
  const [connectedDevices, setConnectedDevices] = useState<Array<{ ip: string; deviceName: string; lastActivity: number }>>([])

  // Reset when dialog opens
  useEffect(() => {
    if (open) {
      setPath(currentPath)
      reset()
      // Fetch current network settings
      authFetch("/api/config")
        .then((res) => res.json())
        .then((data) => {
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
        .catch(() => {})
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
    }
    setSaving(false)
  }, [path, networkAccess, networkPassword, terminalApp, editorApp, useBuiltInEditor, codeMode, agentExecutable, save, onSaved, remoteDevice, initialNetworkAccess])

  function computeCanSave(): boolean {
    // Block save while path is being validated or is invalid
    if (status === "validating" || status === "invalid") return false

    // Check if anything actually changed
    const pathChanged = status === "valid"
    const networkChanged = !remoteDevice && (networkAccess !== initialNetworkAccess || (networkAccess && networkPassword.length > 0))
    const terminalChanged = terminalApp !== initialTerminalApp
    const editorChanged = editorApp !== initialEditorApp
      || useBuiltInEditor !== initialUseBuiltInEditor
    const executableChanged = !sameChoice(agentExecutable, initialAgentExecutable)
    const codeModeChanged = codeMode !== initialCodeMode
    if (!pathChanged && !networkChanged && !terminalChanged && !editorChanged && !executableChanged && !codeModeChanged) return false
    if (agentExecutable.source === "custom" && !agentExecutable.path?.trim()) return false

    // Validate password requirements when network is enabled
    if (!remoteDevice && networkAccess) {
      const passwordTooShort = networkPassword.length > 0 && networkPassword.length < PASSWORD_MIN_LENGTH
      const needsPassword = !hasExistingPassword && networkPassword.length === 0
      if (passwordTooShort || needsPassword) return false
    }

    return true
  }

  const canSave = computeCanSave()

  return (
    <>
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-foreground">Configuration</DialogTitle>
          <DialogDescription className="text-muted-foreground">
            Manage local paths, preferred apps, and remote access.
          </DialogDescription>
        </DialogHeader>

        <FieldGroup>
          {/* Close for the sign-in terminal, unless that would drop unsaved settings. */}
          <AgentsSection active={open} onSignInStarted={canSave ? undefined : onClose} />

          {canWriteConfig && <Field>
            <FieldLabel>Plugins</FieldLabel>
            <FieldDescription>Manage installed plugins, their settings, and service connections.</FieldDescription>
            <Button type="button" variant="outline" onClick={() => setPluginsOpen(true)}>Manage plugins</Button>
          </Field>}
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
                  if (e.key === "Enter" && canSave && !saving) handleSave()
                }}
              />
            </InputGroup>
            <div aria-live="polite">
              <ValidationStatus status={status} error={error} />
            </div>
          </Field>

          <Field>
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

          <Field orientation="horizontal">
            <Checkbox
              id="use-built-in-editor"
              checked={useBuiltInEditor}
              onCheckedChange={(checked) => setUseBuiltInEditor(checked === true)}
              disabled={!canWriteConfig}
            />
            <FieldContent>
              <FieldLabel htmlFor="use-built-in-editor">
                <PanelsTopLeft data-icon="inline-start" className="size-4 text-muted-foreground" />
                Open files in Cogpit
              </FieldLabel>
              <FieldDescription>
                Files and diffs open in Cogpit&rsquo;s file workspace instead of launching an
                external editor.
              </FieldDescription>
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

          {CODE_MODE_AGENTS && !enforcesSessionAccess && <Field orientation="horizontal">
            <Checkbox
              id="start-in-code-mode"
              checked={codeMode}
              onCheckedChange={(checked) => setCodeMode(checked === true)}
              disabled={!canWriteConfig}
            />
            <FieldContent>
              <FieldLabel htmlFor="start-in-code-mode">
                <SquareTerminal data-icon="inline-start" className="size-4 text-muted-foreground" />
                Start {CODE_MODE_AGENTS} sessions in Code Mode
              </FieldLabel>
              <FieldDescription>
                Code Mode is experimental and only runs in the terminal, so new sessions open in the
                terminal panel. You type and answer prompts there while the chat follows along.
                {` ${CODE_MODE_REQUIREMENTS}`}
              </FieldDescription>
            </FieldContent>
          </Field>}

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

          {ACCOUNT_SWITCHING_KINDS.map((kind) => (
            <AccountSection key={kind} kind={kind} disabled={!canWriteConfig} />
          ))}

          <SearchSection disabled={!canWriteConfig} />

          <SlackSection disabled={!canWriteConfig} />

          {/* Screen sharing changes only on the machine itself, and only by its administrator. */}
          {!remoteDevice && canWriteConfig && <ScreenSharingSection />}

          {/* Network Access — hidden for remote devices: changing it through the
              proxy would revoke the very sessions this hub depends on. Hidden
              without configWrite: the section is pure editing surface. */}
          {!remoteDevice && canWriteConfig && <NetworkAccessSection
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
          />}
        </FieldGroup>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {canWriteConfig && (
            <Button disabled={!canSave || saving} onClick={handleSave}>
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
      </DialogContent>
    </Dialog>
    {open && pluginsOpen && canWriteConfig && <Suspense fallback={null}><PluginsDialog client={runtimePlugins.client} state={runtimePlugins} currentPath={null} onClose={() => setPluginsOpen(false)} /></Suspense>}
    </>
  )
}
