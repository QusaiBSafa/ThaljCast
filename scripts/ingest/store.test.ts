import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Manifest } from "../../src/lib/manifest";

vi.mock("@vercel/blob", () => ({
  put: vi.fn(async (pathname: string) => ({ url: `https://store1.public.blob.vercel-storage.com/${pathname}` })),
  del: vi.fn(async () => {}),
}));

import { del, put } from "@vercel/blob";
import { assertDeletable, assertManifestUrl, blobPathFor, blobStore, dirStore, MANIFEST_PATH, normalizePrefix } from "./store";

const HOST = "https://store1.public.blob.vercel-storage.com";
const PROD_MANIFEST = `${HOST}/manifest/latest.json`;
const PREVIEW_MANIFEST = `${HOST}/preview/grib/manifest/latest.json`;

const manifest: Manifest = {
  schema: 1,
  generatedAt: "2026-12-08T00:00:00Z",
  domain: { lat: [27.5, 37], lon: [32.5, 40] },
  models: {},
  attribution: [],
};

beforeEach(() => {
  vi.mocked(put).mockClear();
  vi.mocked(del).mockClear();
});

describe("normalizePrefix and blobPathFor", () => {
  it("keeps the empty prefix empty, so production paths do not change", () => {
    expect(normalizePrefix(undefined)).toBe("");
    expect(normalizePrefix("")).toBe("");
    expect(normalizePrefix("  ")).toBe("");
    expect(blobPathFor("", "runs/ecmwf/2026120800/d01-07.tcf.gz")).toBe("runs/ecmwf/2026120800/d01-07.tcf.gz");
    expect(blobPathFor("", MANIFEST_PATH)).toBe("manifest/latest.json");
  });

  it("normalises slashes and prefixes paths", () => {
    expect(normalizePrefix("preview/grib")).toBe("preview/grib/");
    expect(normalizePrefix("/preview/grib/")).toBe("preview/grib/");
    expect(blobPathFor("preview/grib/", MANIFEST_PATH)).toBe("preview/grib/manifest/latest.json");
  });

  it("rejects prefixes that are not plain folders", () => {
    for (const bad of ["../x", "a/../b", "a//b", "a b", "https://x", "a/./b", "/", "a?b"]) {
      expect(() => normalizePrefix(bad), bad).toThrow(/BLOB_PREFIX/);
    }
  });
});

describe("blobStore writes", () => {
  it("uses today's pathnames with an empty prefix", async () => {
    const store = blobStore({ MANIFEST_URL: PROD_MANIFEST });
    const url = await store.putRunFile("runs/gfs/2026120800/d01-07.tcf.gz", new Uint8Array([1]));
    await store.putManifest(manifest);
    expect(vi.mocked(put).mock.calls.map((c) => c[0])).toEqual(["runs/gfs/2026120800/d01-07.tcf.gz", "manifest/latest.json"]);
    expect(url).toBe(`${HOST}/runs/gfs/2026120800/d01-07.tcf.gz`);
  });

  it("writes run files and the manifest under the prefix", async () => {
    const store = blobStore({ BLOB_PREFIX: "preview/grib/", MANIFEST_URL: PREVIEW_MANIFEST });
    const url = await store.putRunFile("runs/gfs/2026120800/d01-07.tcf.gz", new Uint8Array([1]));
    await store.putManifest(manifest);
    expect(vi.mocked(put).mock.calls.map((c) => c[0])).toEqual([
      "preview/grib/runs/gfs/2026120800/d01-07.tcf.gz",
      "preview/grib/manifest/latest.json",
    ]);
    expect(url).toBe(`${HOST}/preview/grib/runs/gfs/2026120800/d01-07.tcf.gz`);
  });
});

