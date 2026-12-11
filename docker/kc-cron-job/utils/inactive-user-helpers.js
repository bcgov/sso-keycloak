import axios from 'axios';
import { getAdminClient, log, handleError, sanitizeError } from '../helpers.js';
import { findCustomRealmLinkedUsers, disableCustomRealmUser } from './custom-realm-helpers.js';
import _ from 'lodash';

/** @typedef {import('@keycloak/keycloak-admin-client/lib/defs/userRepresentation.js').default} UserRepresentation */
/** @typedef {import('@keycloak/keycloak-admin-client/lib/client.js').KeycloakAdminClient} KeycloakAdminClient */

// NOTE: this is per runner, e.g with 5 in prod 50 is the total user deletion limit
export const MAX_DELETED_USERS_PER_RUNNER = Number.parseInt(process.env.MAX_DELETED_USERS_PER_RUNNER || '30', 10);

/**
 * @param {string} realm - Keycloak realm to query (e.g. 'azureidir', 'idir')
 * @param {string} env - Environment name (e.g. 'dev', 'test', 'prod')
 * @param {number} first - Index of the first user to fetch
 * @param {number} max - Maximum number of users to fetch in a single batch
 * @returns {Promise<UserRepresentation[]>} - Returns an array of Keycloak user objects
 */
export async function fetchRealmUsers(realm, env, first, max) {
  const retries = 3;
  const adminClient = await getAdminClient(env);
  for (let i = 1; i <= retries; i++) {
    try {
      log(`[${env}] fetching users from Keycloak realm ${realm} with first=${first} and max=${max}`);
      return await adminClient.users.find({ realm, first, max });
    } catch (err) {
      console.error(`Error fetching users from Keycloak for ${env} environment with retries ${i} of ${retries}`);
      if (i === retries) throw err;
    }
  }
}

/**
 * @param {UserRepresentation} user - User data to be sent to the CSS app for deletion
 * @param {object} clientData - Client data associated with the user
 * @param {string} env - Environment name (e.g. 'dev', 'test', 'prod')
 * @returns {Promise<boolean>} - Returns true if the user was successfully deleted from the CSS app, false otherwise
 */
export async function removeUserFromCssApp(user, clientData, env) {
  try {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: process.env.CSS_API_AUTH_SECRET
    };
    user.clientData = clientData;
    user.env = env;
    const res = await axios.post(`${process.env.CSS_API_URL}/delete-inactive-idir-users`, user, { headers });
    return res.status === 200;
  } catch (err) {
    handleError(err);
    return false;
  }
}

/**
 *
 * @param {string} userId - Keycloak user ID
 * @returns {Promise<boolean>} - Returns true if the user was successfully deleted from the Realm Registry app, false otherwise
 */
export async function removeUserFromRealmRegistryApp(userId) {
  try {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: process.env.REALM_REGISTRY_AUTH_SECRET
    };
    const res = await axios.delete(`${process.env.REALM_REGISTRY_URL}/api/users/${userId}`, { headers });
    return res.status === 200;
  } catch (err) {
    handleError(err);
    return false;
  }
}

/**
 * @param {string} realm - Keycloak realm to query (e.g. 'azureidir', 'idir')
 * @param {UserRepresentation} user - Keycloak user object
 * @param {KeycloakAdminClient} adminClient - Keycloak admin client instance
 * @param {string} env - Environment name (e.g. 'dev', 'test', 'prod')
 * @param {import('pg').Client} pgClient - PostgreSQL client instance
 * @param {string} insertSql - Parameterised SQL INSERT statement for recording deleted users
 * @param {string} runnerName - Name of the runner (e.g. 'dev', 'test', 'prod-01')
 * @param {object} [customRealmCleanup] - Optional config to also cascade deletion into opted-in custom realms
 * @param {import('pg').Client} customRealmCleanup.kcPgClient - Connected PostgreSQL client for this Keycloak environment's own database
 * @param {import('./custom-realm-helpers.js').CleanupRealmConfig[]} customRealmCleanup.realmConfigs - Opted-in custom realm configs (name + notification preferences) to search for a matching federated identity link
 * @param {string} customRealmCleanup.tableName - Tracking table to write disablement records to (same table the base job uses)
 * @param {Map<string, UserRepresentation[]>} [customRealmCleanup.disabledUsersByRealm] - Shared accumulator that disabled users are appended to, keyed by realm name, so the caller can send a single per-realm summary notification once the whole run completes (instead of one notification per user)
 * @returns {Promise<boolean>} - Returns true if the parent account was actually deleted this run, false if the
 *   deletion was skipped or failed (e.g. a cascade failure, so the caller must not count or log it as deleted)
 */
