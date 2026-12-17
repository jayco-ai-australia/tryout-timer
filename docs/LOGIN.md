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
   - header and matching session, login **blocked**: drop the session, 302 to `https://login.jayco.ai/removed?app=jmotion.jayco.ai` ("Access removed");
   - header and matching session, **no role yet**: everything 302s to `https://login.jayco.ai/no-access?app=jmotion.jayco.ai` ("No access yet"), except `/pending`, `/logout`, `/login`;
   - otherwise carry on: `/admin` and `/config` still need the `admin` role (`canAccessAdminArea`, `profiles.role`).
5. `/auth/sso` (`src/app/auth/sso/route.ts`, server only) uses the Supabase **service role key** to create the user if needed (`email_confirm: true`, no password, marked "no access yet"), asks Supabase for a one-time magic-link token (`generateLink`, which returns the token and sends no email), refuses a blocked login (302 to `/removed`), and redeems the token with `verifyOtp` on the normal cookie client, so the session cookies are the same ones the password sign-in used. A person who is still waiting for a role is sent on to `/no-access`.

**The access pages are not this app's.** "No access yet", "Access removed" and "Signed out" come from login.jayco.ai (`/no-access`, `/removed`, `/logout`, each with `?app=<host>`); this app never draws them. The URLs are built from `JAYCO_LOGIN_URL` and `JAYCO_APP_URL` (`src/lib/sso-config.ts`: `noAccessUrl`, `removedUrl`, `logoutUrl`), never from the request URL (behind the loopback bind that is localhost). The old `/pending` is a plain redirect to `/no-access` for old bookmarks.

**Check again.** The No access page's "Check again" opens `https://jmotion.jayco.ai/jmotion/auth/sso?next=%2F`. `/auth/sso` works for someone who is already signed in: it always re-reads the person's access from Auth and starts a fresh session (so a role an admin has just given takes effect). Still no role: back to `/no-access`. Blocked: `/removed`. Access: into the app.

`X-Jayco-User-Name` is plain text when it is printable ASCII, otherwise an RFC 2047 encoded word (`=?UTF-8?B?...?=`); `decodeSsoName` decodes it. It is only used as the full name of a brand-new user.

## Access rules

- **Blocked** = the Supabase Auth login is banned (Admin > Users > Block sign-in sets `banned_until` far in the future; Unblock clears it). Nothing in the new sign-in lifts it: `/auth/sso` reads the ban from Auth with the service key and redirects to login.jayco.ai `/removed` without redeeming a token; Supabase itself refuses `getUser()` for a banned login, so an existing session stops working on its next page load; the middleware also checks `banned_until` as a second line. A blocked person who is also waiting for a role is blocked, not parked.
- **No access** = the Auth user has `app_metadata.jmotion_access = "pending"`. Only the service role key can write `app_metadata` (a person cannot edit their own), so it cannot be forged from the browser. `/auth/sso` sets it on every **brand-new** user; the six existing users have no marker and keep their roles. An admin ends it by choosing a role for them in **Admin > Users** (the row shows a "No access yet" badge and the picker reads "No access"); every role change goes through `PATCH /admin/users`, which sets `profiles.role` and the marker together. Choosing **No access** for someone who already had a role marks them `"pending"` again, keeps the profile and sets the role to the least-privileged `user`. Adding a person with **Add user** (no password any more) is a grant. There is no self sign-up.
- The profile trigger still creates a `profiles` row (role `user`, the column default) for a first-time person; the app and the database both treat a pending person as having no access, and the Users list shows them as "No access yet", not as a `user`.

## Roles and who enforces them

Jayco access rule for every app: minimum = **No access** (the default) + **Admin**. J-Motion keeps `user` and `manager` and adds **Viewer** (read only).

| Role | Database (`009_access_roles.sql`) | App |
|---|---|---|
| No access (pending) | no reads, no writes | sent to login.jayco.ai `/no-access` |
| Blocked (banned login) | no reads, no writes | sent to login.jayco.ai `/removed` |
| `viewer` | reads everything, writes nothing | every write hidden or disabled; `/collect`, `/tryouts`, `/estimate`, `/setup` redirect to the dashboard |
| `user`, `manager`, `admin` | as before (the older policies decide who may edit what) | `src/lib/permissions.ts` |

