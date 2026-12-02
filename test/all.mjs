// Lance toute la suite de tests pi-notify (tout en sandbox, l'etat reel n'est jamais touche).
import { execFileSync } from "node:child_process";
const suites = ["test/levels.test.mjs", "test/reply.test.mjs", "test/paths.test.mjs"];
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
console.log(`\n==== suites echouees: ${failed.length ? failed.join(", ") : "aucune"} ====`);
process.exit(failed.length ? 1 : 0);
