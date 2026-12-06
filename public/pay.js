import { pickWallet, sendWalletPayment } from "./wallet.js";

const id = encodeURIComponent(location.pathname.split("/").pop());
const byId = id => document.getElementById(id);
const path = `/api/quotes/${id}`;
const storageKey = `dallopay-wallet-tx:${id}`;
const hashPattern = /^0x[0-9a-f]{64}$/i;
const retryable = ["TX_NOT_FOUND", "TX_PENDING", "INSUFFICIENT_CONFIRMATIONS"];
let invoice;
let status;
let sentHash;
let busy = false;

function banner(type, message) {
  const element = document.createElement("div");
  element.className = `banner ${type}`;
  element.textContent = message;
  byId("result").replaceChildren(element);
}

function showSettlement(s) {
  if (s.status === "settled") {
    banner("good", `Settled · receipt ${s.receipt_hash} · ${s.anchor?.anchored ? "anchored" : "anchor unconfirmed"}`);
  } else if (s.verification?.code === "OK") {
    banner("note", `Payment received. ${s.error?.message || "Settlement in progress."} Keep the payment hash for your records.`);
  } else if (s.error) {
    banner("bad", s.error.message);
  }
}

async function getInvoice() {
  const response = await fetch(path, { cache: "no-store" });
  if (!response.ok) throw new Error("Payment request could not be loaded.");
  return response.json();
}

function controls() {
  const pay = byId("pay");
  const closed = invoice.quote.status !== "open" || invoice.settlement?.verification?.code === "OK";
  pay.disabled = busy || closed || (status.mode === "sim" ? invoice.quote.expired : !sentHash && !invoice.walletTransaction);
  if (closed) pay.textContent = "Payment received";
  else if (sentHash) pay.textContent = "Check submitted payment";
  else if (invoice.quote.expired) pay.textContent = "Quote expired";
  else if (status.mode === "sim") pay.textContent = "Pay with the demo buyer agent";
  else pay.textContent = invoice.walletTransaction ? `Pay ${invoice.quote.payment.amount_display} USD₮ with wallet` : "Wallet payment unavailable";
  byId("check").disabled = busy;
}

async function load() {
  const res = await fetch("/health");
  if (!res.ok) throw new Error("Network status unavailable.");
  status = await res.json();
  invoice = await getInvoice();
  const q = invoice.quote;
  const sim = status.mode === "sim";
  byId("badge").textContent = sim ? "Celo Testnet · Demo" : `${status.network.name} · Live`;
  byId("foot").textContent = sim ? "A simulated ledger: nothing is broadcast and no funds move." : "This payment sends USD₮ from your own Celo wallet.";
  byId("amount").textContent = `${q.payment.amount_display} ${q.payment.token.symbol}`;
  byId("payout").textContent = `pays out ${q.payout.amount_display} ${q.payout.token.symbol} to ${q.payout.freelancer_name}`;
  byId("freelancer").textContent = `${q.payout.freelancer_name} · ${q.payout.freelancer_country} · ${q.payout.to}`;
  byId("deposit").textContent = q.payment.deposit_address;
  byId("token").textContent = `${q.payment.token.symbol} (${q.payment.token.address})`;
  byId("rate").textContent = `${q.fx.effective_rate} · ${q.fx.source}`;
  byId("expires").textContent = new Date(q.expires_at).toLocaleString();
  byId("quote-id").textContent = q.id;
  byId("tag").textContent = q.attribution_tag;
  byId("recovery").hidden = sim;
  if (!sim) {
    // Check the browser can persist a broadcast hash before opening a signing request.
    localStorage.setItem(storageKey, localStorage.getItem(storageKey) || "");
    sentHash = localStorage.getItem(storageKey);
    byId("hash").value = sentHash || "";
    if (sentHash) banner("note", "A transaction was submitted for this quote. Check its status below.");
  }
  if (invoice.settlement) showSettlement(invoice.settlement);
  controls();
}

async function reconcile(hash) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const res = await fetch(`${path}/pay`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({txHash: hash}),
    });
    const body = await res.json();
    if (res.ok || body.settlement?.verification?.code === "OK" || body.error?.code === "QUOTE_ALREADY_SETTLED") {
      invoice = await getInvoice();
      if (invoice.settlement) showSettlement(invoice.settlement);
      return;
    }
    if (!retryable.includes(body.error?.code)) throw new Error(body.error?.message || "Could not verify this transaction.");
    banner("note", `Waiting for chain confirmation · ${hash}`);
    if (attempt < 9) await new Promise(resolve => setTimeout(resolve, 2000));
  }
  banner("note", `Still waiting for confirmation. Check this same transaction again · ${hash}`);
}

async function run(manual) {
  if (busy) return;
  busy = true;
  controls();
  try {
    if (status.mode === "sim") {
      const res = await fetch(`${path}/demo-pay`, { method: "POST" });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error?.message || "Demo payment failed.");
      invoice = await getInvoice();
      showSettlement(body.settlement);
    } else {
      if (manual) {
        const hash = byId("hash").value.trim();
        if (!hashPattern.test(hash)) throw new Error("Enter a complete 32-byte transaction hash.");
        await reconcile(hash);
      } else {
        if (!sentHash) {
          sentHash = await sendWalletPayment(await pickWallet(window), getInvoice);
          if (!hashPattern.test(sentHash)) throw new Error("Retrieve the transaction hash from the wallet history.");
          byId("hash").value = sentHash;
          localStorage.setItem(storageKey, sentHash);
        }
        await reconcile(sentHash);
      }
    }
  } catch (err) {
    banner("bad", err.code === 4001 ? "The wallet request was declined." : err.message);
  } finally {
    busy = false;
    controls();
  }
}

byId("pay").addEventListener("click", () => run(false));
byId("check").addEventListener("click", () => run(true));
byId("dashboard").addEventListener("click", () => { location.href = "/"; });
load().catch(err => banner("bad", err.message));