**The database enforces access, not only the app.** Migration 009 adds RESTRICTIVE policies (`zz_access_select/insert/update/delete`) to every public table that has RLS on, **for every role including `anon`** (no `TO` clause: the older policies in the live database have none either, so they apply to PUBLIC, and a policy limited to `authenticated` would have left anyone holding the public anon key reading and writing without signing in). They AND with the older policies, so nothing is loosened. They call three SECURITY DEFINER helpers that read the person's CURRENT state from `auth.users` and `profiles` (not the token): `jmotion_has_access()` (false when no access, blocked, or no profile), `jmotion_can_write()` (has access and not viewer), `jmotion_is_admin()`. So a pending, blocked or viewer person who calls the Supabase API directly with their own session is refused, and a change in Admin works on their next request with no re-sign-in. A trigger on `profiles` stops anyone using the API from changing a role (the "update own profile" policy would otherwise let a person make themselves admin), and EXECUTE is taken from public, anon and authenticated on every SECURITY DEFINER function in `public` except the signup trigger and the helpers (they skip RLS, so any caller of the RPC bypassed every policy): live today that is `assign_operation_operator`, `import_cam_model_links`, `import_cam_operations`, `import_chassis`, `import_jobs`, `import_operation_times`, `import_operations`, `import_operator_data`, `import_operators`, `import_products`, `import_teams`, `link_operation_time_models`. Nothing in `src/` or `scripts/` calls them; the PHP sync uses the service key, which keeps access. The anon grants go to the helpers too, so a person with no login gets a clean "no" (0 rows, write refused) rather than a permission error.

Admin rules (`src/app/admin/users/route.ts`, rules in `src/lib/roles.ts`): you cannot change your own role; the last active admin cannot be demoted, set to No access, blocked or deleted; every add, role change, block, unblock and delete is logged and written to `public.role_audit` (admins can read it).

The pending page's **Check again** refreshes the session first (`supabase.auth.refreshSession()`) and then reloads, so a person who has just been given a role gets in without signing out.

Tables with RLS switched OFF are open to anyone holding the public anon key. 009 switches RLS ON for every one (live today: `operation_times_backup_chassis`, `operation_times_backup_sew`; nothing in `src/` or `scripts/` uses them), with one notice per table, so they get the `zz_access_*` policies too. With RLS on and no permissive policy only the server key and postgres can read them, which is right for backup tables. 009 records every function grant it revoked and every table it switched RLS on for in `public.access_009_log`, and the rollback puts exactly those back.

**Found by the live pre-check, not fixed by 009:** `model_operation_exclusions` has RLS on and no policy, yet the Estimate screen reads, upserts and deletes it with the user's session (`src/lib/estimates.ts`). So today the "decided not applicable" marks read back empty and cannot be saved or cleared. Fixing it needs permissive policies (proposal: select, insert, update and delete for any signed-in person, as `operations` has; 009's restrictive policies then still keep pending, blocked and viewer people out). That is a separate decision. The other RLS-on, no-policy tables (the `backup_*_20261008` tables, `chassis_import`, `lam_import`, `mh_import`, `model_operations_backup_caravan`, `sync_runs`) are closed to the API, which is right: `sync_runs` is read with the service key.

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
6. Check, in a private window: https://jmotion.jayco.ai/jmotion goes to Microsoft sign-in and back into J-Motion (existing users land on the dashboard with their old role); a never-seen @jayco.com.au person lands on login.jayco.ai "No access yet" (`/no-access?app=jmotion.jayco.ai`) and appears in Admin > Users with a "Choose a role..." picker; a blocked person lands on login.jayco.ai "Access removed" (`/removed?app=...`); Sign out lands on login.jayco.ai "Signed out"; http://192.168.1.200/jmotion redirects to the https name; `curl http://[::1]:3001/jmotion/dashboard` (no header) redirects to https://jmotion.jayco.ai/jmotion.

Later deploys are the usual `scripts/build-and-swap.sh` (or `deploy.sh`, which calls it); `pm2 restart j-motion` keeps the new arguments from now on.

