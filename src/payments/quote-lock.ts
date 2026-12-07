import { createRandomSecretKey, getPubKeyFromPrivKey } from "@cashu/cashu-ts";
import { decodeHex, encodeHex } from "@std/encoding/hex";

/**
 * NUT-20 lock keys for storage mint quotes. Each purchase gets its own random
 * secp256k1 key; its compressed public key locks the quote at the mint, so the
 * quote id can be shown to the buyer (for NUT-17 payment push) without letting
 * anyone else mint the paid proofs. The secret stays on the server and signs
 * the treasury claim.
 */
export interface QuoteLockKey {
  /** 32-byte private key, hex. */
  secret: string;
  /** 33-byte compressed public key, hex. */
  pubkey: string;
}

/** Generates a fresh lock key for one mint quote. */
export function createQuoteLockKey(): QuoteLockKey {
  const secret = createRandomSecretKey();
  return {
    secret: encodeHex(secret),
    pubkey: encodeHex(getPubKeyFromPrivKey(secret)),
  };
}

/** The compressed public key (hex) of a stored lock secret. */
export function lockPubkeyFor(secret: string): string {
  return encodeHex(getPubKeyFromPrivKey(decodeHex(secret)));
}
