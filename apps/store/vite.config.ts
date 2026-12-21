import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            // Dejamos zod y react-hook-form fuera del bundle inicial de "/".
            if (id.includes('zod') || id.includes('react-hook-form') || id.includes('@hookform')) {
              return 'checkout-forms';
            }
            return 'vendor';
          }
        }
      }
    }
  }
})