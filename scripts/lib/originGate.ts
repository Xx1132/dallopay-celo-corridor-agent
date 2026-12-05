import type { AppConfig } from "../../src/config.js";
import { checkPublicOrigin } from "../../src/publicOrigin.js";

/**
 * Print what PUBLIC_URL serves and stop a `--yes` run when it is not an origin worth writing into a
 * registration. A temporary tunnel name can be waived on a testnet only (`--allow-temporary-url`),
 * and only when it answers correctly; mainnet never accepts one.
 */
export async function requirePublicOrigin(cfg: AppConfig, opts: { yes: boolean; allowTemporary: boolean }): Promise<void> {
  const report = await checkPublicOrigin(cfg);
  for (const line of report.observed) console.log(`origin      ${line}`);
  if (report.ok) {
    console.log(`origin      ${cfg.publicUrl} answers as this agent`);
    return;
  }
  for (const problem of report.problems) console.log(`origin      problem: ${problem}`);
  const onlyTemporary = report.temporary !== null && report.problems.length === 1;
  const waived = onlyTemporary && opts.allowTemporary && cfg.network.isTestnet;
  if (waived) {
    console.log("origin      temporary name accepted for this testnet run (--allow-temporary-url)");
    return;
  }
  if (opts.yes) {
    throw new Error(`PUBLIC_URL is not ready to be registered (${report.problems.length} problem(s) above). Nothing was sent.`);
  }
}
