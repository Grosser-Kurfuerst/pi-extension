import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { buildGitReadArgs, runGitRead } from "../extensions/lib/git-read.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

async function createTempGitRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-git-read-test-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  return dir;
}

describe("git-read argument validation", () => {
  it("constructs safe read-only args with literal pathspecs and disambiguating '--'", () => {
    const args = buildGitReadArgs({ action: "diff", ref: "HEAD~1", path: "src/app.ts" });
    assert.deepEqual(args.slice(0, 6), [
      "--no-pager",
      "--no-optional-locks",
      "--no-lazy-fetch",
      "--literal-pathspecs",
      "-c",
      "core.fsmonitor=false",
    ]);
    assert.ok(args.includes("--no-ext-diff"));
    assert.ok(args.includes("--no-textconv"));
    assert.equal(args[args.length - 2], "--");
    assert.equal(args[args.length - 1], "src/app.ts");

    const refOnlyDiff = buildGitReadArgs({ action: "diff", ref: "HEAD~1" });
    assert.equal(refOnlyDiff[refOnlyDiff.length - 1], "--");

    const refOnlyLog = buildGitReadArgs({ action: "log", ref: "HEAD", limit: 5 });
    assert.equal(refOnlyLog[refOnlyLog.length - 1], "--");
  });

  it("rejects invalid refs, staged ranges, show blobs, invalid blame ranges, and unused params", () => {
    assert.throws(() => buildGitReadArgs({ action: "diff", ref: "--output=/tmp/pwn" }), /must not start with '-'/);
    assert.throws(() => buildGitReadArgs({ action: "diff", ref: "HEAD --ext-diff" }), /whitespace/);
    assert.throws(() => buildGitReadArgs({ action: "diff", ref: "HEAD\0" }), /NUL/);
    assert.throws(() => buildGitReadArgs({ action: "diff", ref: "   " }), /non-empty/);

    assert.throws(
      () => buildGitReadArgs({ action: "diff", staged: true, ref: "HEAD~1..HEAD" }),
      /single base revision/,
    );
    assert.throws(() => buildGitReadArgs({ action: "show", ref: "HEAD:bin/file" }), /blob syntax/);

    assert.throws(() => buildGitReadArgs({ action: "blame" }), /requires parameter 'path'/);
    assert.throws(
      () => buildGitReadArgs({ action: "blame", path: "a.txt", ref: "HEAD~1..HEAD" }),
      /single revision/,
    );
    assert.throws(
      () => buildGitReadArgs({ action: "blame", path: "a.txt", startLine: 1 }),
      /provided together/,
    );
    assert.throws(
      () => buildGitReadArgs({ action: "blame", path: "a.txt", endLine: 5 }),
      /provided together/,
    );
    assert.throws(
      () => buildGitReadArgs({ action: "blame", path: "a.txt", startLine: 5, endLine: 2 }),
      /startLine.*<=.*endLine/,
    );

    assert.throws(() => buildGitReadArgs({ action: "status", ref: "HEAD" }), /does not accept/);
    assert.throws(() => buildGitReadArgs({ action: "log", limit: 0 }), /between 1 and 200/);
    assert.throws(() => buildGitReadArgs({ action: "log", limit: 201 }), /between 1 and 200/);
    assert.throws(() => buildGitReadArgs({ action: "status", path: "" }), /non-empty/);
    assert.throws(() => buildGitReadArgs({ action: "status", path: "a\0b" }), /NUL/);
  });
});

