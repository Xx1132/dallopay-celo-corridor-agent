import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, type AppContext } from "../src/server.js";
import type { AppConfig } from "../src/config.js";

/** A fresh simulated-ledger context with its own state directory, for one test. */
export async function testContext(overrides: Partial<AppConfig> = {}): Promise<AppContext> {
  const dataDir = mkdtempSync(join(tmpdir(), "dallopay-celo-"));
  const ctx = await createContext({ dataDir, chainMode: "sim", ...overrides });
  if (!ctx.sim) throw new Error("tests run on the simulated ledger");
  return ctx;
}
