/** @type {import('next').NextConfig} */
const nextConfig = {
  basePath: '/jmotion',
  assetPrefix: '/jmotion',
  // Where `next build` writes and `next start` reads. Unset → `.next`, as before. Set only by
  // scripts/build-and-swap.sh, which builds into `.next-build` while the live server keeps serving
  // `.next`, then swaps the two. The running server never sets it, so it always reads `.next`.
  distDir: process.env.NEXT_DIST_DIR || '.next',
  experimental: {
    serverActions: {
      // The public name Caddy serves the app under (docs/LOGIN.md). Without it a server action is refused
      // when the browser's Origin (jmotion.jayco.ai) differs from the forwarded host the app sees.
      allowedOrigins: ['jmotion.jayco.ai'],
    },
  },
}

export default nextConfig
