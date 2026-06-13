import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageSkills } from "../../../../src/agent-runtime/adapters/skills-staging.js";

function makeSkillsDir(names: string[], opts: { withoutSkillMd?: string[] } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "evolving-stage-src-"));
  for (const name of names) {
    mkdirSync(join(root, name), { recursive: true });
    if (!opts.withoutSkillMd?.includes(name)) {
      writeFileSync(join(root, name, "SKILL.md"), `# ${name}\n`);
    }
  }
  return root;
}

describe("stageSkills", () => {
  test("returns null when no skills dir is given", () => {
    expect(stageSkills(undefined, ".agents/skills")).toBeNull();
  });

  test("returns null when the dir does not exist", () => {
    expect(stageSkills("/no/such/dir", ".agents/skills")).toBeNull();
  });

  test("returns null when the dir holds no SKILL.md skills", () => {
    const src = makeSkillsDir(["not-a-skill"], { withoutSkillMd: ["not-a-skill"] });
    try {
      expect(stageSkills(src, ".agents/skills")).toBeNull();
    } finally {
      rmSync(src, { recursive: true, force: true });
    }
  });

  test("returns null when skillsDir is a file (readdir throws, not a dir)", () => {
    const root = mkdtempSync(join(tmpdir(), "evolving-stage-file-"));
    const file = join(root, "not-a-dir");
    writeFileSync(file, "x");
    try {
      expect(stageSkills(file, "skills")).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("cleans up and returns null if staging the copy fails partway", () => {
    // A subdir containing a null byte makes `mkdirSync` throw *after* the temp
    // dir is created — exercising the self-cleanup path so no temp dir is
    // orphaned (the caller only learns of it via the returned handle).
    const src = makeSkillsDir(["alpha"]);
    try {
      expect(stageSkills(src, `bad${String.fromCharCode(0)}subdir`)).toBeNull();
    } finally {
      rmSync(src, { recursive: true, force: true });
    }
  });

  test("copies each SKILL.md skill into <dir>/<subdir>/<name>/ and cleans up", () => {
    const src = makeSkillsDir(["alpha", "beta", "bare"], { withoutSkillMd: ["bare"] });
    try {
      const staged = stageSkills(src, ".claude/skills");
      expect(staged).not.toBeNull();
      if (!staged) throw new Error("expected staged");

      const root = join(staged.dir, ".claude", "skills");
      // Real skills copied; the SKILL.md-less `bare` dir is skipped.
      expect(existsSync(join(root, "alpha", "SKILL.md"))).toBe(true);
      expect(existsSync(join(root, "beta", "SKILL.md"))).toBe(true);
      expect(existsSync(join(root, "bare"))).toBe(false);
      // It's a copy, not the source.
      expect(staged.dir).not.toBe(src);
      expect(readFileSync(join(root, "alpha", "SKILL.md"), "utf8")).toContain("# alpha");

      staged.cleanup();
      expect(existsSync(staged.dir)).toBe(false);
    } finally {
      rmSync(src, { recursive: true, force: true });
    }
  });

  test("honors the subdir layout (codex .agents/skills vs claude .claude/skills)", () => {
    const src = makeSkillsDir(["s"]);
    try {
      const codex = stageSkills(src, ".agents/skills");
      const claude = stageSkills(src, ".claude/skills");
      try {
        expect(existsSync(join(codex?.dir ?? "", ".agents", "skills", "s", "SKILL.md"))).toBe(true);
        expect(existsSync(join(claude?.dir ?? "", ".claude", "skills", "s", "SKILL.md"))).toBe(
          true,
        );
      } finally {
        codex?.cleanup();
        claude?.cleanup();
      }
    } finally {
      rmSync(src, { recursive: true, force: true });
    }
  });
});
