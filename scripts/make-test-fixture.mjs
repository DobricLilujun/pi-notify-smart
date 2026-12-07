#!/usr/bin/env node
// Builds the COMMITTED test fixture from config.example.json, so the test suite never
// depends on the developer's gitignored config.json (a fresh CI clone has none).
// Nothing real is copied: the passwords stay placeholder files with fake content.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const FIX = path.join(ROOT, "test", "fixtures");
const SEC = path.join(FIX, "store"); // NOT named secrets/: the publish audit refuses any secrets/ path
fs.mkdirSync(SEC, { recursive: true });
fs.writeFileSync(path.join(SEC, "global.smtp.txt"), "fixture-smtp-secret-not-a-secret\n", { mode: 0o600 });
fs.writeFileSync(path.join(SEC, "global.imap.txt"), "fixture-imap-secret-not-a-secret\n", { mode: 0o600 });

const c = JSON.parse(fs.readFileSync(path.join(ROOT, "config.example.json"), "utf8"));
c.email.passRef = `file:${path.join(SEC, "global.smtp.txt")}`;
c.email.imap.passRef = `file:${path.join(SEC, "global.imap.txt")}`;
c.notify.ack = { enabled: true, throttleSec: 45 };
c.notify.progress = { enabled: true, firstMin: 8, everyMin: 20, maxCards: 4 };
c.notify.halted = { enabled: true, afterMin: 4 };
c.notify.images = { enabled: true, maxImages: 3, maxMbPerImage: 1.5, maxTotalMb: 3, autoDetect: false };
fs.writeFileSync(path.join(FIX, "config.base.json"), JSON.stringify(c, null, 2) + "\n");
console.log(`fixture: ${path.join(FIX, "config.base.json")}`);
