import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'
import { mkdirSync, writeFileSync } from 'node:fs'
import { relative } from 'node:path'

// Keep the provenance of lazy chunks and assets outside the distributable app.
function recordInputs(target: string): Plugin {
  return {
    name: 'baton-notice-inputs',
    apply: 'build',
    generateBundle(_, bundle) {
      const inputs = new Set<string>()
      for (const output of Object.values(bundle)) {
        const ids = output.type === 'chunk' ? output.moduleIds : output.originalFileNames
        for (const id of ids) {
          const file = relative(process.cwd(), id.replace(/^\0/, '').split('?')[0]).replaceAll('\\', '/')
          if (file.startsWith('node_modules/')) inputs.add(file)
        }
      }
      mkdirSync('out/notices', { recursive: true })
      writeFileSync('out/notices/' + target + '.json', JSON.stringify([...inputs].sort(), null, 2))
    }
  }
}

export default defineConfig({
  main: {
    plugins: [recordInputs('main'), {
      name: 'remove-worker-importer-path',
      // The generated worker module label contains the absolute path of its importer.
      renderChunk(code) {
        if (!code.includes('?nodeWorker&importer=')) return null
        return { code: code.replace(/^(\/\/ .*?\?nodeWorker)&importer=.*$/gm, '$1'), map: null }
      }
    }]
  },
  preload: { plugins: [recordInputs('preload')] },
  renderer: {
    plugins: [react(), recordInputs('renderer')]
  }
})
