import axios from 'axios';
import { log, handleError, getPgClient, getAdminClient } from '../helpers.js';
import { removeRealmUserFromKc } from './inactive-user-helpers.js';
import _ from 'lodash';
import { sendEmail } from './ches.js';

const DISABLE_RETENTION_DAYS = Number.parseInt(process.env.CUSTOM_REALM_USER_DISABLE_DAYS ?? '', 10) || 7;

/** @typedef {import('@keycloak/keycloak-admin-client/lib/defs/userRepresentation.js').default} UserRepresentation */
/** @typedef {import('@keycloak/keycloak-admin-client/lib/client.js').KeycloakAdminClient} KeycloakAdminClient */

/**
 * @typedef {object} CleanupRealmConfig
 * @property {string} name - Realm name
 * @property {boolean} notifyOnDeletion - Whether the realm owner opted in to deletion notifications
 * @property {string[]} notifications - Email addresses to notify on deletion
 */

// 32 character lowercase hex GUID
const GUID_REGEX = /^[0-9a-f]{32}$/i;

/**
 * Fetches the list of realms that have opted in to automated user cleanup, along with the
 * notification preferences for each realm. This is a single global call (not per-environment);
 * the realm names returned are the "involved custom realms" that get searched for cascading
 * federated identity links whenever a base idir/azureidir user is found to no longer exist
 * upstream.
 * Deliberately does not swallow errors: an empty array must only ever mean "no realms opted in",
 * never "the registry was unreachable". Callers must treat a thrown error as reason to block
 * parent-account deletion for this run, since silently proceeding with no realm configs would
 * permanently skip the cascade for any user deleted while the registry was down.
 * @returns {Promise<CleanupRealmConfig[]>} - Returns the list of opted-in realms
 */
export async function fetchCleanupConfig() {
  const headers = { Authorization: process.env.REALM_REGISTRY_AUTH_SECRET };
  const res = await axios.get(`${process.env.REALM_REGISTRY_URL}/api/users/cleanup`, { headers });
  return res.data?.realms || [];
}

/**
 * Derives and validates the IDIR/Entra GUID from a federated identity link or a `<guid>@<realm>`
 * style identifier. Any value that doesn't resolve to a 32 character hex GUID is considered
 * invalid and should be skipped.
 * @param {{userId?: string}|string} federatedIdentityOrId - Federated identity representation, or a raw identifier string
 * @returns {string|null} - Returns the lowercased GUID, or null if not a usable GUID
 */
export function extractGuid(federatedIdentityOrId) {
  const sub = String(
    (typeof federatedIdentityOrId === 'string' ? federatedIdentityOrId : federatedIdentityOrId?.userId) || ''
  );
  const candidate = sub.includes('@') ? sub.split('@')[0] : sub;
  if (!GUID_REGEX.test(candidate)) return null;
  return candidate.toLowerCase();
}

/**
 * Looks up custom realm users linked (via the standard realm broker chain) to a given upstream
 * idir/azureidir guid, by querying the Keycloak environment's own database directly for an exact
 * `federated_identity.federated_user_id` match (e.g. `<guid>@idir`), restricted to the set of
 * opted-in custom realms. This is a single indexed-equality lookup (via `idx_fedidentity_feduser`)
 * per deleted upstream user, rather than paginating every custom realm's linked users through the
 * Admin REST API.
 * @param {import('pg').Client} kcPgClient - Connected PostgreSQL client for the Keycloak environment's own database
 * @param {string} guid - Upstream IDIR/Entra GUID (lowercase, 32 hex chars)
 * @param {string} parentRealm - Realm the guid was confirmed deleted from ('idir' or 'azureidir')
 * @param {string[]} involvedRealms - Names of the opted-in custom realms to restrict the search to
 * @returns {Promise<{userId: string, realmName: string}[]>} - Matching custom realm user id / realm name pairs
 */
export async function findCustomRealmLinkedUsers(kcPgClient, guid, parentRealm, involvedRealms) {
  if (!guid || !involvedRealms?.length) return [];

  const federatedUserId = `${guid}@${parentRealm}`;
  const result = await kcPgClient.query({
    text: `SELECT ue.id AS user_id, r.name AS realm_name
           FROM federated_identity fi
           JOIN user_entity ue ON ue.id = fi.user_id
           JOIN realm r ON r.id = ue.realm_id
           WHERE fi.federated_user_id = $1
             AND r.name = ANY($2::text[])`,
    values: [federatedUserId, involvedRealms]
  });

  return result.rows.map((row) => ({ userId: row.user_id, realmName: row.realm_name }));
}

