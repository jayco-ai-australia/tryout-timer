# J-Motion: rules for AI coding assistants

Read this before changing anything in this project. It applies to every AI tool (Claude, Cursor, Copilot, ChatGPT and others).

## What this app is
Production-line time study for Jayco manufacturing: operations, jobs, sections, recorded times, labour matrix, estimates, reports.
- Next.js 14 (App Router), served at `https://jmotion.jayco.ai/jmotion` (basePath `/jmotion`).
- Data and user accounts live in Supabase (cloud project `kefllvzdvxbonqnyijpv`). Row Level Security (RLS) protects the tables.
- `src/lib/permissions.ts` is where every "may this person do that?" is answered. Roles: `viewer`, `user`, `manager`, `admin` (`profiles.role`), plus **No access** (the Auth marker below). `src/lib/roles.ts` holds the role list and the rules for changing a role.

## The access pages are not this app's
"No access yet", "Access removed" and "Signed out" are drawn by login.jayco.ai (`/no-access`, `/removed`, `/logout`, each with `?app=<host>`). Never draw your own. Pending people are redirected to `noAccessUrl()`, blocked people to `removedUrl()` and Sign out goes to `logoutUrl()` (all in `src/lib/sso-config.ts`, built from `JAYCO_LOGIN_URL` and `JAYCO_APP_URL`). The login page's "Check again" opens `/auth/sso?next=%2F`, which re-reads access from Auth. `/pending` stays only as a redirect for old bookmarks. `src/lib/access-pages.test.mjs` fails if a page is drawn here again.

## How sign-in works (do not change it)
People sign in with their Microsoft work account through the Jayco sign-in service at `login.jayco.ai`. The web server (Caddy) checks that sign-in before any request reaches this app and passes the person's email in the `X-Jayco-User-Email` header. On the first visit the app opens a normal Supabase session for that email. Details: `docs/LOGIN.md`.

There are no passwords and no sign-up page, on purpose.

**Never change, move or delete these files unless the human explicitly asks for a sign-in change:**
- `src/middleware.ts`
- `src/app/auth/sso/` (everything in it)
- `src/lib/sso-gate.ts`, `src/lib/sso-gate.test.mjs`, `src/lib/sso-config.ts`, `src/lib/sso-page.ts`, `src/lib/base-path.ts`
- `src/app/login/route.ts`, `src/app/logout/route.ts`, `src/app/pending/route.ts`, `src/app/healthz/page.tsx`
- `ecosystem.config.js`, `ops/caddy/`, `scripts/build-and-swap.sh`
- `basePath` in `next.config.mjs`

**Never:**
- add a password login, a sign-up page, a "forgot password" page or magic-link emails;
- use `SUPABASE_SERVICE_ROLE_KEY` (`createServiceClient`) in a file that runs in the browser (`"use client"` files, or anything starting with `NEXT_PUBLIC_`), or in any new place without the human saying so. Today it is used by `src/app/auth/sso/`, `src/app/admin/` (page and `users/route.ts`) and `src/app/profile/page.tsx`;
- read who the user is from anything other than the Supabase session (`supabase.auth.getUser()`), and never trust a user id, email or role sent from the browser;
- build a redirect from `request.url` or `request.nextUrl` (behind the server's loopback bind they are `https://localhost:3001`). In middleware use the public address from `JAYCO_APP_URL`; in a route handler use `appRedirect` (relative `Location`);
- commit `.env.local`, keys or passwords.

If a request seems to need any of the above, stop and say so instead of doing it.

## Who can do what (safe to change)

**The database enforces access. The app only offers what the database will allow.** Migration `009_access_roles.sql` puts RESTRICTIVE row-level-security policies (`zz_access_*`) on every public table: reading needs `jmotion_has_access()`, writing needs `jmotion_can_write()`. Both read the person's CURRENT state (not the token), so a change in Admin takes effect on their next request.

Jayco access rule for every app: minimum = **No access** (the default) + **Admin**. J-Motion also has:

| Role | May |
|---|---|
| No access | open nothing (sent to login.jayco.ai `/no-access`); the database refuses every read and write |
| `viewer` | read everything; change nothing (database and app) |
| `user` | record times, edit their own recorded times, links, notes |
| `manager` | as user, plus edit and delete any recorded time and change the line's structure |
| `admin` | everything, plus `/admin` and `/config` |

- A person who arrives for the first time through login.jayco.ai gets a profile automatically and has **no access** (login.jayco.ai shows them "No access yet") until an admin gives them a role in Admin > Users. The marker is `app_metadata.jmotion_access = "pending"` on the Auth user; the six original users have none and keep their roles.
- Every role change goes through `PATCH /admin/users` (`src/app/admin/users/route.ts`), which sets `profiles.role` and the marker together (Viewer / User / Manager / Admin = "granted"; **No access** = "pending", role set to the least-privileged `user`, profile kept). Do not write `profiles.role` from the browser client: the database refuses it (a trigger on `profiles`).
- The route refuses: changing your own role, and removing, blocking or deleting the last active admin (`src/lib/roles.ts`, tested in `src/lib/roles.test.mjs`). Every role change, add, block, unblock and delete is logged (one line) and written to `public.role_audit`.
- **Blocked** people (Admin > Users > Block sign-in) have a banned Auth login. Keep it that way: nothing in the sign-in path may lift or ignore a ban. The database also refuses a blocked person at once.
- `/admin` and `/config` are admin only (`canAccessAdminArea`); manager is authority over recorded work, not over the application.
- Viewers: `canWrite(role)` (`src/lib/permissions.ts`) is the one check for "may change anything". Hide or disable a write with it (or `useViewOnly()` from `src/lib/viewerMode.ts` where a screen has no role prop). `/collect`, `/tryouts`, `/estimate` and `/setup` only write, so a viewer is sent to the dashboard (`WRITE_ONLY_SCREENS`). The browser Supabase client (`src/lib/supabase/client.ts`) also refuses a viewer's write with "You have view-only access." and turns a database refusal into plain words. That guard is a second line, never the only one.

When you add or change permissions:
1. Enforce them in the database with RLS policies, not only by hiding buttons. A new table needs RLS on and the four `zz_access_*` policies (re-run the loop in 009) so it is covered. Hiding a button is fine as well, but it is never the only check.
2. Route handlers and server code must check the signed-in user's rights again before writing.
3. Keep "no access by default" for new people.
4. A SECURITY DEFINER function skips RLS, and Supabase grants EXECUTE on new functions to `anon` and `authenticated`: give it an explicit check on `jmotion_can_write()` or revoke EXECUTE from `public`, `anon` and `authenticated` (009 does this for every existing one). Policies with no `TO` clause apply to `anon` too (the public key): the `zz_access_*` policies are written that way on purpose.
5. A new table must have RLS ON. A table with RLS off is open to anyone holding the anon key.

## Database changes
- Write each change as a new SQL file: `supabase/migrations/NNN_short_name.sql` (next number after the highest one there).
- The human runs it in the Supabase SQL editor. Do not try to run SQL yourself, and do not write to the database from scripts or tests.
- Never drop a table or column holding data without the human confirming first.

## Before you finish
- `npm test` passes.
- `npm run build` succeeds (build in a worktree or copy, never over the running app: see `scripts/build-and-swap.sh`).
- Tell the human which files you changed, and say clearly if any SQL needs running.

Deploying to the server is done by Jayco ICT (`scripts/build-and-swap.sh`), not by the AI tool.
