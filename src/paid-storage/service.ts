import {
  consumePaymentRateLimit,
  PaymentThrottledError,
  type PersistPayment,
  withPaymentOperation,
} from "../payments/operation-lock.ts";
import type { Client } from "@libsql/client";
import { ulid } from "@std/ulid";
import { MintBusyError } from "../payments/mint-ask-limiter.ts";
import { createQuoteLockKey } from "../payments/quote-lock.ts";
import type { PaidStorageConfig } from "../config/schema.ts";
import {
  countOpenStoragePurchases,
  creditStorageAlignedPurchase,
  creditStorageExtensionPurchase,
  creditStoragePurchase,
  expireStoragePurchase,
  findPendingStorageAlignedPurchase,
  findPendingStorageExtensionPurchase,
  findPendingStoragePurchase,
  findPendingStorageUpgradePurchase,
  getStoragePurchase,
  getStorageQuotaSummary,
  insertStorageAlignedPurchase,
  insertStorageExtensionPurchase,
  insertStoragePurchase,
  insertStorageUpgradePurchase,
  listActiveStorageGrants,
  listPendingStoragePurchases,
  listStorageAlignmentTargets,
  listStoragePurchases,
  purgeExpiredStoragePurchases,
  type StorageAlignmentTargetRecord,
  type StorageGrantRecord,
  type StoragePurchaseRecord,
  type StorageQuotaSummary,
} from "../db/paid-storage.ts";
import {
  CashuPaymentProvider,
  type LightningQuoteProvider,
} from "../payments/cashu.ts";
import {
  claimTreasuryTransfer,
  clearTreasuryMelt,
  completeTreasuryTransfer,
  listDueTreasuryTransferIds,
  renewTreasuryLease,
  retryTreasuryTransfer,
  saveTreasuryClaim,
  saveTreasuryMelt,
} from "../db/treasury.ts";
import {
  CashuTreasuryForwarder,
  type TreasuryForwarder,
} from "../payments/treasury.ts";

export interface StoragePackage {
  units: number;
  quotaBytes: number;
  priceSatsPerYear: number;
}

/** The buyer's current package: all active paid grants taken together. */
export interface StoragePackageSummary {
  units: number;
  quotaBytes: number;
  /** When the package ends (latest grant expiry). */
  expiresAt: number;
  /** True when every grant ends together, as packages bought here always do. */
  aligned: boolean;
}

export interface StorageUpgradePreview {
  currentUnits: number;
  targetUnits: number;
  targetExpiresAt: number;
  remainingSeconds: number;
  addedBytes: number;
  baseAmountSats: number;
  alignmentAmountSats: number;
  amountSats: number;
  grantChanges: StorageAlignmentTargetRecord[];
}

export interface PaidStoragePlan {
  /**
   * False while storage sales are paused: the quota (free tier included) is
   * still enforced, but no invoice is ever created.
   */
  purchasesEnabled: boolean;
  /** Non-expiring free storage every uploader gets; 0 means no free tier. */
  freeQuotaBytes: number;
  /** Fixed package sizes; empty means free-form capacity purchases. */
  packages: StoragePackage[];
  quotaBytesPerUnit: number;
  durationDays: number;
  priceUsdCents: number;
  priceSats: number;
  maxUnitsPerPurchase: number;
  maxDurationYears: number;
}

export interface StorageAlignmentPreview {
  storageUnits: number;
  durationYears: number;
  alignExpiry: boolean;
  selectedExpiresAt: number;
  targetExpiresAt: number;
  baseAmountSats: number;
  alignmentAmountSats: number;
  amountSats: number;
  newStorageExtraSeconds: number;
  existingStorageBytesExtended: number;
  grantChanges: StorageAlignmentTargetRecord[];
}

/**
 * Payout attempts at or beyond this count log an operator alert on every sweep.
 * With the 1-hour backoff cap this fires within roughly the first day of a
 * persistently failing payout. Retries never stop: the settled proofs stay in
 * the outbox row and remain recoverable.
 */
const TREASURY_ATTEMPT_ALERT_THRESHOLD = 24;

/**
 * Maximum distinct unpaid invoices one pubkey may hold open at once. Retrying
 * an identical selection reuses its pending purchase and is never capped; this
 * only stops varied selections from minting unbounded external mint quotes.
 */
const MAX_OPEN_STORAGE_PURCHASES = 10;

/**
 * An upgrade runs only to the current package expiry. With less than this
 * left, the buyer would pay for space that ends before (or soon after) the
 * invoice settles, so they are asked to extend first, then upgrade.
 */
const MIN_UPGRADE_REMAINING_SECONDS = 24 * 60 * 60;

/** Unpaid checkout rows are purged this long after both row and invoice expired. */
const STORAGE_PURCHASE_RETENTION_SECONDS = 90 * 24 * 60 * 60;

/** Refusal for any new checkout while paid storage is off or sales are paused. */
export class PurchasesUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PurchasesUnavailableError";
  }
}

