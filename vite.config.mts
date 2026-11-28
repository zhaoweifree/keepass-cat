import path, { dirname, relative } from 'node:path';
import type { UserConfig } from 'vite';
import { defineConfig } from 'vite';
import Vue from '@vitejs/plugin-vue';
import wasm from 'vite-plugin-wasm';

import { isDev, isLocal, port, r } from './scripts/utils';
import packageJson from './package.json';

export const sharedConfig: UserConfig = {
  root: r('src'),
  resolve: {
    alias: {
      vue: '@vue/compat',
      '@': `${r('src')}/`,
      $services: `${r('services')}/`,
      '@materialize': path.resolve(__dirname, 'node_modules/@materializecss/materialize/sass'),
    },
  },
  define: {
    __DEV__: isDev,
    __LOCAL__: isLocal,
    __NAME__: JSON.stringify(packageJson.name),
  },
  plugins: [
    Vue({
      template: {
        compilerOptions: {
          compatConfig: {
            MODE: 2,
          },
        },
      },
    }),
    wasm(),
    // rewrite assets to use relative path
    {
      name: 'assets-rewrite',
      enforce: 'post',
      apply: 'build',
      transformIndexHtml(html, { path }) {
        return html.replace(/"\/assets\//g, `"${relative(dirname(path), '/assets')}/`);
      },
    },
  ],
  optimizeDeps: {
    include: [
      'vue',
      // 'webextension-polyfill',
    ],
    exclude: [
      // 'vue-demi',
    ],
  },
  css: {
    preprocessorOptions: {
      scss: {
        quietDeps: true,
        silenceDeprecations: ['legacy-js-api', 'import'],
      },
    },
  },
};

export default defineConfig(({ command }) => ({
  ...sharedConfig,
  base: command === 'serve' ? `http://localhost:${port}/` : '/dist/',
  publicDir: r('public'),
  server: {
    port,
    hmr: {
      host: 'localhost',
    },
    origin: `http://localhost:${port}`,
  },
  build: {
    watch: isDev ? {} : undefined,
    outDir: r('extension/dist'),
    emptyOutDir: false,
    // Production packages ship minified bundles with no source maps. This used to
    // be `false` unconditionally, and the packager ran without NODE_ENV=production,
    // so every shipped zip carried dev builds with the whole source tree inlined
    // as a source map — several megabytes the popup had to parse before its first
    // paint (the "popup opens white for a moment" report).
    minify: isDev ? false : 'esbuild',
    sourcemap: isDev ? 'inline' : false,
    rollupOptions: {
      input: {
        options: r('src/options.html'),
        popup: r('src/popup.html'),
      },
    },
  },
}));
