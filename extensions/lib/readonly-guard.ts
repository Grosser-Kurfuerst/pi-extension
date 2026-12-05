export type ReadonlyProfile = "plan" | "subagent-readonly";

export type ReadonlyDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

export const SUBAGENT_READONLY_TOOL_NAMES = new Set<string>([
  "read",
  "grep",
  "find",
  "ls",
  "git_read",
]);

export const PLAN_READONLY_TOOL_NAMES = new Set<string>([
  "read",
  "grep",
  "find",
  "ls",
  "web_search",
  "subagent",
  "bash",
]);

const PURE_READ_COMMANDS = new Set<string>([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "nl",
  "wc",
  "stat",
  "du",
  "df",
  "uname",
  "which",
  "type",
  "realpath",
  "dirname",
  "basename",
  "diff",
]);

const SEARCH_COMMANDS = new Set<string>(["rg", "grep", "egrep", "fgrep"]);

const GIT_READONLY_SUBCOMMANDS = new Set<string>([
  "status",
  "diff",
  "log",
  "show",
  "blame",
  "rev-parse",
  "ls-files",
  "describe",
]);

const GIT_BRANCH_LIST_READONLY_FLAGS = new Set<string>([
  "--list",
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "--no-color",
  "--color",
  "--no-abbrev",
  "--abbrev",
]);

const EXACT_VERSION_COMMANDS = new Set<string>([
  "node -v",
  "node --version",
  "npm -v",
  "npm --version",
  "pnpm -v",
  "pnpm --version",
  "bun -v",
  "bun --version",
  "python3 --version",
  "rustc --version",
  "cargo --version",
  "go version",
]);

const UNQUOTED_FORBIDDEN_CHARS = new Set<string>([
  ">",
  "<",
  "|",
  ";",
  "&",
  "`",
  "$",
  "\\",
  "(",
  ")",
  "{",
  "}",
  "#",
]);

const SAFE_DOUBLE_QUOTE_REGEX_ESCAPES = new Set<string>([
  "|",
  ".",
  "+",
  "?",
  "*",
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  "^",
  "w",
  "W",
  "d",
  "D",
  "s",
  "S",
  "b",
  "B",
  "n",
  "t",
  "r",
]);

function deny(reason: string): ReadonlyDecision {
  return { allowed: false, reason };
}

function tokenizeSimpleShell(command: string): { ok: true; tokens: string[] } | { ok: false; reason: string } {
  if (/[\n\r\0]/.test(command)) {
    return { ok: false, reason: "Multi-line or NUL-containing bash commands are not allowed in read-only mode." };
  }

  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Empty bash command is not allowed." };
  }

  const tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;

    if (quote === null) {
      if (ch === " " || ch === "\t") {
        if (hasToken) {
          tokens.push(current);
          current = "";
          hasToken = false;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        hasToken = true;
        continue;
      }
      if (UNQUOTED_FORBIDDEN_CHARS.has(ch)) {
        return {
          ok: false,
          reason: `Shell operator or expansion '${ch}' is not allowed in read-only mode.`,
        };
      }
      current += ch;
      hasToken = true;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    // Inside double quotes: forbid command substitution and variable expansion.
    if (ch === "`" || ch === "$") {
      return {
        ok: false,
        reason: `Double-quoted expansion '${ch}' is not allowed in read-only mode.`,
      };
    }
    if (ch === "\\") {
      const next = trimmed[i + 1];
      if (next === undefined) {
        return { ok: false, reason: "Unclosed quote or trailing backslash in bash command." };
      }
      if (next === '"' || next === "\\") {
        current += next;
        i += 1;
        continue;
      }
      if (SAFE_DOUBLE_QUOTE_REGEX_ESCAPES.has(next)) {
        current += `\\${next}`;
        i += 1;
        continue;
      }
      return {
        ok: false,
        reason: `Unsupported escape sequence '\\${next}' inside double quotes in read-only mode.`,
      };
    }
    if (ch === '"') {
      quote = null;
      continue;
    }
    current += ch;
  }

  if (quote !== null) {
    return { ok: false, reason: "Unclosed quote in bash command." };
  }
  if (hasToken) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    return { ok: false, reason: "Empty bash command is not allowed." };
  }
  return { ok: true, tokens };
}

function validateGitArgs(args: string[]): ReadonlyDecision {
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "--no-pager") {
      i += 1;
      continue;
    }
    if (arg === "-C") {
      const dir = args[i + 1];
      if (!dir || dir.length === 0) {
        return deny("git -C requires a non-empty directory argument.");
      }
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      return deny(`Disallowed git global option '${arg}' in read-only mode.`);
    }
    break;
  }

  const subcommand = args[i];
  if (!subcommand) {
    return deny("Missing git subcommand in read-only mode.");
  }
  const subArgs = args.slice(i + 1);

  if (subcommand === "branch") {
    if (subArgs.length === 1 && subArgs[0] === "--show-current") {
      return { allowed: true };
    }
    let sawList = false;
    let sawDoubleDash = false;
    for (const arg of subArgs) {
      if (!sawDoubleDash && arg === "--") {
        if (!sawList) {
          return deny("git branch '--list' must appear before '--' in read-only mode.");
        }
        sawDoubleDash = true;
        continue;
      }
      if (!sawDoubleDash && arg === "--list") {
        sawList = true;
        continue;
      }
      if (!sawDoubleDash && arg.startsWith("-")) {
        if (
          GIT_BRANCH_LIST_READONLY_FLAGS.has(arg) ||
          arg.startsWith("--format=") ||
          arg.startsWith("--sort=") ||
          arg.startsWith("--color=")
        ) {
          continue;
        }
        return deny(`Disallowed git branch option '${arg}' in read-only mode.`);
      }
    }
    if (!sawList) {
      return deny("git branch in read-only mode requires '--list' or '--show-current'.");
    }
    return { allowed: true };
  }

  if (!GIT_READONLY_SUBCOMMANDS.has(subcommand)) {
    return deny(`Disallowed git subcommand '${subcommand}' in read-only mode.`);
  }

  // Block file-writing output flags and external diff helpers anywhere in subArgs (fail-closed).
  for (const arg of subArgs) {
    if (arg === "--output" || arg.startsWith("--output=") || arg === "--ext-diff") {
      return deny(`Disallowed git ${subcommand} option '${arg}' in read-only mode.`);
    }
  }

  return { allowed: true };
}

