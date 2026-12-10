import type { Manifest, ManifestChunk, ModelId } from "../../src/lib/manifest";
import { MODELS, REQUIRED_MODELS } from "../../src/lib/models";
import { buildChunk, chunksFor, type BuiltChunk, type ChunkDef } from "./build";
import { assertGribIsolation, type Args, type Env } from "./cli";
import { mergeManifest, type PublishedSource } from "./manifestBuild";
import { getModel, type ModelDef, type PointHourly } from "./openmeteo";
import { decideRun, formatRun, latestAllowedRun, parseRun, runKey, urlForRun, type RunMeta } from "./runs";
import type { Store } from "./store";

/**
 * Where hourly point series come from. The pipeline turns them into TCF chunks (aggregation, validation,
 * packing) and does not care whether they were fetched from the Open-Meteo API or decoded from GRIB files.
 */
export interface PointSource {
  kind: PublishedSource;
  /** The newest run this source can offer for the model, and when it became available; null if it has none. */
  runMeta(model: ModelDef): Promise<RunMeta | null>;
  /** Hourly series for every grid point of the chunk, in TCF cell order (north to south, west to east). */
  chunkPoints(model: ModelDef, run: Date, def: ChunkDef, args: Args): Promise<PointHourly[]>;
  /** Display name of the model for this source, written to the manifest. */
  label(model: ModelDef): string;
}

export interface Deps {
  source: PointSource;
  store: Store;
  now: () => Date;
  fetch: typeof fetch;
}

interface ModelResult {
  manifest: Manifest;
  /** Files of runs that fell out of the keep window. */
  staleUrls: string[];
}

function chunkEntry(built: BuiltChunk, url: string): ManifestChunk {
  const { def } = built;
  return { url, fromHour: def.fromHour, toHour: def.toHour, stepHours: def.stepHours, grid: def.gridStep, bytes: built.gz.length };
}

/** Everything for one model. Nothing is uploaded until every chunk is fetched, built and validated. */
async function ingestModel(model: ModelDef, args: Args, deps: Deps, current: Manifest | null): Promise<ModelResult | null> {
  const offered = await deps.source.runMeta(model);
  if (!offered) {
    console.log(`${model.id}: nothing to do, the ${deps.source.kind} source has no run`);
    return null;
  }
  const meta = latestAllowedRun(offered);
  try {
    return await ingestRun(model, args, deps, current, meta);
  } catch (err) {
    // Open-Meteo only: the newest run can be listed as available before its data is in the Single Runs
    // archive, and then comes back empty. Fall back once to the 00/12 run before it. A GRIB run is only
    // reported once its last file exists, so an incomplete run there is a real failure, not a timing artefact.
    if (deps.source.kind !== "open-meteo" || !(err as Error).message.includes("cells are finite")) throw err;
    const earlier = { init: new Date(meta.init.getTime() - 12 * 3_600_000), availableAt: new Date(meta.availableAt.getTime() - 12 * 3_600_000) };
    console.warn(`${model.id}: run ${formatRun(meta.init)} has no data yet (${(err as Error).message}); trying ${formatRun(earlier.init)}`);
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
  for (const def of chunksFor(model.id)) {
    const points = await deps.source.chunkPoints(model, run, def, args);
    built.push(buildChunk(def, run, points, meta.layers));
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
      label: deps.source.label(model),
      source: deps.source.kind,
      run,
      availableAt: meta.availableAt,
      chunks,
      layers: meta.layers,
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

/** Exit code when only optional models (icon, gem) failed: everything else was published or had nothing new. */
export const EXIT_OPTIONAL_FAILED = 3;

/**
 * Returns the process exit code: 0 when everything succeeded or there was nothing new, 1 when ecmwf or gfs failed,
 * EXIT_OPTIONAL_FAILED (3) when only optional models failed. Every model is tried whatever happens to the others and
 * the manifest is updated per model, so a failing optional model never blocks the required ones.
 */
export async function runIngest(args: Args, env: Env, deps: Deps): Promise<number> {
  assertGribIsolation(args, env);
  let manifest = await deps.store.readManifest();
  const staleUrls: string[] = [];
  let published = false;
  const failed: ModelId[] = [];
  const ids = [...args.models].sort((a, b) => MODELS[a].order - MODELS[b].order);
  for (const id of ids) {
    try {
      const result = await ingestModel(getModel(id, env), args, deps, manifest);
      if (result) {
        manifest = result.manifest;
        staleUrls.push(...result.staleUrls);
        published = true;
      }
    } catch (err) {
      failed.push(id);
      const optional = !REQUIRED_MODELS.includes(id);
      console.error(`${id}: failed${optional ? " (optional model, the others are unaffected)" : ""}, previous run stays live (${(err as Error).message})`);
    }
  }
  if (published && !args.dryRun) await revalidate(env, deps.fetch);
  await prune(deps.store, staleUrls);
  if (failed.some((id) => REQUIRED_MODELS.includes(id))) return 1;
  return failed.length > 0 ? EXIT_OPTIONAL_FAILED : 0;
}
