# pulls.review desktop

The same review app, as a native window ([MyGo](https://github.com/egoist/mygo),
pure Go, no cgo) with a Go backend for the things a browser cannot do:
the project registry, `git`, file watching, the GitHub token, and coding agents
over the [Agent Client Protocol](https://agentclientprotocol.com). See
`plans/12-mygo-desktop-acp.md` and `.agents/01-architecture.md` for the why.

## Running it

```sh
nix develop             # Go, Node, pnpm, bun, and on Linux GTK 4 + WebKitGTK 6.0
pnpm install
pnpm desktop:generate   # writes app/src/desktop/mygo.ts from the Go services
pnpm desktop:dev        # the app, pointed at the Vite dev server on :5174
pnpm desktop:build      # installers under build/
```

`pnpm desktop:dev` needs a display (WKWebView, WebKitGTK or WebView2); it is the
only way to try the UI by hand, since the page is a webview and not a browser.
`pulls-review <path> [target]` also starts the app on a repository, and
`--worktree` opens the uncommitted changes.

`mygo` is not in the flake: it ships as an npm binary and `pnpm install` puts it
in the workspace. Everything else is pinned there, so the `go` in `go.mod` and
the `go` that compiles it are the same line, and on Linux the webview libraries
reach the loader through `LD_LIBRARY_PATH` - the Go side `dlopen`s them, and a
devShell's `PATH` does not help with that. `mygo doctor` still calls them missing
because it reads `ldconfig -p`, which NixOS does not have; the window opening is
the check that counts.

`nix build .#pulls-review-server` builds the backend alone, for when the Go code
is what is in question. The installers are still `pnpm desktop:build`'s.

## Layout

| Path                 |                                                                   |
| -------------------- | ----------------------------------------------------------------- |
| `main.go`            | the app: arguments, the bound services, the window, the events    |
| `internal/locate`    | finding a project's checkout and its `git-common-dir`             |
| `internal/gitx`      | `git`, pinned diff flags, target resolution, worktrees            |
| `internal/store`     | the unstorage-compatible key/value directories                    |
| `internal/workspace` | `projects.json`, the project service, `fsnotify` watching         |
| `internal/acp`       | the ACP client: agents, registry, sessions, the read-only sandbox |
| `internal/creds`     | the GitHub token, read from the machine and never stored          |

The page is `@pulls.review/app`'s `PR_DESKTOP` build; its desktop-only half
lives in `packages/app/src/desktop/`.

## Two rules

**No domain rules in Go.** Parsing patches, composing payloads, grouping,
prompting and validating the agent's answer all happen in TypeScript, in
`@pulls.review/core`. Go runs `git`, starts processes, speaks ACP and streams
what came back.

**An agent is obtained, never installed globally.** The list is the ACP registry's:
a binary already on `PATH`, an archive the app unpacks under its own cache (digest
verified), or an npm package it installs there with `bun` or `npm`. Nothing writes
to the user's global npm or system directories, and an npm agent is installed once,
with progress, instead of being resolved by a `bunx` on every start.

**Read-only at the protocol layer.** The ACP client answers the agent's own
requests: reads only for the review's patch and the reviewed repository,
writes always refused, permission only for read/search/fetch/think, no
terminals. An agent cannot widen that with a flag, because the flag is not
what is being trusted.

## Testing

`go test ./...` runs the real thing where it matters: the git tests build
throwaway repositories, and the ACP tests re-execute the test binary as a fake
agent that probes the sandbox and reports what it was allowed to do.
