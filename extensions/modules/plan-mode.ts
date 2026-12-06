import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkReadonlyToolCall } from "../lib/readonly-guard.ts";
import type { RuntimeState } from "../lib/runtime-state.ts";

export const PLAN_MODE_ENTRY_TYPE = "plan-mode";
export const PLAN_MODE_HINT_TYPE = "plan-mode-hint";
export const PLAN_MODE_STATUS_KEY = "plan";

export interface PlanModeEntryData {
  active: boolean;
}

export function restorePlanState(entries: readonly unknown[], state: RuntimeState): boolean {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i] as
      | { type?: unknown; customType?: unknown; data?: { active?: unknown } }
      | undefined;
    if (entry && entry.type === "custom" && entry.customType === PLAN_MODE_ENTRY_TYPE) {
      const active = Boolean(entry.data?.active);
      state.plan.active = active;
      return active;
    }
  }
  state.plan.active = false;
  return false;
}

export function refreshPlanStatus(state: RuntimeState, ctx?: ExtensionContext): void {
  if (!ctx?.hasUI) return;
  ctx.ui.setStatus(PLAN_MODE_STATUS_KEY, state.plan.active ? "PLAN (read-only)" : undefined);
}

export function registerPlanMode(
  pi: ExtensionAPI,
  state: RuntimeState,
): { refreshStatus: (ctx?: ExtensionContext) => void } {
  const refreshStatus = (ctx?: ExtensionContext) => refreshPlanStatus(state, ctx);

  pi.registerCommand("plan", {
    description: "Toggle or configure read-only /plan mode (/plan [on|off|status])",
    handler: async (args, ctx) => {
      const normalized = args.trim().toLowerCase();

      if (normalized === "status") {
        if (ctx.hasUI) {
          ctx.ui.notify(
            state.plan.active ? "Plan mode is ON (read-only)." : "Plan mode is OFF.",
            "info",
          );
        }
        return;
      }

      let nextActive: boolean;
      if (normalized === "") {
        nextActive = !state.plan.active;
      } else if (normalized === "on") {
        nextActive = true;
      } else if (normalized === "off") {
        nextActive = false;
      } else {
        if (ctx.hasUI) {
          ctx.ui.notify("Usage: /plan [on|off|status]", "warning");
        }
        return;
      }

      if (nextActive && state.goal.active) {
        if (ctx.hasUI) {
          ctx.ui.notify(
            "Cannot enable /plan while /goal is active. Run /goal stop first.",
            "warning",
          );
        }
        return;
      }

      if (nextActive !== state.plan.active) {
        state.plan.active = nextActive;
        pi.appendEntry<PlanModeEntryData>(PLAN_MODE_ENTRY_TYPE, { active: nextActive });
      }
      refreshStatus(ctx);

      if (ctx.hasUI) {
        const hasConversation = ctx.sessionManager
          .getBranch()
          .some((e) => {
            const entry = e as { type?: unknown; message?: { role?: unknown } };
            return (
              entry.type === "message" &&
              (entry.message?.role === "user" || entry.message?.role === "assistant")
            );
          });
        const persistenceNote =
          nextActive && !hasConversation
            ? " (Note: in a new session, /plan state persists to disk once the first message is sent.)"
            : "";
        ctx.ui.notify(
          nextActive
            ? `Plan mode enabled (read-only). Write tools and mutating commands are blocked.${persistenceNote}`
            : "Plan mode disabled. Full tool access restored.",
          "info",
        );
      }
    },
  });

  pi.on("tool_call", (event) => {
    if (!state.plan.active) return undefined;
    const input =
      event.input && typeof event.input === "object"
        ? (event.input as Record<string, unknown>)
        : {};
    const decision = checkReadonlyToolCall(event.toolName, input, "plan");
    if (!decision.allowed) {
      return {
        block: true,
        reason: `[plan-mode] ${decision.reason}`,
      };
    }
    return undefined;
  });

  pi.on("before_agent_start", (event) => {
    if (!state.plan.active || event.messageType !== "user") {
      return undefined;
    }
    return {
      message: {
        customType: PLAN_MODE_HINT_TYPE,
        content:
          "[plan-mode] Read-only planning mode is active. Inspect files and propose plans only; do not modify files or execute mutating commands.",
        display: false,
      },
    };
  });

  return { refreshStatus };
}
