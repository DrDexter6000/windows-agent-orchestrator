#!/usr/bin/env node
// Fake worker: writes a file to simulate worker output, then exits 0.
// Usage: node fake-worker-writefile.cjs <filename> <content>
// With WAO_FAKE_WORKER_RELEASE set in agent.env, exits only once that file exists (30 s at most).
// Writes to process.cwd()/src/<filename> — works inside worktrees.
const fs = require("node:fs");
const path = require("node:path");
const [, , filename, content] = process.argv;
if (filename) {
  const targetDir = path.join(process.cwd(), "src");
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, filename), content || "fake output\n");
}
const release = process.env.WAO_FAKE_WORKER_RELEASE;
const deadline = Date.now() + 30_000;
(function finish() {
  if (!release || fs.existsSync(release) || Date.now() > deadline) process.exit(0);
  setTimeout(finish, 50);
})();
