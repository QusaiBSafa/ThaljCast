// Copies MapLibre's web worker into public/ so it is served as a plain static file.
// Turbopack does not emit the worker asset that maplibre-gl resolves at runtime.
import { copyFileSync, mkdirSync } from "node:fs";
const dir = "public/maplibre";
mkdirSync(dir, { recursive: true });
copyFileSync("node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs", `${dir}/maplibre-gl-worker.mjs`);
console.log("copied maplibre worker ->", dir);