/**
 * One-off backfill variant of {@link findCustomRealmLinkedUsers}: instead of looking up the
 * custom realm users linked to a single, already-known-deleted upstream guid, this scans every
 * federated identity link in the given (opted-in) custom realms that points at an idir/azureidir
 * guid, so each one can be individually checked against the upstream directory. Used by
 * `backfill-deleted-custom-realm-users.js` to find users whose upstream account was deleted
 * before the live cascade (in `deleteUserAndRecordData`) existed.
 * @param {import('pg').Client} kcPgClient - Connected PostgreSQL client for the Keycloak environment's own database
 * @param {string[]} involvedRealms - Names of the custom realms to scan (typically the opted-in realms, or a single realm when scanning incrementally)
 * @returns {Promise<{userId: string, realmName: string, parentRealm: 'idir'|'azureidir', guid: string}[]>} - Every custom realm user currently linked to an idir/azureidir guid
 */
export async function findAllCustomRealmLinkedUsers(kcPgClient, involvedRealms) {
  if (!involvedRealms?.length) return [];

  const result = await kcPgClient.query({
    text: `SELECT ue.id AS user_id, r.name AS realm_name, fi.federated_user_id AS federated_user_id
           FROM federated_identity fi
           JOIN user_entity ue ON ue.id = fi.user_id
           JOIN realm r ON r.id = ue.realm_id
           WHERE r.name = ANY($1::text[])
             AND (fi.federated_user_id ~* '@idir$' OR fi.federated_user_id ~* '@azureidir$')`,
    values: [involvedRealms]
  });

  return result.rows
    .map((row) => {
      const guid = extractGuid(row.federated_user_id);
      const parentRealm = String(row.federated_user_id).split('@')[1]?.toLowerCase();
      if (!guid || (parentRealm !== 'idir' && parentRealm !== 'azureidir')) return null;
      return { userId: row.user_id, realmName: row.realm_name, parentRealm, guid };
    })
    .filter(Boolean);
}

const BACKFILL_SCAN_TABLE = 'kc_custom_realm_backfill_scans';

/**
 * Creates (if missing) the tracking table used by `backfill-deleted-custom-realm-users.js` to
 * remember which (environment, realm) pairs have already been fully scanned, so a re-run doesn't
 * redo work for realms that already completed.
 * @param {import('pg').Client} pgClient - PostgreSQL client instance (job's own tracking database)
 * @returns {Promise<void>}
 */
export async function ensureBackfillScanTable(pgClient) {
  await pgClient.query(`
    CREATE TABLE IF NOT EXISTS public.${BACKFILL_SCAN_TABLE} (
      id serial NOT NULL,
      environment varchar(50) NOT NULL,
      realm varchar(100) NOT NULL,
      scanned_at timestamp with time zone NOT NULL default current_timestamp,
      UNIQUE (environment, realm)
    );
  `);
}

/**
 * @param {import('pg').Client} pgClient - PostgreSQL client instance (job's own tracking database)
 * @param {string} env - Environment name
 * @returns {Promise<Set<string>>} - Names of realms already fully scanned for this environment
 */
export async function getScannedRealms(pgClient, env) {
  const result = await pgClient.query({
    text: `SELECT realm FROM ${BACKFILL_SCAN_TABLE} WHERE environment = $1`,
    values: [env]
  });
  return new Set(result.rows.map((row) => row.realm));
}

/**
 * Records that a realm has been fully scanned for a given environment, so subsequent runs skip
 * it. Should only be called once the realm's full scan has completed without a fatal error.
 * @param {import('pg').Client} pgClient - PostgreSQL client instance (job's own tracking database)
 * @param {string} env - Environment name
 * @param {string} realm - Realm name that was fully scanned
 * @returns {Promise<void>}
 */
export async function markRealmScanned(pgClient, env, realm) {
  await pgClient.query({
    text: `INSERT INTO ${BACKFILL_SCAN_TABLE} (environment, realm) VALUES ($1, $2)
           ON CONFLICT (environment, realm) DO UPDATE SET scanned_at = current_timestamp`,
    values: [env, realm]
  });
}

