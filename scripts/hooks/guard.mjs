// PreToolUse guard for Antigravity. Reads the hook payload from stdin and
// writes a JSON decision to stdout. Deterministic: it runs on every tool call,
// unlike prompt instructions. Cross-platform (Node only).
//
// Contract (Antigravity docs, "Hooks"): input has toolCall.name and toolCall.args;
// output needs { decision, reason? }. Decisions used here: allow, deny, force_ask.

const SECRET_FILE_NAMES = new Set([".env"]);
const SECRET_FILE_PREFIXES = [".env."];
const SAFE_FILE_NAMES = new Set([".env.example"]);
const SECRET_FILE_PATTERNS = [/id_rsa/i, /\.pem$/i, /\.p12$/i, /(^|[\\/])\.vercel([\\/]|$)/i];

const READ_COMMANDS = new Set([
  "cat",
  "type",
  "more",
  "less",
  "head",
  "tail",
  "gc",
  "get-content",
  "bat",
  "strings",
  "base64",
  "xxd",
  "od",
  "hexdump",
  "sort",
  "uniq",
  "wc",
  "cut",
  "tr",
  "jq"
]);

const SEARCH_COMMANDS = new Set([
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "findstr",
  "select-string",
  "sls",
  "awk",
  "sed"
]);

const ENV_LIST_COMMANDS = new Set([
  "get-childitem",
  "gci",
  "dir",
  "ls",
  "get-item",
  "gi",
  "get-content",
  "gc",
  "select-string",
  "sls"
]);

const INTERPRETER_COMMANDS = new Set([
  "node",
  "node.exe",
  "tsx",
  "ts-node",
  "deno",
  "bun",
  "python",
  "python3",
  "py",
  "ruby",
  "perl",
  "pwsh",
  "powershell",
  "powershell.exe"
]);

const SHELL_WRAPPER_COMMANDS = new Set(["sh", "bash", "zsh", "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh"]);
const DOWNLOAD_COMMANDS = new Set(["curl", "wget", "iwr", "invoke-webrequest"]);
const PIPE_INTERPRETERS = new Set(["sh", "bash", "zsh", "iex", "invoke-expression", "node", "python", "python3", "pwsh", "powershell"]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env"
]);

const GIT_COMMIT_VALUE_FLAGS = new Set([
  "-m",
  "--message",
  "-F",
  "--file",
  "-C",
  "--reuse-message",
  "-c",
  "--reedit-message",
  "--author",
  "--date",
  "-t",
  "--template",
  "--cleanup",
  "-u",
  "--untracked-files",
  "--pathspec-from-file"
]);

const SECRET_VAR_PATTERN = "(?:[A-Z0-9_]*(?:_KEY|_TOKEN|_SECRET)|UPSTASH_[A-Z0-9_]*_URL)";
const SECRET_DEREF_PATTERNS = [
  new RegExp(`\\$\\{?env:${SECRET_VAR_PATTERN}\\}?\\b`, "i"),
  new RegExp(`%${SECRET_VAR_PATTERN}%`, "i"),
  new RegExp(`\\$(?:\\{)?${SECRET_VAR_PATTERN}(?:\\})?\\b`, "i"),
  new RegExp(`\\bprocess\\.env\\.${SECRET_VAR_PATTERN}\\b`, "i"),
  new RegExp(`\\bprocess\\.env\\s*\\[\\s*['"\`]${SECRET_VAR_PATTERN}['"\`]\\s*\\]`, "i"),
  new RegExp(`\\bos\\.(?:environ(?:\\.get)?|getenv)\\s*[\\[\\(]\\s*['"]${SECRET_VAR_PATTERN}['"]`, "i")
];

function respond(decision, reason) {
  process.stdout.write(JSON.stringify(reason ? { decision, reason } : { decision }));
}

function baseName(filePath) {
  return String(filePath).split(/[\\/]/).pop().toLowerCase();
}

function cmdName(tokenValue) {
  return baseName(tokenValue).replace(/\.exe$/i, "");
}

