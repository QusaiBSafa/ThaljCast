import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { del, put } from "@vercel/blob";
import type { Manifest } from "../../src/lib/manifest";
import type { Env } from "./cli";
import { asManifest } from "./manifestBuild";

/** Manifest path below the Blob prefix. The full pathname is blobPathFor(prefix, MANIFEST_PATH). */
export const MANIFEST_PATH = "manifest/latest.json";

/**
 * Normalises BLOB_PREFIX: "" (production, today's paths) or a relative folder such as "preview/grib/" with a
 * trailing slash. Anything that could escape the folder or is not a plain path is rejected.
 */
export function normalizePrefix(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") return "";
  const folder = trimmed.replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = folder.split("/");
  if (folder === "" || !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(folder) || segments.some((s) => s === "." || s === "..")) {
    throw new Error(`BLOB_PREFIX "${trimmed}" is not a plain folder path such as "preview/grib/"`);
  }
  return `${folder}/`;
}

/** Blob pathname of a file: the (normalised) prefix, then the path. The empty prefix keeps today's pathnames. */
export function blobPathFor(prefix: string, path: string): string {
  return `${prefix}${path}`;
}

/**
 * Isolation guard: the manifest this job reads decides which run files it deletes, so with a prefix the
 * MANIFEST_URL must be exactly that prefix's manifest, never the production one. Without a prefix the URL must
 * not point into the preview folder. Throws (the CLI then exits 1) before anything is read or written.
 */
export function assertManifestUrl(prefix: string, manifestUrl: string | undefined): void {
  if (prefix === "") {
    if (!manifestUrl) return; // readManifest reports a missing MANIFEST_URL, as before
    if (pathnameOf(manifestUrl, "MANIFEST_URL").startsWith("/preview/")) {
      throw new Error("MANIFEST_URL points into /preview/ but BLOB_PREFIX is empty; refusing to run against mixed paths");
    }
    return;
  }
  if (!manifestUrl) throw new Error(`MANIFEST_URL is required when BLOB_PREFIX is set (expected a URL ending in /${blobPathFor(prefix, MANIFEST_PATH)})`);
  const expected = `/${blobPathFor(prefix, MANIFEST_PATH)}`;
  const actual = pathnameOf(manifestUrl, "MANIFEST_URL");
  if (actual !== expected) {
    throw new Error(`MANIFEST_URL path "${actual}" does not match BLOB_PREFIX "${prefix}" (expected "${expected}"); refusing to run`);
  }
}

function pathnameOf(url: string, what: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    throw new Error(`${what} "${url}" is not a valid absolute URL`);
  }
}

/**
 * Isolation guard for deletes: only run files below `<prefix>runs/` may be deleted. With a prefix the URL must
 * also be on the same host as MANIFEST_URL (the same store). All URLs are checked before any is deleted.
 */
export function assertDeletable(prefix: string, manifestUrl: string | undefined, urls: string[]): void {
  const allowed = `/${blobPathFor(prefix, "runs/")}`;
  const manifestHost = manifestUrl ? new URL(manifestUrl).host : undefined;
  for (const url of urls) {
    const pathname = pathnameOf(url, "delete URL");
    if (prefix === "" && pathname.startsWith("/preview/")) throw new Error(`refusing to delete ${url}: it is in /preview/ but BLOB_PREFIX is empty`);
    if (!pathname.startsWith(allowed)) throw new Error(`refusing to delete ${url}: not below "${allowed}"`);
    if (prefix !== "" && manifestHost && new URL(url).host !== manifestHost) {
      throw new Error(`refusing to delete ${url}: not in the store of MANIFEST_URL (${manifestHost})`);
    }
  }
}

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
  const prefix = normalizePrefix(env.BLOB_PREFIX);
  assertManifestUrl(prefix, env.MANIFEST_URL);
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
      const result = await put(blobPathFor(prefix, pathname), Buffer.from(bytes), {
        access: "public",
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: "application/octet-stream",
        cacheControlMaxAge: ONE_YEAR_S,
      });
      return result.url;
    },
    async putManifest(manifest) {
      await put(blobPathFor(prefix, MANIFEST_PATH), JSON.stringify(manifest, null, 2), {
        access: "public",
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: "application/json",
        cacheControlMaxAge: 60,
      });
    },
    async deleteUrls(urls) {
      assertDeletable(prefix, env.MANIFEST_URL, urls);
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
