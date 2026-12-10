import { createRouter, createWebHashHistory, createWebHistory } from 'vue-router'
import { routes } from './source-routes'

/**
 * The site's own pages. The desktop build has none of them: its routes are the project rail
 * and the review pages, added by `installDesktop` before the router installs. Leaving them
 * out is what keeps the landing page and AppFooter out of the desktop bundle.
 */
const siteRoutes = [
  { name: 'home', path: '/', component: () => import('./pages-web/index.vue') },
  { path: '/upload', component: () => import('./pages-web/upload.vue') },
  { path: '/gh/:owner/:repo', component: () => import('./pages-web/gh/[owner]/[repo]/index.vue') },
  ...routes(() => import('./pages-web/gh/[owner]/[repo]/diff.vue')),
]

export const router = createRouter({
  // The `PR_LOCAL` build names its mount path in a `<base>` (see `vite.config.local.ts`).
  // The desktop app is served from `mygo://localhost`, where only the hash is a path the
  // webview keeps to itself: a reload must not 404 on `/worktree`.
  history: import.meta.env.PR_DESKTOP
    ? createWebHashHistory()
    : createWebHistory(import.meta.env.PR_LOCAL ? new URL(document.baseURI).pathname : undefined),
  routes: import.meta.env.PR_DESKTOP ? [] : siteRoutes,
})