function validateReadonlyTokens(tokens: string[]): ReadonlyDecision {
  const [cmd, ...args] = tokens;
  if (!cmd || cmd.includes("/")) {
    return deny(`Command '${cmd ?? ""}' is not allowed in read-only mode.`);
  }

  if (tokens.length === 2 && EXACT_VERSION_COMMANDS.has(`${cmd} ${args[0]}`)) {
    return { allowed: true };
  }

  if (PURE_READ_COMMANDS.has(cmd)) {
    return { allowed: true };
  }

  if (cmd === "file") {
    for (const arg of args) {
      if (arg === "-C" || arg === "--compile" || /^-[^-]*C/.test(arg)) {
        return deny(`Disallowed file option '${arg}' in read-only mode.`);
      }
    }
    return { allowed: true };
  }

  if (cmd === "tree") {
    for (const arg of args) {
      if (arg === "-o" || arg === "--output" || arg.startsWith("--output=") || /^-[^-]*o/.test(arg)) {
        return deny(`Disallowed tree option '${arg}' in read-only mode.`);
      }
    }
    return { allowed: true };
  }

  if (SEARCH_COMMANDS.has(cmd)) {
    for (const arg of args) {
      if (
        arg === "--pre" ||
        arg.startsWith("--pre=") ||
        arg === "--pre-glob" ||
        arg.startsWith("--pre-glob=")
      ) {
        return deny(`Disallowed ${cmd} option '${arg}' in read-only mode.`);
      }
    }
    return { allowed: true };
  }

  if (cmd === "fd") {
    for (const arg of args) {
      if (
        arg === "-x" ||
        arg === "-X" ||
        arg === "--exec" ||
        arg.startsWith("--exec=") ||
        arg === "--exec-batch" ||
        arg.startsWith("--exec-batch=") ||
        /^-[^-]*[xX]/.test(arg)
      ) {
        return deny(`Disallowed fd option '${arg}' in read-only mode.`);
      }
    }
    return { allowed: true };
  }

  if (cmd === "find") {
    for (const arg of args) {
      if (
        arg === "-exec" ||
        arg === "--exec" ||
        arg === "-execdir" ||
        arg === "-ok" ||
        arg === "-okdir" ||
        arg === "-delete" ||
        arg === "-fprint" ||
        arg === "-fprint0" ||
        arg === "-fprintf" ||
        arg === "-fls" ||
        arg.startsWith("-fprint")
      ) {
        return deny(`Disallowed find action '${arg}' in read-only mode.`);
      }
    }
    return { allowed: true };
  }

  if (cmd === "git") {
    return validateGitArgs(args);
  }

  return deny(`Command '${cmd}' is not in the read-only bash allowlist.`);
}

export function isAllowedReadonlyBash(command: string): ReadonlyDecision {
  if (typeof command !== "string") {
    return deny("Bash command must be a string.");
  }
  const tokenized = tokenizeSimpleShell(command);
  if (!tokenized.ok) {
    return deny(tokenized.reason);
  }
  return validateReadonlyTokens(tokenized.tokens);
}

export function checkReadonlyToolCall(
  toolName: string,
  input: Record<string, unknown>,
  profile: ReadonlyProfile,
): ReadonlyDecision {
  if (profile === "subagent-readonly") {
    if (SUBAGENT_READONLY_TOOL_NAMES.has(toolName)) {
      return { allowed: true };
    }
    return deny(`Tool '${toolName}' is not allowed in subagent-readonly profile.`);
  }

  if (profile !== "plan") {
    return deny(`Unknown readonly profile '${String(profile)}'.`);
  }

  if (!PLAN_READONLY_TOOL_NAMES.has(toolName)) {
    return deny(`Tool '${toolName}' is not allowed in /plan read-only mode.`);
  }

  if (toolName === "subagent") {
    const agent = input?.agent;
    if (typeof agent !== "string" || agent.trim().length === 0) {
      return deny("subagent call in /plan mode requires a non-empty 'agent' name.");
    }
    return { allowed: true };
  }

  if (toolName === "bash") {
    const command = input?.command;
    if (typeof command !== "string" || command.trim().length === 0) {
      return deny("bash call in /plan mode requires a non-empty 'command' string.");
    }
    return isAllowedReadonlyBash(command);
  }

  return { allowed: true };
}
