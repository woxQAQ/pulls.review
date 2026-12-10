import { fileURLToPath } from 'node:url'
import Vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
import { defineConfig } from 'vite'
import { alias, features } from './vite.config.shared'

/**
 * The desktop app's page (`plans/12-mygo-desktop-acp.md`). MyGo serves these files from
 * `mygo://localhost` inside its own webview, so the base is relative and there is no
 * server to configure: history routing is a hash there (see `src/router.ts`), and the
 * build lands in this package for `packages/desktop/make` to embed.
 *
 * `PR_DESKTOP` is literal at build time, so the site's landing pages, the embed panel and
 * the devframe client are dead code in this bundle rather than runtime branches.
 */
export default defineConfig({
  base: './',
  plugins: [
    Vue(),
    UnoCSS(),
  ],
  resolve: {
    alias,
  },
  define: features({ llm: true, embed: false, desktop: true }),
  server: {
    // `devUrl` in `packages/desktop/mygo.config.ts` points here.
    port: 5174,
    strictPort: true,
  },
  build: {
    outDir: fileURLToPath(new URL('./dist-desktop', import.meta.url)),
    emptyOutDir: true,
  },
})
