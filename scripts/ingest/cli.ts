import { ALL_MODELS } from "./runs";

export type Env = Record<string, string | undefined>;
import type { ModelId } from "../../src/lib/manifest";

export interface Args {
  dryRun: boolean;
  out: string;
  models: ModelId[];
  force: boolean;
  fixture?: string;
  maxPoints?: number;
}

export const USAGE =
  "usage: npm run ingest -- [--dry-run] [--out <dir>] [--model ecmwf|gfs] [--force] [--fixture <dir>] [--max-points <n>]";

export function parseArgs(argv: string[]): Args {
  const args: Args = { dryRun: false, out: ".ingest-out", models: ALL_MODELS, force: false };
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
      case "--model": {
        const m = value(i++, flag);
        if (m !== "ecmwf" && m !== "gfs") throw new Error(`unknown model "${m}"\n${USAGE}`);
        args.models = [m];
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
  if ((args.fixture || args.maxPoints) && !args.dryRun) {
    throw new Error("--fixture and --max-points produce incomplete or fake data and need --dry-run");
  }
  return args;
}
