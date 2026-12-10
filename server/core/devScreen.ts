/**
 * The dev server's screen switch: `COGPIT_DEV_SCREEN_BACKEND=fake bun run dev`
 * runs its core on the fake screen backend (two synthetic displays that
 * record input), for working on the Screen panel without the real desktop.
 * `vite.config.ts` reads it once and hands it to both plugins that start the
 * core, so whichever boots first starts it the same way. Packaged shells
 * never read it.
 */
export function devScreenBackend(env: NodeJS.ProcessEnv = process.env): "fake" | undefined {
  const value = env.COGPIT_DEV_SCREEN_BACKEND?.trim()
  if (!value) return undefined
  if (value === "fake") return value
  throw new Error(`COGPIT_DEV_SCREEN_BACKEND can only be "fake", not "${value}"`)
}