/**
 * Checks whether a custom realm user already has an untracked-for-deletion row pending in the
 * cleanup table, so {@link disableCustomRealmUser} doesn't skip (and thereby lose) an
 * already-disabled account that was never recorded.
 * @param {import('pg').Client} pgClient - PostgreSQL client instance (job's own tracking database)
 * @param {string} tableName - Tracking table to check (`kc_deleted_idir_users` or `kc_deleted_idir_mfa_users`)
 * @param {string} realm - Custom realm the user belongs to
 * @param {string} env - Environment name
 * @param {string} userId - Keycloak user id within the custom realm
 * @returns {Promise<boolean>} - Returns true if a pending (not yet deleted) tracking row already exists
 */
async function isUserTrackedForCleanup(pgClient, tableName, realm, env, userId) {
  const result = await pgClient.query({
    text: `SELECT 1 FROM ${tableName}
           WHERE realm = $1 AND environment = $2 AND deleted = false
             AND (user_data::jsonb->>'id') = $3
           LIMIT 1`,
    values: [realm, env, userId]
  });
  return result.rows.length > 0;
}

/**
 * @param {KeycloakAdminClient} adminClient - Keycloak admin client instance for the Keycloak environment
 * @param {string} realm - Custom realm the user belongs to
 * @param {string} userId - Keycloak user id within the custom realm
 * @param {string} env - Environment name
 * @param {import('pg').Client} pgClient - PostgreSQL client instance (job's own tracking database)
 * @param {string} tableName - Tracking table to write to (`kc_deleted_idir_users` or `kc_deleted_idir_mfa_users`)
 * @returns {Promise<UserRepresentation|null>} - Returns the disabled user's data if it was disabled and tracked, null otherwise
 */
export async function disableCustomRealmUser(adminClient, realm, userId, env, pgClient, tableName) {
  let user;
  try {
    user = await adminClient.users.findOne({ realm, id: userId });
  } catch (err) {
    console.error(`could not fetch user ${userId} in realm ${realm}`);
    handleError(err);
    throw err;
  }
  if (!user) return null;

  if (user.enabled === false) {
    // Already disabled upstream (e.g. a prior run disabled it but failed before recording it, or
    // it was disabled by another process). Only skip it if it's already tracked for cleanup;
    // otherwise record it now so it still enters the deletion pipeline.
    const alreadyTracked = await isUserTrackedForCleanup(pgClient, tableName, realm, env, userId);
    if (alreadyTracked) return null;
  } else {
    try {
      await adminClient.users.update({ realm, id: userId }, { enabled: false });
    } catch (err) {
      console.error(`could not disable user ${userId} in realm ${realm}`);
      handleError(err);
      throw err;
    }
  }

  const insertSql = `INSERT INTO ${tableName}
    (realm, environment, user_data, realm_roles, client_roles, css_app_deleted, disabled_at, deleted)
    VALUES($1, $2, $3, $4, $5, $6, NOW(), false)`;

  const values = [
    realm,
    env,
    JSON.stringify(
      _.pick(user, ['id', 'username', 'email', 'firstName', 'lastName', 'enabled', 'attributes', 'emailVerified'])
    ) || '',
    [],
    [],
    false
  ];

  await pgClient.query({ text: insertSql, values });
  return user;
}

/**
 * Delete disabled users older than the retention period
 * @param {import('pg').Client} pgClient - PostgreSQL client instance (job's own tracking database)
 * @param {string} env - Environment name this runner is responsible for
 * @param {KeycloakAdminClient} adminClient - Keycloak admin client instance for this environment
 * @param {number} disableRetentionDays - Number of days a user must stay disabled before deletion
 * @param {string} tableName - Tracking table to sweep (`kc_deleted_idir_users` or `kc_deleted_idir_mfa_users`)
 * @param {string[]} [failures] - Optional accumulator that per-row deletion failure messages are pushed to, so the
 *   caller can surface them (e.g. in job status notifications) instead of them only being logged
 * @returns {Promise<number>} - Number of users deleted
 */
