// Runs the whole pi-notify test suite (everything in a sandbox, real state is never touched).
import { execFileSync } from "node:child_process";
const suites = ["test/levels.test.mjs", "test/status.test.mjs", "test/reply.test.mjs", "test/paths.test.mjs", "test/cards.test.mjs", "test/judge.test.mjs", "test/watch.test.mjs", "test/buttons.test.mjs", "test/secrets.test.mjs", "test/extension.test.mjs", "test/thread.test.mjs", "test/timeline.test.mjs", "test/setup.test.mjs", "test/serve.test.mjs", "test/store.test.mjs"];
let failed = [];
for (const s of suites) {
  console.log(`\n######## ${s} ########`);
  try {
    process.stdout.write(execFileSync(process.execPath, [s], { encoding: "utf8", maxBuffer: 32e6 }));
  } catch (e) {
    process.stdout.write(e.stdout || "");
    process.stderr.write(e.stderr || "");
    failed.push(s);
  }
}
console.log(`\n==== failed suites: ${failed.length ? failed.join(", ") : "none"} ====`);
process.exit(failed.length ? 1 : 0);
