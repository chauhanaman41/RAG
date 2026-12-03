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

/** Shell patterns that are always blocked. Each entry: [regex, reason]. */
const BLOCKED_COMMANDS = [
  [/\bgit\s+push\b/i, "Pushing is done by the owner."],
  [/\bgit\s+reset\s+--hard\b/i, "Destructive reset is not allowed."],
  [/\bgit\s+clean\s+-[a-z]*f/i, "git clean -f can delete untracked work."],
  [/\bgit\s+branch\s+-D\s+main\b/i, "Never delete main."],
  [/\bgit\s+commit\b[^;&|]*--no-verify/i, "Do not bypass commit checks."],
  [/\bgit\s+(merge|rebase)\b[^;&|]*\bmain\b/i, "Merging into or rebasing onto main is done by the owner."],
  [/\bnpm\s+publish\b/i, "Publishing is not allowed."],
  [/\bsudo\b/i, "Elevated privileges are not allowed."],
  [/\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r/i, "Recursive force delete is not allowed."],
  [/\b(rmdir|rd)\s+\/s\b|\bdel\s+\/[a-z]*s\b/i, "Recursive delete is not allowed."],
  [/Remove-Item\b[^;&|]*-Recurse/i, "Recursive delete is not allowed."],
  [/\b(vercel|npx\s+vercel)\b/i, "Deploys and environment changes are done by the owner."],
  [/\b(curl|wget|iwr|Invoke-WebRequest)\b[^|]*\|\s*(sh|bash|zsh|iex|node|python)/i, "Piping downloads into an interpreter is not allowed."],
  [/\b(cat|type|more|less|head|tail|Get-Content|gc)\b[^|;&]*\.env(?!\.example)(\.[\w.-]+)?\b/i, "Reading env files is not allowed."],
  [/\b(printenv|Get-ChildItem\s+Env:)/i, "Listing the environment can expose secrets."],
  [/(^|[;&|]\s*)env\s*($|[|;&])/i, "Listing the environment can expose secrets."],
  [/\b(echo|printf|Write-Host|Write-Output)\b[^;&|]*(_KEY|_TOKEN|_SECRET)\b/i, "Printing secret variables is not allowed."],
];

function respond(decision, reason) {
  process.stdout.write(JSON.stringify(reason ? { decision, reason } : { decision }));
}

function baseName(path) {
  return String(path).split(/[\\/]/).pop().toLowerCase();
}

function isSecretPath(path) {
  const name = baseName(path);
  if (SAFE_FILE_NAMES.has(name)) return false;
  if (SECRET_FILE_NAMES.has(name)) return true;
  if (SECRET_FILE_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  return SECRET_FILE_PATTERNS.some((pattern) => pattern.test(String(path)));
}

function decide(toolCall) {
  const name = toolCall?.name ?? "";
  const args = toolCall?.args ?? {};

  if (name === "run_command") {
    const commandLine = String(args.CommandLine ?? "");
    if (args.BypassSandbox === true) {
      return ["deny", "Bypassing the sandbox is not allowed. Report what you need instead."];
    }
    for (const [pattern, reason] of BLOCKED_COMMANDS) {
      if (pattern.test(commandLine)) return ["deny", reason];
    }
    return ["allow"];
  }

  if (["read_file", "write_file", "edit_file"].includes(name)) {
    const path = String(args.Path ?? "");
    if (path && isSecretPath(path)) {
      return ["deny", "Secret files are off limits. Refer to env vars by name only."];
    }
    return ["allow"];
  }

  return ["allow"];
}

let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;

try {
  const payload = JSON.parse(raw);
  const [decision, reason] = decide(payload.toolCall);
  respond(decision, reason);
} catch {
  // Unreadable payload: ask the human rather than silently allowing or bricking the agent.
  respond("force_ask", "Guard could not parse the tool call; confirm manually.");
}