describe("git-read execution in temporary git repo", () => {
  it("separates staged vs unstaged diffs and supports status, show, log, and blame", async () => {
    const repo = await createTempGitRepo();
    try {
      await writeFile(path.join(repo, "app.txt"), "line1\nline2\nline3\n", "utf8");
      git(repo, ["add", "app.txt"]);
      git(repo, ["commit", "-q", "-m", "initial commit"]);

      await writeFile(path.join(repo, "app.txt"), "line1\nline2-second\nline3\n", "utf8");
      git(repo, ["add", "app.txt"]);
      git(repo, ["commit", "-q", "-m", "second commit"]);

      // Create distinct staged and unstaged markers in the same file.
      await writeFile(path.join(repo, "app.txt"), "line1\nSTAGED_UNIQUE_MARKER\nline3\n", "utf8");
      git(repo, ["add", "app.txt"]);
      await writeFile(
        path.join(repo, "app.txt"),
        "line1\nSTAGED_UNIQUE_MARKER\nWORKTREE_UNIQUE_MARKER\n",
        "utf8",
      );

      const unstaged = await runGitRead({ action: "diff" }, repo);
      assert.ok(unstaged.output.includes("WORKTREE_UNIQUE_MARKER"), unstaged.output);
      assert.ok(!unstaged.output.includes("+STAGED_UNIQUE_MARKER"), unstaged.output);

      const staged = await runGitRead({ action: "diff", staged: true }, repo);
      assert.ok(staged.output.includes("+STAGED_UNIQUE_MARKER"), staged.output);
      assert.ok(!staged.output.includes("WORKTREE_UNIQUE_MARKER"), staged.output);

      const status = await runGitRead({ action: "status" }, repo);
      assert.ok(status.output.includes("MM app.txt"), status.output);

      const show = await runGitRead({ action: "show", ref: "HEAD" }, repo);
      assert.ok(show.output.includes("second commit"), show.output);
      assert.ok(show.output.includes("line2-second"), show.output);

      const log = await runGitRead({ action: "log", limit: 1 }, repo);
      const logLines = log.output.trim().split("\n");
      assert.equal(logLines.length, 1);
      assert.ok(logLines[0]!.includes("second commit"));

      const blameWorktree = await runGitRead({ action: "blame", path: "app.txt", startLine: 2, endLine: 2 }, repo);
      assert.ok(blameWorktree.output.includes("STAGED_UNIQUE_MARKER"), blameWorktree.output);

      const blameHead = await runGitRead(
        { action: "blame", ref: "HEAD", path: "app.txt", startLine: 2, endLine: 2 },
        repo,
      );
      assert.ok(blameHead.output.includes("line2-second"), blameHead.output);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("does not refresh or rewrite .git/index during status (--no-optional-locks)", async () => {
    const repo = await createTempGitRepo();
    try {
      const target = path.join(repo, "tracked.txt");
      await writeFile(target, "hello\n", "utf8");
      git(repo, ["add", "tracked.txt"]);
      git(repo, ["commit", "-q", "-m", "init"]);

      // Make working-tree file stat-dirty (mtime changed, identical content) so a normal
      // `git status` without --no-optional-locks would rewrite .git/index.
      const future = new Date(Date.now() + 10_000);
      await utimes(target, future, future);

      const indexPath = path.join(repo, ".git", "index");
      const beforeBytes = await readFile(indexPath);
      const beforeStat = await stat(indexPath);

      const res = await runGitRead({ action: "status" }, repo);
      assert.ok(res.output.startsWith("##"), res.output);

      const afterBytes = await readFile(indexPath);
      const afterStat = await stat(indexPath);
      assert.deepEqual(afterBytes, beforeBytes);
      assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("treats special filenames literally without shell execution or glob expansion", async () => {
    const repo = await createTempGitRepo();
    try {
      const specialName = " a;touch pwn.txt ";
      const globName = "*.txt";
      const otherName = "other.txt";
      await writeFile(path.join(repo, specialName), "special-v1\n", "utf8");
      await writeFile(path.join(repo, globName), "literal-star-v1\n", "utf8");
      await writeFile(path.join(repo, otherName), "other-v1\n", "utf8");
      git(repo, ["add", "--", specialName, globName, otherName]);
      git(repo, ["commit", "-q", "-m", "add special files"]);

      await writeFile(path.join(repo, specialName), "special-v2\n", "utf8");
      await writeFile(path.join(repo, globName), "literal-star-v2\n", "utf8");
      await writeFile(path.join(repo, otherName), "other-v2\n", "utf8");

      const specialDiff = await runGitRead({ action: "diff", path: specialName }, repo);
      assert.ok(specialDiff.output.includes("special-v2"), specialDiff.output);
      assert.equal(existsSync(path.join(repo, "pwn.txt")), false);

      // Because --literal-pathspecs is active, path="*.txt" must match only the literal file "*.txt", not "other.txt".
      const globDiff = await runGitRead({ action: "diff", path: globName }, repo);
      assert.ok(globDiff.output.includes("literal-star-v2"), globDiff.output);
      assert.ok(!globDiff.output.includes("other-v2"), globDiff.output);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("rejects binary output, truncates at 50 KiB display limit, and errors cleanly at 4 MiB hard cap", async () => {
    const repo = await createTempGitRepo();
    try {
      // 1) Binary file with NUL bytes -> rejected cleanly (both diff and direct blob SHA via show)
      const binBuf = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x41, 0x00, 0x42]);
      await writeFile(path.join(repo, "blob.bin"), binBuf);
      await writeFile(path.join(repo, "note.txt"), "TEXT_BLOB_CONTENT\n", "utf8");
      git(repo, ["add", "blob.bin", "note.txt"]);
      git(repo, ["commit", "-q", "-m", "add binary and text"]);
      const binBlobSha = git(repo, ["rev-parse", "HEAD:blob.bin"]).trim();
      const textBlobSha = git(repo, ["rev-parse", "HEAD:note.txt"]).trim();
      await assert.rejects(() => runGitRead({ action: "show", ref: binBlobSha }, repo), /binary data/i);
      const textBlobOut = await runGitRead({ action: "show", ref: textBlobSha }, repo);
      assert.equal(textBlobOut.output, "TEXT_BLOB_CONTENT\n");

      // Force git diff to emit raw binary text by configuring text diff attribute so stdout carries NUL bytes.
      await writeFile(path.join(repo, ".gitattributes"), "blob.bin diff\n", "utf8");
      await writeFile(path.join(repo, "blob.bin"), Buffer.from([0x00, 0x01, 0x99, 0x00, 0x43]));
      await assert.rejects(
        () => runGitRead({ action: "diff", path: "blob.bin" }, repo),
        /binary data/i,
      );

      // 2) >50 KiB text diff -> head truncation with exact counts
      const lines = Array.from({ length: 1200 }, (_, i) => `line-${String(i + 1).padStart(4, "0")}-${"x".repeat(60)}`);
      await writeFile(path.join(repo, "big.txt"), "initial\n", "utf8");
      git(repo, ["add", "big.txt"]);
      git(repo, ["commit", "-q", "-m", "add big.txt"]);
      await writeFile(path.join(repo, "big.txt"), `${lines.join("\n")}\n`, "utf8");

      const truncated = await runGitRead({ action: "diff", path: "big.txt" }, repo);
      assert.equal(truncated.truncated, true);
      assert.ok(truncated.totalLines > 1200, `expected >1200 totalLines, got ${truncated.totalLines}`);
      assert.ok(truncated.shownLines > 0 && truncated.shownLines < truncated.totalLines);
      assert.ok(
        truncated.output.includes(
          `[Truncated: showing first ${truncated.shownLines} of ${truncated.totalLines} lines.`,
        ),
        truncated.output.slice(-200),
      );

      // 3) Hard buffer limit -> actionable error
      await assert.rejects(
        () => runGitRead({ action: "diff", path: "big.txt" }, repo, { maxBufferBytes: 1024 }),
        /exceeded 4 MiB hard limit; narrow the query/i,
      );
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("formats non-zero git exit with exit code and caps stderr at 2 KiB without leaking Command failed", async () => {
    const repo = await createTempGitRepo();
    try {
      await writeFile(path.join(repo, "a.txt"), "hello\n", "utf8");
      git(repo, ["add", "a.txt"]);
      git(repo, ["commit", "-q", "-m", "init"]);

      // 1) Normal non-zero exit (invalid revision)
      await assert.rejects(
        () => runGitRead({ action: "show", ref: "nonexistent-ref-xyz" }, repo),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /git_read \(show\) failed \(exit=128\): /);
          assert.ok(!err.message.includes("Command failed: git"), err.message);
          assert.match(err.message, /bad revision|unknown revision|ambiguous argument/i);
          return true;
        },
      );

      // 2) > 2 KiB UTF-8 stderr (triggered by a very long non-existent path passed to blame)
      const longPath = `missing/${"错".repeat(1200)}.txt`;
      await assert.rejects(
        () => runGitRead({ action: "blame", path: longPath }, repo),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /git_read \(blame\) failed \(exit=128\): /);
          assert.ok(!err.message.includes("Command failed: git"), err.message);
          const detail = err.message.slice(err.message.indexOf(": ") + 2);
          const detailBytes = Buffer.byteLength(detail, "utf8");
          assert.ok(
            detailBytes >= 2000 && detailBytes <= 2048,
            `Expected truncated stderr detail between 2000 and 2048 bytes, got ${detailBytes}`,
          );
          assert.ok(!detail.includes("\uFFFD"), "UTF-8 truncation must not split multi-byte characters");
          return true;
        },
      );
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});
