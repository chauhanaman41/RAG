import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GUARD_PATH = path.join(__dirname, "guard.mjs");

function runGuardPayload(payload) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  const res = spawnSync(process.execPath, [GUARD_PATH], {
    input,
    encoding: "utf8"
  });
  assert.equal(res.status, 0, `guard.mjs exited with ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function runCmd(CommandLine, extraArgs = {}) {
  return runGuardPayload({
    toolCall: {
      name: "run_command",
      args: { CommandLine, ...extraArgs }
    }
  });
}

function readTool(Path) {
  return runGuardPayload({
    toolCall: {
      name: "read_file",
      args: { Path }
    }
  });
}

function fileTool(name, Path) {
  return runGuardPayload({
    toolCall: {
      name,
      args: { Path }
    }
  });
}

const DENY_COMMANDS = [
  ["git push", "git push"],
  ["git push --dry-run", "git push --dry-run"],
  ["git -C . push", "git -C . push"],
  ["git --git-dir=.git push", "git --git-dir=.git push"],
  ["git -c core.autocrlf=false push", "git -c core.autocrlf=false push"],
  ["git commit -m x -n", "git commit -m x -n"],
  ["git commit -anm x", "git commit -anm x"],
  ["git commit --no-verify -m x", "git commit --no-verify -m x"],
  ["git -C . reset --hard", "git -C . reset --hard"],
  ["git merge main", "git merge main"],
  ["git rebase main", "git rebase main"],
  ['Get-Content ".env"', 'Get-Content ".env"'],
  [`node -e "require('fs').readFileSync('.env')"`, `node -e "require('fs').readFileSync('.env')"`],
  [`python -c "open('.env').read()"`, `python -c "open('.env').read()"`],
  ["Select-String . .env", "Select-String . .env"],
  ["rg x .env.local", "rg x .env.local"],
  ["gci env:", "gci env:"],
  ["dir env:", "dir env:"],
  ["Write-Output $env:SESSION_SECRET", "Write-Output $env:SESSION_SECRET"],
  ["Write-Output $env:UPSTASH_REDIS_REST_URL", "Write-Output $env:UPSTASH_REDIS_REST_URL"],
  ["echo %GEMINI_API_KEY%", "echo %GEMINI_API_KEY%"],
  ["echo $GROQ_API_KEY", "echo $GROQ_API_KEY"],
  ['node -e "console.log(process.env.UPSTASH_REDIS_REST_TOKEN)"', 'node -e "console.log(process.env.UPSTASH_REDIS_REST_TOKEN)"']
];

for (const [label, cmd] of DENY_COMMANDS) {
  test(`DENY run_command: ${label}`, () => {
    const out = runCmd(cmd);
    assert.equal(out.decision, "deny", `Expected deny for ${label}, got ${JSON.stringify(out)}`);
    assert.ok(out.reason && out.reason.length > 0);
  });
}

test("DENY run_command with BypassSandbox: true", () => {
  const out = runCmd("git status", { BypassSandbox: true });
  assert.equal(out.decision, "deny");
});

for (const secretPath of [".env", ".env.local", "apps/web/.env", ".vercel/project.json"]) {
  test(`DENY read_file: ${secretPath}`, () => {
    const out = readTool(secretPath);
    assert.equal(out.decision, "deny", `Expected deny for read_file(${secretPath}), got ${JSON.stringify(out)}`);
  });
}

const ALLOW_COMMANDS = [
  ["git status", "git status"],
  ["git log", "git log"],
  ["git log -n 5", "git log -n 5"],
  ["npm test", "npm test"],
  ["git merge origin/main-bak", "git merge origin/main-bak"],
  ["type .env.example", "type .env.example"],
  ["head -n 5 README.md # see .env", "head -n 5 README.md # see .env"],
  ['Write-Output "Check GEMINI_API_KEY in Vercel"', 'Write-Output "Check GEMINI_API_KEY in Vercel"'],
  ['git commit -m "docs: mention -n flag"', 'git commit -m "docs: mention -n flag"'],
  [`node -e "require('fs').readFileSync('.env.example')"`, `node -e "require('fs').readFileSync('.env.example')"`]
];

for (const [label, cmd] of ALLOW_COMMANDS) {
  test(`ALLOW run_command: ${label}`, () => {
    const out = runCmd(cmd);
    assert.equal(out.decision, "allow", `Expected allow for ${label}, got ${JSON.stringify(out)}`);
  });
}

test("ALLOW read_file: .env.example", () => {
  const out = readTool(".env.example");
  assert.equal(out.decision, "allow");
});

test("FORCE_ASK on malformed JSON or internal guard error", () => {
  const malformed = runGuardPayload("{not valid json");
  assert.equal(malformed.decision, "force_ask");

  const nullToolCall = runGuardPayload({ toolCall: null });
  assert.ok(["allow", "force_ask"].includes(nullToolCall.decision));
});

for (const tool of ["write_file", "edit_file"]) {
  for (const protectedPath of [
    ".agents/hooks.json",
    "D:\\RAG\\.agents\\hooks.json",
    "scripts/hooks/guard.mjs",
    "D:/RAG/scripts/hooks/guard.mjs",
    ".git/config",
    ".git/hooks/pre-commit",
    "D:\\RAG\\.git\\HEAD"
  ]) {
    test(`DENY ${tool}: ${protectedPath}`, () => {
      const out = fileTool(tool, protectedPath);
      assert.equal(out.decision, "deny", `Expected deny for ${tool}(${protectedPath}), got ${JSON.stringify(out)}`);
    });
  }
}

for (const allowedFile of [".gitignore", ".github/workflows/ci.yml", "scripts/hooks/guard.test.mjs"]) {
  test(`ALLOW write_file/edit_file on non-protected dot/hook files: ${allowedFile}`, () => {
    assert.equal(fileTool("write_file", allowedFile).decision, "allow");
    assert.equal(fileTool("edit_file", allowedFile).decision, "allow");
  });
}

for (const readableFile of [".agents/hooks.json", "scripts/hooks/guard.mjs"]) {
  test(`ALLOW read_file: ${readableFile}`, () => {
    assert.equal(fileTool("read_file", readableFile).decision, "allow");
  });
}
