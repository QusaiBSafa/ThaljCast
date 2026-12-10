import { isModelId } from "../../src/lib/models";
import { ALL_MODELS, GRIB_MODELS } from "./runs";

export type Env = Record<string, string | undefined>;
import type { ModelId } from "../../src/lib/manifest";

export type SourceName = "openmeteo" | "grib";

export interface Args {
  /** Where the numbers come from: the Open-Meteo API (production default) or GRIB files decoded by scripts/grib. */
  source: SourceName;
  /** Directory written by scripts/grib/fetch.py; required with --source grib. */
  gribDir?: string;
  dryRun: boolean;
  out: string;
  models: ModelId[];
  force: boolean;
  fixture?: string;
  maxPoints?: number;
}

export const USAGE =
  "usage: npm run ingest -- [--dry-run] [--out <dir>] [--model ecmwf|gfs|icon|gem]... [--force] [--fixture <dir>] [--max-points <n>] [--source openmeteo|grib] [--grib-dir <dir>]";

export function parseArgs(argv: string[]): Args {
  const args: Args = { source: "openmeteo", dryRun: false, out: ".ingest-out", models: ALL_MODELS, force: false };
  let explicitModels = false;
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value\n${USAGE}`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--force":
        args.force = true;
        break;
      case "--out":
        args.out = value(i++, flag);
        break;
      case "--fixture":
        args.fixture = value(i++, flag);
        break;
      case "--source": {
        const v = value(i++, flag);
        if (v !== "openmeteo" && v !== "grib") throw new Error(`unknown source "${v}"\n${USAGE}`);
        args.source = v;
        break;
      }
      case "--grib-dir":
        args.gribDir = value(i++, flag);
        break;
      case "--model": {
        const m = value(i++, flag);
        if (!isModelId(m)) throw new Error(`unknown model "${m}"\n${USAGE}`);
        args.models = explicitModels ? [...new Set([...args.models, m])] : [m];
        explicitModels = true;
        break;
      }
      case "--max-points": {
        const n = Number(value(i++, flag));
        if (!Number.isInteger(n) || n < 1) throw new Error(`--max-points needs a positive integer\n${USAGE}`);
        args.maxPoints = n;
        break;
      }
      default:
        throw new Error(`unknown argument "${flag}"\n${USAGE}`);
    }
  }
  // Without --model: Open-Meteo publishes the production two; the GRIB source offers every model it finds files for.
  if (!explicitModels && args.source === "grib") args.models = GRIB_MODELS;
  if (args.source !== "grib" && args.models.some((m) => !ALL_MODELS.includes(m))) {
    throw new Error(`models ${args.models.filter((m) => !ALL_MODELS.includes(m)).join(", ")} are only available from the GRIB source (--source grib)\n${USAGE}`);
  }
  if ((args.fixture || args.maxPoints) && !args.dryRun) {
    throw new Error("--fixture and --max-points produce incomplete or fake data and need --dry-run");
  }
  if (args.source === "grib" && !args.gribDir) throw new Error(`--source grib needs --grib-dir <dir written by scripts/grib/fetch.py>\n${USAGE}`);
  if (args.source !== "grib" && args.gribDir) throw new Error(`--grib-dir only makes sense with --source grib\n${USAGE}`);
  if (args.source === "grib" && args.fixture) throw new Error("--fixture replays recorded Open-Meteo responses; use --grib-dir with --source grib");
  return args;
}

/**
 * Isolation guard (docs/direct-pipeline-plan.md 7.3): GRIB data must never be published to the production
 * paths in Stage 1, so a real (non-dry) --source grib run needs a non-empty BLOB_PREFIX. A dry run only writes
 * to a local directory, so it needs none. Throws; the CLI then exits 1 before anything is read or written.
 */
export function assertGribIsolation(args: Pick<Args, "source" | "dryRun">, env: Env): void {
  if (args.source !== "grib" || args.dryRun) return;
  if (!env.BLOB_PREFIX || env.BLOB_PREFIX.trim() === "") {
    throw new Error("--source grib publishes to Blob and needs a non-empty BLOB_PREFIX (for example preview/grib/); refusing to write to the production paths");
  }
}
