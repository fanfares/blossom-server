import { Wallet } from "@cashu/cashu-ts";
import { withPaymentTimeout } from "./timeout.ts";
import { MintAskLimiter } from "./mint-ask-limiter.ts";

export interface LightningQuote {
  providerQuoteId: string;
  invoice: string;
  expiresAt: number | null;
  amountSats: number;
  unit: string;
  /** Mint that issued the quote; absent means the provider's first mint. */
  mintUrl?: string;
  /** True when the quote is NUT-20 locked to the lock key passed in. */
  locked?: boolean;
}

export type LightningQuoteState = "pending" | "paid" | "expired" | "issued";

export interface LightningQuoteStatus {
  state: LightningQuoteState;
  amountSats: number;
  unit: string;
}

export interface CreateQuoteOptions {
  /**
   * Compressed secp256k1 public key (hex) to lock the quote to (NUT-20). Only
   * the holder of the matching private key can mint its proofs, so the quote
   * id is safe to share with the buyer for NUT-17 payment push. Ignored by
   * mints without NUT-20; the quote is then unlocked and `locked` is false.
   */
  lockPubkey?: string;
}

export interface LightningQuoteProvider {
  createQuote(
    amountSats: number,
    memo: string,
    options?: CreateQuoteOptions,
  ): Promise<LightningQuote>;
  /** Checks a quote at the mint that issued it (default: the first mint). */
  checkQuote(
    providerQuoteId: string,
    mintUrl?: string,
  ): Promise<LightningQuoteStatus>;
}

/** How long a mint that failed to create a quote is skipped for new quotes. */
const CREATE_COOLDOWN_MS = 5 * 60_000;

/**
 * Creates and checks Lightning mint quotes used as the Cashu payment
 * intermediary, across an ordered list of mints. New quotes go to the first
 * healthy mint: one that failed to create a quote is skipped for a few
 * minutes, as is one this server is backing off from after rate limits. Quote
 * checks go to the mint that issued the quote and are budgeted per mint
 * ({@link MintAskLimiter}) so one IP serving many buyers stays inside each
 * mint's limit.
 */
export class CashuPaymentProvider implements LightningQuoteProvider {
  private readonly wallets = new Map<string, Promise<Wallet>>();
  private readonly createFailedAt = new Map<string, number>();
  private readonly mintUrls: string[];

  constructor(
    mintUrls: string | string[],
    private readonly walletFactory: (mintUrl: string) => Wallet = (url) =>
      new Wallet(url, { unit: "sat" }),
    private readonly operationTimeoutMs = 15_000,
    private readonly limiter = new MintAskLimiter(),
    private readonly now: () => number = Date.now,
  ) {
    this.mintUrls = typeof mintUrls === "string" ? [mintUrls] : [...mintUrls];
    if (this.mintUrls.length === 0) {
      throw new Error("At least one Cashu mint is required");
    }
  }

