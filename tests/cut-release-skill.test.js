// Intent: the cut-release skill tells a maintainer how to ship production, so the workflows, scripts and file names
// it relies on must exist and behave as it says. If one of these fails, update the skill together with the workflow.
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DATABASE } from "../scripts/apply-d1-migrations.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const skill = read(".agents/skills/cut-release/SKILL.md");
const deploy = read(".github/workflows/deploy.yml");
const triggers = deploy.slice(deploy.indexOf("\non:"), deploy.indexOf("\npermissions:"));

describe("the cut-release skill", () => {
  it("is found by Claude Code through .claude/skills", () => {
    expect(read(".claude/skills/cut-release/SKILL.md")).toBe(skill);
    expect(skill).toMatch(/^---\nname: cut-release\ndescription: Use when /);
  });

  it("names only workflows and scripts that exist", () => {
    const workflows = new Set(skill.match(/[a-z-]+\.yml/g));
    expect(workflows).toContain("deploy.yml");
    for (const name of workflows) expect(existsSync(new URL(`../.github/workflows/${name}`, import.meta.url)), name).toBe(true);
    for (const path of new Set(skill.match(/scripts\/[a-z0-9-]+\.mjs/g))) expect(existsSync(new URL(`../${path}`, import.meta.url)), path).toBe(true);
  });

  it("starts the deploy by hand because publishing a release does not", () => {
    expect(triggers).toContain("workflow_dispatch:");
    expect(triggers).not.toMatch(/^ {2}release:/m);
    expect(skill).toContain('gh workflow run deploy.yml --ref "$TAG"');
  });

  it("states the daily deploy time that undoes a rollback", () => {
    const [, minute, hour] = triggers.match(/cron: '(\d+) (\d+) \* \* \*'/);
    expect(skill).toContain(`${hour.padStart(2, "0")}:${minute.padStart(2, "0")} UTC`);
  });

  it("names the Worker, package and site that the configuration uses", () => {
    const wrangler = JSON.parse(read("wrangler.json"));
    expect(skill).toContain(`Workers > \`${wrangler.name}\``);
    expect(skill).toContain(`https://${wrangler.routes[0].pattern}`);
    expect(skill).toContain(`npm view ${JSON.parse(read("package.json")).name} dist-tags`);
    expect(wrangler.d1_databases[0].database_name).toBe(DATABASE);
  });
});
