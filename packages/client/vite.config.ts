import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import { TanStackRouterVite } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { mocksPlugin } from './vite-plugins/mocks'

const appVersion = Date.now().toString(36)

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(appVersion)
  },
  plugins: [
    TanStackRouterVite({
      routesDirectory: './src/routes',
      generatedRouteTree: './src/routeTree.gen.ts',
      target: 'react',
      autoCodeSplitting: true
    }),
    react(),
    tailwindcss(),
    mocksPlugin(resolve(import.meta.dirname, '../../docs/mocks'))
  ],
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, './src'),
      '@server': resolve(import.meta.dirname, '../server/src')
    }
  },
  server: {
    host: true,
    port: 5173,
    proxy: {
      '/api': 'http://localhost:11575'
    }
  }
})
