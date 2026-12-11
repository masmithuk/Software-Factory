import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Standalone app inside the factory repo: don't let Next pick the parent folder as the root.
  turbopack: { root: fileURLToPath(new URL(".", import.meta.url)) },
};

export default config;
