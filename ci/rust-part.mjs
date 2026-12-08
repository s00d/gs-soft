#!/usr/bin/env node
// Prints the cargo package selection of one part of the workspace, so the parts build and test in parallel jobs:
//   vpn  Gateway VPN and Gateway Proxy: gs-net, gv-*, and every member depending on them (out of the
//        workspace-hack, so they share little with the rest)
//   sim  every other member (the SIM software and the app shells)
//
//   cargo test $(node ci/rust-part.mjs vpn)
import { execFileSync } from "node:child_process";

const part = process.argv[2];
if (part !== "vpn" && part !== "sim") {
  console.error("usage: rust-part.mjs vpn|sim");
  process.exit(2);
}

const meta = JSON.parse(
  execFileSync("cargo", ["metadata", "--format-version", "1", "--locked"], {
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  }),
);
const members = new Set(meta.workspace_members);
const name = new Map(meta.packages.map((p) => [p.id, p.name]));
const deps = new Map(meta.resolve.nodes.map((n) => [n.id, n.deps.map((d) => d.pkg)]));

const vpn = new Map();
const isVpn = (id) => {
  if (vpn.has(id)) return vpn.get(id);
  vpn.set(id, false);
  const n = name.get(id);
  const hit = n === "gs-net" || n.startsWith("gv-") || deps.get(id).some((d) => members.has(d) && isVpn(d));
  vpn.set(id, hit);
  return hit;
};
const picked = [...members].filter(isVpn).map((id) => name.get(id)).sort();
if (picked.length === 0) {
  console.error("rust-part: no Gateway VPN crates found");
  process.exit(1);
}

const args =
  part === "vpn"
    ? picked.flatMap((p) => ["-p", p])
    : ["--workspace", ...picked.flatMap((p) => ["--exclude", p])];
console.log(args.join(" "));
