/**
 * Run the named Cloudflare Tunnel connector that the stable public origin goes through
 * (Worker → Workers VPC → this tunnel → 127.0.0.1:8787; see docs/https.md).
 *
 *   npm run tunnel
 *
 * Reads TUNNEL_ID from .env and runs `cloudflared tunnel --protocol quic run <id>` in this terminal
 * (Workers VPC needs QUIC). Keep the terminal open; stop with Ctrl+C. The connector does not start
 * by itself after a reboot or when the terminal closes, and the public origin then answers
 * 503 AGENT_OFFLINE.
 */
import "dotenv/config";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";

const id = process.env.TUNNEL_ID?.trim();
if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
  console.error("TUNNEL_ID is not set in .env: the id printed by `cloudflared tunnel create` (docs/https.md).");
  process.exit(1);
}
const candidates = [
  process.env.CLOUDFLARED?.trim(),
  "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe",
  "C:\\Program Files\\cloudflared\\cloudflared.exe",
].filter(Boolean);
const bin = candidates.find((p) => existsSync(p)) ?? "cloudflared";
console.log(`starting ${bin} for tunnel ${id} (QUIC). Leave this running; Ctrl+C stops it.`);
const child = spawn(bin, ["tunnel", "--no-autoupdate", "--protocol", "quic", "run", id], { stdio: "inherit" });
child.on("error", (err) => {
  console.error(`could not start cloudflared (${err.message}). Install it (winget install Cloudflare.cloudflared) or set CLOUDFLARED to its path.`);
  process.exit(1);
});
child.on("exit", (code) => process.exit(code ?? 0));
