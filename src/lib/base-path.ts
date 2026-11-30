import { NextResponse } from 'next/server'

/**
 * Sub-path the app is served under: next.config.mjs basePath. Next adds it to <Link>, router.push
 * and redirect(); a URL built by hand (a route handler's Location, a fetch(), an <a href>) does not
 * get it. Keep in step with next.config.mjs (app/layout and ServiceWorkerRegister repeat it too).
 */
export const BASE_PATH = '/jmotion'

/**
 * Redirect from a route handler to an app path such as "/dashboard". The Location is relative
 * because request.url carries the server's own address (https://localhost:3001) behind the proxy,
 * not the public one. Middleware cannot do this (Next 14 middleware throws on a relative Location):
 * it builds an absolute URL from JAYCO_APP_URL instead, see middleware.ts.
 */
export function appRedirect(path: string, status = 307) {
  return new NextResponse(null, { status, headers: { Location: `${BASE_PATH}${path}` } })
}