export async function deleteUserAndRecordData(
  realm,
  user,
  adminClient,
  env,
  pgClient,
  insertSql,
  runnerName,
  customRealmCleanup,
  auditTableName
) {
  const idirUserGuid = String(user?.attributes?.idir_user_guid || '').toLowerCase();

  // Cascade work (disabling linked custom-realm accounts) runs before the parent account is
  // irreversibly deleted.
  if (customRealmCleanup?.realmConfigs?.length && idirUserGuid) {
    const involvedRealms = customRealmCleanup.realmConfigs.map((realmConfig) => realmConfig.name);
    let matches;
    try {
      matches = await findCustomRealmLinkedUsers(customRealmCleanup.kcPgClient, idirUserGuid, realm, involvedRealms);
    } catch (err) {
      log(`[${runnerName}] could not look up custom realm cascade for ${idirUserGuid}@${realm}, will retry next run`);
      handleError(err);
      return false;
    }

    for (const { userId, realmName } of matches) {
      let disabledUser;
      try {
        disabledUser = await disableCustomRealmUser(
          adminClient,
          realmName,
          userId,
          env,
          pgClient,
          customRealmCleanup.tableName
        );
      } catch (err) {
        log(
          `[${runnerName}] could not disable cascade user ${userId} in custom realm ${realmName}, will retry next run`
        );
        handleError(err);
        return false;
      }
      if (disabledUser) {
        log(
          `[${runnerName}] disabled user ${userId} in custom realm ${realmName} (linked to ${idirUserGuid}@${realm})`
        );
        if (customRealmCleanup.disabledUsersByRealm) {
          const disabledUsers = customRealmCleanup.disabledUsersByRealm.get(realmName) || [];
          disabledUsers.push(disabledUser);
          customRealmCleanup.disabledUsersByRealm.set(realmName, disabledUsers);
        }
      }
    }
  }

  const deletedFromRealm = await removeRealmUserFromKc(adminClient, realm, user.id);
  if (!deletedFromRealm) {
    log(`[${runnerName}] ${user.username || user.id} could not be deleted from ${realm} realm`);
    return false;
  }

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

  if (auditTableName && ['idir', 'azureidir'].includes(realm) && user?.attributes?.idir_user_guid) {
    await pgClient.query({
      text: `INSERT INTO ${auditTableName} (guid, email, realm, environment, deleted_at)
                 VALUES ($1, $2, $3, $4, NOW())`,
      values: [String(user?.attributes?.idir_user_guid).toLowerCase(), user?.email, realm, env]
    });
  }

  const standardRealmUsers = await adminClient.users.find({ realm: 'standard', username: `${idirUserGuid}@${realm}` });

  if (standardRealmUsers && standardRealmUsers.length > 0) {
    const inactiveStdUser = standardRealmUsers[0];

    const { realmRoles, clientRoles } = await getUserRolesMappings(adminClient, inactiveStdUser.id);

    const deleted = await removeRealmUserFromKc(adminClient, 'standard', inactiveStdUser.id);

    if (deleted) {
      const userDeletedAtCss = await removeUserFromCssApp(inactiveStdUser, clientRoles, env);

      if (env === 'prod') {
        await removeUserFromRealmRegistryApp(idirUserGuid);
      }

      const values = [
        'standard',
        env,
        JSON.stringify(
          _.pick(inactiveStdUser, [
            'id',
            'username',
            'email',
            'firstName',
            'lastName',
            'enabled',
            'attributes',
            'emailVerified'
          ])
        ) || '',
        realmRoles,
        clientRoles.map((r) => JSON.stringify(r)),
        userDeletedAtCss
      ];

      await pgClient.query({ text: insertSql, values });
      log(`[${runnerName}] ${inactiveStdUser.username} has been deleted from ${env} environment`);
    } else log(`[${runnerName}] ${inactiveStdUser.username} could not be deleted from standard realm`);
  }

  return true;
}

