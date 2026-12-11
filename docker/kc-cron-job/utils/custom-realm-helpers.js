import axios from 'axios';
import { log, handleError, getPgClient, getAdminClient } from '../helpers.js';
import { removeRealmUserFromKc } from './inactive-user-helpers.js';
import { escape, pick } from 'lodash';
import { sendEmail } from './ches.js';

const DISABLE_RETENTION_DAYS = Number.parseInt(process.env.CUSTOM_REALM_USER_DISABLE_DAYS ?? '', 10) || 7;
const SWEEP_CONCURRENCY = 5;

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
      pick(user, ['id', 'username', 'email', 'firstName', 'lastName', 'enabled', 'attributes', 'emailVerified'])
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
 * @param {string} [auditTableName] - Optional audit table to record completed deletions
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
  auditTableName,
  failures = []
) {
  const selectResult = await pgClient.query({
    text: `SELECT id, realm, user_data FROM ${tableName}
           WHERE environment = $1 AND deleted = false
             AND disabled_at < NOW() - ($2 || ' DAYS')::interval`,
    values: [env, disableRetentionDays]
  });

  const processBatches = async (index) => {
    if (index >= selectResult.rows.length) return 0;

    await adminClient.refreshAsNeeded();

    const batchCounts = await Promise.all(
      selectResult.rows.slice(index, index + SWEEP_CONCURRENCY).map(async (row) => {
        const userData = typeof row.user_data === 'string' ? JSON.parse(row.user_data) : row.user_data;
        const deleted = await removeRealmUserFromKc(adminClient, row.realm, userData.id);
        if (!deleted) {
          const msg = `[${env}] could not delete tracked disabled user ${userData.username} from realm ${row.realm}`;
          log(msg);
          failures.push(msg);
          return 0;
        }

        await pgClient.query({
          text: `UPDATE ${tableName} SET deleted = true, timestamp = NOW() WHERE id = $1`,
          values: [row.id]
        });

        if (auditTableName && userData?.attributes?.idir_user_guid) {
          await pgClient.query({
            text: `INSERT INTO ${auditTableName} (guid, email, realm, environment, deleted_at)
                 VALUES ($1, $2, $3, $4, NOW())`,
            values: [String(userData?.attributes?.idir_user_guid || '').toLowerCase(), userData?.email, row.realm, env]
          });
        }

        log(`[${env}] deleted tracked disabled user ${userData.username} from realm ${row.realm}`);
        return 1;
      })
    );
    const deletedCount = batchCounts.reduce((total, deleted) => total + deleted, 0);
    return deletedCount + (await processBatches(index + SWEEP_CONCURRENCY));
  };

  return processBatches(0);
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
      <p>The following user accounts have been removed, and are disabled in your realm <strong>${escape(
        realm.name
      )}</strong>:</p>
      <ul>
        ${disabledUsers.map((user) => `<li>${escape(user.email || user.username)}</li>`).join(' ')}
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
export async function sweepStaleCustomRealmUsers(tableName, disableRetentionDays, auditTableName) {
  const results = await Promise.all(
    ['dev', 'test', 'prod'].map(async (env) => {
      const errors = [];
      let deletedCount = 0;
      const pgClient = getPgClient();
      try {
        await pgClient.connect();
        const adminClient = await getAdminClient(env);
        if (!adminClient) throw new Error(`could not get the admin client for ${env}`);
        deletedCount = await sweepDisabledCustomRealmUsers(
          pgClient,
          env,
          adminClient,
          disableRetentionDays,
          tableName,
          auditTableName,
          errors
        );
      } catch (err) {
        handleError(err);
        errors.push(`[${env}] ${err?.message || err}`);
      } finally {
        await pgClient.end();
      }
      return { deletedCount, errors };
    })
  );

  return {
    deletedCount: results.reduce((total, result) => total + result.deletedCount, 0),
    errors: results.flatMap((result) => result.errors)
  };
}