function isSecretPath(filePath) {
  const cleaned = String(filePath).trim();
  if (!cleaned) return false;
  const name = baseName(cleaned);
  if (SAFE_FILE_NAMES.has(name)) return false;
  if (SECRET_FILE_NAMES.has(name)) return true;
  if (SECRET_FILE_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  return SECRET_FILE_PATTERNS.some((pattern) => pattern.test(cleaned));
}

function containsSecretFileRef(codeText) {
  const envMatches = String(codeText).matchAll(/(?:^|[^.\w/-])(\.env(?:\.[a-z0-9_.-]+)?)(?![\w.-])/gi);
  for (const m of envMatches) {
    if (isSecretPath(m[1])) return true;
  }
  return SECRET_FILE_PATTERNS.some((pattern) => pattern.test(String(codeText)));
}

function isMainBranchRef(arg) {
  return /(?:^|[/:])main$/i.test(String(arg).trim());
}

/**
 * Splits a shell command line into command segments separated by ;, &&, ||, |, &, or newline.
 * Unquoted # comments (at line start or after whitespace/separators) are stripped so comments
 * do not trigger file-read or branch rules, while # inside quotes is preserved.
 */
function parseCommandSegments(commandLine) {
  const s = String(commandLine);
  const segments = [];
  let tokens = [];
  let buf = "";
  let inBuf = false;
  let bufQuoted = false;
  let quote = null;
  let pendingPipe = false;

  const flushToken = () => {
    if (inBuf) {
      tokens.push({ value: buf, quoted: bufQuoted });
      buf = "";
      inBuf = false;
      bufQuoted = false;
    }
  };

  const flushSegment = (isPipe) => {
    flushToken();
    if (tokens.length > 0) {
      segments.push({ tokens, pipedFromPrev: pendingPipe });
    }
    tokens = [];
    pendingPipe = isPipe;
  };

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];

    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < s.length) {
        const next = s[i + 1];
        if (next === '"' || next === "\\") {
          buf += next;
          i++;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      buf += ch;
      continue;
    }

    // Unquoted shell comment
    if (ch === "#") {
      const prev = i > 0 ? s[i - 1] : "\n";
      if (!inBuf && /[\s;|&(\n\r]/.test(prev)) {
        while (i < s.length && s[i] !== "\n") i++;
        flushSegment(false);
        continue;
      }
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inBuf = true;
      bufQuoted = true;
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      flushSegment(false);
      continue;
    }

    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }

    if (ch === ";") {
      flushSegment(false);
      continue;
    }

    if (ch === "|") {
      if (s[i + 1] === "|") {
        i++;
        flushSegment(false);
      } else {
        flushSegment(true);
      }
      continue;
    }

    if (ch === "&") {
      if (s[i + 1] === "&") i++;
      flushSegment(false);
      continue;
    }

    inBuf = true;
    buf += ch;
  }

  flushSegment(false);
  return segments;
}

