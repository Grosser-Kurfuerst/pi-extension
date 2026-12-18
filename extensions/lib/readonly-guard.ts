export type ReadonlyProfile = "plan" | "subagent-readonly";

export type ReadonlyDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

export const SUBAGENT_READONLY_TOOLS = ["read", "grep", "find", "ls", "git_read"] as const;
export type SubagentReadonlyTool = (typeof SUBAGENT_READONLY_TOOLS)[number];
export const SUBAGENT_READONLY_TOOL_NAMES = new Set<string>(SUBAGENT_READONLY_TOOLS);

export const PLAN_READONLY_TOOL_NAMES = new Set<string>([
  "read",
  "grep",
  "find",
  "ls",
  "web_search",
  "web_fetch",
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

interface SearchFlagSpec {
  shortBool: ReadonlySet<string>;
  shortValue: ReadonlySet<string>;
  shortNumericAttached: RegExp;
  longBool: ReadonlySet<string>;
  longValue: ReadonlySet<string>;
  longEqOnly?: ReadonlySet<string>;
}

const RG_FLAG_SPEC: SearchFlagSpec = {
  shortBool: new Set<string>([
    "n",
    "N",
    "i",
    "s",
    "S",
    "F",
    "w",
    "x",
    "v",
    "l",
    "L",
    "c",
    "o",
    "H",
    "I",
    "a",
    "q",
    "U",
    "P",
    "u",
    "0",
    "b",
    "p",
    ".",
    "V",
    "h",
  ]),
  shortValue: new Set<string>(["e", "f", "g", "G", "t", "T", "m", "A", "B", "C", "d", "M", "j", "E"]),
  shortNumericAttached: /^-[ABCMdmj]\d+$/,
  longBool: new Set<string>([
    "--line-number",
    "--no-line-number",
    "--with-filename",
    "--no-filename",
    "--files-with-matches",
    "--files-without-match",
    "--files",
    "--count",
    "--count-matches",
    "--ignore-case",
    "--smart-case",
    "--case-sensitive",
    "--fixed-strings",
    "--word-regexp",
    "--line-regexp",
    "--invert-match",
    "--only-matching",
    "--hidden",
    "--no-ignore",
    "--no-ignore-vcs",
    "--no-ignore-dot",
    "--no-ignore-exclude",
    "--no-ignore-files",
    "--no-ignore-global",
    "--no-ignore-parent",
    "--no-heading",
    "--heading",
    "--json",
    "--vimgrep",
    "--stats",
    "--multiline",
    "--multiline-dotall",
    "--pcre2",
    "--follow",
    "--quiet",
    "--text",
    "--byte-offset",
    "--null",
    "--null-data",
    "--passthru",
    "--trim",
    "--column",
    "--no-messages",
    "--no-unicode",
    "--unrestricted",
    "--pretty",
    "--type-list",
    "--no-config",
    "--glob-case-insensitive",
    "--version",
    "--help",
  ]),
  longValue: new Set<string>([
    "--regexp",
    "--file",
    "--glob",
    "--glob-not",
    "--iglob",
    "--type",
    "--type-not",
    "--max-count",
    "--max-depth",
    "--max-columns",
    "--max-filesize",
    "--context",
    "--after-context",
    "--before-context",
    "--threads",
    "--color",
    "--sort",
    "--sortr",
    "--encoding",
  ]),
};

const GREP_FLAG_SPEC: SearchFlagSpec = {
  shortBool: new Set<string>([
    "E",
    "F",
    "G",
    "P",
    "i",
    "w",
    "x",
    "z",
    "s",
    "v",
    "V",
    "b",
    "n",
    "H",
    "h",
    "o",
    "q",
    "a",
    "I",
    "r",
    "R",
    "L",
    "l",
    "c",
    "T",
    "Z",
    "U",
  ]),
  shortValue: new Set<string>(["e", "f", "m", "d", "A", "B", "C"]),
  shortNumericAttached: /^-[ABCm]\d+$/,
  longBool: new Set<string>([
    "--extended-regexp",
    "--fixed-strings",
    "--basic-regexp",
    "--perl-regexp",
    "--ignore-case",
    "--no-ignore-case",
    "--word-regexp",
    "--line-regexp",
    "--null-data",
    "--no-messages",
    "--invert-match",
    "--version",
    "--help",
    "--byte-offset",
    "--line-number",
    "--line-buffered",
    "--with-filename",
    "--no-filename",
    "--only-matching",
    "--quiet",
    "--silent",
    "--text",
    "--recursive",
    "--dereference-recursive",
    "--files-without-match",
    "--files-with-matches",
    "--count",
    "--initial-tab",
    "--null",
    "--no-group-separator",
    "--binary",
    "--color",
    "--colour",
  ]),
  longValue: new Set<string>([
    "--regexp",
    "--file",
    "--max-count",
    "--binary-files",
    "--directories",
    "--include",
    "--exclude",
    "--exclude-dir",
    "--before-context",
    "--after-context",
    "--context",
  ]),
  longEqOnly: new Set<string>(["--color", "--colour"]),
};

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

function validateSearchArgs(cmd: string, args: string[]): ReadonlyDecision {
  const spec = cmd === "rg" ? RG_FLAG_SPEC : GREP_FLAG_SPEC;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith("-") || arg === "-") {
      continue;
    }
    if (arg === "--") {
      // Every prior value flag strictly consumed its argument per binary spec,
      // so an unconsumed `--` terminates option parsing in both rg and grep.
      break;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        const flagName = arg.slice(0, eqIdx);
        if (spec.longValue.has(flagName) || spec.longEqOnly?.has(flagName)) {
          continue;
        }
        return deny(`Disallowed or unknown ${cmd} option '${arg}' in read-only mode.`);
      }
      if (spec.longBool.has(arg)) {
        continue;
      }
      if (spec.longValue.has(arg)) {
        if (i + 1 >= args.length) {
          return deny(`${cmd} option '${arg}' requires a value.`);
        }
        i += 1;
        continue;
      }
      return deny(`Disallowed or unknown ${cmd} option '${arg}' in read-only mode.`);
    }

    // Short flags: exact numeric-attached value flag (e.g. -A3, -B2, -C2, -m5)
    if (spec.shortNumericAttached.test(arg)) {
      continue;
    }

    // Single short value flag (e.g. -e pattern, -g *.ts, -t ts, -A 3)
    if (arg.length === 2 && spec.shortValue.has(arg[1]!)) {
      if (i + 1 >= args.length) {
        return deny(`${cmd} option '${arg}' requires a value.`);
      }
      i += 1;
      continue;
    }

    // Bundled short boolean flags (e.g. -ni, -rnE, -nH)
    let allSafeBool = true;
    for (let j = 1; j < arg.length; j += 1) {
      if (!spec.shortBool.has(arg[j]!)) {
        allSafeBool = false;
        break;
      }
    }
    if (!allSafeBool) {
      return deny(`Disallowed or unknown ${cmd} option '${arg}' in read-only mode.`);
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
    return validateSearchArgs(cmd, args);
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