## Rollback

Reverse order. Put the previous `/jmotion*` block back in the main Caddyfile and reload Caddy. In `~/Projects/tryout-timer`: `git revert -m 1 <merge commit>` (or reset `main` to `409b43c` if nothing else landed), `scripts/build-and-swap.sh`, then `pm2 delete j-motion && pm2 start ecosystem.config.js && pm2 save` (the old `ecosystem.config.js` comes back with the revert, so the app listens on all addresses again). Finally remove `jmotion-ai.caddy` and reload Caddy (or leave it: it only adds the Microsoft gate in front). Password sign-in returns with the old code; the Supabase users and their passwords were never touched. Anyone created through the new sign-in keeps a Supabase user with no password: an admin can set one in the Supabase dashboard if they must sign in the old way.

## Deploy the access roles (migration 009), in this order

All of it is done by Tyson in the Supabase SQL editor for project `kefllvzdvxbonqnyijpv`. Run the SQL BEFORE deploying the 0.2.0 build, or straight after: the Admin screen offers Viewer, which the old role check would refuse until 009 has run.

1. `supabase/migrations/009_precheck.sql` (read only). Read the sections: the role check, role counts, **RLS is OFF** tables, every **policy** with the roles it applies to (PUBLIC = reaches anon), tables with **RLS on and no policy**, views and SECURITY DEFINER functions that skip RLS. If anything surprises you, stop and ask.
2. `supabase/migrations/009_access_roles.sql` (one transaction; the SQL editor shows one notice per function it revokes and per table it switches RLS on). Its last query is the verification: every table with RLS on shows `4 of 4 (for all roles)`; the role check lists viewer; the **CHANGED by 009** rows list exactly what it revoked and switched on; the **LOOK AT** rows should be empty apart from views (and any login with no profile).
3. Check in the app: an existing admin and a user still work; set a test person to No access and to Viewer in Admin > Users and confirm they are shut out / read only.
4. Undo, if needed: `supabase/migrations/009_access_roles_rollback.sql` (refuses while anyone is a Viewer; change them first).

## Not in this app any more

Password sign-in, sign-up, forgot/reset password, the Add user password, and `/auth/callback` (it only served emailed links). `/login` is now a redirect into login.jayco.ai.

## Changelog

### 0.3.0 (Labour Matrix: Flagged only and Print flags)
- **Flagged only**, a tick box beside Future builds only, cuts the grid down to the models that have a flag and the columns that hold a flagged job. At Section and Team grain that's the whole column with every job in it; at Operation grain it's every operation of a flagged job, because flags are on the job. The number beside it is how many flags there are under the other filters (line, Show, teams, year, series, models, schedule, Operation scope). Not remembered between visits, and switched off when you change line, so a matrix never opens cut down. Disabled until there's a flag to show. If the filters leave nothing flagged, the grid says so and suggests unticking it.
- The summary behind the **(i)** gives the flag count (flags, jobs, models) and says when Flagged only is on. Its model × column counts, coverage and grid total describe the grid as shown, and so does each row's total while Flagged only is on: its heading reads **Total shown** (the columns shown, not the model's whole line). Opening a cell and clearing its flag keeps the drawer open even when that cell leaves the narrowed grid.
- **Print flags**: an A4 portrait list, built like Print exceptions. One row per open flag under the filters in force: job (with section and team), model, the cell's current figure (with "measured", "estimated", "carried over", "nothing timed" or "doesn't apply"), the note (and "New time recorded since …" when there is one), and who flagged it and when. In production order of the job, then grid order of the model. The header states the filters (including the pre-assembly area and build line, and models picked by name despite no booked build) and the count. With nothing flagged, the bar says so and nothing prints.
- The printed matrix says **Showing: Flagged only — …** in its header when it's on. Print exceptions ignores Flagged only and lists the exceptions under the other filters, as before.
- No database change (uses 013). Information page updated. Service worker cache bumped to `tryout-timer-v13`. Rollback: put `main` back to `191ddde` (0.2.9) and run `scripts/build-and-swap.sh`.

