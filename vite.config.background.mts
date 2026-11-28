import { defineConfig } from 'vite'
import { sharedConfig } from './vite.config.mjs'
import { isDev, isLocal, r } from './scripts/utils'
import packageJson from './package.json'

// bundling the content script using Vite
export default defineConfig({
  ...sharedConfig,
  define: {
    '__DEV__': isDev,
    '__NAME__': JSON.stringify(packageJson.name),
    '__LOCAL__': isLocal,
    // https://github.com/vitejs/vite/issues/9320
    // https://github.com/vitejs/vite/issues/9186
    'process.env.NODE_ENV': JSON.stringify(isDev ? 'development' : 'production'),
  },
  build: {
    watch: isDev
      ? {}
      : undefined,
    outDir: r('extension/dist/background'),
    cssCodeSplit: false,
    emptyOutDir: false,
    // Shipped builds are minified like the web bundles: the service worker's
    // cold-start parse time is on the critical path of every badge repaint.
    minify: isDev ? false : 'esbuild',
    sourcemap: isDev ? 'inline' : false,
    lib: {
      entry: r('background/background.js'),
      name: packageJson.name,
      formats: ['iife'],
    },
    rollupOptions: {
      output: {
        entryFileNames: 'index.mjs',
        extend: true,
      },
    },
  },
})
