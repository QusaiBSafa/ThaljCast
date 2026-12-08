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
