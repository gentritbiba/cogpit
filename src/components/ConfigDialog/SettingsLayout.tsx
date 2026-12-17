import type { ReactNode } from "react"
import { Tabs } from "@base-ui/react/tabs"
import { Bot, Keyboard, Palette, Plug, Radio, Settings2 } from "lucide-react"
import { DialogTitle, DialogDescription } from "@/components/ui/dialog"
import { useIsMobile } from "@/hooks/useIsMobile"

const sections = [
  { name: "General", icon: Settings2, description: "Choose how Cogpit opens files and terminals." },
  { name: "Appearance", icon: Palette, description: "Choose a theme and chat layout. Changes apply immediately." },
  { name: "Shortcuts", icon: Keyboard, description: "Select a shortcut and press new keys. Changes save on this device." },
  { name: "Agents", icon: Bot, description: "Check sign-in status and configure how agents run." },
  { name: "Integrations", icon: Plug, description: "Manage plugins, session search and linked services." },
  { name: "Sharing", icon: Radio, description: "Control access to this computer and review shared sessions." },
] as const

export type SettingsTab = typeof sections[number]["name"]

interface SettingsLayoutProps {
  active: SettingsTab
  onSelect: (value: SettingsTab) => void
  panels: Record<SettingsTab, ReactNode>
  dirty: SettingsTab[]
  footer: ReactNode
}

export function SettingsLayout({ active, onSelect, panels, dirty, footer }: SettingsLayoutProps) {
  const compact = useIsMobile()
  const visible = sections.filter(({ name }) => panels[name] != null)
  const current = visible.find(({ name }) => name === active) ?? visible[0]
  return (
    <Tabs.Root
      className="flex min-h-0 min-w-0 flex-col md:flex-row"
      orientation={compact ? "horizontal" : "vertical"}
      value={current.name}
      onValueChange={(value) => onSelect(value as SettingsTab)}
    >
      <aside className="shrink-0 overflow-auto border-b bg-muted/35 px-3 pb-2 md:w-52 md:border-r md:border-b-0 md:py-6">
        <DialogTitle className="px-3 py-4 tracking-tight md:mb-6 md:py-0">Settings</DialogTitle>
        <Tabs.List aria-label="Settings" className="grid grid-cols-3 gap-1 md:flex md:flex-col">
          {visible.map(({ name, icon: Icon }) => (
            <Tabs.Tab
              key={name}
              value={name}
              className="relative flex shrink-0 items-center justify-center gap-2.5 rounded-lg px-1 py-2 text-xs md:justify-start md:px-3 md:text-sm text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:outline-offset-[-2px] data-active:bg-foreground/10 data-active:font-medium data-active:text-foreground md:py-2.5 md:nth-4:mt-5"
            >
              <Icon className="hidden size-4 md:block" />
              {name}
              {dirty.includes(name) && <span aria-hidden className="absolute right-1 size-1.5 md:right-3 rounded-full bg-foreground" />}
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </aside>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="px-5 pt-5 md:px-8 md:pt-6 md:pr-14">
          <h2 className="text-lg leading-none font-semibold tracking-tight">{current.name}</h2>
          <DialogDescription className="mt-2 text-[13px]">{current.description}</DialogDescription>
        </header>
        {visible.map(({ name }) => (
          <Tabs.Panel
            key={name}
            value={name}
            keepMounted
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-6 outline-none md:px-8"
          >
            {panels[name]}
          </Tabs.Panel>
        ))}
        {footer}
      </div>
    </Tabs.Root>
  )
}
