/**
 * Multi-mint storage payments: the per-mint ask budget, quote creation that
 * falls back down the mint list, NUT-20 locked quotes, and each purchase being
 * checked and claimed at the mint that issued it.
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import type { Wallet } from "@cashu/cashu-ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import { PaidStorageService } from "../../src/paid-storage/service.ts";
import {
  CashuPaymentProvider,
  type CreateQuoteOptions,
  type LightningQuoteProvider,
  type LightningQuoteState,
} from "../../src/payments/cashu.ts";
import {
  isUnansweredError,
  MintAskLimiter,
  MintBusyError,
} from "../../src/payments/mint-ask-limiter.ts";
import {
  createQuoteLockKey,
  lockPubkeyFor,
} from "../../src/payments/quote-lock.ts";
import type {
  CompletedTreasuryPayout,
  PreparedTreasuryPayout,
  TreasuryForwarder,
} from "../../src/payments/treasury.ts";

const MINT_A = "https://mint-a.example";
const MINT_B = "https://mint-b.example";

/** An HTTP error shaped like cashu-ts HttpResponseError. */
function httpError(status: number): Error {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

Deno.test("mint ask budget: spends a window, then waits it out", async () => {
  let now = 0;
  const limiter = new MintAskLimiter(
    {
      asksPerWindow: 2,
      windowMs: 60_000,
      busyPauseMs: 65_000,
      maxBusyPauseMs: 240_000,
    },
    () => now,
  );
  await limiter.run(MINT_A, () => Promise.resolve(1));
  now = 1_000;
  await limiter.run(MINT_A, () => Promise.resolve(2));
  const busy = await assertRejects(
    () => limiter.run(MINT_A, () => Promise.resolve(3)),
    MintBusyError,
  );
  assertEquals(busy.retryAfterMs, 59_000);
  // Budgets are per mint, and a trailing slash is the same mint.
  assertEquals(limiter.waitMs(`${MINT_B}/`), 0);
  assertEquals(limiter.waitMs(`${MINT_A}/`), 59_000);
  now = 60_000;
  assertEquals(await limiter.run(MINT_A, () => Promise.resolve(4)), 4);
});

Deno.test("mint ask budget: backs off after unanswered asks, doubling to a cap", async () => {
  let now = 0;
  const limiter = new MintAskLimiter(
    {
      asksPerWindow: 100,
      windowMs: 60_000,
      busyPauseMs: 65_000,
      maxBusyPauseMs: 200_000,
    },
    () => now,
  );
  await assertRejects(() =>
    limiter.run(MINT_A, () => Promise.reject(httpError(429)))
  );
  assertEquals(limiter.waitMs(MINT_A), 65_000);
  now += 65_000;
  await assertRejects(() =>
    limiter.run(MINT_A, () => Promise.reject(new TypeError("offline")))
  );
  assertEquals(limiter.waitMs(MINT_A), 130_000);
  now += 130_000;
  await assertRejects(() =>
    limiter.run(MINT_A, () => Promise.reject(httpError(503)))
  );
  assertEquals(limiter.waitMs(MINT_A), 200_000);
  now += 200_000;
  // An answer clears the streak.
  await limiter.run(MINT_A, () => Promise.resolve("ok"));
  await assertRejects(() =>
    limiter.run(MINT_A, () => Promise.reject(httpError(429)))
  );
  assertEquals(limiter.waitMs(MINT_A), 65_000);
});

Deno.test("mint ask budget: a definite answer (4xx) never pauses the mint", async () => {
  const limiter = new MintAskLimiter();
  await assertRejects(() =>
    limiter.run(MINT_A, () => Promise.reject(httpError(400)))
  );
  assertEquals(limiter.waitMs(MINT_A), 0);
  assertEquals(isUnansweredError(httpError(404)), false);
  assertEquals(isUnansweredError(httpError(429)), true);
  assertEquals(isUnansweredError(httpError(502)), true);
  assertEquals(isUnansweredError(new Error("timed out")), true);
});

/** A fake cashu-ts wallet for one mint, recording how it was used. */
function fakeWallet(options: {
  fails?: boolean;
  nut20?: boolean;
  /** Pubkey the mint reports on a locked quote; defaults to the one asked for. */
  lockedTo?: string;
  state?: string;
  calls: string[];
  mintUrl: string;
}): Wallet {
  return {
    loadMint: () => Promise.resolve(),
    getMintInfo: () => ({
      isSupported: () => ({ supported: options.nut20 ?? false }),
    }),
    createMintQuoteBolt11(amount: number) {
      options.calls.push(`${options.mintUrl} unlocked`);
      if (options.fails) return Promise.reject(httpError(503));
      return Promise.resolve({
        quote: "q-open",
        request: "lnbc-open",
        expiry: 9,
        amount,
        unit: "sat",
      });
    },
    createLockedMintQuote(amount: number, pubkey: string) {
      options.calls.push(`${options.mintUrl} locked ${pubkey}`);
      if (options.fails) return Promise.reject(httpError(503));
      return Promise.resolve({
        quote: "q-locked",
        request: "lnbc-locked",
        expiry: 9,
        amount,
        unit: "sat",
        pubkey: options.lockedTo ?? pubkey,
      });
    },
    checkMintQuoteBolt11(quote: string) {
      options.calls.push(`${options.mintUrl} check ${quote}`);
      return Promise.resolve({
        quote,
        state: options.state ?? "UNPAID",
        amount: 20,
        unit: "sat",
      });
    },
  } as unknown as Wallet;
}

Deno.test("payment provider falls back down the mint list and locks quotes where NUT-20 is offered", async () => {
  const calls: string[] = [];
  let failA = true;
  const provider = new CashuPaymentProvider(
    [MINT_A, MINT_B],
    (url) =>
      url === MINT_A
        ? fakeWallet({
          get fails() {
            return failA;
          },
          calls,
          mintUrl: MINT_A,
        })
        : fakeWallet({ nut20: true, calls, mintUrl: MINT_B }),
  );
  const quote = await provider.createQuote(20, "storage", {
    lockPubkey: "02ab",
  });
  assertEquals(quote.mintUrl, MINT_B);
  assertEquals(quote.locked, true);
  assertEquals(calls, [`${MINT_A} unlocked`, `${MINT_B} locked 02ab`]);

  // A mint that just failed is skipped for new quotes while it rests.
  calls.length = 0;
  failA = false;
  await provider.createQuote(20, "storage");
  assertEquals(calls, [`${MINT_B} unlocked`]);

  // Checks go to the mint that issued the quote.
  calls.length = 0;
  await provider.checkQuote("q-locked", MINT_B);
  assertEquals(calls, [`${MINT_B} check q-locked`]);
});

Deno.test("payment provider refuses a quote the mint locked to a different key", async () => {
  const calls: string[] = [];
  const provider = new CashuPaymentProvider(
    [MINT_A, MINT_B],
    (url) =>
      url === MINT_A
        ? fakeWallet({ nut20: true, lockedTo: "03ff", calls, mintUrl: MINT_A })
        : fakeWallet({ nut20: true, calls, mintUrl: MINT_B }),
  );
  // The treasury could never claim a quote locked to someone else's key, so
  // the buyer's payment would be stranded there: fall back to the next mint.
  const quote = await provider.createQuote(20, "storage", {
    lockPubkey: "02ab",
  });
  assertEquals(quote.mintUrl, MINT_B);
  assertEquals(quote.locked, true);
  assertEquals(calls, [`${MINT_A} locked 02ab`, `${MINT_B} locked 02ab`]);

  // Case alone is not a different key.
  const sameKey = new CashuPaymentProvider(
    [MINT_A],
    () => fakeWallet({ nut20: true, lockedTo: "02AB", calls, mintUrl: MINT_A }),
  );
  assertEquals(
    (await sameKey.createQuote(20, "storage", { lockPubkey: "02ab" })).mintUrl,
    MINT_A,
  );
});

Deno.test("payment provider tries resting mints rather than failing when none is healthy", async () => {
  const calls: string[] = [];
  let failing = true;
  const provider = new CashuPaymentProvider([MINT_A], () =>
    fakeWallet({
      get fails() {
        return failing;
      },
      calls,
      mintUrl: MINT_A,
    }));
  await assertRejects(() => provider.createQuote(20, "storage"));
  failing = false;
  const quote = await provider.createQuote(20, "storage");
  assertEquals(quote.mintUrl, MINT_A);
  assertEquals(quote.locked, false);
});

Deno.test("payment provider reports a busy mint instead of asking past its budget", async () => {
  const calls: string[] = [];
  const limiter = new MintAskLimiter({
    asksPerWindow: 1,
    windowMs: 60_000,
    busyPauseMs: 65_000,
    maxBusyPauseMs: 240_000,
  });
  const provider = new CashuPaymentProvider(
    [MINT_A],
    () => fakeWallet({ calls, mintUrl: MINT_A }),
    15_000,
    limiter,
  );
  await provider.checkQuote("q1", MINT_A);
  await assertRejects(() => provider.checkQuote("q2", MINT_A), MintBusyError);
  assertEquals(calls, [`${MINT_A} check q1`]);
});

Deno.test("quote lock keys are fresh compressed secp256k1 keys", () => {
  const a = createQuoteLockKey();
  const b = createQuoteLockKey();
  assert(a.secret !== b.secret);
  assertEquals(a.secret.length, 64);
  assertEquals(a.pubkey.length, 66);
  assert(a.pubkey.startsWith("02") || a.pubkey.startsWith("03"));
  assertEquals(lockPubkeyFor(a.secret), a.pubkey);
});

/** Issues locked quotes at MINT_B and records every check's mint. */
class RoutedPayments implements LightningQuoteProvider {
  state: LightningQuoteState = "pending";
  busy = false;
  lockPubkeys: string[] = [];
  checks: Array<[string, string | undefined]> = [];

  createQuote(amountSats: number, _memo: string, options?: CreateQuoteOptions) {
    if (options?.lockPubkey) this.lockPubkeys.push(options.lockPubkey);
    return Promise.resolve({
      providerQuoteId: `routed-${this.lockPubkeys.length}`,
      invoice: `lnbc-${amountSats}`,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
      amountSats,
      unit: "sat",
      mintUrl: MINT_B,
      locked: true,
    });
  }

  checkQuote(providerQuoteId: string, mintUrl?: string) {
    this.checks.push([providerQuoteId, mintUrl]);
    if (this.busy) return Promise.reject(new MintBusyError(MINT_B, 1_000));
    return Promise.resolve({ state: this.state, amountSats: 25, unit: "sat" });
  }
}

/** Records the mint and lock secret every treasury step is given. */
class RecordingTreasury implements TreasuryForwarder {
  claims: Array<
    { quoteId: string; mintUrl?: string; lockSecret?: string | null }
  > = [];
  payoutMints: Array<string | undefined> = [];

  prepareClaim(
    _amount: number,
    quoteId: string,
    mintUrl?: string,
    lockSecret?: string | null,
  ) {
    this.claims.push({ quoteId, mintUrl, lockSecret });
    return Promise.resolve('{"claim":true}');
  }
  completeClaim(_json: string, mintUrl?: string) {
    this.payoutMints.push(mintUrl);
    return Promise.resolve('[{"amount":25}]');
  }
  preparePayout(
    _proofs: string,
    _destination: string,
    _gross: number,
    mintUrl?: string,
  ): Promise<PreparedTreasuryPayout> {
    this.payoutMints.push(mintUrl);
    return Promise.resolve({
      meltPreviewJson: '{"melt":true}',
      forwardedAmountSats: 24,
      feeReserveSats: 1,
    });
  }
  completePayout(
    _json: string,
    mintUrl?: string,
  ): Promise<CompletedTreasuryPayout> {
    this.payoutMints.push(mintUrl);
    return Promise.resolve({
      paid: true,
      changeProofsJson: "[]",
      paymentPreimage: "pre",
    });
  }
  isPayoutTerminallyFailed() {
    return Promise.resolve(false);
  }
}

async function withService(
  mintUrls: string[],
  run: (ctx: {
    service: PaidStorageService;
    payments: RoutedPayments;
    treasury: RecordingTreasury;
    reconfigure: (mintUrls: string[]) => PaidStorageService;
  }) => Promise<void>,
) {
  const tmpDir = await Deno.makeTempDir({ prefix: "blossom_paid_mints_" });
  const db = await initDb({ path: join(tmpDir, "test.db") });
  const payments = new RoutedPayments();
  const treasury = new RecordingTreasury();
  const build = (urls: string[]) =>
    new PaidStorageService(
      db,
      ConfigSchema.parse({
        mirror: { enabled: false },
        paidStorage: {
          enabled: true,
          quotaBytesPerUnit: 1000,
          priceSats: 25,
          cashu: { mintUrl: MINT_A, mintUrls: urls },
          treasury: { enabled: true, lightningAddress: "ops@example.com" },
        },
      }).paidStorage,
      payments,
      treasury,
    );
  try {
    await run({
      service: build(mintUrls),
      payments,
      treasury,
      reconfigure: build,
    });
  } finally {
    db.close();
    await Deno.remove(tmpDir, { recursive: true });
  }
}

Deno.test("storage purchases are locked, checked and claimed at the mint that issued them", async () => {
  await withService(
    [MINT_A, MINT_B],
    async ({ service, payments, treasury }) => {
      const pubkey = "c".repeat(64);
      const purchase = await service.getOrCreatePurchase(pubkey, 1);
      assertEquals(purchase.mintUrl, MINT_B);
      assertEquals(purchase.paymentLocked, true);
      assertEquals(payments.lockPubkeys.length, 1);

      // A busy mint leaves the purchase pending instead of failing the request.
      payments.busy = true;
      const waiting = await service.refreshPurchase(purchase.id, pubkey);
      assertEquals(waiting?.state, "pending");
      assertEquals(payments.checks.at(-1), [purchase.providerQuoteId, MINT_B]);

      payments.busy = false;
      payments.state = "paid";
      const paid = await service.refreshPurchase(purchase.id, pubkey);
      assertEquals(paid?.state, "paid");
      assertEquals(paid?.mintUrl, MINT_B);
      assertEquals(paid?.paymentLocked, true);

      // Paying starts the forward in the background; wait for its payout step.
      for (let i = 0; i < 100 && treasury.payoutMints.length < 3; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const claim = treasury.claims.at(-1)!;
      assertEquals(claim.mintUrl, MINT_B);
      // The claim is signed with the key whose pubkey locked the quote.
      assertEquals(lockPubkeyFor(claim.lockSecret!), payments.lockPubkeys[0]);
      assert(treasury.payoutMints.length >= 3);
      assert(treasury.payoutMints.every((mint) => mint === MINT_B));
    },
  );
});

Deno.test("a purchase whose mint was dropped from the list is refused, not claimed elsewhere", async () => {
  await withService([MINT_A, MINT_B], async ({ service, reconfigure }) => {
    const pubkey = "d".repeat(64);
    const purchase = await service.getOrCreatePurchase(pubkey, 1);
    const narrowed = reconfigure([MINT_A]);
    await assertRejects(
      () => narrowed.refreshPurchase(purchase.id, pubkey),
      Error,
      "no longer configured",
    );
  });
});
