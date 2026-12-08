#!/usr/bin/env node
// Runs a build command with its output kept out of the log.
//
// This repository is public, so are its Actions logs, and compiler / bundler errors quote source
// lines of the private gateway-soft-rs. The command's stdout + stderr go to a file; on success only
// a one-line summary is printed, on failure the log is encrypted for the owner (AES-256-GCM, key
// sealed with RSA-OAEP to the LOG_PUBLIC_KEY secret) into $RUNNER_TEMP/build-logs/ for upload-artifact.
// Decrypt locally: node ci/decrypt-log.mjs <file> ~/.gs-soft-ci/log-key.pem
//
//   node ci/quiet.mjs pnpm tauri build --target x86_64-pc-windows-msvc
import { spawn } from "node:child_process";
import { constants, createCipheriv, publicEncrypt, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  console.error("usage: quiet.mjs <command> [args...]");
  process.exit(2);
}

const temp = process.env.RUNNER_TEMP || process.cwd();
const stamp = `${Date.now()}-${process.pid}`;
const started = Date.now();
const label = [cmd, ...args.slice(0, 2)].join(" ");
const elapsed = () => {
  const s = Math.round((Date.now() - started) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
};

// Progress the public log may show: what runs and how it ends, never a line of the output itself (it quotes
// source). Pnpm script names, cargo's counts, each test binary's result (cargo test) or the run's totals
// (nextest), failing test names, Vitest's and Playwright's totals.
let compiled = 0;
let binary = "";
const progress = (raw) => {
  const line = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trimEnd();
  let m;
  if ((m = /^> (\S+@\S+) (\S+)(?: |$)/.exec(line))) {
    console.log(`  step: ${m[1]} ${m[2]}`);
  } else if (/^\s*Compiling \S+ v/.test(line)) {
    compiled++;
  } else if ((m = /^\s*Finished `(\w+)` profile .* in (\S+(?: \S+)?)$/.exec(line))) {
    console.log(`  compiled ${compiled} crates (${m[1]}, ${m[2]})`);
  } else if ((m = /^\s*Running (?:unittests \S+|tests\/\S+|\S+) \((?:.*\/)?([^/)]+?)(?:-[0-9a-f]{16})?(?:\.exe)?\)$/.exec(line))) {
    binary = m[1];
  } else if (/^\s*Doc-tests \S+/.test(line)) {
    binary = `${line.trim().split(/\s+/)[1]} (doc)`;
  } else if ((m = /^\s*Starting (\d+ tests? across \d+ binar\w+.*)$/.exec(line))) {
    console.log(`  nextest: ${m[1]}`);
  } else if ((m = /^\s*(FAIL|TIMEOUT|SIGSEGV|SIGABRT|SIGKILL|ABORT|LEAK-FAIL)\s+\[[^\]]*\]\s+(?:\(\s*\d+\/\d+\)\s+)?(\S+\s+\S+)$/.exec(line))) {
    console.log(`    ${m[1]} ${m[2]}`);
  } else if ((m = /^\s*Summary \[\s*(\S+)\]\s+(.*)$/.exec(line))) {
    console.log(`  nextest summary (${m[1]}): ${m[2]}`);
  } else if ((m = /^test (\S+) \.\.\. FAILED$/.exec(line))) {
    console.log(`    FAILED ${m[1]}`);
  } else if ((m = /^test result: (\w+)\. (\d+) passed; (\d+) failed; (\d+) ignored.*finished in (\S+)$/.exec(line))) {
    if (m[2] !== "0" || m[3] !== "0") {
      console.log(`  ${m[1] === "ok" ? "ok" : "FAILED"} ${binary}: ${m[2]} passed, ${m[3]} failed, ${m[4]} ignored (${m[5]})`);
    }
  } else if ((m = /^\s*(Test Files|Tests)\s+(\d+ (?:passed|failed).*)$/.exec(line))) {
    console.log(`  vitest ${m[1].toLowerCase()}: ${m[2]}`);
  } else if ((m = /^\s*(\d+ (?:passed|failed|flaky|skipped|did not run))(?: \(.*\))?$/.exec(line))) {
    console.log(`  playwright: ${m[1]}`);
  }
};

console.log(`run: ${label}`);
const chunks = [];
let lines = 0;
let tail = "";
const feed = (chunk) => {
  chunks.push(chunk);
  const text = tail + chunk.toString("utf8");
  const parts = text.split("\n");
  tail = parts.pop();
  lines += parts.length;
  for (const l of parts) progress(l);
};
const child = spawn(cmd, args, {
  stdio: ["ignore", "pipe", "pipe"],
  env: process.env,
  // pnpm / npm are .cmd shims on Windows.
  shell: process.platform === "win32",
});
child.stdout.on("data", feed);
child.stderr.on("data", feed);
const beat = setInterval(() => {
  const built = compiled ? `, ${compiled} crates compiled` : "";
  console.log(`  … ${elapsed()}, ${lines} lines${built}`);
}, 60_000);
const run = await new Promise((resolve) => {
  child.on("error", (error) => resolve({ status: 1, error }));
  child.on("close", (status, signal) => resolve({ status: status ?? (signal ? 1 : 0), signal }));
});
clearInterval(beat);
if (tail) {
  lines++;
  progress(tail);
}

const log = Buffer.concat(chunks);
const secs = elapsed();
const status = run.status ?? 1;

if (status === 0) {
  console.log(`ok: ${label} (${secs}, ${lines} log lines hidden)`);
  process.exit(0);
}

const publicKey = process.env.LOG_PUBLIC_KEY;
if (!publicKey) {
  // Never print the log instead: it quotes source.
  console.log(`::error::${label} failed with exit ${status}; LOG_PUBLIC_KEY is not set, log dropped`);
  process.exit(status);
}
const key = randomBytes(32);
const iv = randomBytes(12);
const cipher = createCipheriv("aes-256-gcm", key, iv);
const data = Buffer.concat([cipher.update(log), cipher.final()]);
const sealed = publicEncrypt(
  { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
  key,
);
const outDir = join(temp, "build-logs");
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, `build-${stamp}.json`);
writeFileSync(
  outPath,
  JSON.stringify({
    v: 1,
    command: label,
    key: sealed.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  }),
);
const why = run.error ? ` (${run.error.code ?? "spawn error"})` : run.signal ? ` (${run.signal})` : "";
console.log(
  `::error::${label} failed with exit ${status}${why} after ${secs}; ${lines} log lines encrypted into the build-log artifact`,
);
process.exit(status);
