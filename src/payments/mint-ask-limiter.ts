/**
 * Keeps this server inside each Cashu mint's rate limit on quote checks.
 *
 * Nutshell mints (cashu.cz, cashu.chat, chorus and others) allow one IP about
 * 20 `GET /v1/mint/quote/bolt11/{id}` a minute across every quote, and any
 * request, refused ones included, restarts the window. The server checks quotes
 * for every buyer from one IP, so it budgets asks per mint: at most
 * `asksPerWindow` in `windowMs`, and after any unanswered ask (429, 5xx,
 * timeout, no connection) it sends nothing for `busyPauseMs`, doubling up to
 * `maxBusyPauseMs` while the mint keeps failing. A spent budget is reported as
 * {@link MintBusyError}; callers treat it as "still pending, ask later".
 */

/** Thrown instead of asking a mint whose budget is spent or that is backing off. */
export class MintBusyError extends Error {
  constructor(readonly mintUrl: string, readonly retryAfterMs: number) {
    super(
      `Cashu mint ${mintUrl} is busy; retry in ${
        Math.ceil(retryAfterMs / 1000)
      }s`,
    );
    this.name = "MintBusyError";
  }
}

export interface MintAskLimiterOptions {
  asksPerWindow: number;
  windowMs: number;
  busyPauseMs: number;
  maxBusyPauseMs: number;
}

/** Mint-friendly defaults: 15 asks a minute leaves headroom under Nutshell's 20. */
export const DEFAULT_MINT_ASK_LIMITS: MintAskLimiterOptions = {
  asksPerWindow: 15,
  windowMs: 60_000,
  busyPauseMs: 65_000,
  maxBusyPauseMs: 240_000,
};

interface MintPace {
  asks: number[];
  unanswered: number;
  quietUntil: number;
}

/** One budget per mint, shared by every quote check this process makes. */
export class MintAskLimiter {
  private readonly paces = new Map<string, MintPace>();

  constructor(
    private readonly options: MintAskLimiterOptions = DEFAULT_MINT_ASK_LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Milliseconds until `mintUrl` may be asked again; 0 when it may be asked now. */
  waitMs(mintUrl: string): number {
    const pace = this.pace(mintUrl);
    const now = this.now();
    this.prune(pace, now);
    const quiet = Math.max(0, pace.quietUntil - now);
    if (pace.asks.length < this.options.asksPerWindow) return quiet;
    return Math.max(quiet, pace.asks[0] + this.options.windowMs - now);
  }

  /**
   * Runs one ask against `mintUrl` if its budget allows, and records whether
   * the mint answered. Throws {@link MintBusyError} without asking otherwise.
   */
  async run<T>(mintUrl: string, ask: () => Promise<T>): Promise<T> {
    const wait = this.waitMs(mintUrl);
    if (wait > 0) throw new MintBusyError(mintUrl, wait);
    const pace = this.pace(mintUrl);
    pace.asks.push(this.now());
    try {
      const result = await ask();
      pace.unanswered = 0;
      return result;
    } catch (error) {
      if (isUnansweredError(error)) {
        pace.unanswered += 1;
        const pause = Math.min(
          this.options.maxBusyPauseMs,
          this.options.busyPauseMs * 2 ** (pace.unanswered - 1),
        );
        pace.quietUntil = this.now() + pause;
      }
      throw error;
    }
  }

  private pace(mintUrl: string): MintPace {
    const key = mintUrl.replace(/\/+$/, "");
    let pace = this.paces.get(key);
    if (!pace) {
      pace = { asks: [], unanswered: 0, quietUntil: 0 };
      this.paces.set(key, pace);
    }
    return pace;
  }

  private prune(pace: MintPace, now: number): void {
    while (pace.asks.length && pace.asks[0] <= now - this.options.windowMs) {
      pace.asks.shift();
    }
  }
}

/**
 * Whether an error means the mint did not answer (rate limit, server error,
 * timeout, network), as opposed to a definite answer such as "unknown quote".
 */
export function isUnansweredError(error: unknown): boolean {
  const status = statusOf(error);
  if (status !== null) return status === 429 || status >= 500;
  return true;
}

function statusOf(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const record = error as Record<string, unknown>;
  for (const key of ["status", "statusCode"]) {
    const value = record[key];
    if (typeof value === "number" && Number.isInteger(value)) return value;
  }
  const response = record.response;
  if (typeof response === "object" && response !== null) {
    const value = (response as Record<string, unknown>).status;
    if (typeof value === "number") return value;
  }
  return null;
}
