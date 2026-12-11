import { getPgClient, getKcEnvPgClient, getAdminClient, sendRcNotification, log, handleError } from './helpers.js';
import { checkUserExistsAtIDIM } from './utils/bceid-webservice.js';
import { checkUserExistsAtEntra } from './utils/ms-graph.js';
import {
  fetchCleanupConfig,
  findAllCustomRealmLinkedUsers,
  disableCustomRealmUser,
  notifyRealmOwners,
  ensureBackfillScanTable,
  getScannedRealms,
  markRealmScanned
} from './utils/custom-realm-helpers.js';

/** @typedef {import('./utils/custom-realm-helpers.js').CleanupRealmConfig} CleanupRealmConfig */

// One-time backfill: the cascade in deleteUserAndRecordData() only disables a custom realm user
// the moment its linked idir/azureidir user is detected as deleted upstream. Users whose upstream
// account was already gone before that cascade existed were never caught. This script scans every
// federated identity link in the opted-in custom realms and checks each one directly against the
// upstream directory, reusing the same disable/track/sweep pipeline the live cron uses.

const TABLE_BY_PARENT_REALM = {
  idir: 'kc_deleted_idir_users',
  azureidir: 'kc_deleted_idir_mfa_users'
};

/**
 * @param {'idir'|'azureidir'} parentRealm - Upstream realm the guid is expected to belong to
 * @param {string} guid - Upstream IDIR/Entra GUID
 * @param {string} env - Environment name
 * @returns {Promise<'exists'|'notexists'|'error'>}
 */
async function checkExistsUpstream(parentRealm, guid, env) {
  if (parentRealm === 'idir') return checkUserExistsAtIDIM({ matchKey: guid, env });
  if (parentRealm === 'azureidir') return checkUserExistsAtEntra({ matchKey: guid, env });
  return 'error';
}

/**
 * Scans a single realm's federated identity links and disables any custom realm user whose
 * upstream idir/azureidir account no longer exists.
 * @param {import('pg').Client} kcPgClient - Connected PostgreSQL client for the Keycloak environment's own database
 * @param {import('pg').Client} trackingPgClient - PostgreSQL client for the job's own tracking database
 * @param {object} adminClient - Keycloak admin client instance for this environment
 * @param {string} env - Environment name
 * @param {string} realmName - Realm name to scan
 * @param {Map<string, object[]>} disabledUsersByRealm - Shared accumulator of disabled users, keyed by realm name
 * @returns {Promise<{scanned: number, disabled: number, errors: number}>}
 */
async function scanRealm(kcPgClient, trackingPgClient, adminClient, env, realmName, disabledUsersByRealm) {
  let disabled = 0;
  let errors = 0;

  const matches = await findAllCustomRealmLinkedUsers(kcPgClient, [realmName]);
  const scanned = matches.length;

  for (const { userId, parentRealm, guid } of matches) {
    try {
      // Check (and refresh if needed) the admin token on every user, since a long scan can easily
      // outlast the token's lifetime otherwise.
      await adminClient.refreshAsNeeded();
      const existsUpstream = await checkExistsUpstream(parentRealm, guid, env);
      if (existsUpstream === 'error') {
        errors++;
        continue;
      }
      if (existsUpstream === 'exists') continue;

      const tableName = TABLE_BY_PARENT_REALM[parentRealm];
      const disabledUser = await disableCustomRealmUser(
        adminClient,
        realmName,
        userId,
        env,
        trackingPgClient,
        tableName
      );
      if (disabledUser) {
        disabled++;
        const list = disabledUsersByRealm.get(realmName) || [];
        list.push(disabledUser);
        disabledUsersByRealm.set(realmName, list);
        log(`[${env}] disabled backfilled user ${userId} in realm ${realmName} (linked to ${guid}@${parentRealm})`);
      }
    } catch (err) {
      errors++;
      handleError(err);
    }
  }

  return { scanned, disabled, errors };
}

/**
 * @param {string} env - Environment name
 * @param {CleanupRealmConfig[]} realmConfigs - Opted-in custom realm configs to scan
 * @returns {Promise<object>} - Per-environment summary
 */
async function backfillEnv(env, realmConfigs) {
  const summary = { env, scannedRealms: 0, skippedRealms: 0, usersScanned: 0, usersDisabled: 0, errors: 0 };
  const trackingPgClient = getPgClient();
  const kcPgClient = getKcEnvPgClient(env);
  const disabledUsersByRealm = new Map();

  try {
    await trackingPgClient.connect();
    await ensureBackfillScanTable(trackingPgClient);
    await kcPgClient.connect();

    const adminClient = await getAdminClient(env);
    if (!adminClient) throw new Error(`could not get the admin client for ${env}`);

    const alreadyScanned = await getScannedRealms(trackingPgClient, env);
    const pendingRealms = realmConfigs.map((config) => config.name).filter((name) => !alreadyScanned.has(name));
    summary.skippedRealms = realmConfigs.length - pendingRealms.length;

    for (const realmName of pendingRealms) {
      try {
        const { scanned, disabled, errors } = await scanRealm(
          kcPgClient,
          trackingPgClient,
          adminClient,
          env,
          realmName,
          disabledUsersByRealm
        );
        summary.usersScanned += scanned;
        summary.usersDisabled += disabled;
        summary.errors += errors;

        // Only checkpoint the realm as fully scanned if every linked user in it was processed
        // without error; otherwise a retry would permanently skip the users that failed.
        if (errors === 0) {
          await markRealmScanned(trackingPgClient, env, realmName);
          summary.scannedRealms++;
        }
        log(`[${env}] finished scanning realm ${realmName}: ${scanned} linked user(s), ${disabled} disabled`);
      } catch (err) {
        summary.errors++;
        handleError(err);
        log(`[${env}] failed to scan realm ${realmName}, it will be retried on the next run: ${err?.message}`);
      }
    }
  } finally {
    await kcPgClient.end();
    await trackingPgClient.end();
  }

  for (const [realmName, disabledUsers] of disabledUsersByRealm) {
    const realmConfig = realmConfigs.find((config) => config.name === realmName);
    if (realmConfig) await notifyRealmOwners(realmConfig, disabledUsers);
  }

  return summary;
}

async function main() {
  const realmConfigs = await fetchCleanupConfig();
  const results = [];

  for (const env of ['dev', 'test', 'prod']) {
    try {
      results.push(await backfillEnv(env, realmConfigs));
    } catch (err) {
      handleError(err);
      results.push({ env, error: err?.message || String(err) });
    }
  }

  const hasError = results.some((r) => r.error || r.errors > 0);
  const textContent = hasError ? 'Completed with errors' : 'Successfully completed';

  await sendRcNotification(
    'backfill-deleted-custom-realm-users',
    `**[${process.env.NAMESPACE}] ${textContent} custom realm backfill** \n\n` +
      results.map((r) => JSON.stringify(r)).join('\n\n'),
    hasError
  );

  // Surface failures as a failed Job run (non-zero exit) instead of a silent success, so errors
  // are visible via the Job status and not just the RC notification.
  if (hasError) process.exitCode = 1;
}

await main();