/** The refusal text when sales are paused; clients and tests match on it. */
export const PURCHASES_PAUSED_MESSAGE = "Storage purchases are paused";

/** Coordinates Cashu Lightning quotes with durable annual quota grants. */
export class PaidStorageService {
  private readonly payments: LightningQuoteProvider;
  private readonly treasury: TreasuryForwarder;

  constructor(
    private readonly db: Client,
    private readonly config: PaidStorageConfig,
    payments?: LightningQuoteProvider,
    treasury?: TreasuryForwarder,
  ) {
    this.payments = payments ?? new CashuPaymentProvider(this.mintUrls);
    this.treasury = treasury ??
      new CashuTreasuryForwarder(this.mintUrls[0]);
  }

  /** Configured mints, best first; the first one is the default. */
  private get mintUrls(): string[] {
    const listed = this.config.cashu.mintUrls ?? [];
    return listed.length > 0 ? listed : [this.config.cashu.mintUrl];
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  /** True only when quotas are on and sales are open. */
  get purchasesEnabled(): boolean {
    return this.config.enabled && this.config.purchasesEnabled;
  }

  /**
   * Throws unless a new checkout may start. Every purchase and preview entry
   * point calls this first, before any quote, rate-limit row or lock, so a
   * paused server never reaches the mint.
   */
  assertPurchasesOpen(): void {
    if (!this.config.enabled) {
      throw new PurchasesUnavailableError("Paid storage is disabled");
    }
    if (!this.config.purchasesEnabled) {
      throw new PurchasesUnavailableError(PURCHASES_PAUSED_MESSAGE);
    }
  }

  get plan(): PaidStoragePlan {
    return {
      purchasesEnabled: this.purchasesEnabled,
      freeQuotaBytes: this.config.freeQuotaBytes,
      packages: this.packageUnits.map((units) => ({
        units,
        quotaBytes: units * this.config.quotaBytesPerUnit,
        priceSatsPerYear: units * this.config.priceSats,
      })),
      quotaBytesPerUnit: this.config.quotaBytesPerUnit,
      durationDays: this.config.durationDays,
      priceUsdCents: this.config.priceUsdCents,
      priceSats: this.config.priceSats,
      maxUnitsPerPurchase: this.config.maxUnitsPerPurchase,
      maxDurationYears: this.config.maxDurationYears,
    };
  }

  async getQuota(pubkey: string): Promise<StorageQuotaSummary> {
    return await getStorageQuotaSummary(
      this.db,
      pubkey,
      this.now(),
      this.config.freeQuotaBytes,
    );
  }

  async getActiveGrants(pubkey: string): Promise<StorageGrantRecord[]> {
    return await listActiveStorageGrants(this.db, pubkey, this.now());
  }

  /** Summarizes the buyer's active paid grants as one package, or null. */
  async getPackage(pubkey: string): Promise<StoragePackageSummary | null> {
    const grants = await this.getActiveGrants(pubkey);
    if (grants.length === 0) return null;
    const quotaBytes = grants.reduce((sum, grant) => sum + grant.quotaBytes, 0);
    const expiries = grants.map((grant) => grant.expiresAt);
    return {
      units: Math.round(quotaBytes / this.config.quotaBytesPerUnit),
      quotaBytes,
      expiresAt: Math.max(...expiries),
      aligned: Math.min(...expiries) === Math.max(...expiries),
    };
  }

  /**
   * Prices moving the buyer's current package up to a bigger one. The new
   * capacity runs to the current expiry, so the buyer pays the size difference
   * for the time left; any grant ending earlier is raised to that expiry and
   * charged for the gap (both at the normal per-unit-year price, rounded up
   * once).
   */
  async previewUpgrade(
    pubkey: string,
    targetUnits: number,
    now = this.now(),
  ): Promise<StorageUpgradePreview> {
    this.assertPurchasesOpen();
    if (!this.packageUnits.includes(targetUnits)) {
      throw new RangeError("Choose one of the offered storage packages");
    }
    const grants = await listActiveStorageGrants(this.db, pubkey, now);
    if (grants.length === 0) {
      throw new RangeError("No active package to upgrade; buy one instead");
    }
    const currentBytes = grants.reduce((sum, g) => sum + g.quotaBytes, 0);
    const targetBytes = targetUnits * this.config.quotaBytesPerUnit;
    if (targetBytes <= currentBytes) {
      throw new RangeError("Upgrade to a package bigger than your current one");
    }
    const targetExpiresAt = Math.max(...grants.map((g) => g.expiresAt));
    const remainingSeconds = targetExpiresAt - now;
    if (remainingSeconds < MIN_UPGRADE_REMAINING_SECONDS) {
      throw new RangeError(
        "Your package ends within a day; extend it first, then upgrade",
      );
    }
    const addedBytes = targetBytes - currentBytes;
    const grantChanges = grants
      .filter((g) => g.expiresAt < targetExpiresAt)
      .map((g) => ({
        grantPurchaseId: g.purchaseId,
        quotaBytes: g.quotaBytes,
        originalExpiresAt: g.expiresAt,
        targetExpiresAt,
      }));
    const unitYear = BigInt(this.config.quotaBytesPerUnit) *
      BigInt(this.durationSecondsPerYear);
    const price = BigInt(this.config.priceSats);
    const ceilSats = (byteSeconds: bigint) =>
      Number((byteSeconds * price + unitYear - 1n) / unitYear);
    const baseByteSeconds = BigInt(addedBytes) * BigInt(remainingSeconds);
    const alignByteSeconds = grantChanges.reduce(
      (sum, g) =>
        sum +
        BigInt(g.quotaBytes) * BigInt(targetExpiresAt - g.originalExpiresAt),
      0n,
    );
    const baseAmountSats = Math.max(1, ceilSats(baseByteSeconds));
    const amountSats = Math.max(
      baseAmountSats,
      ceilSats(baseByteSeconds + alignByteSeconds),
    );
    return {
      currentUnits: Math.round(currentBytes / this.config.quotaBytesPerUnit),
      targetUnits,
      targetExpiresAt,
      remainingSeconds,
      addedBytes,
      baseAmountSats,
      alignmentAmountSats: amountSats - baseAmountSats,
      amountSats,
      grantChanges,
    };
  }

  async createUpgradePurchase(
    pubkey: string,
    targetUnits: number,
  ): Promise<StoragePurchaseRecord> {
    this.assertPurchasesOpen();
    return await withPaymentOperation(
      this.db,
      `checkout:${pubkey}`,
      (persist) => this.createUpgrade(pubkey, targetUnits, persist),
    );
  }

  private async createUpgrade(
    pubkey: string,
    targetUnits: number,
    persist: PersistPayment,
  ): Promise<StoragePurchaseRecord> {
    const now = this.now();
    const preview = await this.previewUpgrade(pubkey, targetUnits, now);
    const existing = await findPendingStorageUpgradePurchase(
      this.db,
      pubkey,
      targetUnits,
      preview.targetExpiresAt,
      now,
    );
    // The prorated price falls as the expiry nears; reuse an open invoice only
    // while it still matches, so the buyer is never charged a stale higher price.
    if (existing && existing.amountSats === preview.amountSats) return existing;

    await this.assertOpenPurchaseCapacity(pubkey, now);
    await consumePaymentRateLimit(this.db, "quote", pubkey);
    const lockKey = createQuoteLockKey();
    const quote = await this.payments.createQuote(
      preview.amountSats,
      `Fanfares Blossom: upgrade to ${targetUnits} GB storage`,
      { lockPubkey: lockKey.pubkey },
    );
    const lock = quote.locked ? lockKey.secret : null;
    this.assertQuoteTerms(quote, preview.amountSats);
    const addedUnits = targetUnits - preview.currentUnits;
    const purchase: StoragePurchaseRecord = {
      id: ulid(),
      pubkey,
      units: Math.max(1, addedUnits),
      quotaBytes: preview.addedBytes,
      durationSeconds: preview.remainingSeconds,
      amountSats: preview.amountSats,
      invoice: quote.invoice,
      providerQuoteId: quote.providerQuoteId,
      mintUrl: quote.mintUrl ?? this.mintUrls[0],
      paymentLocked: lock !== null,
      state: "pending",
      invoiceExpires: quote.expiresAt,
      createdAt: now,
      paidAt: null,
      creditedAt: null,
      purchaseType: "upgrade",
      alignedExpiresAt: preview.targetExpiresAt,
      baseAmountSats: preview.baseAmountSats,
      alignmentAmountSats: preview.alignmentAmountSats,
      targetUnits,
    };
    await persist(async (db) => {
      await insertStorageUpgradePurchase(
        db,
        purchase,
        preview.targetExpiresAt,
        targetUnits,
        preview.grantChanges,
      );
      await this.recordQuoteProvider(db, purchase, lock);
    });
    return purchase;
  }

  /**
   * Picks the checkout that covers an upload needing `shortfallBytes` more
   * quota: with packages, the smallest package (or upgrade) that fits; without,
   * the exact number of units for one year. Returns null when even the largest
   * option cannot cover it.
   */
  async purchaseForShortfall(
    pubkey: string,
    shortfallBytes: number,
  ): Promise<{ purchase: StoragePurchaseRecord; units: number } | null> {
    this.assertPurchasesOpen();
    const unit = this.config.quotaBytesPerUnit;
    if (this.packageUnits.length === 0) {
      const units = Math.ceil(shortfallBytes / unit);
      if (units > this.config.maxUnitsPerPurchase) return null;
      return { purchase: await this.getOrCreatePurchase(pubkey, units), units };
    }
    const current = await this.getPackage(pubkey);
    const neededUnits = Math.ceil(
      ((current?.quotaBytes ?? 0) + shortfallBytes) / unit,
    );
    const target = this.packageUnits.find((units) => units >= neededUnits);
    if (target === undefined) return null;
    const purchase = current
      ? await this.createUpgradePurchase(pubkey, target)
      : await this.getOrCreatePurchase(pubkey, target);
    return { purchase, units: target };
  }

  async getOrCreatePurchase(
    pubkey: string,
    storageUnits: number,
    durationYears = 1,
    alignExpiry = false,
  ): Promise<StoragePurchaseRecord> {
    this.assertPurchasesOpen();
    return await withPaymentOperation(
      this.db,
      `checkout:${pubkey}`,
      (persist) =>
        this.createPurchase(
          pubkey,
          storageUnits,
          durationYears,
          alignExpiry,
          persist,
        ),
    );
  }

  private async createPurchase(
    pubkey: string,
    storageUnits: number,
    durationYears: number,
    alignExpiry: boolean,
    persist: PersistPayment,
  ): Promise<StoragePurchaseRecord> {
    this.assertPurchasesOpen();
    const now = this.now();
    if (this.packageUnits.length > 0) {
      if (!this.packageUnits.includes(storageUnits)) {
        throw new RangeError("Choose one of the offered storage packages");
      }
      if ((await listActiveStorageGrants(this.db, pubkey, now)).length > 0) {
        throw new RangeError(
          "You already have a storage package; extend or upgrade it instead",
        );
      }
    }
    const preview = await this.previewPurchase(
      pubkey,
      storageUnits,
      durationYears,
      alignExpiry,
      now,
    );
    const amountSats = preview.amountSats;
    const quotaBytes = storageUnits * this.config.quotaBytesPerUnit;
    const durationSeconds = durationYears * this.durationSecondsPerYear;
    const existing = preview.alignExpiry
      ? await findPendingStorageAlignedPurchase(
        this.db,
        pubkey,
        storageUnits,
        amountSats,
        quotaBytes,
        durationSeconds,
        now,
      )
      : await findPendingStoragePurchase(
        this.db,
        pubkey,
        storageUnits,
        amountSats,
        quotaBytes,
        durationSeconds,
        now,
      );
    if (existing) {
      if (!preview.alignExpiry) return existing;
      const storedTargets = (await listStorageAlignmentTargets(
        this.db,
        existing.id,
      )).map((target) =>
        `${target.grantPurchaseId}:${target.quotaBytes}:${target.originalExpiresAt}`
      ).sort();
      const currentTargets = preview.grantChanges
        .map((target) =>
          `${target.grantPurchaseId}:${target.quotaBytes}:${target.originalExpiresAt}`
        )
        .sort();
      if (storedTargets.join(",") === currentTargets.join(",")) {
        return existing;
      }
    }

    await this.assertOpenPurchaseCapacity(pubkey, now);
    await consumePaymentRateLimit(this.db, "quote", pubkey);
    const lockKey = createQuoteLockKey();
    const quote = await this.payments.createQuote(
      amountSats,
      "Fanfares Blossom: " + storageUnits + " storage unit" +
        (storageUnits === 1 ? "" : "s") + " for " + durationYears +
        " year" + (durationYears === 1 ? "" : "s"),
      { lockPubkey: lockKey.pubkey },
    );
    const lock = quote.locked ? lockKey.secret : null;
    this.assertQuoteTerms(quote, amountSats);
    const purchase: StoragePurchaseRecord = {
      id: ulid(),
      pubkey,
      units: storageUnits,
      quotaBytes,
      durationSeconds,
      amountSats,
      invoice: quote.invoice,
      providerQuoteId: quote.providerQuoteId,
      mintUrl: quote.mintUrl ?? this.mintUrls[0],
      paymentLocked: lock !== null,
      state: "pending",
      invoiceExpires: quote.expiresAt,
      createdAt: now,
      paidAt: null,
      creditedAt: null,
      purchaseType: "new",
      alignedExpiresAt: preview.alignExpiry ? preview.targetExpiresAt : null,
      baseAmountSats: preview.baseAmountSats,
      alignmentAmountSats: preview.alignmentAmountSats,
    };
    await persist(async (db) => {
      if (preview.alignExpiry) {
        await insertStorageAlignedPurchase(
          db,
          purchase,
          preview.targetExpiresAt,
          preview.grantChanges,
        );
      } else {
        await insertStoragePurchase(db, purchase);
      }
      await this.recordQuoteProvider(db, purchase, lock);
    });
    return purchase;
  }

  async previewPurchase(
    pubkey: string,
    storageUnits: number,
    durationYears: number,
    alignExpiry: boolean,
    now = this.now(),
  ): Promise<StorageAlignmentPreview> {
    this.assertPurchasesOpen();
    this.validateSelection(storageUnits, durationYears);
    const selectedExpiresAt = now + durationYears * this.durationSecondsPerYear;
    const grants = alignExpiry
      ? await listActiveStorageGrants(this.db, pubkey, now)
      : [];
    const shouldAlign = alignExpiry && grants.length > 0;
    const targetExpiresAt = shouldAlign
      ? Math.max(selectedExpiresAt, ...grants.map((grant) => grant.expiresAt))
      : selectedExpiresAt;
    const grantChanges = shouldAlign
      ? grants.map((grant) => ({
        grantPurchaseId: grant.purchaseId,
        quotaBytes: grant.quotaBytes,
        originalExpiresAt: grant.expiresAt,
        targetExpiresAt,
      }))
      : [];
    const newStorageExtraSeconds = targetExpiresAt - selectedExpiresAt;
    const extraByteSeconds =
      BigInt(storageUnits * this.config.quotaBytesPerUnit) *
        BigInt(newStorageExtraSeconds) +
      grantChanges.reduce(
        (total, grant) =>
          total +
          BigInt(grant.quotaBytes) *
            BigInt(targetExpiresAt - grant.originalExpiresAt),
        0n,
      );
    const unitYearByteSeconds = BigInt(this.config.quotaBytesPerUnit) *
      BigInt(this.durationSecondsPerYear);
    const baseAmountSats = storageUnits * durationYears * this.config.priceSats;
    const alignmentAmountSats = Number(
      (extraByteSeconds * BigInt(this.config.priceSats) + unitYearByteSeconds -
        1n) /
        unitYearByteSeconds,
    );
    const totalByteSeconds =
      BigInt(storageUnits * this.config.quotaBytesPerUnit) *
        BigInt(durationYears * this.durationSecondsPerYear) + extraByteSeconds;
    if (
      totalByteSeconds >
        BigInt(this.config.maxUnitsPerPurchase) * unitYearByteSeconds
    ) {
      throw new RangeError(
        "Aligned checkout exceeds the " + this.config.maxUnitsPerPurchase +
          " GiB-year checkout limit",
      );
    }
    return {
      storageUnits,
      durationYears,
      alignExpiry: shouldAlign,
      selectedExpiresAt,
      targetExpiresAt,
      baseAmountSats,
      alignmentAmountSats,
      amountSats: baseAmountSats + alignmentAmountSats,
      newStorageExtraSeconds,
      existingStorageBytesExtended: grantChanges.reduce(
        (total, grant) =>
          total +
          (grant.originalExpiresAt < grant.targetExpiresAt
            ? grant.quotaBytes
            : 0),
        0,
      ),
      grantChanges,
    };
  }

  async createExtensionPurchase(
    pubkey: string,
    durationYears: number,
  ): Promise<StoragePurchaseRecord> {
    this.assertPurchasesOpen();
    return await withPaymentOperation(
      this.db,
      `checkout:${pubkey}`,
      (persist) => this.createExtension(pubkey, durationYears, persist),
    );
  }

  private async createExtension(
    pubkey: string,
    durationYears: number,
    persist: PersistPayment,
  ): Promise<StoragePurchaseRecord> {
    this.assertPurchasesOpen();
    if (
      !Number.isInteger(durationYears) || durationYears < 1 ||
      durationYears > this.config.maxDurationYears
    ) {
      throw new RangeError(
        "Duration must be between 1 and " +
          this.config.maxDurationYears + " years",
      );
    }

    const now = this.now();
    const targets = await listActiveStorageGrants(this.db, pubkey, now);
    if (targets.length === 0) {
      throw new RangeError("No active storage is available to extend");
    }
    const quotaBytes = targets.reduce(
      (total, grant) => total + grant.quotaBytes,
      0,
    );
    const storageUnits = Math.ceil(
      quotaBytes / this.config.quotaBytesPerUnit,
    );
    const billableUnits = storageUnits * durationYears;
    if (billableUnits > this.config.maxUnitsPerPurchase) {
      throw new RangeError(
        "Extension exceeds the " + this.config.maxUnitsPerPurchase +
          " GiB-year checkout limit",
      );
    }

    const amountSats = billableUnits * this.config.priceSats;
    const durationSeconds = durationYears * this.durationSecondsPerYear;
    const existing = await findPendingStorageExtensionPurchase(
      this.db,
      pubkey,
      storageUnits,
      amountSats,
      quotaBytes,
      durationSeconds,
      targets.map((target) => target.purchaseId),
      now,
    );
    if (existing) return existing;
    await this.assertOpenPurchaseCapacity(pubkey, now);
    await consumePaymentRateLimit(this.db, "quote", pubkey);
    const lockKey = createQuoteLockKey();
    const quote = await this.payments.createQuote(
      amountSats,
      "Fanfares Blossom: extend " + storageUnits + " storage unit" +
        (storageUnits === 1 ? "" : "s") + " by " + durationYears +
        " year" + (durationYears === 1 ? "" : "s"),
      { lockPubkey: lockKey.pubkey },
    );
    const lock = quote.locked ? lockKey.secret : null;
    this.assertQuoteTerms(quote, amountSats);
    const purchase: StoragePurchaseRecord = {
      id: ulid(),
      pubkey,
      units: storageUnits,
      quotaBytes,
      durationSeconds,
      amountSats,
      invoice: quote.invoice,
      providerQuoteId: quote.providerQuoteId,
      mintUrl: quote.mintUrl ?? this.mintUrls[0],
      paymentLocked: lock !== null,
      state: "pending",
      invoiceExpires: quote.expiresAt,
      createdAt: now,
      paidAt: null,
      creditedAt: null,
      purchaseType: "extension",
      alignedExpiresAt: null,
      baseAmountSats: amountSats,
      alignmentAmountSats: 0,
    };
    await persist(async (db) => {
      await insertStorageExtensionPurchase(db, purchase, targets);
      await this.recordQuoteProvider(db, purchase, lock);
    });
    return purchase;
  }

  private validateSelection(
    storageUnits: number,
    durationYears: number,
  ): void {
    if (
      !Number.isInteger(storageUnits) || storageUnits < 1 ||
      !Number.isInteger(durationYears) || durationYears < 1 ||
      durationYears > this.config.maxDurationYears ||
      storageUnits * durationYears > this.config.maxUnitsPerPurchase
    ) {
      throw new RangeError(
        "Selection must be 1-" + this.config.maxDurationYears +
          " years and no more than " + this.config.maxUnitsPerPurchase +
          " GiB-years",
      );
    }
  }

  async refreshPurchase(
    id: string,
    pubkey: string,
  ): Promise<StoragePurchaseRecord | null> {
    const purchase = await getStoragePurchase(this.db, id, pubkey);
    if (!purchase || purchase.state !== "pending") return purchase;

    const mintUrl = await this.purchaseMint(purchase.id);
    await consumePaymentRateLimit(this.db, "verify", pubkey);
    let providerStatus;
    try {
      providerStatus = await this.payments.checkQuote(
        purchase.providerQuoteId,
        mintUrl,
      );
    } catch (error) {
      // This server is pacing its asks to the mint; the purchase is unchanged
      // and the next check (or the buyer's NUT-17 push) will settle it.
      if (error instanceof MintBusyError) return purchase;
      if (this.isInvoiceExpired(purchase)) {
        // Keep the durable row pending so a later healthy mint check can still
        // credit a payment made immediately before expiry. The public response
        // is terminal because the invoice can no longer accept a new payment.
        return { ...purchase, state: "expired" };
      }
      throw error;
    }
    this.assertQuoteTerms(providerStatus, purchase.amountSats);
    if (providerStatus.state === "issued") {
      throw new Error(
        "Cashu storage quote was issued before the server credited the purchase",
      );
    }
    if (providerStatus.state === "paid") {
      const now = this.now();
      if (purchase.alignedExpiresAt !== null) {
        await creditStorageAlignedPurchase(
          this.db,
          purchase,
          now,
          this.treasuryDestination,
        );
      } else if (purchase.purchaseType === "extension") {
        await creditStorageExtensionPurchase(
          this.db,
          purchase,
          now,
          this.treasuryDestination,
        );
      } else {
        await creditStoragePurchase(
          this.db,
          purchase,
          now,
          this.treasuryDestination,
        );
      }
      if (!this.treasuryDestination) {
        // An invoice opened before sales were paused (or on a server with
        // forwarding off) was paid: the buyer gets the space, but no
        // forwarding row exists, so the sats stay with the mint quote until
        // an operator moves them by hand.
        console.error(
          `[treasury] ALERT: credited purchase ${purchase.id} (${purchase.amountSats} sats) with treasury forwarding off. ` +
            "The sats were not forwarded; settle them by hand.",
        );
      }
      this.forwardTreasuryPurchase(purchase.id).catch((error) => {
        console.error(
          `[treasury] Immediate forwarding failed for ${purchase.id}:`,
          error,
        );
      });
      return await getStoragePurchase(this.db, id, pubkey);
    }
    if (providerStatus.state === "expired") {
      await expireStoragePurchase(this.db, purchase.id);
      return await getStoragePurchase(this.db, id, pubkey);
    }
    if (this.isInvoiceExpired(purchase)) {
      await expireStoragePurchase(this.db, purchase.id);
      return await getStoragePurchase(this.db, id, pubkey);
    }
    return purchase;
  }

  /** Refuses a new external mint quote when the buyer already has the maximum open invoices. */
  private async assertOpenPurchaseCapacity(
    pubkey: string,
    now: number,
  ): Promise<void> {
    const open = await countOpenStoragePurchases(this.db, pubkey, now);
    if (open >= MAX_OPEN_STORAGE_PURCHASES) {
      throw new PaymentThrottledError(
        "Too many unpaid storage invoices are open; pay or expire one before creating another",
      );
    }
  }

  /** Reconciles a bounded pending-purchase batch without relying on a browser retaining an ID. */
  async processPendingPurchases(
    limit = 100,
    pubkey?: string,
  ): Promise<void> {
    if (!pubkey) {
      try {
        await purgeExpiredStoragePurchases(
          this.db,
          this.now() - STORAGE_PURCHASE_RETENTION_SECONDS,
        );
      } catch (error) {
        console.error("[paid-storage] Expired-purchase purge failed:", error);
      }
    }
    const purchases = await listPendingStoragePurchases(
      this.db,
      limit,
      pubkey,
    );
    for (const purchase of purchases) {
      try {
        await this.refreshPurchase(purchase.id, purchase.pubkey);
      } catch (error) {
        console.error(
          `[paid-storage] Settlement check failed for ${purchase.id}:`,
          error,
        );
      }
    }
  }

  /** Returns the authenticated buyer's durable purchase history for cross-device recovery. */
  async listPurchases(pubkey: string): Promise<StoragePurchaseRecord[]> {
    const purchases = await listStoragePurchases(this.db, pubkey);
    return purchases.map((purchase) =>
      this.isInvoiceExpired(purchase)
        ? { ...purchase, state: "expired" }
        : purchase
    );
  }

  /** Reports whether a still-pending BOLT11 quote is past its server-recorded deadline. */
  private isInvoiceExpired(purchase: StoragePurchaseRecord): boolean {
    return purchase.state === "pending" && purchase.invoiceExpires !== null &&
      purchase.invoiceExpires <= this.now();
  }

  /** Fails closed when the mint returns terms that differ from the purchase. */
  private assertQuoteTerms(
    quote: { amountSats: number; unit: string },
    expectedAmountSats: number,
  ): void {
    if (
      quote.unit !== "sat" || quote.amountSats !== expectedAmountSats ||
      !Number.isSafeInteger(quote.amountSats)
    ) {
      throw new Error("Cashu mint quote does not match the storage purchase");
    }
  }

  /** Processes due durable payouts from the server retry loop after paid storage has been activated. */
  async processDueTreasuryTransfers(limit = 10): Promise<void> {
    if (!this.treasuryDestination) return;
    const now = this.now();
    const ids = await listDueTreasuryTransferIds(this.db, now, limit);
    for (const id of ids) {
      try {
        await this.forwardTreasuryPurchase(id);
      } catch (error) {
        console.error(`[treasury] Retry failed for ${id}:`, error);
      }
    }
  }

  /** Advances one leased Cashu claim and Lightning payout without allowing concurrent duplicate melts. */
  private async forwardTreasuryPurchase(purchaseId: string): Promise<void> {
    if (!this.treasuryDestination) return;
    const claimed = await claimTreasuryTransfer(
      this.db,
      purchaseId,
      this.now(),
      600,
    );
    if (!claimed) return;
    const renewLease = () =>
      renewTreasuryLease(this.db, purchaseId, claimed.leaseToken, this.now());
    if (claimed.attemptCount >= TREASURY_ATTEMPT_ALERT_THRESHOLD) {
      console.error(
        `[treasury] ALERT: payout for ${purchaseId} is on attempt ` +
          `${claimed.attemptCount}; operator attention needed. Settled proofs ` +
          `remain recoverable in storage_treasury_transfers.`,
      );
    }
    try {
      const mintUrl = await this.purchaseMint(purchaseId);
      let mintPreviewJson = claimed.mintPreviewJson;
      if (!mintPreviewJson) {
        await renewLease();
        mintPreviewJson = await this.treasury.prepareClaim(
          claimed.grossAmountSats,
          await this.providerQuoteIdForPurchase(purchaseId),
          mintUrl,
          await this.lockSecretForPurchase(purchaseId),
        );
        await saveTreasuryClaim(this.db, purchaseId, this.now(), {
          mintPreviewJson,
        }, claimed.leaseToken);
      }

      let proofsJson = claimed.proofsJson;
      if (!proofsJson) {
        await renewLease();
        proofsJson = await this.treasury.completeClaim(
          mintPreviewJson,
          mintUrl,
        );
        await saveTreasuryClaim(this.db, purchaseId, this.now(), {
          proofsJson,
        }, claimed.leaseToken);
      }

      let meltPreviewJson = claimed.meltPreviewJson;
      if (!meltPreviewJson) {
        await renewLease();
        const prepared = await this.treasury.preparePayout(
          proofsJson,
          claimed.destination,
          claimed.grossAmountSats,
          mintUrl,
        );
        meltPreviewJson = prepared.meltPreviewJson;
        await saveTreasuryMelt(
          this.db,
          purchaseId,
          this.now(),
          meltPreviewJson,
          prepared.forwardedAmountSats,
          prepared.feeReserveSats,
          claimed.leaseToken,
        );
      }

      let completed;
      try {
        await renewLease();
        completed = await this.treasury.completePayout(
          meltPreviewJson,
          mintUrl,
        );
      } catch (error) {
        await this.discardTerminallyFailedMelt(
          purchaseId,
          meltPreviewJson,
          claimed.leaseToken,
          mintUrl,
        );
        throw error;
      }
      if (!completed.paid) {
        await this.discardTerminallyFailedMelt(
          purchaseId,
          meltPreviewJson,
          claimed.leaseToken,
          mintUrl,
        );
        throw new Error(
          "Cashu mint reports the treasury payment is still pending",
        );
      }
      await completeTreasuryTransfer(
        this.db,
        purchaseId,
        this.now(),
        completed.changeProofsJson,
        completed.paymentPreimage,
        claimed.leaseToken,
      );
      console.log(
        `[treasury] Forwarded storage purchase ${purchaseId} to ${claimed.destination}`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await retryTreasuryTransfer(
        this.db,
        purchaseId,
        claimed.attemptCount,
        this.now(),
        message,
        claimed.leaseToken,
      );
      throw error;
    }
  }

  /**
   * Clears a melt preview whose Lightning invoice the mint reports as expired
   * and unpaid, so the next sweep prepares a fresh invoice from the persisted
   * proofs instead of replaying a dead quote forever. Any uncertainty (PENDING,
   * PAID, or an unreachable mint) keeps the preview, which is always safe.
   */
  private async discardTerminallyFailedMelt(
    purchaseId: string,
    meltPreviewJson: string,
    leaseToken: string,
    mintUrl: string,
  ): Promise<void> {
    let terminal = false;
    try {
      terminal = await this.treasury.isPayoutTerminallyFailed(
        meltPreviewJson,
        mintUrl,
      );
    } catch {
      return;
    }
    if (!terminal) return;
    await clearTreasuryMelt(this.db, purchaseId, this.now(), leaseToken);
    console.warn(
      `[treasury] Discarded expired payout attempt for ${purchaseId}; ` +
        "a fresh invoice will be prepared on the next sweep",
    );
  }

  /** Reads the original Cashu mint quote ID needed to claim a settled purchase into proofs. */
  private async providerQuoteIdForPurchase(
    purchaseId: string,
  ): Promise<string> {
    const result = await this.db.execute({
      sql:
        "SELECT provider_quote_id FROM storage_purchases WHERE id = ? LIMIT 1",
      args: [purchaseId],
    });
    if (!result.rows[0]) throw new Error("Treasury purchase no longer exists");
    return String(result.rows[0][0]);
  }

  /**
   * The mint that issued a purchase's quote. Pre-migration quotes belong to
   * the legacy provider. A purchase whose mint is no longer configured is
   * refused rather than claimed at an unrelated mint: keep a mint in the list
   * until its purchases are settled.
   */
  private async purchaseMint(purchaseId: string): Promise<string> {
    const result = await this.db.execute({
      sql:
        "SELECT mint_url FROM storage_purchase_providers WHERE purchase_id = ?",
      args: [purchaseId],
    });
    let mintUrl: string;
    if (result.rows.length === 0) {
      mintUrl = this.config.cashu.legacyMintUrl;
      await this.db.execute({
        sql:
          "INSERT OR IGNORE INTO storage_purchase_providers (purchase_id, mint_url) VALUES (?, ?)",
        args: [purchaseId, mintUrl],
      });
      if (!this.mintUrls.includes(mintUrl)) {
        throw new Error("Legacy purchase needs explicit provider migration");
      }
    } else {
      mintUrl = String(result.rows[0][0]);
      if (!this.mintUrls.includes(mintUrl)) {
        throw new Error(
          "Purchase belongs to a Cashu mint that is no longer configured; add it back to drain its purchases",
        );
      }
    }
    return mintUrl;
  }

  /** The NUT-20 lock secret of a purchase's quote, or null when it is unlocked. */
  private async lockSecretForPurchase(
    purchaseId: string,
  ): Promise<string | null> {
    const result = await this.db.execute({
      sql:
        "SELECT lock_secret FROM storage_purchase_locks WHERE purchase_id = ?",
      args: [purchaseId],
    });
    return result.rows[0] ? String(result.rows[0][0]) : null;
  }

  /** Records which mint issued a new purchase's quote, and its lock key if locked. */
  private async recordQuoteProvider(
    db: Pick<Client, "execute">,
    purchase: StoragePurchaseRecord,
    lockSecret: string | null,
  ): Promise<void> {
    await db.execute({
      sql:
        "INSERT INTO storage_purchase_providers (purchase_id, mint_url) VALUES (?, ?)",
      args: [purchase.id, purchase.mintUrl ?? this.mintUrls[0]],
    });
    if (lockSecret) {
      await db.execute({
        sql:
          "INSERT INTO storage_purchase_locks (purchase_id, lock_secret) VALUES (?, ?)",
        args: [purchase.id, lockSecret],
      });
    }
  }

  private get treasuryDestination(): string | undefined {
    return this.config.treasury.enabled
      ? this.config.treasury.lightningAddress
      : undefined;
  }

  private now(): number {
    return Math.floor(Date.now() / 1000);
  }

  /** Offered package sizes, ascending and de-duplicated. */
  private get packageUnits(): number[] {
    return [...new Set(this.config.packageUnits)].sort((a, b) => a - b);
  }

  private get durationSecondsPerYear(): number {
    return this.config.durationDays * 24 * 60 * 60;
  }
}
