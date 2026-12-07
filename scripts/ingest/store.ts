import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { del, put } from "@vercel/blob";
import type { Manifest } from "../../src/lib/manifest";
import type { Env } from "./cli";
import { asManifest } from "./manifestBuild";

export const MANIFEST_PATH = "manifest/latest.json";

/** Where results go: Vercel Blob in production, a local directory for --dry-run. */
export interface Store {
  /** Current published manifest, or null if nothing is published yet. */
  readManifest(): Promise<Manifest | null>;
  /** Upload an immutable run file; returns its URL. */
  putRunFile(pathname: string, bytes: Uint8Array): Promise<string>;
  putManifest(manifest: Manifest): Promise<void>;
  deleteUrls(urls: string[]): Promise<void>;
}

const ONE_YEAR_S = 31_536_000;

export function blobStore(env: Env, fetchImpl: typeof fetch = fetch): Store {
  return {
    async readManifest() {
      const url = env.MANIFEST_URL;
      if (!url) throw new Error("MANIFEST_URL is not set");
      const res = await fetchImpl(url, { cache: "no-store", signal: AbortSignal.timeout(30_000) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`reading the manifest failed: HTTP ${res.status}`);
      const manifest = asManifest(await res.json());
      if (!manifest) console.warn("the published manifest is not valid; treating it as empty");
      return manifest;
    },
    async putRunFile(pathname, bytes) {
      // allowOverwrite makes a retry after a half-finished run idempotent; a run's content never changes.
      const result = await put(pathname, Buffer.from(bytes), {
        access: "public",
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: "application/octet-stream",
        cacheControlMaxAge: ONE_YEAR_S,
      });
      return result.url;
    },
    async putManifest(manifest) {
      await put(MANIFEST_PATH, JSON.stringify(manifest, null, 2), {
        access: "public",
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: "application/json",
        cacheControlMaxAge: 60,
      });
    },
    async deleteUrls(urls) {
      if (urls.length > 0) await del(urls);
    },
  };
}

async function writeUnder(dir: string, pathname: string, data: Uint8Array | string): Promise<void> {
  const file = join(dir, pathname);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, data);
}

/** Dry-run store: writes the same paths under `dir`, URLs are the relative paths, deletes are only reported. */
export function dirStore(dir: string): Store {
  return {
    async readManifest() {
      try {
        return asManifest(JSON.parse(await readFile(join(dir, MANIFEST_PATH), "utf8")));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    },
    async putRunFile(pathname, bytes) {
      await writeUnder(dir, pathname, bytes);
      console.log(`[dry-run] would upload ${pathname} (${bytes.length} bytes)`);
      return pathname;
    },
    async putManifest(manifest) {
      await writeUnder(dir, MANIFEST_PATH, JSON.stringify(manifest, null, 2) + "\n");
      console.log(`[dry-run] would upload ${MANIFEST_PATH}`);
    },
    async deleteUrls(urls) {
      for (const url of urls) console.log(`[dry-run] would delete ${url}`);
    },
  };
}