/**
 * @param {UserRepresentation[]} users - Array of Keycloak user objects
 * @param {KeycloakAdminClient} adminClient - Keycloak admin client instance
 * @param {string} env - Environment name (e.g. 'dev', 'test', 'prod')
 * @param {import('pg').Client} pgClient - PostgreSQL client instance
 * @param {string} insertSql - Parameterised SQL INSERT statement for recording deleted users
 * @param {string} runnerName - Name of the runner (e.g. 'dev', 'test', 'prod-01')
 * @param {object} options
 * @param {string} options.realm - Keycloak realm to query (e.g. 'azureidir', 'idir')
 * @param {(user: UserRepresentation) => Promise<boolean>} options.shouldSkip - Callback function to determine if a user should be skipped
 * @param {(user: UserRepresentation, adminClient: KeycloakAdminClient, env: string) => Promise<boolean>} options.shouldDelete - Callback function to determine if a user should be deleted
 * @param {object} [options.customRealmCleanup] - Optional config to also cascade deletion into opted-in custom realms
 * @returns {Promise<number>} - Returns the number of users deleted in the current batch
 */
export async function processUserBatch(
  users,
  adminClient,
  env,
  pgClient,
  insertSql,
  runnerName,
  { realm, shouldSkip, shouldDelete, customRealmCleanup, auditTableName }
) {
  let count = 0;
  for (const user of users) {
    if (await shouldSkip(user)) continue;

    if (await shouldDelete(user, adminClient, env)) {
      const deleted = await deleteUserAndRecordData(
        realm,
        user,
        adminClient,
        env,
        pgClient,
        insertSql,
        runnerName,
        customRealmCleanup,
        auditTableName
      );
      if (!deleted) {
        log(`[${runnerName}] ${user.username} was not deleted this run, will retry next run`);
        continue;
      }
      log(`[${runnerName}] ${user.username} has been deleted`);
      count++;
      if (count >= MAX_DELETED_USERS_PER_RUNNER) break;
    }
  }
  return count;
}

/**
 * @param {number} count - Number of users processed in the current batch
 * @param {number} total - Total number of users processed so far
 * @param {number} max - Maximum number of users to fetch in a single batch
 * @param {number} deletedUserCount - Total number of users deleted so far
 * @returns {boolean} - Returns true if processing should stop, false otherwise
 */
export function shouldStopProcessing(count, total, max, deletedUserCount) {
  if (count < max || total === 10000) return true;
  return deletedUserCount >= MAX_DELETED_USERS_PER_RUNNER;
}

/**
 * @param {string} env - Environment name (e.g. 'dev', 'test', 'prod')
 * @param {object} pgClient - PostgreSQL client instance
 * @param {string} runnerName - Name of the runner (e.g. 'dev', 'test', 'prod-01')
 * @param {number} startFrom - Index of the first user to fetch
 * @param {function} callback - Callback function to be called after processing is complete
 * @param {object} options
 * @param {string} options.realm - Keycloak realm to query (e.g. 'azureidir', 'idir')
 * @param {string} options.insertSql - Parameterised SQL INSERT statement for recording deleted users
 * @param {(user: object) => Promise<boolean>} options.shouldSkip - Callback function to determine if a user should be skipped
 * @param {(user: object, adminClient: object, env: string) => Promise<boolean>} options.shouldDelete - Callback function to determine if a user should be deleted
 * @param {object} [options.customRealmCleanup] - Optional config to also cascade deletion into opted-in custom realms
 * @param {import('pg').Client} options.customRealmCleanup.kcPgClient - Connected PostgreSQL client for this Keycloak environment's own database
 * @param {import('./custom-realm-helpers.js').CleanupRealmConfig[]} options.customRealmCleanup.realmConfigs - Opted-in custom realm configs (name + notification preferences) to search for a matching federated identity link
 * @param {string} options.customRealmCleanup.tableName - Tracking table to write disablement records to (same table the base job uses)
 * @param {Map<string, UserRepresentation[]>} [options.customRealmCleanup.disabledUsersByRealm] - Shared accumulator that disabled users are appended to, keyed by realm name
 * @param {string} [options.auditTableName] - Name of the audit table to record deletion events
 */
