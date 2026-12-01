import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { TextileClient, TextileError } from "../src/fx/textile.js";
import { TextilePreviewRates, RateError } from "../src/fx/rates.js";
import { CELO_MAINNET } from "../src/networks.js";

/**
 * Textile FX client against a local HTTP stub that replays the documented v2 shapes
 * (docs.textilecredit.com/api/v2/rfq). This covers what the network test cannot: request bodies,
 * the 401 → sign → retry handshake, the X-Rfq-Claim header, and error mapping.
 */

const USDT = CELO_MAINNET.usdt.address;
const IDRX = CELO_MAINNET.local.IDRX!.address;

interface Seen {
  path: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

const seen: Seen[] = [];
let server: Server;
let base: string;
/** Force the next /rfq/request call to answer 401 proof_of_control_required once. */
let requireProofOnce = true;

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const url = req.url ?? "/";
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ path: url, method: req.method ?? "", headers: req.headers as Record<string, string>, body });
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (url.startsWith("/v2/rfq/levels")) {
        send(200, {
          data: {
            chainId: 42220,
            pairs: [
              { sellToken: USDT.toLowerCase(), buyToken: IDRX.toLowerCase(), sellDecimals: 6, buyDecimals: 2, minSellAmount: "1000000", levels: [] },
            ],
          },
        });
        return;
      }
      if (url === "/v2/rfq/preview") {
        if (String(body?.sellAmount) === "1000000") {
          send(200, {
            data: {
              status: "preview",
              sellAmount: "1000000",
              buyAmount: "1843902",
              feeAmount: "199",
              takerPays: "1000000",
              rateRay: "54222024814767813039955",
              availableSellAmount: "391605728088",
              routing: {},
            },
          });
        } else {
          send(200, { data: { status: "no_quote", reason: "size_below_minimum" } });
        }
        return;
      }
      if (url === "/v2/rfq/request") {
        if (requireProofOnce && !body?.takerProof) {
          requireProofOnce = false;
          send(401, { error: { code: "proof_required", details: { reason: "proof_of_control_required" } } });
          return;
        }
        send(200, {
          data: {
            rfqId: "rfq_test_1",
            claimToken: "rfqc_secret",
            status: "quoted",
            quote: {
              sellAmount: "1000000",
              buyAmount: "1843902",
              feeAmount: "199",
              takerPays: "1000000",
              rateRay: "54222024814767813039955",
              expiresAt: "2026-12-01T00:01:30.000Z",
              orderDeadline: "2026-12-01T00:01:35.000Z",
              reactor: "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3",
              taker: body.taker,
              encodedOrder: "0xorder",
              signature: "0xsig",
            },
            transactions: {
              approval: { to: USDT, data: "0x095ea7b3", value: "0", chainId: 42220 },
              swap: { to: "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3", data: "0xswapdata", value: "0", chainId: 42220 },
            },
            routing: { preferenceApplied: false, restrictionApplied: false, fallbackUsed: false, targetMakerWallets: [], preferredQuotesReceived: 0, openMarketQuotesReceived: 2 },
          },
        });
        return;
      }
      if (url.startsWith("/v2/rfq/rfq_test_1/submit")) {
        if (!/^0x[0-9a-fA-F]{64}$/.test(String(body?.txHash))) {
          send(400, { error: { code: "invalid_request", message: "txHash must be a 32-byte hex string" } });
          return;
        }
        send(200, { data: { rfqId: "rfq_test_1", status: "pending" } });
        return;
      }
      if (url.startsWith("/v2/rfq/rfq_test_1")) {
        send(200, { data: { rfqId: "rfq_test_1", status: "settled", buyAmount: "1843902" } });
        return;
      }
      send(400, { error: { code: "invalid_request", message: "unexpected path " + url } });
    });
  });
  server.listen(0);
  await new Promise((r) => server.once("listening", r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

after(() => {
  server.close();
});

describe("Textile FX client", () => {
  test("preview sends the documented body and parses the numbers", async () => {
    const client = new TextileClient({ baseUrl: `${base}/v2` });
    const preview = await client.preview({ chainId: 42220, sellToken: USDT, buyToken: IDRX, sellAmount: 1_000_000n });
    assert.equal(preview.status, "preview");
    assert.equal(preview.buyAmount, 1_843_902n);
    assert.equal(preview.takerPays, 1_000_000n);
    assert.equal(preview.feeAmount, 199n);
    assert.equal(preview.rateRay, 54_222_024_814_767_813_039_955n);

    const last = seen.at(-1)!;
    assert.equal(last.path, "/v2/rfq/preview");
    assert.equal(last.body.chainId, 42220);
    assert.equal(last.body.sellToken, USDT);
    assert.equal(last.body.buyToken, IDRX);
    assert.equal(last.body.sellAmount, "1000000");
    assert.equal(last.body.taker, undefined, "preview must not name a taker");
  });

  test("no_quote is reported as a status, not an exception", async () => {
    const client = new TextileClient({ baseUrl: `${base}/v2` });
    const preview = await client.preview({ chainId: 42220, sellToken: USDT, buyToken: IDRX, sellAmount: 1n });
    assert.equal(preview.status, "no_quote");
    assert.equal(preview.reason, "size_below_minimum");
  });

  test("a firm quote retries with a takerProof after 401 proof_of_control_required", async () => {
    const client = new TextileClient({ baseUrl: `${base}/v2` });
    let proofCalls = 0;
    const quote = await client.requestFirm({
      chainId: 42220,
      sellToken: USDT,
      buyToken: IDRX,
      sellAmount: 1_000_000n,
      taker: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      makeProof: async () => {
        proofCalls += 1;
        return { nonce: `0x${"11".repeat(32)}`, issuedAt: 1_700_000_000_000, signature: `0x${"22".repeat(65)}` };
      },
    });
    assert.equal(proofCalls, 1);
    assert.equal(quote.rfqId, "rfq_test_1");
    assert.equal(quote.claimToken, "rfqc_secret");
    assert.equal(quote.quote.buyAmount, 1_843_902n);
    assert.equal(quote.quote.expiresAt, "2026-12-01T00:01:30.000Z");
    assert.equal(quote.transactions.swap.to, "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3");

    const requests = seen.filter((s) => s.path === "/v2/rfq/request");
    assert.equal(requests.length, 2);
    assert.equal(requests[0].body.takerProof, undefined);
    assert.equal(requests[0].body.taker, "0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    assert.equal(requests[1].body.takerProof.nonce, `0x${"11".repeat(32)}`);
  });

  test("submit and status carry the claim token in X-Rfq-Claim", async () => {
    const client = new TextileClient({ baseUrl: `${base}/v2` });
    await client.submit("rfq_test_1", "rfqc_secret", `0x${"33".repeat(32)}`);
    const submitCall = seen.at(-1)!;
    assert.equal(submitCall.path, "/v2/rfq/rfq_test_1/submit");
    assert.equal(submitCall.headers["x-rfq-claim"], "rfqc_secret");
    assert.equal(submitCall.body.txHash, `0x${"33".repeat(32)}`);

    const status = (await client.status("rfq_test_1", "rfqc_secret")) as any;
    assert.equal(status.data.status, "settled");
    assert.equal(seen.at(-1)!.headers["x-rfq-claim"], "rfqc_secret");
  });

  test("API errors surface as TextileError with the status and code", async () => {
    const client = new TextileClient({ baseUrl: `${base}/v2` });
    await assert.rejects(
      () => client.submit("rfq_test_1", "rfqc_secret", "0xnotahash"),
      (err: unknown) => err instanceof TextileError && err.status === 400 && err.code === "invalid_request"
    );
  });

  test("an unreachable host becomes a network_error, not a crash", async () => {
    const client = new TextileClient({ baseUrl: "http://127.0.0.1:1/v2", timeoutMs: 2000 });
    await assert.rejects(
      () => client.preview({ chainId: 42220, sellToken: USDT, buyToken: IDRX, sellAmount: 1n }),
      (err: unknown) => err instanceof TextileError && err.code === "network_error"
    );
  });

  test("the preview rate provider turns a preview into quote terms", async () => {
    const client = new TextileClient({ baseUrl: `${base}/v2` });
    const rates = new TextilePreviewRates(client);
    const quote = await rates.quote({ chainId: 42220, usdt: CELO_MAINNET.usdt, local: CELO_MAINNET.local.IDRX!, sellAmountRaw: 1_000_000n });
    assert.equal(quote.source, "textile-preview");
    assert.equal(quote.buyAmountRaw, 1_843_902n);
    assert.equal(quote.rateRay, "54222024814767813039955");
    assert.match(quote.effectiveRate, /1 USD₮ = 18,439\.02/);
  });

  test("a no_quote preview becomes a RateError", async () => {
    const client = new TextileClient({ baseUrl: `${base}/v2` });
    const rates = new TextilePreviewRates(client);
    await assert.rejects(
      () => rates.quote({ chainId: 42220, usdt: CELO_MAINNET.usdt, local: CELO_MAINNET.local.IDRX!, sellAmountRaw: 1n }),
      (err: unknown) => err instanceof RateError && err.code === "no_quote"
    );
  });
});
