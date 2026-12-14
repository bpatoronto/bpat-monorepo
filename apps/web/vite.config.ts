import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // /api-docs imports the API's spec from apps/api, outside this folder.
  server: { fs: { allow: ['.', '../api/openapi.yaml'] } },
})