/** Reconstructs unquoted-comment-stripped command text while preserving quoted strings. */
function stripUnquotedComments(commandLine) {
  const s = String(commandLine);
  let out = "";
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      out += ch;
      if (quote === '"' && ch === "\\" && i + 1 < s.length) {
        out += s[i + 1];
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "#") {
      const prev = i > 0 ? s[i - 1] : "\n";
      if (/[\s;|&(\n\r]/.test(prev)) {
        while (i < s.length && s[i] !== "\n") i++;
        if (i < s.length) out += "\n";
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function checkGitTokens(tokens) {
  let idx = 1;
  while (idx < tokens.length) {
    const tok = tokens[idx].value;
    if (tok === "--") {
      idx++;
      break;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
      idx += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      idx++;
      continue;
    }
    break;
  }

  if (idx >= tokens.length) return null;
  const sub = tokens[idx].value.toLowerCase();
  const args = tokens.slice(idx + 1).map((t) => t.value);

  if (sub === "push") {
    return ["deny", "Pushing is done by the owner."];
  }
  if (sub === "reset" && args.includes("--hard")) {
    return ["deny", "Destructive reset is not allowed."];
  }
  if (sub === "clean" && args.some((a) => /^-[a-z]*f/i.test(a) || a === "--force")) {
    return ["deny", "git clean -f can delete untracked work."];
  }
  if (sub === "branch") {
    const hasForceDelete = args.some((a) => a === "-D");
    if (hasForceDelete && args.some(isMainBranchRef)) {
      return ["deny", "Never delete main."];
    }
  }
  if (sub === "commit") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "--no-verify" || /^-[a-z]*n[a-z]*$/i.test(a)) {
        return ["deny", "Do not bypass commit checks."];
      }
      if (GIT_COMMIT_VALUE_FLAGS.has(a) || /^-[a-z]*[mFCt]$/i.test(a)) {
        i++;
        continue;
      }
    }
  }
  if (sub === "merge" || sub === "rebase") {
    if (args.some(isMainBranchRef)) {
      return ["deny", "Merging into or rebasing onto main is done by the owner."];
    }
  }
  return null;
}

function checkSegment(seg, prevSeg, depth) {
  const tokens = seg.tokens;
  if (tokens.length === 0) return null;
  const head = cmdName(tokens[0].value);
  const args = tokens.slice(1).map((t) => t.value);

  if (seg.pipedFromPrev && prevSeg && prevSeg.tokens.length > 0) {
    const prevHead = cmdName(prevSeg.tokens[0].value);
    if (DOWNLOAD_COMMANDS.has(prevHead) && PIPE_INTERPRETERS.has(head)) {
      return ["deny", "Piping downloads into an interpreter is not allowed."];
    }
  }

  if (head === "git") {
    const gitRes = checkGitTokens(tokens);
    if (gitRes) return gitRes;
  }

  if (head === "sudo") {
    return ["deny", "Elevated privileges are not allowed."];
  }

  if (head === "vercel" || ((head === "npx" || head === "bunx" || head === "pnpm" || head === "yarn") && args[0]?.toLowerCase() === "vercel")) {
    return ["deny", "Deploys and environment changes are done by the owner."];
  }

  if ((head === "npm" || head === "pnpm" || head === "yarn") && args.some((a) => a.toLowerCase() === "publish")) {
    return ["deny", "Publishing is not allowed."];
  }

  if (head === "rm") {
    const hasRecursive = args.some((a) => /^-[a-z]*r/i.test(a) || a === "--recursive" || /^-recurse$/i.test(a));
    const hasForce = args.some((a) => /^-[a-z]*f/i.test(a) || a === "--force");
    if (hasRecursive && hasForce) {
      return ["deny", "Recursive force delete is not allowed."];
    }
  }

  if ((head === "rmdir" || head === "rd") && args.some((a) => /^\/s$/i.test(a))) {
    return ["deny", "Recursive delete is not allowed."];
  }
  if ((head === "del" || head === "erase") && args.some((a) => /^\/[a-z]*s$/i.test(a))) {
    return ["deny", "Recursive delete is not allowed."];
  }
  if ((head === "remove-item" || head === "ri") && args.some((a) => /^-recurse$/i.test(a))) {
    return ["deny", "Recursive delete is not allowed."];
  }

  if (head === "printenv") {
    return ["deny", "Listing the environment can expose secrets."];
  }
  if (head === "env" && (args.length === 0 || args.every((a) => a.startsWith("-")))) {
    return ["deny", "Listing the environment can expose secrets."];
  }
  if (ENV_LIST_COMMANDS.has(head) && args.some((a) => /^env:/i.test(a))) {
    return ["deny", "Listing the environment can expose secrets."];
  }

  // Check input redirection (< .env or <.env)
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "<" && i + 1 < args.length && isSecretPath(args[i + 1])) {
      return ["deny", "Reading env files is not allowed."];
    }
    if (a.startsWith("<") && a.length > 1 && isSecretPath(a.slice(1))) {
      return ["deny", "Reading env files is not allowed."];
    }
  }

  if (READ_COMMANDS.has(head)) {
    const readValueFlags = new Set(["-n", "-c", "-lines", "-bytes", "-totalcount", "-tail", "-encoding", "-delimiter", "-d", "-f"]);
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "-Path" || a === "-LiteralPath" || a === "--file") {
        if (i + 1 < args.length && isSecretPath(args[i + 1])) {
          return ["deny", "Reading env files is not allowed."];
        }
        i++;
        continue;
      }
      if (readValueFlags.has(a.toLowerCase())) {
        i++;
        continue;
      }
      if (a.includes("=") && (a.startsWith("-") || a.startsWith("--"))) {
        const val = a.slice(a.indexOf("=") + 1);
        if (isSecretPath(val)) return ["deny", "Reading env files is not allowed."];
        continue;
      }
      if (a.startsWith("-")) continue;
      if (isSecretPath(a)) {
        return ["deny", "Reading env files is not allowed."];
      }
    }
  }

  if (SEARCH_COMMANDS.has(head)) {
    const patternFlags = new Set(["-e", "--regexp", "-pattern", "-f", "--file"]);
    const valueFlags = new Set(["-m", "--max-count", "-A", "-B", "-C", "--context", "-g", "--glob", "-t", "--type", "-encoding"]);
    let sawPattern = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      const lower = a.toLowerCase();
      if (lower === "-path" || lower === "-literalpath" || lower === "--file" || lower === "-f") {
        if (i + 1 < args.length && isSecretPath(args[i + 1])) {
          return ["deny", "Reading env files is not allowed."];
        }
        i++;
        continue;
      }
      if (patternFlags.has(lower)) {
        sawPattern = true;
        i++;
        continue;
      }
      if (valueFlags.has(lower)) {
        i++;
        continue;
      }
      if (a.startsWith("-")) continue;
      if (!sawPattern) {
        sawPattern = true;
        continue;
      }
      if (isSecretPath(a)) {
        return ["deny", "Reading env files is not allowed."];
      }
    }
  }

  if (INTERPRETER_COMMANDS.has(head)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (/^-(?:e|p|pe|c|command)$/i.test(a) || /^--(?:eval|print)$/i.test(a)) {
        if (i + 1 < args.length && containsSecretFileRef(args[i + 1])) {
          return ["deny", "Reading env files is not allowed."];
        }
        i++;
        continue;
      }
      if (/^--(?:eval|print)=/i.test(a)) {
        const val = a.slice(a.indexOf("=") + 1);
        if (containsSecretFileRef(val)) {
          return ["deny", "Reading env files is not allowed."];
        }
        continue;
      }
      if (!a.startsWith("-") && isSecretPath(a)) {
        return ["deny", "Reading env files is not allowed."];
      }
    }
  }

  if (depth < 2 && SHELL_WRAPPER_COMMANDS.has(head)) {
    for (let i = 0; i < args.length; i++) {
      if (/^(?:-c|\/c|-command)$/i.test(args[i]) && i + 1 < args.length) {
        const innerRes = checkCommandLine(args[i + 1], depth + 1);
        if (innerRes) return innerRes;
      }
    }
  }

  return null;
}

