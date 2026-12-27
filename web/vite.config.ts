import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const routes = [
  '/health', '/models', '/sessions', '/jobs', '/files', '/account',
  '/worktrees', '/approvals', '/automations', '/inbox', '/studio', '/mcp',
]

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: { outDir: 'dist' },
  server: {
    proxy: Object.fromEntries(routes.map(route => [route, 'http://127.0.0.1:7391'])),
  },
})
