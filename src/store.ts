import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { CorridorReceipt } from "./receipt.js";
import type { Quote } from "./quote.js";

/**
 * Quotes and settlements live in one JSON document under DATA_DIR. SQLite would be overkill for a
 * single-agent demo, and a plain file keeps the state readable during a demo. Writes are atomic
 * (temp file + rename) so a crash cannot leave a half-written state file behind.
 */

export type SettlementStatus = "pending" | "settled" | "rejected";

export interface SettlementStep {
  id: "quote" | "payment" | "swap" | "payout" | "receipt" | "anchor";
  label: string;
  status: "done" | "failed" | "pending" | "skipped";
  tx_hash: string | null;
  detail: string;
  at: string;
}

export interface SettlementVerification {
  code: string;
  detail: string;
  checks: string[];
  observed?: Record<string, string | string[]>;
}

export interface Settlement {
  id: string;
  quote_id: string;
  quote_ref: string;
  status: SettlementStatus;
  created_at: string;
  updated_at: string;
  steps: SettlementStep[];
  receipt: CorridorReceipt | null;
  receipt_hash: `0x${string}` | null;
  anchor: {
    registry: string;
    tx_hash: string | null;
    anchored: boolean;
    code: string | null;
    /** Post-hoc read of the anchor transaction: was the tag really in its calldata? */
    tag_verified: boolean | null;
  } | null;
  verification: SettlementVerification | null;
  error: { code: string; message: string } | null;
}

interface StateFile {
  version: 1;
  quotes: Quote[];
  settlements: Settlement[];
  usedPaymentTx: string[];
}

export class Store {
  private quotes = new Map<string, Quote>();
  private settlements = new Map<string, Settlement>();
  private usedPaymentTx = new Set<string>();
  private readonly file: string;

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "state.json");
    this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    const state = JSON.parse(readFileSync(this.file, "utf8")) as StateFile;
    if (state.version !== 1 || ![state.quotes, state.settlements, state.usedPaymentTx].every(Array.isArray)) {
      throw new Error("Invalid settlement state. Restore the original state file before starting.");
    }
    for (const q of state.quotes) this.quotes.set(q.id, q);
    for (const s of state.settlements) this.settlements.set(s.id, s);
    for (const h of state.usedPaymentTx) this.usedPaymentTx.add(h.toLowerCase());
  }

  private persist(): void {
    const state: StateFile = {
      version: 1,
      quotes: [...this.quotes.values()],
      settlements: [...this.settlements.values()],
      usedPaymentTx: [...this.usedPaymentTx],
    };
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    renameSync(tmp, this.file);
  }

  saveQuote(quote: Quote): Quote {
    this.quotes.set(quote.id, quote);
    this.persist();
    return quote;
  }

  getQuote(id: string): Quote | null {
    return this.quotes.get(id) ?? null;
  }

  listQuotes(): Quote[] {
    return [...this.quotes.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  saveSettlement(s: Settlement): Settlement {
    this.settlements.set(s.id, s);
    this.persist();
    return s;
  }

  getSettlement(id: string): Settlement | null {
    return this.settlements.get(id) ?? null;
  }

  activeSettlement(quoteId: string): Settlement | null {
    for (const s of this.settlements.values()) {
      if (s.quote_id === quoteId && s.verification?.code === "OK") return s;
    }
    return null;
  }

  findSettlementByQuote(quoteId: string): Settlement | null {
    return this.activeSettlement(quoteId) ?? this.listSettlements().find(s => s.quote_id === quoteId) ?? null;
  }

  listSettlements(): Settlement[] {
    return [...this.settlements.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  isPaymentTxUsed(hash: string): boolean {
    return this.usedPaymentTx.has(hash.toLowerCase());
  }

  listUsedPaymentTx(): string[] {
    return [...this.usedPaymentTx];
  }

  claimPayment(hash: string, settlement: Settlement): void {
    this.settlements.set(settlement.id, settlement);
    this.usedPaymentTx.add(hash.toLowerCase());
    this.persist();
  }

  quoteIdsSettled(): Set<string> {
    const out = new Set<string>();
    for (const s of this.settlements.values()) {
      const q = this.quotes.get(s.quote_id);
      if (s.status === "settled" && q) out.add(q.quote_id.toLowerCase());
    }
    return out;
  }

  reset(): void {
    this.quotes.clear();
    this.settlements.clear();
    this.usedPaymentTx.clear();
    this.persist();
  }
}
