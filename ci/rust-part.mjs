#!/usr/bin/env node
// Prints the cargo package selection of one program's part of the workspace, so the parts build and test in
// parallel jobs (each with its own target/ cache). A part tests its own crates; the shared libraries (gs-runtime,
// gs-protocol, …) are tested in `soft`, and so is any new crate no rule below names.
//
//   cargo nextest run $(node ci/rust-part.mjs phone)
import { execFileSync } from "node:child_process";

const PARTS = {
  phone: (n) => n === "gateway-phone" || n.startsWith("gs-phone-") || n === "gs-core-link" || n === "gs-update",
  proxy: (n) => n === "gateway-proxy" || n.startsWith("gp-") || n === "gs-net",
  vpn: (n) => n.startsWith("gateway-vpn") || n.startsWith("gv-"),
  reseller: (n) => n === "onlinesim" || n === "onlineproxy" || n === "gs-app-shell",
};
const partOf = (n) => Object.keys(PARTS).find((p) => PARTS[p](n)) ?? "soft";

const part = process.argv[2];
if (part !== "soft" && !(part in PARTS)) {
  console.error(`usage: rust-part.mjs soft|${Object.keys(PARTS).join("|")}`);
  process.exit(2);
}

const meta = JSON.parse(
  execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps", "--locked"], {
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  }),
);
const members = new Set(meta.workspace_members);
const picked = meta.packages
  .filter((p) => members.has(p.id) && partOf(p.name) === part)
  .map((p) => p.name)
  .sort();
if (picked.length === 0) {
  console.error(`rust-part: no crates in ${part}`);
  process.exit(1);
}
console.log(picked.flatMap((p) => ["-p", p]).join(" "));
