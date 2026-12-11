import { parallel, reflectAll } from 'async';
import {
  getPgClient,
  getKcEnvPgClient,
  sendRcNotification,
  deleteLegacyData,
  log,
  handleError,
  deleteLegacyAuditData
} from './helpers.js';
import { checkUserExistsAtIDIM } from './utils/bceid-webservice.js';
import { removeStaleUsersByEnv } from './utils/inactive-user-helpers.js';
import { fetchCleanupConfig, sweepStaleCustomRealmUsers, notifyRealmOwners } from './utils/custom-realm-helpers.js';

/** @typedef {import('@keycloak/keycloak-admin-client/lib/defs/userRepresentation.js').default} UserRepresentation */
/** @typedef {import('@keycloak/keycloak-admin-client/lib/client.js').KeycloakAdminClient} KeycloakAdminClient */

const INSERT_SQL =
  'INSERT INTO kc_deleted_idir_users (realm, environment, user_data, realm_roles, client_roles, css_app_deleted) VALUES($1, $2, $3, $4, $5, $6)';

const CUSTOM_REALM_USER_DISABLE_DAYS = Number.parseInt(process.env.CUSTOM_REALM_USER_DISABLE_DAYS ?? '', 10) || 7;

/**
 * @param {UserRepresentation} user - Keycloak user object
 * @returns {Promise<boolean>} - Returns true if the user should be skipped, false otherwise
 */
async function shouldSkipUser(user) {
  const idirUserGuid = String(user?.attributes?.idir_user_guid || '').toLowerCase();
  if (!idirUserGuid) return true;
  const displayName = String(user?.attributes?.display_name || '').toLowerCase();
  if (displayName.startsWith('hold -')) return true;
  return false;
}

/**
 * @param {UserRepresentation} user - Keycloak user object
 * @param {KeycloakAdminClient} adminClient - Keycloak admin client instance
 * @param {string} env - Environment name (e.g. 'dev', 'test', 'prod')
 * @returns {Promise<boolean>} - Returns true if the user should be deleted, false otherwise
 */
async function shouldDeleteUser(user, adminClient, env) {
  const idirUserGuid = String(user?.attributes?.idir_user_guid || '').toLowerCase();
  const userExists = await checkUserExistsAtIDIM({ matchKey: idirUserGuid, env });
  if (userExists === 'error') {
    console.error(`[shouldDeleteUser] IDIM check returned an error for user ${user.username} — skipping deletion`);
    return false;
  }
  return userExists === 'notexists';
}

/**
 * Connects a per-environment Keycloak database client (used to cascade deletion into opted-in
 * custom realms), returning undefined (and logging) if the connection fails, so the base job can
 * still proceed without the cascade rather than failing outright.
 * @param {string} env - Environment name (e.g. 'dev', 'test', 'prod')
 * @returns {Promise<import('pg').Client|undefined>}
 */
async function connectKcEnvPgClient(env) {
  const client = getKcEnvPgClient(env);
  try {
    await client.connect();
    return client;
  } catch (err) {
    log(
      `[${env}] could not connect to the Keycloak environment database, skipping custom realm cascade: ${err?.message}`
    );
    return undefined;
  }
}

/**
 * Wraps a runner so that, when the per-environment cascade database connection is unavailable,
 * deletion is skipped entirely for that environment this run (rather than proceeding without the
 * cascade check), since a missing cascade connection would otherwise let linked custom-realm
 * accounts be permanently missed once the parent account is gone.
 * @param {string} env - Environment name (e.g. 'dev', 'test', 'prod')
 * @param {import('pg').Client|undefined} kcPgClient - Connected cascade database client for this environment, if available
 * @param {string} runnerName - Name of the runner (e.g. 'dev', 'test', 'prod-01')
 * @param {number} startFrom - Index of the first user to fetch
 * @param {object} opts - Options forwarded to {@link removeStaleUsersByEnv}
 * @returns {(cb: function) => void} - An async-compatible task function
 */
function makeRunner(env, kcPgClient, runnerName, startFrom, opts) {
  return function (cb) {
    if (!kcPgClient) {
      const msg = `[${runnerName}] skipping deletion this run: custom realm cascade database unavailable for ${env}`;
      log(msg);
      cb(msg, { runnerName });
      return;
    }
    removeStaleUsersByEnv(env, getPgClient(), runnerName, startFrom, cb, opts);
  };
}

