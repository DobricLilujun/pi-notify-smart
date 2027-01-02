/**
 * Recognising "a command is blocked waiting for a human".
 *
 * The most common case by far: `ssh`/`scp`/`rsync` to another machine asking for a password.
 * Others: sudo, a passphrase, a 2FA code, a `yes/no` gate. Two things read this file: the Pi
 * extension (to raise the 🔐 card the moment a prompt appears in a tool's output) and the tests.
 */

// What a program writes when it is waiting for a secret. Anchored to the END of the partial
// output, because that is the only place a real prompt can be (a "password:" mention in the middle
// of a log line means nothing).
const PROMPT_TAIL = [
  { re: /(?:enter|type|new)?\s*(?:[a-z][\w -]{0,24}\s)?password\s*(?:\(|\[)?[^:\n]{0,24}:\s*$/i, label: "password" },
  // the shape that actually appears for a key protected by a passphrase:
  //   "Enter passphrase for key '/home/me/.ssh/id_ed25519':"
  { re: /passphrase[^:\n]{0,80}:\s*$/i, label: "passphrase" },
  { re: /\[sudo\] password (?:for|of) [^\n]*:\s*$/i, label: "sudo password" },
  { re: /password for [^\n]*:\s*$/i, label: "sudo password" },
  { re: /(?:one[- ]time|verification|authentication|security|2fa|otp)\s*(?:code|token)\s*(?:[^:\n]{0,12})?:\s*$/i, label: "2FA code" },
  { re: /token\s*(?:\([^)]*\))?\s*:\s*$/i, label: "token" },
  { re: /pin\s*(?:\([^)]*\))?\s*:\s*$/i, label: "PIN" },
  { re: /secret\s*(?:phrase|code)?\s*:\s*$/i, label: "secret" },
  { re: /(?:yes\s*\/\s*no|y\/n)\s*\??\s*\(?\s*y\/n\s*\)?\s*:\s*$/i, label: "yes/no" },
];

// Commands that can block on one of those prompts. Deliberately narrow: it must never fire for a
// command that merely mentions ssh, and never when the caller already solved it non-interactively.
const INTERACTIVE_RE = /(?:^|[\s;&|(])(ssh|sshpass|scp|sftp|rsync|sudo|su|doas|gpg|ssh-keygen|mysql|mariadb|psql|pgcli|redis-cli|mongo|sshfs|smbclient|virsh|lxc|gh|glab|az|aws\s+configure|vault|docker\s+login|podman\s+login|htpasswd|passwd|read\s+-s|ansible-playbook|git\s+(?:push|pull|clone|fetch))(?:\s|$)/i;

// Already non-interactive: these never wait for a human, so never raise a card for them.
const NON_INTERACTIVE_RE = /(?:-o\s*BatchMode=yes|--\s*batch|<\s*\/dev\/null|sshpass\s+-p|SSHPASS=|sshpass\s+--(file|stdin)|-p\s+\S|keychain|ssh-agent|-i\s+~?\/?\.ssh|IdentityFile|-o\s*PreferredAuthentications=(?:publickey|none))/i;

/** @returns {{matched:boolean, label?:string, prompt?:string}} */
export function detectCredentialPrompt(text) {
  const tail = String(text ?? "").replace(/\r/g, "").slice(-400).replace(/\s+$/, "");
  if (!tail) return { matched: false };
  const last = tail.split("\n").slice(-1)[0] || "";
  // a real prompt is the last line and does not end like a finished sentence
  if (/[.!?。！？]\s*$/.test(last) && !/:\s*$/.test(last)) return { matched: false };
  for (const { re, label } of PROMPT_TAIL) {
    if (re.test(last)) return { matched: true, label, prompt: last.trim().slice(0, 160) };
  }
  return { matched: false };
}

/** Does this command look like it could block on a credential? */
export function isInteractiveCredentialCommand(command) {
  const cmd = String(command || "");
  if (cmd.length > 4000) return false;
  if (!INTERACTIVE_RE.test(cmd)) return false;
  return !NON_INTERACTIVE_RE.test(cmd);
}

/** Where the secret will be used: `ssh root@db-1` -> `root@db-1` (never a credential itself). */
export function guessTarget(command) {
  const cmd = String(command || "");
  const remote = /(?:\b(?:ssh|scp|sftp|sshfs|rsync)\b[^\n]*?)([A-Za-z0-9_.+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}|[A-Za-z0-9_.-]+:\s*\/)/.exec(cmd);
  if (remote) return remote[1].replace(/:\/$/, "").slice(0, 120);
  const host = /\b([A-Za-z0-9_.+-]+)@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/.exec(cmd);
  if (host) return host[0].slice(0, 120);
  const svc = /\b(mysql|psql|redis-cli|mongo|docker\s+login|podman\s+login|gh|glab|vault|ansible-playbook|sudo|gpg)\b/.exec(cmd);
  if (svc) return svc[1].trim().replace(/\s+/g, " ");
  const file = /\bscp?\b[^\n]*?([A-Za-z0-9_.+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/.exec(cmd);
  return file ? file[1].slice(0, 120) : "";
}

/** The command the agent should re-run so the credential is delivered end-to-end encrypted. */
export function secureRerunHint(cliPath, secretId, command) {
  const cmd = String(command || "").trim();
  const viaAskpass = `SSH_ASKPASS_REQUIRE=force SSH_ASKPASS='node ${cliPath} secret askpass ${secretId}' ${cmd}`;
  const viaStdin = `node ${cliPath} secret run ${secretId} --stdin -- ${cmd}`;
  return { viaAskpass, viaStdin };
}
