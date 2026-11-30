// Public addresses of the app and of login.jayco.ai. Read at request time from the process
// environment (set in ecosystem.config.js), not NEXT_PUBLIC_*: no rebuild to change them.
// No imports, so `node --test` can load it and middleware (edge runtime) can use it.

const DEFAULT_APP_URL = 'https://jmotion.jayco.ai/jmotion'
const DEFAULT_LOGIN_URL = 'https://login.jayco.ai'

function clean(value: string | undefined, fallback: string) {
  const v = (value ?? '').trim().replace(/\/+$/, '')
  return /^https:\/\//.test(v) ? v : fallback
}

// Where signed-out and header-less requests are sent: the app's own gated address.
export function appUrl(env: Record<string, string | undefined> = process.env): string {
  return clean(env.JAYCO_APP_URL, DEFAULT_APP_URL)
}

export function loginUrl(env: Record<string, string | undefined> = process.env): string {
  return clean(env.JAYCO_LOGIN_URL, DEFAULT_LOGIN_URL)
}

// login.jayco.ai/start?rd=<app url>: the way into sign-in from /login.
export function loginStartUrl(env: Record<string, string | undefined> = process.env): string {
  return `${loginUrl(env)}/start?rd=${encodeURIComponent(appUrl(env))}`
}

// Where Sign out ends up: login.jayco.ai deletes the shared session and shows "Signed out".
export function logoutUrl(env: Record<string, string | undefined> = process.env): string {
  return `${loginUrl(env)}/logout?rd=${encodeURIComponent(appUrl(env))}`
}
