/**
 * Ingest entry point: npm run ingest -- [flags]. See scripts/ingest/README.md.
 */
import { assertGribIsolation, parseArgs } from "./cli";
import { gribPointSource } from "./gribSource";
import { realHttp } from "./http";
import { CALLS_PER_MINUTE, createPacer } from "./pacing";
import { fixtureSource, networkSource, openMeteoPointSource } from "./openmeteo";
import { runIngest } from "./pipeline";
import { blobStore, dirStore } from "./store";

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  assertGribIsolation(args, process.env);
  const pacer = createPacer(CALLS_PER_MINUTE, realHttp.sleep);
  return runIngest(args, process.env, {
    source:
      args.source === "grib"
        ? gribPointSource(args.gribDir!)
        : openMeteoPointSource(args.fixture ? fixtureSource(args.fixture) : networkSource(realHttp, pacer)),
    store: args.dryRun ? dirStore(args.out) : blobStore(process.env),
    now: () => new Date(),
    fetch: realHttp.fetch,
  });
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  },
);
