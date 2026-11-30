import { createBrowserClient } from "@supabase/ssr";
import { guardedFetch } from "@/lib/viewerMode";

export function createClient() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    // A viewer's write is answered "You have view-only access." without leaving the browser, and a
    // write the database refuses reads in plain words. The database is the real check (migration 009).
    { global: { fetch: guardedFetch } }
  );
}
