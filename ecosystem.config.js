module.exports = {
  apps: [
    {
      name: "j-motion",
      script: "node_modules/.bin/next",
      // Loopback only: the app trusts X-Jayco-User-Email, so nothing may reach it except Caddy on this machine.
      // IPv6 loopback (::1) and not 127.0.0.1, because AnythingLLM already holds 127.0.0.1:3001
      // (the same reason scripts/build-and-swap.sh talks to http://[::1]:3001). The Caddy upstream is [::1]:3001.
      args: "start -H ::1 -p 3001",
      cwd: "/Users/jaycoai/Projects/tryout-timer",
      // NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY come from
      // .env.local in cwd, which `next start` reads itself. The service key stays there: no second secrets file.
      env: {
        NODE_ENV: "production",
        PORT: 3001,
        JAYCO_APP_URL: "https://jmotion.jayco.ai/jmotion",
        JAYCO_LOGIN_URL: "https://login.jayco.ai",
      },
    },
  ],
};
