/**
 * Guards on the GitHub workflow files (isolation checklist in docs/direct-pipeline-plan.md section 7.3).
 * There is no YAML parser in the project, so these are plain text checks on the files; they are deliberately
 * strict about the lines that keep the preview run away from production.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "../../.github/workflows");
const read = (name: string): string => readFileSync(join(DIR, name), "utf8");

/** The text of one top-level job (from "  name:" to the next two-space-indented key). */
function jobBlock(yaml: string, job: string): string {
  const lines = yaml.split("\n");
  const start = lines.findIndex((l) => l === `  ${job}:`);
  if (start < 0) throw new Error(`job ${job} not found`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[A-Za-z0-9_-]+:/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

describe("ingest.yml (production)", () => {
  const yaml = read("ingest.yml");

  it("runs the ingest job only on refs/heads/main", () => {
    expect(jobBlock(yaml, "ingest")).toMatch(/^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  });

  it("still uses the prod environment and the production concurrency group", () => {
    expect(jobBlock(yaml, "ingest")).toMatch(/^ {4}environment: prod$/m);
    expect(yaml).toMatch(/^ {2}group: ingest$/m);
  });
});

describe("ingest-grib-preview.yml (preview)", () => {
  const yaml = read("ingest-grib-preview.yml");
  const trigger = readFileSync(join(DIR, "../grib-preview-trigger"), "utf8");

  it("passes no revalidation settings: neither SITE_URL nor REVALIDATE_SECRET appears anywhere (plan 7.3 row 5)", () => {
    expect(yaml).not.toMatch(/SITE_URL/);
    expect(yaml).not.toMatch(/REVALIDATE_SECRET/);
  });

  it("has its own concurrency group, not the production one (row 7)", () => {
    expect(yaml).toMatch(/^ {2}group: ingest-grib-preview$/m);
    expect(yaml).not.toMatch(/^ {2}group: ingest$/m);
  });

  it("runs every job only off main", () => {
    for (const job of ["probe", "publish"]) {
      expect(jobBlock(yaml, job), job).toMatch(/^ {4}if: github\.ref != 'refs\/heads\/main'( &&.*)?$/m);
    }
  });

  it("publishes from the preview environment with a prefix, and never uses the prod environment", () => {
    expect(jobBlock(yaml, "publish")).toMatch(/^ {4}environment: preview$/m);
    expect(yaml).not.toMatch(/environment: prod\b/);
    expect(yaml).toMatch(/^ {6}BLOB_PREFIX: preview\/grib\/$/m);
    expect(yaml).toMatch(/--source grib/);
  });

  it("the probe job runs first, has no environment (no secrets) and the publish job needs it", () => {
    const probe = jobBlock(yaml, "probe");
    expect(probe).not.toMatch(/environment:/);
    expect(probe).not.toMatch(/secrets\./);
    expect(probe).toMatch(/fetch\.py "\$\{args\[@\]\}"/);
    expect(probe).toMatch(/--probe/);
    expect(jobBlock(yaml, "publish")).toMatch(/^ {4}needs: probe$/m);
  });

  it("publishing is switchable: file/input/repository variable, and the only secret is the Blob token", () => {
    expect(jobBlock(yaml, "publish")).toMatch(/needs\.probe\.outputs\.publish == 'true'/);
    expect(yaml).toMatch(/GRIB_PREVIEW_PUBLISH/);
    const secrets = [...yaml.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]);
    expect([...new Set(secrets)]).toEqual(["BLOB_READ_WRITE_TOKEN"]);
  });

  it("starts from a push to the feature branch that touches the trigger file, and allows a manual dispatch", () => {
    expect(yaml).toMatch(/branches: \[feat\/direct-grib-pipeline\]/);
    expect(yaml).toMatch(/paths: \["\.github\/grib-preview-trigger"\]/);
    expect(yaml).toMatch(/^ {2}workflow_dispatch:$/m);
    expect(yaml).toMatch(/timeout-minutes: 45/);
  });

  it("the trigger file defaults to probe only", () => {
    expect(trigger).toMatch(/^publish: false$/m);
    expect(trigger).not.toMatch(/^publish: true$/m);
  });
});
