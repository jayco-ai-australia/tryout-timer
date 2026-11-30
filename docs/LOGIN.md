# Signing in (login.jayco.ai)

J-Motion no longer has its own sign-in. People sign in once at **login.jayco.ai** (Microsoft, `@jayco.com.au` only) and open the app at **https://jmotion.jayco.ai/jmotion**.

## Trust model

1. Caddy (`ops/caddy/jmotion-ai.caddy`) deletes any `X-Jayco-User-Email`, `-Name` and `-Oid` header the visitor sent.
2. Caddy asks login.jayco.ai `/check`. Not signed in: the visitor is sent to login.jayco.ai. Signed in: Caddy copies the three headers onto the request.
3. The app only listens on the IPv6 loopback, `[::1]:3001` (`-H ::1` in `ecosystem.config.js`), so the only way to reach it is through Caddy on this machine. **A request with the header came through the gate.** (Not `127.0.0.1`: AnythingLLM already holds `127.0.0.1:3001`.)
4. Middleware (`src/middleware.ts`, rules in `src/lib/sso-gate.ts`):
   - `/healthz`: always answers (used by `scripts/build-and-swap.sh`; no data);
   - no header: redirect to `JAYCO_APP_URL` (the gated address), so Caddy can sign them in;
   - header, but no Supabase session or a session for a different email: drop the old session, go to `/auth/sso?next=<page>`;
   - header and matching session, login **blocked**: 403 "Your access to J-Motion has been removed. Please contact your manager.";
   - header and matching session, **no role yet**: everything redirects to `/pending` ("No access yet"), except `/pending`, `/logout`, `/login`;
   - otherwise carry on: `/admin` and `/config` still need the `admin` role (`canAccessAdminArea`, `profiles.role`).
5. `/auth/sso` (`src/app/auth/sso/route.ts`, server only) uses the Supabase **service role key** to create the user if needed (`email_confirm: true`, no password, marked "no access yet"), asks Supabase for a one-time magic-link token (`generateLink`, which returns the token and sends no email), refuses a blocked login, and redeems the token with `verifyOtp` on the normal cookie client, so the session cookies are the same ones the password sign-in used.

`X-Jayco-User-Name` is plain text when it is printable ASCII, otherwise an RFC 2047 encoded word (`=?UTF-8?B?...?=`); `decodeSsoName` decodes it. It is only used as the full name of a brand-new user.

## Access rules

- **Blocked** = the Supabase Auth login is banned (Admin > Users > Block sign-in sets `banned_until` far in the future; Unblock clears it). Nothing in the new sign-in lifts it: `/auth/sso` reads the ban from Auth with the service key and answers 403 without redeeming a token; Supabase itself refuses `getUser()` for a banned login, so an existing session stops working on its next page load; the middleware also checks `banned_until` as a second line. A blocked person who is also waiting for a role is blocked, not parked.
- **No role yet** = the Auth user has `app_metadata.jmotion_access = "pending"`. Only the service role key can write `app_metadata` (a person cannot edit their own), so it cannot be forged from the browser. `/auth/sso` sets it on every **brand-new** user; the six existing users have no marker and keep their roles. An admin ends it by choosing a role for them in **Admin > Users** (the row shows a "No access yet" badge and a "Choose a role..." picker); every role change goes through `PATCH /admin/users`, which sets `profiles.role` and marks the Auth user `"granted"`. Adding a person with **Add user** (no password any more) is the same grant. There is no self sign-up.
- No SQL was needed: the profile trigger still creates a `profiles` row (role `user`, the column default) for a first-time person, but the app treats a pending person as having no access and the Users list shows them as "No access yet", not as a `user`.
- **Limit of this design:** the "no access yet" rule is enforced by the app (middleware and server code), not by row-level security. A pending person has a Supabase session whose database rights are those of the `user` role, so someone technical could call the Supabase API directly with their own session token. They are already an authenticated Jayco staff member, and `user` is the lowest role, but if this must be airtight, the fix is a database change (a role value or `access` column that the RLS policies check). That needs SQL, written as a file under `supabase/migrations/` and run by Tyson.

## Settings

| Name | Where | What |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | `.env.local` in the app folder | read by `next start`; the service key is server only |
| `JAYCO_APP_URL` | `ecosystem.config.js` env | `https://jmotion.jayco.ai/jmotion` |
| `JAYCO_LOGIN_URL` | `ecosystem.config.js` env | `https://login.jayco.ai` |

