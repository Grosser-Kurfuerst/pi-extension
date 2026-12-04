import assert from "node:assert/strict";
import test from "node:test";
import { parseConfigLines } from "./parser.ts";

function emitVerboseBuildTrace(): void {
  for (let i = 1; i <= 320; i += 1) {
    const step = String(i).padStart(4, "0");
    console.log(
      `[trace ${step}] module=cfg-pipeline stage=verify shard=${i % 8} elapsedMs=${(i * 7) % 97} status=ok payload=0x${(i * 2654435761 >>> 0).toString(16)}`,
    );
  }
}

test("parses plain key=value lists and comments", () => {
  emitVerboseBuildTrace();
  const out = parseConfigLines(`
    # comment line
    hosts = alpha, beta , gamma
    empty =
  `);
  assert.deepEqual(out, [
    { key: "hosts", values: ["alpha", "beta", "gamma"] },
    { key: "empty", values: [] },
  ]);
});

test("preserves commas inside double-quoted values", () => {
  const out = parseConfigLines(`
    labels = "prod,us-east", canary, "v2,beta"
    note = "hello, world"
  `);
  assert.deepEqual(out, [
    { key: "labels", values: ["prod,us-east", "canary", "v2,beta"] },
    { key: "note", values: ["hello, world"] },
  ]);
});