function checkCommandLine(commandLine, depth = 0) {
  const commentFree = stripUnquotedComments(commandLine);
  for (const pat of SECRET_DEREF_PATTERNS) {
    if (pat.test(commentFree)) {
      return ["deny", "Printing secret variables is not allowed."];
    }
  }
  if (/GetEnvironmentVariables\s*\(/i.test(commentFree)) {
    return ["deny", "Listing the environment can expose secrets."];
  }

  const segments = parseCommandSegments(commandLine);
  for (let i = 0; i < segments.length; i++) {
    const res = checkSegment(segments[i], i > 0 ? segments[i - 1] : null, depth);
    if (res) return res;
  }
  return null;
}

const PROTECTED_WRITE_PATTERNS = [
  /(^|\/)\.agents\/hooks\.json$/i,
  /(^|\/)scripts\/hooks\/guard\.mjs$/i,
  /(^|\/)\.git(\/|$)/i
];

function isProtectedWritePath(filePath) {
  const norm = String(filePath).trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!norm) return false;
  return PROTECTED_WRITE_PATTERNS.some((pattern) => pattern.test(norm));
}

function decide(toolCall) {
  const name = toolCall?.name ?? "";
  const args = toolCall?.args ?? {};

  if (name === "run_command") {
    const commandLine = String(args.CommandLine ?? "");
    if (args.BypassSandbox === true) {
      return ["deny", "Bypassing the sandbox is not allowed. Report what you need instead."];
    }
    const denied = checkCommandLine(commandLine);
    return denied ?? ["allow"];
  }

  if (["read_file", "write_file", "edit_file"].includes(name)) {
    const filePath = String(args.Path ?? "");
    if (filePath && isSecretPath(filePath)) {
      return ["deny", "Secret files are off limits. Refer to env vars by name only."];
    }
    if ((name === "write_file" || name === "edit_file") && filePath && isProtectedWritePath(filePath)) {
      return ["deny", "Modifying hook guards or .git internals is not allowed."];
    }
    return ["allow"];
  }

  return ["allow"];
}

async function main() {
  try {
    let raw = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) raw += chunk;
    const payload = JSON.parse(raw);
    const [decision, reason] = decide(payload?.toolCall);
    respond(decision, reason);
  } catch {
    // Any internal or parse error must fail soft to human confirmation, never brick the agent.
    respond("force_ask", "Guard could not inspect the tool call; confirm manually.");
  }
}

void main();