export async function removeStaleUsersByEnv(
  env,
  pgClient,
  runnerName,
  startFrom,
  callback,
  { realm, insertSql, shouldSkip, shouldDelete, customRealmCleanup, auditTableName }
) {
  try {
    let deletedUserCount = 0;
    await pgClient.connect();
    const adminClient = await getAdminClient(env);
    if (!adminClient) throw new Error(`could not get the admin client for ${env}`);

    const max = 100;
    let first = startFrom;
    let total = 0;

    while (true) {
      const users = await fetchRealmUsers(realm, env, first, max);
      const count = users.length;
      total += count;

      const usersDeleted = await processUserBatch(users, adminClient, env, pgClient, insertSql, runnerName, {
        realm,
        shouldSkip,
        shouldDelete,
        customRealmCleanup,
        auditTableName
      });
      deletedUserCount += usersDeleted;
      if (shouldStopProcessing(count, total, max, deletedUserCount)) break;

      await adminClient.reauth();
      first = first + max;
      log(`[${runnerName}] completed processing ${first} users`);
    }
    log(`[${runnerName}] ${total} users processed.`);
    callback(null, { runnerName, processed: total, deleteCount: deletedUserCount });
  } catch (err) {
    handleError(err);
    callback(JSON.stringify(err?.message || err?.response?.data || err), { runnerName });
  } finally {
    await pgClient.end();
  }
}

/**
 * @param {string} realm - Keycloak realm to query (e.g. 'azureidir', 'idir')
 * @param {string} id - Keycloak user ID
 * @param {KeycloakAdminClient} adminClient - Keycloak admin client instance
 * @returns {Promise<boolean>} - Returns true if the user was successfully deleted (or was already
 *   gone, e.g. removed by its owner during the grace period, so cleanup is still considered
 *   complete), false otherwise
 */
export async function removeRealmUserFromKc(adminClient, realm, id) {
  try {
    await adminClient.users.del({ realm, id });
    return true;
  } catch (err) {
    if (err?.response?.status === 404) return true;
    console.error(sanitizeError(err));
    return false;
  }
}

/**
 * @param {KeycloakAdminClient} adminClient - Keycloak admin client instance
 * @param {string} userId - Keycloak user ID
 * @returns {Promise<{ realmRoles: string[], clientRoles: { client: string, roles: string[] }[] }>} - Returns an object containing the user's realm and client roles
 */
export async function getUserRolesMappings(adminClient, userId) {
  try {
    const clientRoles = [];
    const roleMappings = await adminClient.users.listRoleMappings({ realm: 'standard', id: userId });
    const realmRoles = roleMappings.realmMappings
      ? roleMappings.realmMappings.map((map) => map.name).filter((val) => !val.startsWith('default-roles'))
      : [];
    if (roleMappings.clientMappings) {
      for (const map in roleMappings.clientMappings) {
        clientRoles.push({
          client: roleMappings.clientMappings[map].client,
          roles: roleMappings.clientMappings[map].mappings.map((role) => role.name)
        });
      }
    }
    return { realmRoles, clientRoles };
  } catch (err) {
    console.error(sanitizeError(err));
    throw new Error(`cannot fetch roles of user ${userId}`, { cause: err });
  }
}
