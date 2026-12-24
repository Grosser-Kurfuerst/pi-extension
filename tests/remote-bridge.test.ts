import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadBridgeConfig, loadUiConfig } from "../extensions/lib/pi-config.ts";

async function withAgentDir(
  settings: unknown,
  fn: (env: NodeJS.ProcessEnv, agentDir: string) => Promise<void>,
): Promise<void> {
  const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-bridge-cfg-"));
  try {
    if (settings !== undefined) {
      const content = typeof settings === "string" ? settings : JSON.stringify(settings, null, 2);
      await writeFile(path.join(agentDir, "settings.json"), content, "utf8");
    }
    await fn({ ...process.env, PI_CODING_AGENT_DIR: agentDir }, agentDir);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
}

describe("Phase 6a: Pi global bridge config", () => {
  const SECRET = "bridge-secret-token-9981";

  it("loadBridgeConfig defaults autoStart to false, reads explicit booleans, and strips UTF-8 BOM", async () => {
    const cases: Array<{ name: string; settings: unknown; expected: { autoStart: boolean } }> = [
      { name: "missing settings.json", settings: undefined, expected: { autoStart: false } },
      { name: "empty object", settings: {}, expected: { autoStart: false } },
      { name: "missing piKit", settings: { other: 1 }, expected: { autoStart: false } },
      {
        name: "missing piKit.bridge alongside ui/webSearch",
        settings: { piKit: { ui: { bell: false }, webSearch: { provider: "exa" } } },
        expected: { autoStart: false },
      },
      { name: "empty piKit.bridge", settings: { piKit: { bridge: {} } }, expected: { autoStart: false } },
      {
        name: "explicit autoStart false",
        settings: { piKit: { bridge: { autoStart: false } } },
        expected: { autoStart: false },
      },
      {
        name: "explicit autoStart true",
        settings: { piKit: { bridge: { autoStart: true }, ui: { compactTools: false } } },
        expected: { autoStart: true },
      },
      {
        name: "UTF-8 BOM prefixed settings.json",
        settings: "\uFEFF" + JSON.stringify({ piKit: { bridge: { autoStart: true } } }),
        expected: { autoStart: true },
      },
    ];

    for (const c of cases) {
      await withAgentDir(c.settings, async (env) => {
        assert.deepEqual(await loadBridgeConfig(env), c.expected, c.name);
      });
    }
  });

  it("loadBridgeConfig rejects malformed JSON or invalid field types with redacted errors", async () => {
    const invalidCases: Array<{ name: string; settings: unknown; error: RegExp }> = [
      {
        name: "malformed JSON",
        settings: `{ "piKit": { "bridge": { "autoStart": "${SECRET}"`,
        error: /Invalid JSON in Pi config file settings\.json/,
      },
      {
        name: "non-object root",
        settings: [SECRET],
        error: /Pi config file settings\.json must contain a JSON object/,
      },
      {
        name: "non-object piKit",
        settings: { piKit: [SECRET] },
        error: /settings\.json: 'piKit' must be an object/,
      },
      {
        name: "non-object piKit.bridge",
        settings: { piKit: { bridge: SECRET } },
        error: /settings\.json: 'piKit\.bridge' must be an object/,
      },
      {
        name: "string autoStart",
        settings: { piKit: { bridge: { autoStart: SECRET } } },
        error: /piKit\.bridge\.autoStart.*expected a boolean/,
      },
      {
        name: "numeric autoStart",
        settings: { piKit: { bridge: { autoStart: 1 } } },
        error: /piKit\.bridge\.autoStart.*expected a boolean/,
      },
      {
        name: "null autoStart",
        settings: { piKit: { bridge: { autoStart: null } } },
        error: /piKit\.bridge\.autoStart.*expected a boolean/,
      },
    ];

    for (const c of invalidCases) {
      await withAgentDir(c.settings, async (env) => {
        await assert.rejects(
          () => loadBridgeConfig(env),
          (err: unknown) => {
            assert.ok(err instanceof Error, c.name);
            assert.match(err.message, c.error, c.name);
            assert.ok(!err.message.includes(SECRET), `${c.name}: must not leak config value`);
            return true;
          },
        );
      });
    }
  });

  it("ignores project-local .pi/settings.json and preserves loadUiConfig behavior", async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), "pi-bridge-workspace-"));
    const previousCwd = process.cwd();
    try {
      await mkdir(path.join(workDir, ".pi"), { recursive: true });
      await writeFile(
        path.join(workDir, ".pi", "settings.json"),
        JSON.stringify({ piKit: { bridge: { autoStart: true } } }),
        "utf8",
      );
      process.chdir(workDir);

      await withAgentDir({ piKit: { ui: { compactTools: true, bell: false } } }, async (env) => {
        assert.deepEqual(await loadBridgeConfig(env), { autoStart: false });
        assert.deepEqual(await loadUiConfig(env), { compactTools: true, bell: false });
      });

      // Even invalid project-local .pi/settings.json must never affect global bridge config loading.
      await writeFile(path.join(workDir, ".pi", "settings.json"), "{ invalid json", "utf8");
      await withAgentDir({ piKit: { bridge: { autoStart: true } } }, async (env) => {
        assert.deepEqual(await loadBridgeConfig(env), { autoStart: true });
      });
    } finally {
      process.chdir(previousCwd);
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
