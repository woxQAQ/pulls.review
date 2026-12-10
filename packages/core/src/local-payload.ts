/**
 * Composing a local diff's payload from what `git` reported, without running `git`:
 * the browser-safe half of `./local`, for a host that executes git itself
 * (the desktop app's Go backend) but keeps core's parsing and truncation.
 */
export * from './local/payload'
export * from './local/target'