`JAYCO_*` are read at request time: no rebuild to change them (but `pm2 delete` + `pm2 start ecosystem.config.js`, because a plain restart keeps the old environment). The service role key already lived in `.env.local` (other server code uses it); nothing was added or moved.

Redirects: in **middleware** every redirect is built from `JAYCO_APP_URL` (`appPathRedirect`), never from `request.nextUrl` or `request.url`, which behind the loopback bind are `https://localhost:3001` (and Next 14 middleware throws on a relative Location). In **route handlers** a relative Location (`appRedirect`, `${BASE_PATH}${path}`) is used. Do the same in any new code.

## Deploy (all of it is done by Tyson; nothing here has been run)

0. Prerequisites. DNS: `jmotion.jayco.ai` A `192.168.1.200` (AD DNS on JAYCOAD1, added by Tyson as admintd). login.jayco.ai: add `'jmotion.jayco.ai' => ['require_groups' => []]` to `hosts` in `~/Projects/jayco-login/config/hosts.php` (a host not listed there is never honoured as a return address).
1. **Caddy gate first.** Install `ops/caddy/jmotion-ai.caddy` as `/opt/homebrew/etc/caddy.d/jmotion-ai.caddy`, validate, reload Caddy. It proxies to `[::1]:3001`, which the current app already answers, so nothing breaks: https://jmotion.jayco.ai/jmotion now asks for the Microsoft sign-in first, then shows the old password page.
2. Merge branch `login-jayco-ai` into `main` in `~/Projects/tryout-timer` (fast-forward). No dependency changes, so no `npm install` (do not run one under the live server).
3. `cd ~/Projects/tryout-timer && npm test && scripts/build-and-swap.sh` (builds into `.next-build` beside the live app, swaps it in, restarts pm2, checks `/jmotion/healthz` and its webpack chunk, rolls back if the new build is unhealthy). This restart still uses the old pm2 arguments, so the app is still listening on all addresses.
4. **Straight after step 3:** `pm2 delete j-motion && pm2 start ecosystem.config.js && pm2 save` (a plain restart keeps the old arguments and environment). Until this runs, anyone on the LAN who reaches port 3001 directly could send a forged `X-Jayco-User-Email`. If that matters, do step 4 *before* step 3 instead: it works with the old build too (the old app ignores the header), and step 3's `pm2 restart` then keeps the new arguments.
5. Main Caddyfile: change the `/jmotion*` block from `reverse_proxy localhost:3001` to `redir https://jmotion.jayco.ai{uri} 302` (like `/productdev*`), validate, reload Caddy.
6. Check, in a private window: https://jmotion.jayco.ai/jmotion goes to Microsoft sign-in and back into J-Motion (existing users land on the dashboard with their old role); a never-seen @jayco.com.au person sees "No access yet" and appears in Admin > Users with a "Choose a role..." picker; a blocked person gets the "access has been removed" page; Sign out lands on login.jayco.ai "Signed out"; http://192.168.1.200/jmotion redirects to the https name; `curl http://[::1]:3001/jmotion/dashboard` (no header) redirects to https://jmotion.jayco.ai/jmotion.

Later deploys are the usual `scripts/build-and-swap.sh` (or `deploy.sh`, which calls it); `pm2 restart j-motion` keeps the new arguments from now on.

## Rollback

Reverse order. Put the previous `/jmotion*` block back in the main Caddyfile and reload Caddy. In `~/Projects/tryout-timer`: `git revert -m 1 <merge commit>` (or reset `main` to `409b43c` if nothing else landed), `scripts/build-and-swap.sh`, then `pm2 delete j-motion && pm2 start ecosystem.config.js && pm2 save` (the old `ecosystem.config.js` comes back with the revert, so the app listens on all addresses again). Finally remove `jmotion-ai.caddy` and reload Caddy (or leave it: it only adds the Microsoft gate in front). Password sign-in returns with the old code; the Supabase users and their passwords were never touched. Anyone created through the new sign-in keeps a Supabase user with no password: an admin can set one in the Supabase dashboard if they must sign in the old way.

## Not in this app any more

Password sign-in, sign-up, forgot/reset password, the Add user password, and `/auth/callback` (it only served emailed links). `/login` is now a redirect into login.jayco.ai.
