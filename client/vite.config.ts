import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { lanPreview } from './lan-preview.ts'

const proxy = { '/api': { target: process.env.STUDIO_API ?? 'http://127.0.0.1:4311', changeOrigin: false } }
const host = {
  host: '127.0.0.1',
  port: Number(process.env.STUDIO_WEB_PORT || 17425),
  strictPort: true,
  proxy,
}
export default defineConfig({
  plugins: [react(), lanPreview()],
  server: { ...host, watch: { ignored: ['**/*.tmpdir/**', '**/*.tmp'] } },
  preview: { ...host, cors: false },
})
