/**
 * Startup checks that the config schema cannot express on its own, because
 * the unit and e2e suites build many small configs that would trip them.
 *
 * The rule: a server that hands out storage (the free tier or paid grants)
 * must restrict who can write. BUD-11 auth alone accepts any generated key,
 * so with quotas on and the allowlist off, every fresh key is another free
 * 500 MB on our domain with no screening. That is how the branch preview
 * became an open file host on 2026-12-07. The owner ruled (2026-12-08) that
 * the allowlist is a prerequisite everywhere, testing included, so there is
 * deliberately no override when quotas are on.
 *
 * With quotas off and the allowlist off, every key gets unlimited storage,
 * which is worse still; that needs `uploadAllowlist.openUploads: true` (or
 * `upload.requirePubkeyInRule`), meant for local development only.
 */

import type { Config } from "./schema.ts";

/**
 * Lists the reasons this config must not serve traffic. Empty means safe.
 *
 * @param config Fully parsed server config.
 * @returns Human-readable problems, one per broken rule.
 */
export function deploymentProblems(config: Config): string[] {
  const problems: string[] = [];
  const writes = config.upload.enabled || config.mirror.enabled ||
    config.media.enabled;
  if (config.paidStorage.enabled && writes) {
    if (!config.uploadAllowlist.enabled) {
      problems.push(
        "paidStorage.enabled is true (storage quotas and the free tier are on) but uploadAllowlist.enabled is false: " +
          "any generated key could claim free storage. Turn the allowlist on (add testers to uploadAllowlist.extraPubkeys).",
      );
    } else if (
      !config.uploadAllowlist.listPubkey &&
      config.uploadAllowlist.extraPubkeys.length === 0
    ) {
      problems.push(
        "uploadAllowlist is enabled but has neither a listPubkey nor any extraPubkeys, so nobody could upload.",
      );
    }
  } else if (
    writes && !config.uploadAllowlist.enabled &&
    !config.uploadAllowlist.openUploads && !config.upload.requirePubkeyInRule
  ) {
    problems.push(
      "uploads are on but uploadAllowlist.enabled is false, so any generated key could store unlimited files. " +
        "Turn the allowlist on, or set uploadAllowlist.openUploads: true for local development.",
    );
  }
  return problems;
}

/**
 * Throws when {@link deploymentProblems} finds anything, so main.ts stops
 * before opening the database or listening.
 *
 * @param config Fully parsed server config.
 */
export function assertDeploymentSafe(config: Config): void {
  const problems = deploymentProblems(config);
  if (problems.length > 0) {
    throw new Error(
      "Refusing to start:\n" + problems.map((p) => `  - ${p}`).join("\n"),
    );
  }
}