async function main() {
  let realmConfigs;
  try {
    realmConfigs = await fetchCleanupConfig();
  } catch (err) {
    log(
      `could not fetch the custom realm cleanup configuration from the realm registry, aborting this run so parent accounts are not deleted without the cascade check: ${err?.message}`
    );
    handleError(err);
    await sendRcNotification(
      'cron-remove-inactive-idir-users',
      `**[${
        process.env.NAMESPACE
      }] Failed to remove inactive IDIR users** \n\nCould not fetch the custom realm cleanup configuration from the realm registry: ${
        err?.message || err
      }`,
      true
    );
    return;
  }
  // Shared across all env runners so every disabled custom-realm user (across dev/test/prod) is
  // collected into a single per-realm summary notification, rather than one notification per user.
  const disabledUsersByRealm = new Map();

  const [devKcPgClient, testKcPgClient, prodKcPgClient] = await Promise.all([
    connectKcEnvPgClient('dev'),
    connectKcEnvPgClient('test'),
    connectKcEnvPgClient('prod')
  ]);

  const makeOpts = (kcPgClient) => ({
    realm: 'idir',
    insertSql: INSERT_SQL,
    shouldSkip: shouldSkipUser,
    shouldDelete: shouldDeleteUser,
    customRealmCleanup: kcPgClient
      ? { kcPgClient, realmConfigs, tableName: 'kc_deleted_idir_users', disabledUsersByRealm }
      : undefined,
    auditTableName: 'kc_deleted_idir_users_audit'
  });

  const devOpts = makeOpts(devKcPgClient);
  const testOpts = makeOpts(testKcPgClient);
  const prodOpts = makeOpts(prodKcPgClient);

  const results = await new Promise((resolve) => {
    parallel(
      reflectAll([
        makeRunner('dev', devKcPgClient, 'dev', 0, devOpts),
        makeRunner('test', testKcPgClient, 'test', 0, testOpts),
        makeRunner('prod', prodKcPgClient, 'prod-01', 0, prodOpts),
        makeRunner('prod', prodKcPgClient, 'prod-02', 10000, prodOpts),
        makeRunner('prod', prodKcPgClient, 'prod-03', 20000, prodOpts),
        makeRunner('prod', prodKcPgClient, 'prod-04', 30000, prodOpts),
        makeRunner('prod', prodKcPgClient, 'prod-05', 40000, prodOpts),
        makeRunner('prod', prodKcPgClient, 'prod-06', 50000, prodOpts)
      ]),
      (_, batchResults) => resolve(batchResults)
    );
  });

  await Promise.all([devKcPgClient, testKcPgClient, prodKcPgClient].filter(Boolean).map((client) => client.end()));

  // Send one summary notification per opted-in realm covering every user disabled during this run,
  // rather than a notification per user.
  for (const [realmName, disabledUsers] of disabledUsersByRealm) {
    const realmConfig = realmConfigs.find((config) => config.name === realmName);
    if (realmConfig) await notifyRealmOwners(realmConfig, disabledUsers);
  }

  // Stage 2 (deleting custom realm users that have been disabled long enough) runs at the end of
  // this job, after the main batch deletion work above, rather than as a separate cron job.
  const { deletedCount: sweptCount, errors: sweepErrors } = await sweepStaleCustomRealmUsers(
    'kc_deleted_idir_users',
    CUSTOM_REALM_USER_DISABLE_DAYS,
    'kc_deleted_idir_users_audit'
  );

  const hasError = Boolean(results.find((r) => r.error)) || sweepErrors.length > 0;
  const textContent = hasError ? 'Failed to remove' : 'Successfully removed';

  await sendRcNotification(
    'cron-remove-inactive-idir-users',
    `**[${process.env.NAMESPACE}] ${textContent} inactive IDIR users** \n\n` +
      results.map((r) => JSON.stringify(r)).join('\n\n') +
      `\n\nSwept ${sweptCount} previously disabled custom realm user(s) for deletion.` +
      (sweepErrors.length ? `\n\nCustom realm sweep errors:\n${sweepErrors.join('\n')}` : ''),
    hasError
  );

  await deleteLegacyData(
    'kc_deleted_idir_users',
    Number.parseInt(process.env.INACTIVE_IDIR_USERS_RETENTION_DAYS ?? '', 10) || 60,
    'AND deleted = true'
  );

  // Delete legacy audit data for idir users older than 6 months
  await deleteLegacyAuditData(
    'kc_deleted_idir_users_audit',
    Number.parseInt(process.env.INACTIVE_IDIR_USERS_AUDIT_RETENTION_DAYS ?? '', 10) || 180
  );
}

await main();
