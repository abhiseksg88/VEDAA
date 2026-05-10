/** @type {import('next').NextConfig} */
const nextConfig = {
  // Cloud Run image: build a self-contained .next/standalone bundle that the
  // Dockerfile copies as the final runtime layer. Halves image size, no need
  // to ship node_modules.
  output: "standalone",
  // shiki ships WASM grammars; let Next.js leave it as an external package
  // so its dynamic imports resolve at runtime instead of being bundled.
  experimental: {
    serverComponentsExternalPackages: ["shiki", "better-sqlite3", "pg"],
  },
  // Allow embedding the Vite dev server in our preview iframe.
  // Local-only; no production CSP concerns yet.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
        ],
      },
    ];
  },
};

module.exports = nextConfig;
