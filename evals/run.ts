import { accessSync, constants as fsConstants, statSync } from "node:fs";
import path from "node:path";
import { ALL_CASES, DEFAULT_CASES, EXTENSION_CASES, type CaseReport } from "./cases.ts";

interface CliOptions {
  model: string;
  cases: string[];
  extensions: string[];
  appendSystemPrompt?: string;
  noContextFiles: boolean;
  keepTmp: boolean;
  timeoutMs: number;
  repeat: number;
  listOnly: boolean;
}

const DEFAULT_MODEL = "qoder/qoder-team/dfmodel";

function resolveReadableFile(rawPath: string, flag: string): string {
  const resolved = path.resolve(rawPath);
  try {
    accessSync(resolved, fsConstants.R_OK);
    const st = statSync(resolved);
    if (!st.isFile()) {
      throw new Error(`not a regular file`);
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`${flag} path is not a readable file: ${resolved} (${detail})`);
  }
  return resolved;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    model: DEFAULT_MODEL,
    cases: [],
    extensions: [],
    noContextFiles: false,
    keepTmp: false,
    timeoutMs: 180_000,
    repeat: 1,
    listOnly: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else if (arg === "--list") {
      opts.listOnly = true;
    } else if (arg === "--keep-tmp") {
      opts.keepTmp = true;
    } else if (arg === "--no-context-files" || arg === "-nc") {
      opts.noContextFiles = true;
    } else if (arg === "--model" || arg === "-m") {
      opts.model = requireValue(argv, ++i, arg);
    } else if (arg === "--case" || arg === "-c") {
      opts.cases.push(
        ...requireValue(argv, ++i, arg)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (arg === "--extension" || arg === "-e") {
      const extPath = path.resolve(requireValue(argv, ++i, arg));
      try {
        accessSync(extPath, fsConstants.R_OK);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`${arg} path is not readable: ${extPath} (${detail})`);
      }
      opts.extensions.push(extPath);
    } else if (arg === "--append-system-prompt") {
      opts.appendSystemPrompt = resolveReadableFile(requireValue(argv, ++i, arg), arg);
    } else if (arg === "--timeout") {
      const sec = Number(requireValue(argv, ++i, arg));
      if (!Number.isFinite(sec) || sec <= 0) {
        throw new Error(`Invalid --timeout value: ${sec}`);
      }
      opts.timeoutMs = Math.round(sec * 1000);
    } else if (arg === "--repeat" || arg === "-r") {
      const count = Number(requireValue(argv, ++i, arg));
      if (!Number.isInteger(count) || count < 1) {
        throw new Error(`Invalid ${arg} value: ${count} (must be integer >= 1)`);
      }
      opts.repeat = count;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (!value || value.startsWith("-")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function printHelp(): void {
  console.log(`Usage: node evals/run.ts [options]

Options:
  -m, --model <provider/id>   Target model (default: ${DEFAULT_MODEL})
  -c, --case <id[,id...]>     Run specific case(s) only (repeatable)
  -e, --extension <path>         Load pi extension for A/B comparison (repeatable, resolved to abs path)
  --append-system-prompt <path>  Append a readable prompt file (resolved to abs path)
  -nc, --no-context-files        Disable AGENTS.md/CLAUDE.md discovery (does not disable global APPEND_SYSTEM.md)
  --timeout <seconds>            Per-invocation timeout in seconds (default: 180)
  -r, --repeat <N>               Repeat each selected case N times (default: 1)
  --keep-tmp                  Keep temporary /tmp/pi-eval-* workdirs for inspection
  --list                      List available test cases and exit
  -h, --help                  Show this help
`);
}

function fmtSec(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtCache(r: CaseReport): string {
  const denom = r.usage.input + r.usage.cacheRead;
  if (r.usage.cacheRead === 0) return "0";
  const pct = denom > 0 ? `${((r.usage.cacheRead / denom) * 100).toFixed(0)}%` : "-";
  return `${r.usage.cacheRead} (${pct})`;
}

function printSummary(reports: CaseReport[]): void {
  console.log("\n================ Eval Summary ================");
  const rows = reports.map((r) => ({
    case: r.id,
    status: r.passed ? "PASS" : "FAIL",
    time: fmtSec(r.durationMs),
    turns: r.turns,
    tools: `${r.toolCalls}(err:${r.toolErrors})`,
    edits: `${r.editCalls}(err:${r.editErrors})`,
    input: r.usage.input,
    output: r.usage.output,
    cacheRead: fmtCache(r),
    notes: r.notes.join(", "),
  }));
  console.table(rows);

  const failed = reports.filter((r) => !r.passed);
  if (failed.length > 0) {
    console.log("Failure Details:");
    for (const r of failed) {
      console.log(`\n- [${r.id}] ${r.title}`);
      for (const reason of r.failureReasons) {
        console.log(`  * ${reason}`);
      }
      if (r.keptWorkDir) {
        console.log(`  * workdir: ${r.keptWorkDir}`);
      }
    }
  } else {
    const kept = reports.filter((r) => r.keptWorkDir);
    if (kept.length > 0) {
      console.log("Kept temporary workdirs:");
      for (const r of kept) {
        console.log(`  - ${r.id}: ${r.keptWorkDir}`);
      }
    }
  }

  const passedCount = reports.length - failed.length;
  console.log(`\nResult: ${passedCount}/${reports.length} passed.`);
}

function printRepeatSummary(reports: CaseReport[], repeat: number): void {
  if (repeat <= 1) return;
  const byCase = new Map<string, CaseReport[]>();
  for (const r of reports) {
    const baseId = r.id.replace(/#\d+$/, "");
    const list = byCase.get(baseId) ?? [];
    list.push(r);
    byCase.set(baseId, list);
  }
  console.log("\n============ Repeat Aggregation ============");
  const rows = [...byCase.entries()].map(([id, list]) => {
    const passed = list.filter((r) => r.passed).length;
    const avgMs = list.reduce((a, r) => a + r.durationMs, 0) / list.length;
    const avgTurns = list.reduce((a, r) => a + r.turns, 0) / list.length;
    const totalCost = list.reduce((a, r) => a + r.usage.cost, 0);
    return {
      case: id,
      passRate: `${passed}/${list.length}`,
      avgTime: fmtSec(avgMs),
      avgTurns: avgTurns.toFixed(1),
      totalCost: `$${totalCost.toFixed(4)}`,
    };
  });
  console.table(rows);
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.listOnly) {
    console.log("Default cases:");
    for (const c of DEFAULT_CASES) {
      console.log(`  ${c.id.padEnd(20)} ${c.title}`);
    }
    console.log("Extension cases (opt-in via --case):");
    for (const c of EXTENSION_CASES) {
      console.log(`  ${c.id.padEnd(20)} ${c.title}`);
    }
    return;
  }

  const selected =
    opts.cases.length === 0
      ? [...DEFAULT_CASES]
      : opts.cases.map((id) => {
          const found = ALL_CASES.find((c) => c.id === id);
          if (!found) {
            throw new Error(
              `Unknown case "${id}". Available: ${ALL_CASES.map((c) => c.id).join(", ")}`,
            );
          }
          return found;
        });

  console.log(`Model:      ${opts.model}`);
  console.log(
    `Extensions: ${opts.extensions.length > 0 ? opts.extensions.join(", ") : "(none / bare pi)"}`,
  );
  if (opts.appendSystemPrompt) {
    console.log(`AppendSys:  ${opts.appendSystemPrompt}`);
  }
  if (opts.noContextFiles) {
    console.log(`Context:    disabled (--no-context-files)`);
  }
  console.log(`Cases:      ${selected.map((c) => c.id).join(", ")}`);
  console.log(`Repeat:     ${opts.repeat}`);
  console.log(`Cleanup:    ${opts.keepTmp ? "keep /tmp workdirs" : "auto-delete /tmp workdirs"}`);

  const reports: CaseReport[] = [];
  for (const evalCase of selected) {
    for (let runIdx = 1; runIdx <= opts.repeat; runIdx += 1) {
      const label = opts.repeat > 1 ? `${evalCase.id}#${runIdx}` : evalCase.id;
      console.log(`\n▶ Running [${label}] ${evalCase.title} ...`);
      const report = await evalCase.run({
        model: opts.model,
        extensions: opts.extensions,
        appendSystemPrompt: opts.appendSystemPrompt,
        noContextFiles: opts.noContextFiles,
        keepTmp: opts.keepTmp,
        timeoutMs: opts.timeoutMs,
      });
      if (opts.repeat > 1) {
        report.id = label;
      }
      const tag = report.passed ? "PASS" : "FAIL";
      console.log(
        `  ${tag} (${fmtSec(report.durationMs)}, turns=${report.turns}, tools=${report.toolCalls}, editErr=${report.editErrors})`,
      );
      reports.push(report);
    }
  }

  printSummary(reports);
  printRepeatSummary(reports, opts.repeat);
  if (reports.some((r) => !r.passed)) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