describe("manifest URL / prefix check", () => {
  it("accepts the matching manifest URL", () => {
    expect(() => assertManifestUrl("preview/grib/", PREVIEW_MANIFEST)).not.toThrow();
    expect(() => assertManifestUrl("", PROD_MANIFEST)).not.toThrow();
  });

  it("refuses the production manifest URL when a prefix is set", () => {
    expect(() => blobStore({ BLOB_PREFIX: "preview/grib/", MANIFEST_URL: PROD_MANIFEST })).toThrow(/does not match BLOB_PREFIX/);
    expect(vi.mocked(put)).not.toHaveBeenCalled();
  });

  it("refuses a different prefix, a missing URL and an invalid URL when a prefix is set", () => {
    expect(() => assertManifestUrl("preview/grib/", `${HOST}/preview/other/manifest/latest.json`)).toThrow(/does not match/);
    expect(() => assertManifestUrl("preview/grib/", `${PREVIEW_MANIFEST}?x=1&y`)).not.toThrow(); // query strings do not matter
    expect(() => assertManifestUrl("preview/grib/", undefined)).toThrow(/MANIFEST_URL is required/);
    expect(() => assertManifestUrl("preview/grib/", "not a url")).toThrow(/not a valid absolute URL/);
  });

  it("refuses a preview manifest URL when the prefix is empty", () => {
    expect(() => blobStore({ MANIFEST_URL: PREVIEW_MANIFEST })).toThrow(/\/preview\//);
  });

  it("with an empty prefix, a missing MANIFEST_URL is still only reported on read, as before", async () => {
    const store = blobStore({});
    await expect(store.readManifest()).rejects.toThrow(/MANIFEST_URL is not set/);
  });
});

describe("blobStore.readManifest", () => {
  it("reads the configured URL and treats 404 as nothing published", async () => {
    const fetchImpl = vi.fn(async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    const store = blobStore({ BLOB_PREFIX: "preview/grib/", MANIFEST_URL: PREVIEW_MANIFEST }, fetchImpl);
    expect(await store.readManifest()).toBeNull();
    expect(vi.mocked(fetchImpl).mock.calls[0][0]).toBe(PREVIEW_MANIFEST);
  });
});

describe("deleteUrls guard", () => {
  const prefixed = { BLOB_PREFIX: "preview/grib/", MANIFEST_URL: PREVIEW_MANIFEST };

  it("deletes run files below the prefix", async () => {
    const urls = [`${HOST}/preview/grib/runs/gfs/2026120700/d01-07.tcf.gz`];
    await blobStore(prefixed).deleteUrls(urls);
    expect(del).toHaveBeenCalledWith(urls);
  });

  it("throws and calls del for nothing when any URL is foreign (production file, other host, manifest)", async () => {
    const good = `${HOST}/preview/grib/runs/gfs/2026120700/d01-07.tcf.gz`;
    for (const foreign of [
      `${HOST}/runs/gfs/2026120700/d01-07.tcf.gz`,
      `https://other.public.blob.vercel-storage.com/preview/grib/runs/gfs/2026120700/d01-07.tcf.gz`,
      `${HOST}/preview/grib/manifest/latest.json`,
      `${HOST}/preview/grib/runs/../../manifest/latest.json`,
      `${HOST}/preview/grib/runs/%2e%2e/%2e%2e/manifest/latest.json`,
      "runs/gfs/x.tcf.gz",
    ]) {
      await expect(blobStore(prefixed).deleteUrls([good, foreign]), foreign).rejects.toThrow();
    }
    expect(del).not.toHaveBeenCalled();
  });

  it("with an empty prefix deletes ordinary run files but refuses /preview/ and non-run paths", async () => {
    const store = blobStore({ MANIFEST_URL: PROD_MANIFEST });
    await store.deleteUrls([`${HOST}/runs/ecmwf/2026120700/d08-15.tcf.gz`]);
    expect(del).toHaveBeenCalledTimes(1);
    await expect(store.deleteUrls([`${HOST}/preview/grib/runs/gfs/2026120700/d01-07.tcf.gz`])).rejects.toThrow(/\/preview\//);
    await expect(store.deleteUrls([`${HOST}/manifest/latest.json`])).rejects.toThrow(/not below/);
    expect(del).toHaveBeenCalledTimes(1);
  });

  it("does not call del for an empty list", async () => {
    await blobStore(prefixed).deleteUrls([]);
    expect(del).not.toHaveBeenCalled();
  });

  it("assertDeletable is usable on its own", () => {
    expect(() => assertDeletable("preview/grib/", PREVIEW_MANIFEST, [`${HOST}/preview/grib/runs/a/b/c.tcf.gz`])).not.toThrow();
  });
});

describe("dirStore", () => {
  it("is unaffected by prefixes: same relative paths under the output directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "store-"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    const store = dirStore(dir);
    expect(await store.putRunFile("runs/gfs/2026120800/a.tcf.gz", new Uint8Array([7]))).toBe("runs/gfs/2026120800/a.tcf.gz");
    await store.putManifest(manifest);
    expect(JSON.parse(await readFile(join(dir, "manifest/latest.json"), "utf8"))).toEqual(manifest);
  });
});
