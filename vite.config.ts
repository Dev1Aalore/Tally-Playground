import crypto from 'node:crypto'
import { defineConfig } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import { fileURLToPath, URL } from 'node:url'

// Compatibility shim for Node.js < 20.12 (Vite 7 uses crypto.hash during dev)
if (typeof (crypto as { hash?: unknown }).hash !== 'function') {
  ;(crypto as { hash?: unknown }).hash = (
    algorithm: string,
    data: crypto.BinaryLike,
    outputEncoding?: crypto.BinaryToTextEncoding,
  ) => {
    const h = crypto.createHash(algorithm).update(data)
    return outputEncoding ? h.digest(outputEncoding) : h.digest()
  }
}

export default defineConfig({
  server: {
    port: 3000,
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  plugins: [
    tanstackStart(),
    viteReact(),
  ],
})
