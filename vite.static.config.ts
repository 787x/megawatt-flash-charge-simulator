import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const staticEntry = resolve(import.meta.dirname, "static-entry");
const projectRoot = import.meta.dirname;

function normalizeBasePath(rawBase?: string): string {
  const trimmed = rawBase?.trim();
  if (!trimmed || trimmed === "." || trimmed === "./") {
    return "./";
  }
  if (trimmed === "/") {
    return "/";
  }
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeadingSlash.endsWith("/") ? withLeadingSlash : `${withLeadingSlash}/`;
}

export default defineConfig({
  base: normalizeBasePath(process.env.STATIC_BASE),
  root: staticEntry,
  publicDir: resolve(projectRoot, "public"),
  plugins: [react()],
  css: {
    postcss: resolve(projectRoot, "postcss.config.mjs"),
  },
  worker: {
    format: "es",
  },
  build: {
    outDir: resolve(projectRoot, "dist-static"),
    emptyOutDir: true,
  },
});