### 0.2.9 (Labour Matrix: flag a cell to come back to) — needs migration 013
- **Labour Matrix** cells can be **flagged**: open a cell, choose **Flag this cell** and write a short note (required, up to 200 characters) saying what needs looking at: a wrong time, whether the job applies, anything. A flag sits on the cell (job × model). It can go on a blank cell too, for "this should apply". One flag per cell at a time.
- A flagged cell has a **magenta triangle** in its top-right corner, on top of its usual colours. Hovering shows the note, who set it and when. At Section and Team grain a cell carries the mark when a job beneath it is flagged, and its job list in the cell drawer marks the flagged jobs. Flags sit on the whole job for now: at Operation grain every operation of a flagged job carries the mark, and the drawer says the flag (or a new one) covers the whole job.
- The cell drawer shows a **Flagged** box with the note, who and when, and **Clear**. Anyone with User, Manager or Admin access can set a flag. The person who set it, or any manager or admin, can clear it. A viewer sees flags but can't set or clear them. Clearing keeps the flag as history (who cleared it and when). If a new time has been recorded in the cell since it was flagged, the box says so, but only a person clears a flag. A correction to an existing time (Edit) is not noticed: `operation_times` keeps no edit time.
- **Every red 0.0 now opens the cell drawer** (it used to go straight to Estimate, or at Operation grain to Add Time), so it can be flagged and its flag read. The drawer shows "Nothing timed yet" with **Estimate it**, which opens Estimate with the job and model chosen. At Operation grain it also offers **Enter a time for** that operation (Add Time with it ticked). At Section and Team grain, pick the job in the drawer first. Viewers see neither button.
- The colour key has a Flagged entry. On the printed matrix a flagged cell has the same corner mark plus "!" (so it still shows in black and white), and the key explains it.
- **Database:** run `supabase/migrations/013_precheck.sql`, then `013_matrix_flags.sql`, in the Supabase SQL editor. It adds the `matrix_flags` table with row-level security and its rules. Until it has run, the matrix works as before, shows no flags, and the cell drawer says flags are not available yet (hover: migration 013). Deleting a person is never blocked by their flags: the flag keeps their name. Undo: `013_matrix_flags_rollback.sql` (it refuses while the table holds flags unless told to drop them).
- Information page updated. Service worker cache bumped to `tryout-timer-v12`. No new environment variables. Deploy: `scripts/build-and-swap.sh` in `~/Projects/tryout-timer`. Rollback of the app: put `main` back to `7ecfe63` (0.2.8) and run `scripts/build-and-swap.sh`.

### 0.2.8 (Labour Matrix: Operation grain)
- **Labour Matrix** has a fourth grain, **Operation**: one column per operation, for ONE job or ONE section. Click a job's heading at Job grain, or a section's heading at Section grain, to open its operations. A line above the grid names what is shown, with **Back to all jobs** (or sections). Until a job or section has been picked the Operation button is greyed, and hovering over it says how. Team is not offered (a team runs to about 130 operations). The last job or section picked is remembered, so the Operation button reopens it.
- Each cell is one operation for one model, with the same colours as the job cells (measured, estimated, carried over, red 0.0 when it applies and isn't timed, hatched when it doesn't apply). A job's operation cells add up to its job cell, and the row total is the job's or section's total.
- At Operation grain a red 0.0 opens **Add Time** for that job and model with that operation already ticked. A viewer still gets the cell drawer. Other cells open the cell drawer on the job, as at Job grain.
- **Exceptions are unchanged**: always job level. At Operation grain, Print exceptions prints the same sheet as at Job grain, over all the jobs and not only the one picked.
- Operation headings may wrap onto up to three lines (operation names are longer than job names). Print matrix at Operation grain puts at most 26 operations on each A3 sheet, spread evenly, so one job or one section is one or two sheets across (Caravan: Wall Bay Build 17 → 1, Roof Build 27 → 14 + 13, section Welding 34 → 17 + 17). The sheet's Grain line names the job or section.
- Information page updated. Service worker cache bumped to `tryout-timer-v11`. No SQL, no new environment variables. Deploy: `scripts/build-and-swap.sh` in `~/Projects/tryout-timer`. Rollback: put `main` back to `ac1650d` (0.2.7 plus the 012 migration files) and run `scripts/build-and-swap.sh`.

