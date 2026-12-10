import type { Manifest, ManifestChunk } from "../../src/lib/manifest";
import { buildChunk, CHUNKS, chunkGrid, fetchWindow, type BuiltChunk, type ChunkDef } from "./build";
import type { Args, Env } from "./cli";
import { gridPoints, splitBatches } from "./grid";
import { HttpError } from "./http";
import { mergeManifest } from "./manifestBuild";
import { describeResponse, getModel, MAX_BATCH_POINTS, parseBatch, type DataSource, type ModelDef, type PointHourly } from "./openmeteo";
import { decideRun, formatRun, latestAllowedRun, parseRun, runKey, urlForRun, type RunMeta } from "./runs";
import type { Store } from "./store";

export interface Deps {
  source: DataSource;
  store: Store;
  now: () => Date;
  fetch: typeof fetch;
}

interface ModelResult {
  manifest: Manifest;
  /** Files of runs that fell out of the keep window. */
  staleUrls: string[];
}

async function fetchChunkPoints(
  model: ModelDef,
  run: Date,
  def: ChunkDef,
  args: Args,
  source: DataSource,
): Promise<PointHourly[]> {
  const points = gridPoints(chunkGrid(def)).slice(0, args.maxPoints);
  const batches = splitBatches(points, MAX_BATCH_POINTS);
  const out: PointHourly[] = [];
  for (const [i, batch] of batches.entries()) {
    console.log(`${model.id} ${def.name}: batch ${i + 1}/${batches.length} (${batch.length} points)`);
    const json = await source.batch(model, run, def.name, i, fetchWindow(def), batch);
    if (i === 0) console.log(`${model.id} ${def.name}: first location: ${describeResponse(json)}`);
    out.push(...parseBatch(json, run, model, batch.length));
  }
  return out;
}

function chunkEntry(built: BuiltChunk, url: string): ManifestChunk {
  const { def } = built;
  return { url, fromHour: def.fromHour, toHour: def.toHour, stepHours: def.stepHours, grid: def.gridStep, bytes: built.gz.length };
}

/**
 * The newest run cannot be fetched yet: its data is empty ("cells are finite"), or the Single Runs API
 * answers HTTP 400 "The requested model run is not available" (the metadata endpoint of one model
 * domain can list a run that another domain, e.g. gfs013 for GFS, has not published or never will).
 */
export function isRunNotReady(err: unknown): boolean {
  if (err instanceof HttpError) return err.status === 400 && /model run is not available/i.test(err.message);
  return err instanceof Error && err.message.includes("cells are finite");
}

/** Everything for one model. Nothing is uploaded until every chunk is fetched, built and validated. */
async function ingestModel(model: ModelDef, args: Args, deps: Deps, current: Manifest | null): Promise<ModelResult | null> {
  const meta = latestAllowedRun(await deps.source.runMeta(model));
  try {
    return await ingestRun(model, args, deps, current, meta);
  } catch (err) {
    // Fall back once to the 00/12 run before it. If that one is already published this is "nothing new"
    // (exit 0, previous run stays live); if it cannot be fetched either, the error propagates (exit 1).
    if (!isRunNotReady(err)) throw err;
    const earlier = { init: new Date(meta.init.getTime() - 12 * 3_600_000), availableAt: new Date(meta.availableAt.getTime() - 12 * 3_600_000) };
    console.warn(`${model.id}: run ${formatRun(meta.init)} is not available yet (${(err as Error).message}); trying ${formatRun(earlier.init)}`);
    return await ingestRun(model, args, deps, current, earlier);
  }
}

async function ingestRun(model: ModelDef, args: Args, deps: Deps, current: Manifest | null, meta: RunMeta): Promise<ModelResult | null> {
  const decision = decideRun({
    meta,
    currentRun: current?.models[model.id]?.run,
    now: deps.now(),
    force: args.force,
  });
  if (!decision.fetch) {
    console.log(`${model.id}: nothing to do, ${decision.reason}`);
    return null;
  }

  const run = meta.init;
  console.log(`${model.id}: ingesting run ${formatRun(run)}`);
  const built: BuiltChunk[] = [];
  for (const def of CHUNKS) {
    const points = await fetchChunkPoints(model, run, def, args, deps.source);
    built.push(buildChunk(def, run, points));
  }
  for (const b of built) b.warnings.forEach((w) => console.warn(`${model.id}: ${w}`));

  const chunks: ManifestChunk[] = [];
  for (const b of built) {
    const url = await deps.store.putRunFile(`runs/${model.id}/${runKey(run)}/${b.def.name}.tcf.gz`, b.gz);
    chunks.push(chunkEntry(b, url));
  }
  const { manifest, droppedRuns } = mergeManifest(
    current,
    {
      model: model.id,
      label: model.label,
      run,
      availableAt: meta.availableAt,
      chunks,
      summary: {
        maxSnowCm: Math.max(...built.map((b) => b.maxSnowCm)),
        maxRainMm: Math.max(...built.map((b) => b.maxRainMm)),
      },
    },
    deps.now(),
  );
  await deps.store.putManifest(manifest);
  console.log(`${model.id}: published run ${formatRun(run)}`);

  const staleUrls = droppedRuns.flatMap((r) => chunks.map((c) => urlForRun(c.url, run, parseRun(r))));
  return { manifest, staleUrls };
}

async function revalidate(env: Env, fetchImpl: typeof fetch): Promise<void> {
  const { SITE_URL, REVALIDATE_SECRET } = env;
  if (!SITE_URL || !REVALIDATE_SECRET) {
    console.warn("warning: SITE_URL or REVALIDATE_SECRET is not set; skipping revalidation");
    return;
  }
  try {
    const res = await fetchImpl(`${SITE_URL.replace(/\/$/, "")}/api/revalidate`, {
      method: "POST",
      headers: { "x-revalidate-secret": REVALIDATE_SECRET },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) console.log("revalidated the site");
    else console.warn(`warning: revalidation returned HTTP ${res.status}`);
  } catch (err) {
    console.warn(`warning: revalidation failed (${(err as Error).message})`);
  }
}

async function prune(store: Store, urls: string[]): Promise<void> {
  try {
    await store.deleteUrls(urls);
    if (urls.length > 0) console.log(`pruned ${urls.length} old files`);
  } catch (err) {
    console.warn(`warning: pruning failed (${(err as Error).message})`);
  }
}

/** Returns the process exit code: 0 when everything succeeded or there was nothing new, 1 on any failure. */
export async function runIngest(args: Args, env: Env, deps: Deps): Promise<number> {
  let manifest = await deps.store.readManifest();
  const staleUrls: string[] = [];
  let published = false;
  let failures = 0;
  for (const id of args.models) {
    try {
      const result = await ingestModel(getModel(id, env), args, deps, manifest);
      if (result) {
        manifest = result.manifest;
        staleUrls.push(...result.staleUrls);
        published = true;
      }
    } catch (err) {
      failures++;
      console.error(`${id}: failed, previous run stays live (${(err as Error).message})`);
    }
  }
  if (published && !args.dryRun) await revalidate(env, deps.fetch);
  await prune(deps.store, staleUrls);
  return failures > 0 ? 1 : 0;
}
