import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkReadonlyToolCall, isAllowedReadonlyBash } from "../extensions/lib/readonly-guard.ts";
import { createRuntimeState } from "../extensions/lib/runtime-state.ts";

describe("createRuntimeState", () => {
  it("returns isolated instances without module-level shared singleton", () => {
    const a = createRuntimeState();
    const b = createRuntimeState();
    a.plan.active = true;
    a.branchEpoch = 3;
    a.goal.active = true;
    a.goal.touchedFiles.add("src/a.ts");
    a.bgTasks.set("bg-1", {
      id: "bg-1",
      command: "echo ok",
      status: "running",
      branchEpoch: 3,
      logPath: "/tmp/bg-1.log",
    });

    assert.equal(b.plan.active, false);
    assert.equal(b.branchEpoch, 0);
    assert.equal(b.goal.active, false);
    assert.equal(b.goal.touchedFiles.size, 0);
    assert.equal(b.bgTasks.size, 0);
  });
});

describe("isAllowedReadonlyBash", () => {
  it("allows expected read-only commands and quoted regex patterns", () => {
    const allowed = [
      'rg "foo|bar" src/',
      "rg -n 'alpha|beta' extensions/",
      'rg -n "\\d+\\.\\d+" src/',
      'rg "a{2,3}" src/',
      'rg "# TODO" src/',
      "rg -ni -C 2 -g '*.ts' --hidden --no-ignore foo src/",
      "rg -A3 --files-with-matches -e '-foo' src/",
      "rg -- -literal-flag src/",
      "grep -rnE --color=never --include='*.ts' 'foo|bar' src/",
      "grep -ni -C2 foo src/",
      "file docs/README.md",
      "nl -ba extensions/index.ts",
      "ls -la",
      "cat package.json",
      "head -n 50 docs/design.md",
      "tail -n 20 docs/design.md",
      "wc -l docs/design.md",
      "tree -L 2 src",
      "fd -t f .ts src/",
      "find src -name '*.ts'",
      "git status --short",
      "git --no-pager diff --cached",
      "git -C sub diff --cached",
      "git -C sub --no-pager log -n 5 --oneline",
      "git show HEAD --stat",
      "git blame -n docs/README.md",
      "git rev-parse --short HEAD",
      "git ls-files",
      "git describe --tags",
      "git branch --list",
      "git branch --list 'feat/*'",
      "git branch --show-current",
      "node -v",
      "node --version",
      "npm --version",
      "pnpm -v",
      "bun --version",
      "python3 --version",
      "rustc --version",
      "cargo --version",
      "go version",
    ];

    for (const cmd of allowed) {
      const decision = isAllowedReadonlyBash(cmd);
      assert.equal(decision.allowed, true, `Expected allowed for: ${cmd}, got: ${JSON.stringify(decision)}`);
    }
  });

  it("rejects shell escapes, redirections, unquoted pipes, brace expansion, comments, and unclosed quotes", () => {
    const rejected = [
      "",
      "   ",
      'rg "unclosed src/',
      "rg 'unclosed src/",
      "ls | head -n 5",
      "cat a.txt > out.txt",
      "cat a.txt >> out.txt",
      "cat < in.txt",
      "ls; rm -rf /tmp/x",
      "ls && touch a.txt",
      "ls || touch a.txt",
      "ls &",
      "echo $(whoami)",
      'rg "$(whoami)" src/',
      'rg "`whoami`" src/',
      'rg "$HOME" src/',
      "ls\npwd",
      "ls\rpwd",
      "ls \\> out.txt",
      'rg "\\$HOME" src/',
      "rg {--pre,./evil.sh} foo",
      "fd {-x,touch} pwned",
      "find . {-delete,-print}",
      "tree {-o,pwned.txt}",
      "git diff {--output=pwned.txt,--stat}",
      "git branch new-branch # --list",
    ];

    for (const cmd of rejected) {
      const decision = isAllowedReadonlyBash(cmd);
      assert.equal(decision.allowed, false, `Expected rejected for: ${cmd}`);
    }
  });

  it("rejects multipurpose writers, dangerous flags (even after --), interpreters, and local scripts", () => {
    const rejected = [
      "sed -n '1,10p' a.ts",
      "sed -n '1w out.txt' a.ts",
      "sed -i 's/a/b/' a.ts",
      "sort -o out.txt in.txt",
      "uniq in.txt out.txt",
      "tee out.txt",
      "tree -o out.txt",
      "tree -ao out.txt",
      "tree -P -- -o pwned.txt",
      "file -C",
      "file --compile",
      "file -bC",
      "rg --pre ./evil.sh foo",
      "rg --pre=./evil.sh foo",
      "rg --pre-glob '*.md' foo",
      "rg -e -- --pre ./evil.sh src/",
      "rg --hostname-bin=sh foo",
      "rg --hostname-bin /tmp/evil foo",
      "rg -e -- --hostname-bin=sh src/",
      "rg -z foo archive.gz",
      "rg --search-zip foo archive.gz",
      "rg --unknown-flag foo src/",
      "rg -k foo src/",
      "rg -e",
      "rg -rn foo src/",
      "grep --unknown-flag foo src/",
      "grep --color --unknown-flag foo src/",
      "fd -x rm {}",
      "fd --exec rm {}",
      "fd -X rm",
      "fd --exec-batch rm",
      "fd -Hx rm",
      "fd -E -- -x touch pwned.txt",
      "find . -exec rm {} +",
      "find -- . -delete",
      "find -- . -exec touch pwned.txt {} +",
      "find -- . -fprint pwned.txt",
      "find . -execdir rm {} +",
      "find . -ok rm {} ;",
      "find . -delete",
      "find . -fprint out.txt",
      "find . -fls out.txt",
      "git branch new-branch",
      "git branch -D old-branch",
      "git branch --list -f foo",
      "git branch -- --list",
      "git branch -- new-branch --list",
      "git -c core.pager=sh status",
      "git --git-dir=/tmp/x status",
      "git -C",
      "git diff --output=out.patch",
      "git diff -S -- --output=pwned.txt",
      "git show --ext-diff HEAD",
      "git commit -m test",
      "git checkout main",
      "git reset --hard",
      "python3 -c 'print(1)'",
      "node -e 'console.log(1)'",
      "node -v extra",
      "sh -c 'ls'",
      "bash -c 'ls'",
      "./a.sh",
      "/bin/ls",
      "rm -f a.txt",
      "touch a.txt",
    ];

    for (const cmd of rejected) {
      const decision = isAllowedReadonlyBash(cmd);
      assert.equal(decision.allowed, false, `Expected rejected for: ${cmd}`);
    }
  });
});

