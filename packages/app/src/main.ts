import { createApp } from 'vue'
import { installAppContext } from './app-context'
import App from './App.vue'
import { i18n } from './i18n'
import { router } from './router'
import './styles'

async function start() {
  const app = createApp(App).use(i18n)
  // The flags are compile-time literals: the site build bundles neither client, and the
  // desktop build bundles no devframe. Routes are added before the router installs, so the
  // first navigation sees them.
  if (import.meta.env.PR_DESKTOP)
    await import('./desktop/install').then(({ installDesktop }) => installDesktop(app, router))
  else if (import.meta.env.PR_LOCAL)
    await import('./local/install').then(({ installLocal }) => installLocal(app, router))
  else
    installAppContext(app)
  app.use(router).mount('#app')
}

void start()
