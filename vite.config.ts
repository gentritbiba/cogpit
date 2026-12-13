import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { sessionApiPlugin } from './server/api-plugin'
import { ptyPlugin } from './server/pty-plugin'
import { devScreenBackend } from './server/core/devScreen'
import { bundleBoundary } from './build/bundleBoundary'
import { editionAliases } from './build/editionAliases'
import { VIEW_LIBRARY_IDS, viewLibraryAliases } from './build/viewLibraryAliases'
import { chunkFileNames, editionUiBanner, manualChunks } from './build/manualChunks'
import { themeBootstrap } from './build/themeBootstrap'

const screenBackend = devScreenBackend()

export default defineConfig({
  worker: { format: "es" },
  optimizeDeps: { exclude: VIEW_LIBRARY_IDS },
  plugins: [
    themeBootstrap(),
    react({
      babel: {
        plugins: [['babel-plugin-react-compiler']],
      },
    }),
    tailwindcss(),
    sessionApiPlugin({ screenBackend }),
    ptyPlugin({ screenBackend }),
    bundleBoundary(),
    editionUiBanner(),
  ],
  resolve: {
    alias: [
      { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },
      ...editionAliases(),
      ...viewLibraryAliases(),
    ],
  },
  build: {
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: { manualChunks, chunkFileNames },
    },
  },
  server: {
    watch: {
      ignored: ['**/undo-history/**', '**/session-config/**', '**/.claude/worktrees/**', '**/target/**'],
    },
  },
})