export async function sweepDisabledCustomRealmUsers(
  pgClient,
  env,
  adminClient,
  disableRetentionDays,
  tableName,
  failures = []
) {
  const selectResult = await pgClient.query({
    text: `SELECT id, realm, user_data FROM ${tableName}
           WHERE environment = $1 AND deleted = false
             AND disabled_at < NOW() - ($2 || ' DAYS')::interval`,
    values: [env, disableRetentionDays]
  });

  let deletedCount = 0;
  for (const row of selectResult.rows) {
    // Check (and refresh if needed) the admin token on every row, since a long sweep can easily
    // outlast the token's lifetime otherwise.
    await adminClient.refreshAsNeeded();
    const userData = typeof row.user_data === 'string' ? JSON.parse(row.user_data) : row.user_data;
    const deleted = await removeRealmUserFromKc(adminClient, row.realm, userData.id);
    if (!deleted) {
      const msg = `[${env}] could not delete tracked disabled user ${userData.username} from realm ${row.realm}`;
      log(msg);
      failures.push(msg);
      continue;
    }

    await pgClient.query({
      text: `UPDATE ${tableName} SET deleted = true, timestamp = NOW() WHERE id = $1`,
      values: [row.id]
    });
    log(`[${env}] deleted tracked disabled user ${userData.username} from realm ${row.realm}`);
    deletedCount++;
  }
  return deletedCount;
}

/**
 * @param {CleanupRealmConfig} realm - Realm configuration, including notification preferences
 * @param {UserRepresentation[]} disabledUsers - All users disabled during this run for the realm
 */
export async function notifyRealmOwners(realm, disabledUsers) {
  if (!realm.notifyOnDeletion || !realm.notifications?.length || disabledUsers.length === 0) return;
  log(
    `[TODO] would notify ${realm.notifications.join(', ')} that ${
      disabledUsers.length
    } user(s) were disabled in realm ${realm.name}`
  );
  try {
    await sendEmail({
      subject: `Disabled realm users`,
      to: realm.notifications,
      body: `
      <p>Hello,</p>
      <p>The following user accounts have been removed, and are disabled in your realm <strong>${_.escape(
        realm.name
      )}</strong>:</p>
      <ul>
        ${disabledUsers.map((user) => `<li>${_.escape(user.email || user.username)}</li>`).join(' ')}
      </ul>
      <p>They will be automatically deleted after ${DISABLE_RETENTION_DAYS} days.</p>
      <p>
        If you have any questions, please contact us by the
        <a href="https://teams.microsoft.com/l/channel/19%3A35d0b3389e39479590ba45a19a67a3ba%40thread.tacv2/SSOKeycloak-howto?groupId=a80418da-c27b-406e-89ab-7695b61924d8&tenantId=6fdb5200-3d0d-4a8a-b036-d3685e359adc" target="_blank" title="Microsoft Teams Keycloak How-to channel" rel="noreferrer">
          Microsoft Teams Keycloak How-to Channel
        </a>
        or email at:
        <a href="mailto:bcgov.sso@gov.bc.ca" title="SSO Team Email" target="_blank" rel="noreferrer"> bcgov.sso@gov.bc.ca </a>
      </p>
      <p>Thank you.<br />SSO Team</p>
    `
    });
  } catch (err) {
    console.error(`could not send disabled-user notification email for realm ${realm.name}`);
    handleError(err);
  }
}

/**
 * Search for disabled users ready for deletion
 * @param {string} tableName - Tracking table to sweep (`kc_deleted_idir_users` or `kc_deleted_idir_mfa_users`)
 * @param {number} disableRetentionDays - Number of days a user must stay disabled before deletion
 * @returns {Promise<{deletedCount: number, errors: string[]}>} - Total number of users deleted across all environments, and any per-environment error messages
 */
export async function sweepStaleCustomRealmUsers(tableName, disableRetentionDays) {
  let totalDeleted = 0;
  const errors = [];
  for (const env of ['dev', 'test', 'prod']) {
    const pgClient = getPgClient();
    try {
      await pgClient.connect();
      const adminClient = await getAdminClient(env);
      if (!adminClient) throw new Error(`could not get the admin client for ${env}`);
      const envFailures = [];
      totalDeleted += await sweepDisabledCustomRealmUsers(
        pgClient,
        env,
        adminClient,
        disableRetentionDays,
        tableName,
        envFailures
      );
      errors.push(...envFailures);
    } catch (err) {
      handleError(err);
      errors.push(`[${env}] ${err?.message || err}`);
    } finally {
      await pgClient.end();
    }
  }
  return { deletedCount: totalDeleted, errors };
}
