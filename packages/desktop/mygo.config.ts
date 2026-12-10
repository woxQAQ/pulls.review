import { defineConfig } from 'mygo-cli'

/**
 * The desktop app (`plans/12-mygo-desktop-acp.md`). This directory is the MyGo project:
 * `main.go` is the app, and the page it shows is `@pulls.review/app`'s desktop build.
 * Both commands run from here, so the frontend scripts are addressed through pnpm.
 */
export default defineConfig({
  name: 'pulls.review',
  slug: 'pulls-review',
  identifier: 'review.pulls.desktop',
  version: '0.3.6',
  copyright: '© Anthony Fu',
  license: 'MIT',

  devUrl: 'http://localhost:5174',
  devCommand: 'pnpm --dir ../app run dev:desktop',
  buildCommand: 'pnpm --dir ../app run build:desktop',
  frontendDist: '../app/dist-desktop',
  bindings: '../app/src/desktop/mygo.ts',
  out: 'build',
})