### 0.2.7 (Labour Matrix: Print exceptions; summary and colour key behind the (i))
- **Labour Matrix** has a **Print exceptions** button beside Print matrix. It prints, on A4 portrait, every job that applies to a model with no time at all (none of the model's own and none carried over): the red cells, as a list to work down. It follows the filters on screen (line, build line, model year, series, team, Show, Future builds only, picked models).
- Beside the button, **by job** (the default) lists each job once with the models it isn't timed on ("All 12 models", "All but …" or the names), then a key giving each model's vans scheduled and first online date. **By model** gives each model its own table, soonest first online. The choice is remembered.
- The sheet states the **Show** setting in its title and in a box under it. Under All it says how many of the exceptions are line labour and how many pre-assembly, so a sheet can't pass for one half or for the whole picture.
- Exceptions are always counted per job, whatever the grain. At Section or Team grain the list is grouped under each section or team; the count does not change.
- With no exceptions under the filters, the button says so beside it instead of printing an empty sheet.
- The summary line (models, coverage, total) and the colour key now sit behind an **(i)** beside the title, closed by default, so the grid starts higher (on an iPad, Caravan line: 7 rows on load in landscape instead of 5, 17 in portrait instead of 12). The browser remembers whether it is open.
- Information page updated. Service worker cache bumped to `tryout-timer-v10`. No SQL, no new environment variables. Deploy: `scripts/build-and-swap.sh` in `~/Projects/tryout-timer`. Rollback: put `main` back to `f438b65` (0.2.6) and run `scripts/build-and-swap.sh`.

### 0.2.6 (Model Total: no Unlink on a carried-over row)
- On **Model Total**, a row marked "carried over from X" no longer has the Unlink (X) button. Its figure is the previous model's record, not this model's, so there is nothing of this model's to remove from that row. Hovering over the row's actions explains this and points to the **Labour Matrix** cell drawer or **Setup** for saying the work isn't done on the model. Add Time is unchanged. Rows with the model's own times, untimed rows and the job-level Unlink are unchanged.
- Labour Matrix colours are unchanged on purpose: a summed cell still shows its weakest part (an own estimate outranks a carried figure).
- Service worker cache bumped to `tryout-timer-v9`. No SQL, no new environment variables. Deploy: `scripts/build-and-swap.sh` in `~/Projects/tryout-timer`. Rollback: put `main` back to `fef5640` (0.2.5) and run `scripts/build-and-swap.sh`.

### 0.2.5 (MY27 carry-over, stage 2: inherited figures)
- A model with no time of its own for an operation now shows the figure of the model it carries over from (`products.predecessor_id`, from 0.2.4), marked **carried over** in light blue. Per operation: the model's own current record always wins and is never averaged or combined with the inherited one; otherwise, if the operation applies to the model, it takes the predecessor's current figure. Only a figure that counts for the predecessor carries (a hidden, retired or superseded record, or one on an operation that doesn't apply to the predecessor, carries nothing). Chains (MY28 → MY27 → MY26) are followed up to 3 links. Nothing is written: the carried figures exist only on screen, and recording a time on the model replaces them.
- Where: **Labour Matrix** (light-blue cells, legend, "carried over from X" in the cell drawer), **Model Total** (rows tagged "carried over from X" with Add Time; printed sheets say it too), **Dashboard** (model minutes marked "N carried"), **Scorecard**, **Estimate** (the carried figure shows faintly in the cell and counts in the job total; it is never a copy source and bulk fills leave it alone), and the **pre-assembly report** (area minutes, "N carried" beside an average). Coverage counts a carried figure as covered and says "of which N carried over" beside it.
- Not on Structure Review, Uncounted time, or any screen that manages records (Setup's times, Collect, Try Outs, ModelLinker): those still show only a model's own records.
- On live today this moves little: 7 figures on the Caravan line (coverage 4,810 → 4,817 of 8,710), because MY27 models apply only a fraction of their twins' operations. Copying applicability is stage 4.
- `npm test` now compiles TypeScript through `scripts/test-resolve.mjs`, so tests can load the real labour code.
- Service worker cache bumped to `tryout-timer-v8`. No SQL, no new environment variables. Deploy: `scripts/build-and-swap.sh` in `~/Projects/tryout-timer`. Rollback: put `main` back to `da2cc32` (0.2.4) and run `scripts/build-and-swap.sh`.

### 0.2.4 (MY27 carry-over, stage 1; Labour Matrix model year and tablet layout)
- Every MY27 model can now name the model it carries over from (`products.predecessor_id`, migration 011, already run on live on 11 Dec 2026). The default rule picked 121: the twin with the same name in the nearest earlier model year (118 from MY26, 3 from MY26.5). 18 are left for a person to decide, listed with candidates in `docs/carry-over/MY27-predecessor-exceptions-2026-12-11.csv`: 10 with both an MY26 and an MY26.5 twin, 5 with no twin, 3 whose twin has almost no structure. Only managers and admins can change the link, and the database stamps who changed it. Nothing is calculated from it yet: no figure, link or time moves.
- **Model Total** shows "Carries over from <model>" above the totals for a model that has one, saying whether the default rule or a person set it ("Carries over from nothing" when a person decided there is none). An undecided model shows no line.
- **Labour Matrix** has a **Model year** filter (All years, MY26, MY26.5, MY27…) before Series. Its choices come from the models on the line, so a new model year appears without a code change. Series then lists only the series with a model in that year. The year is remembered like Series, appears in the summary line and on every printed sheet, and a remembered year the line doesn't have falls back to All years.
- **Labour Matrix on a tablet** (up to iPad Pro landscape, 1366px): the title, control bar, summary and legend sit closer and the grid is as tall as the screen, so more model rows show. Nothing is hidden, and rows and controls keep their size (they are touch targets). Measured on the Caravan line: iPad Air landscape 3 → 6 rows on load and 6 → 12 scrolled, portrait 10 → 14 and 16 → 24, iPad Pro landscape 10 → 13 and 11 → 21. The layout goes by window width, not device, so a laptop window 1366px wide or less (and a phone) gets it too; wider windows are unchanged (1440x900: 8 and 10 rows, as before).
- Service worker cache bumped to `tryout-timer-v7`. No new SQL to run (011 is already on live), no new environment variables. Deploy: `scripts/build-and-swap.sh` in `~/Projects/tryout-timer`. Rollback: put `main` back to `9d1e42d` (the 0.2.3 code; 010 added SQL only) and run `scripts/build-and-swap.sh`. The 011 columns can stay, because 0.2.3 never reads them. To remove them as well, run `011_product_predecessor_rollback.sql`, which drops every predecessor decision, including any set by hand.

### 0.2.3 (collection scorecard)
- New **Reviewing > Scorecard** page (`/scorecard`): a printable collection scorecard for one production line, or all of them, on A4 portrait. Read-only, so viewers can open it too.
  - **Collection activity:** times collected today, this week (from Monday) and this calendar month. It is the Dashboard's own count, now shared in `src/lib/collectedTimes.ts`, so the two screens can't disagree.
  - **Gaps remaining:** jobs covered, jobs required, gaps outstanding and coverage % (job x model), then the ten jobs with the most gaps.
  - **Next build day:** the first day from tomorrow, within 14 days, with vans of the line's models booked (`chassis.dateonline`, the local day). One row per model: vans, coverage % and the jobs with no time yet. On paper each list stops at 8 jobs with "+N more"; on screen it is complete. For a pre-assembly line the date is the online date at the build line it feeds, and the sheet says so. When nothing is booked, the sheet says so in words.
  - Chassis booked that day with no `product_id` can't be placed on a line. When there are any, a footnote gives the count, which covers every line.
  - A line saved in the browser that no longer exists falls back to the line the page starts on.
- The Dashboard reads its coverage inputs and collected counts through the same shared code (`src/lib/lineCoverage.ts`, `src/lib/collectedTimes.ts`). Its figures are unchanged.
- Model Total no longer logs its "not counted" list to the browser console (a diagnostic left in 0.2.2).
- Service worker cache bumped to `tryout-timer-v6`. No SQL, no new environment variables. Deploy: `scripts/build-and-swap.sh` in `~/Projects/tryout-timer`.

### 0.2.2 (labour gate: only operations that apply to a model count)
- A recorded time now counts toward a model's labour only if its operation applies to that model (a `model_operations` link). This holds for measured and estimated times, in every figure, total and coverage count: Labour Matrix cells and drawer, Model Total, Dashboard, Pre-assembly coverage, Structure Review, Estimate totals, Collect and Add Time. The rule lives in `src/lib/labourScope.ts`.
- Times on an operation that doesn't apply are still kept and still visible as records. The Labour Matrix drawer shows them as "not counted". Model Total shows a "Not counted: …" line that links to the new **Reports > Uncounted time** page (`/reports/uncounted`), which you can filter by line, measured or estimated, and model.
- Summed figures only go down or stay the same. Checked on live data on 8 Dec 2026: 56 Caravan model totals and 93 Matrix cells drop by 0.8m at most, and nothing rises. Structure Review averages can rise, because a per-model average no longer includes 0.1m placeholders on unlinked models (Caravan 5,940.9 → 6,021.9). That was accepted.
- Service worker cache bumped to `tryout-timer-v5`. No SQL, no new environment variables. Deploy: `scripts/build-and-swap.sh` in `~/Projects/tryout-timer`.

### 0.2.1 (access pages come from login.jayco.ai)
- The app no longer draws "No access yet", "Access removed" or "Signed out". Pending people are redirected (302) to `https://login.jayco.ai/no-access?app=jmotion.jayco.ai`, blocked people to `/removed?app=jmotion.jayco.ai`, and Sign out clears the Supabase session and goes to `/logout?app=jmotion.jayco.ai`. All three URLs come from `JAYCO_LOGIN_URL` and `JAYCO_APP_URL`.
- `/pending` is a plain redirect to `/no-access` (old bookmarks); its page and the `CheckAgain` component are gone. The old 403 "access has been removed" page is gone.
- `/auth/sso` doubles as the page's "Check again" (`/jmotion/auth/sso?next=%2F`): for an already-signed-in person it re-reads access from Auth and starts a fresh session, so a newly granted role takes effect; still pending goes back to `/no-access`.
- Tests: new URLs in `sso-gate.test.mjs`, and `access-pages.test.mjs` (no redirect built from the request URL, no access pages drawn here).
- Service worker cache bumped to `tryout-timer-v4`. Needs login.jayco.ai to serve `/no-access`, `/removed` and `/logout?app=` before this build is deployed.
- Deploy: fast-forward `main`, then `scripts/build-and-swap.sh` in `~/Projects/tryout-timer`. No SQL, no new environment variables.

### 0.2.0 (access roles, the database enforces access)
- New role **Viewer** (read only), and **No access** as a choice in Admin > Users (marks the login pending again, keeps the profile). User, Manager and Admin are unchanged.
- `supabase/migrations/009_access_roles.sql`: restrictive row-level-security policies on every public table; helpers `jmotion_has_access()`, `jmotion_can_write()`, `jmotion_is_admin()`; a trigger that stops anyone using the API from changing a role; `role_audit`; the policies apply to every role including anon; EXECUTE revoked from public, anon and authenticated on every SECURITY DEFINER function (server key keeps it); RLS switched on for tables that had it off; both recorded in `access_009_log` for the rollback. Pre-check and rollback files sit beside it. **Not yet run.**
- Admin > Users: you cannot change your own role; the last active admin cannot be demoted, blocked, deleted or set to No access; every add, role change, block, unblock and delete is logged and audited.
- Viewers: no Add Time, no Collect / Try Outs / Estimate / Setup, no unlink or copy on Model Total, no apply or enter-times in the Labour Matrix cell, no notes or saves in the times drawer; a refused write reads "You have view-only access.".
- "Check again" on the No access yet page refreshes the session before reloading.
- Service worker cache bumped to `tryout-timer-v3`.
- Includes the data-sync work that went live on its own on 1 Dec 2026 (main bc50c1f, still numbered 0.1.0 then): a **Data sync** panel at the top of Admin (each dataset's last successful run, rows in / updated / inserted / deactivated, and the error text of a failed run) and a red line under the nav for everyone when a dataset's last success is over 72 hours old. Times in Melbourne time.