  async createQuote(
    amountSats: number,
    memo: string,
    options: CreateQuoteOptions = {},
  ): Promise<LightningQuote> {
    let lastError: unknown = null;
    for (const mintUrl of this.mintsForNewQuote()) {
      try {
        const quote = await this.createQuoteAt(
          mintUrl,
          amountSats,
          memo,
          options,
        );
        this.createFailedAt.delete(mintUrl);
        return quote;
      } catch (error) {
        lastError = error;
        this.createFailedAt.set(mintUrl, this.now());
        console.warn(
          `[payments] Quote creation failed at ${mintUrl}; trying the next mint:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    throw lastError ?? new Error("No Cashu mint could create a quote");
  }

  async checkQuote(
    providerQuoteId: string,
    mintUrl: string = this.mintUrls[0],
  ): Promise<LightningQuoteStatus> {
    const quote = await this.limiter.run(mintUrl, async () => {
      const wallet = await this.getWallet(mintUrl);
      return await withPaymentTimeout(
        wallet.checkMintQuoteBolt11(providerQuoteId),
        this.operationTimeoutMs,
        "Cashu quote verification",
      );
    });
    const state = String(quote.state ?? "").toUpperCase();
    return {
      state: state === "PAID"
        ? "paid"
        : state === "ISSUED"
        ? "issued"
        : state === "EXPIRED"
        ? "expired"
        : "pending",
      amountSats: this.toRequiredInt(quote.amount, "mint quote amount"),
      unit: String(quote.unit),
    };
  }

  /**
   * Mints in preference order for a new quote: healthy ones first, then (so a
   * brief outage everywhere never blocks checkout) the rest, oldest failure first.
   */
  private mintsForNewQuote(): string[] {
    const now = this.now();
    const healthy: string[] = [];
    const cooling: string[] = [];
    for (const mintUrl of this.mintUrls) {
      const failedAt = this.createFailedAt.get(mintUrl);
      const resting = failedAt !== undefined &&
        now - failedAt < CREATE_COOLDOWN_MS;
      if (resting || this.limiter.waitMs(mintUrl) > 0) cooling.push(mintUrl);
      else healthy.push(mintUrl);
    }
    cooling.sort((a, b) =>
      (this.createFailedAt.get(a) ?? 0) - (this.createFailedAt.get(b) ?? 0)
    );
    return [...healthy, ...cooling];
  }

  private async createQuoteAt(
    mintUrl: string,
    amountSats: number,
    memo: string,
    options: CreateQuoteOptions,
  ): Promise<LightningQuote> {
    const wallet = await this.getWallet(mintUrl);
    const lock = options.lockPubkey && supportsLockedQuotes(wallet)
      ? options.lockPubkey
      : null;
    const quote = await withPaymentTimeout(
      lock
        ? wallet.createLockedMintQuote(amountSats, lock, memo)
        : wallet.createMintQuoteBolt11(amountSats, memo),
      this.operationTimeoutMs,
      "Cashu quote creation",
    );
    // cashu-ts only checks that a locked quote carries some pubkey. A quote
    // locked to any other key could never be claimed by the treasury, so the
    // buyer's payment would be stranded: refuse it and try the next mint.
    if (
      lock &&
      String((quote as { pubkey?: unknown }).pubkey ?? "").toLowerCase() !==
        lock.toLowerCase()
    ) {
      throw new Error("Cashu mint locked the quote to a different key");
    }
    return {
      providerQuoteId: String(quote.quote),
      invoice: String(quote.request),
      expiresAt: this.toOptionalInt(quote.expiry),
      amountSats: this.toRequiredInt(quote.amount, "mint quote amount"),
      unit: String(quote.unit),
      mintUrl,
      locked: lock !== null,
    };
  }

  private async getWallet(mintUrl: string): Promise<Wallet> {
    let pending = this.wallets.get(mintUrl);
    if (!pending) {
      const wallet = this.walletFactory(mintUrl);
      pending = withPaymentTimeout(
        wallet.loadMint(),
        this.operationTimeoutMs,
        "Cashu mint initialization",
      ).then(() => wallet);
      this.wallets.set(mintUrl, pending);
    }
    try {
      return await pending;
    } catch (error) {
      if (this.wallets.get(mintUrl) === pending) this.wallets.delete(mintUrl);
      throw error;
    }
  }

  private toOptionalInt(value: unknown): number | null {
    if (typeof value === "number" && Number.isFinite(value)) {
      return Math.floor(value);
    }
    if (typeof value === "bigint") return Number(value);
    return null;
  }

  /** Converts Cashu's number/bigint/Amount representations without truncation. */
  private toRequiredInt(value: unknown, label: string): number {
    if (
      typeof value === "object" && value !== null &&
      "toNumber" in value && typeof value.toNumber === "function"
    ) {
      value = value.toNumber();
    }
    const parsed = typeof value === "bigint" ? Number(value) : Number(value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error(`Invalid ${label}`);
    }
    return parsed;
  }
}

/** Whether a loaded mint advertises NUT-20 (signature-locked mint quotes). */
export function supportsLockedQuotes(wallet: Wallet): boolean {
  try {
    return Boolean(wallet.getMintInfo().isSupported(20).supported);
  } catch {
    return false;
  }
}
