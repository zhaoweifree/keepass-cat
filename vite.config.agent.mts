import { defineConfig } from 'vite'
import { sharedConfig } from './vite.config.mjs'
import { isDev, r } from './scripts/utils'
import packageJson from './package.json'

// The offscreen unlock agent: a CLASSIC-script bundle. Module scripts do not
// execute inside Chrome offscreen documents (the listener never registers),
// while this lib/IIFE form — the same shape the content script uses — does.
export default defineConfig({
  ...sharedConfig,
  define: {
    '__DEV__': isDev,
    '__NAME__': JSON.stringify(packageJson.name),
    '__LOCAL__': false,
    'process.env.NODE_ENV': JSON.stringify(isDev ? 'development' : 'production'),
  },
  build: {
    watch: isDev ? {} : undefined,
    outDir: r('extension/dist/agent'),
    cssCodeSplit: false,
    emptyOutDir: false,
    minify: isDev ? false : 'esbuild',
    sourcemap: isDev ? 'inline' : false,
    lib: {
      entry: r('background/unlockAgent.js'),
      name: packageJson.name,
      formats: ['iife'],
    },
    rollupOptions: {
      output: {
        entryFileNames: 'index.global.js',
        extend: true,
      },
    },
  },
})