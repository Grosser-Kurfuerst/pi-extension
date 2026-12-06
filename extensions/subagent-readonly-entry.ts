import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GIT_READ_TOOL_SCHEMA, runGitRead, type GitReadInput } from "./lib/git-read.ts";
import { registerReadLineNumbers } from "./lib/read-line-numbers.ts";
import { checkReadonlyToolCall } from "./lib/readonly-guard.ts";

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: "git_read",
    label: "git_read",
    description:
      "Run read-only git inspection commands (status, diff, show, log, blame) directly without shell access.",
    promptSnippet: "Inspect git status, diff, show, log, and blame without shell access",
    parameters: GIT_READ_TOOL_SCHEMA as any,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const result = await runGitRead(params as GitReadInput, ctx.cwd, { signal });
      return {
        content: [{ type: "text", text: result.output }],
        details: result,
      };
    },
  });

  pi.on("tool_call", (event) => {
    const decision = checkReadonlyToolCall(
      event.toolName,
      (event.input ?? {}) as Record<string, unknown>,
      "subagent-readonly",
    );
    if (!decision.allowed) {
      return {
        block: true,
        reason: `[subagent-readonly] ${decision.reason}`,
      };
    }
    return undefined;
  });

  registerReadLineNumbers(pi);
}