describe("checkReadonlyToolCall", () => {
  it("enforces plan profile allowlist and rejects write/state/unknown tools", () => {
    assert.equal(checkReadonlyToolCall("read", { path: "a.ts" }, "plan").allowed, true);
    assert.equal(checkReadonlyToolCall("grep", { pattern: "foo" }, "plan").allowed, true);
    assert.equal(checkReadonlyToolCall("find", { pattern: "*.ts" }, "plan").allowed, true);
    assert.equal(checkReadonlyToolCall("ls", {}, "plan").allowed, true);
    assert.equal(checkReadonlyToolCall("web_search", { query: "pi" }, "plan").allowed, true);
    assert.equal(checkReadonlyToolCall("web_fetch", { url: "https://example.com" }, "plan").allowed, true);
    assert.equal(checkReadonlyToolCall("subagent", { agent: "explorer", task: "check" }, "plan").allowed, true);
    assert.equal(checkReadonlyToolCall("bash", { command: 'rg "a|b" src/' }, "plan").allowed, true);

    assert.equal(checkReadonlyToolCall("subagent", { agent: "   " }, "plan").allowed, false);
    assert.equal(checkReadonlyToolCall("bash", { command: "touch x" }, "plan").allowed, false);
    assert.equal(checkReadonlyToolCall("bash", {}, "plan").allowed, false);
    assert.equal(checkReadonlyToolCall("edit", { path: "a.ts" }, "plan").allowed, false);
    assert.equal(checkReadonlyToolCall("write", { path: "a.ts" }, "plan").allowed, false);
    assert.equal(checkReadonlyToolCall("bg_task", { action: "list" }, "plan").allowed, false);
    assert.equal(checkReadonlyToolCall("goal_complete", { summary: "ok" }, "plan").allowed, false);
    assert.equal(checkReadonlyToolCall("unknown_tool", {}, "plan").allowed, false);
  });

  it("enforces subagent-readonly profile strictly (5 tools only)", () => {
    for (const tool of ["read", "grep", "find", "ls", "git_read"]) {
      assert.equal(checkReadonlyToolCall(tool, {}, "subagent-readonly").allowed, true);
    }
    for (const tool of ["bash", "edit", "write", "web_search", "web_fetch", "subagent", "bg_task", "goal_complete", "unknown"]) {
      assert.equal(checkReadonlyToolCall(tool, { command: "ls" }, "subagent-readonly").allowed, false);
    }
  });

  it("fails closed on unknown profile and non-string bash command", () => {
    assert.equal(
      checkReadonlyToolCall("read", { path: "a.ts" }, "unknown" as unknown as "plan").allowed,
      false,
    );
    assert.equal(isAllowedReadonlyBash(null as unknown as string).allowed, false);
  });
});
