import { fileURLToPath } from "node:url";

import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The frontend reuses the MeshJS transaction builders from
// ../off-chain/src/contract.ts directly (that module is framework-agnostic
// and browser-safe by design) instead of duplicating ~900 lines of
// validator-mirroring logic that would drift. Two aliases make that work
// from a fresh clone without touching off-chain/:
//
// 1. contract.ts imports "./blueprint.generated.js" — a gitignored file the
//    off-chain build generates. We redirect it to our own generated copy
//    (scripts/bundle-blueprint.mjs, run by the predev/prebuild hooks), so
//    `just frontend` works even if off-chain/ was never built here.
// 2. contract.ts imports "@meshsdk/core", which Node/Vite would resolve
//    from ../off-chain/node_modules (absent on a fresh clone). We pin it to
//    the frontend's own copy, same exact version as off-chain/package.json.
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  plugins: [
    // MeshJS (@meshsdk/core-cst) imports Node builtins (crypto, stream,
    // Buffer…) that browsers do not provide; polyfill them for the bundle.
    nodePolyfills({
      globals: { Buffer: true, global: true, process: true },
    }),
  ],
  define: {
    // Some MeshJS transitive deps reference Node's `global` in the browser.
    global: "globalThis",
  },
  resolve: {
    alias: [
      {
        find: /^\.\/blueprint\.generated\.js$/,
        replacement: here("./src/blueprint.generated.ts"),
      },
      {
        find: /^@meshsdk\/core$/,
        replacement: here("./node_modules/@meshsdk/core/dist/index.js"),
      },
    ],
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    fs: {
      // contract.ts lives one level up, outside the frontend root.
      allow: [here("..")],
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
  },
});
