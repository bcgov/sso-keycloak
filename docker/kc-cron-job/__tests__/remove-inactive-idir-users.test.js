import { vi, expect, describe, it, beforeEach } from 'vitest';
import {
  removeUserFromCssApp,
  MAX_DELETED_USERS_PER_RUNNER,
  removeStaleUsersByEnv,
  deleteUserAndRecordData,
  removeRealmUserFromKc,
  processUserBatch
} from '../utils/inactive-user-helpers.js';
import {
  findCustomRealmLinkedUsers,
  disableCustomRealmUser,
  notifyRealmOwners
} from '../utils/custom-realm-helpers.js';
import axios from 'axios';

const pgMock = {
  connect: vi.fn(() => Promise.resolve(true)),
  query: vi.fn(() => Promise.resolve(true)),
  end: vi.fn(() => Promise.resolve(true))
};

const mockUser = {
  id: '123',
  username: 'testuser@idir',
  email: 'testemail',
  firstName: 'john',
  lastName: 'doe',
  attributes: { idir_user_guid: 1, display_name: 'testuser' }
};

const makeMockUser = () => structuredClone(mockUser);

const realmRoles = ['realmRole'];
const clientRoles = [
  {
    client: 'test-client',
    roles: ['role1', 'role2']
  }
];

vi.mock('../utils/bceid-webservice.js', () => ({
  checkUserExistsAtIDIM: vi.fn(() => Promise.resolve('notexists'))
}));

vi.mock('../utils/custom-realm-helpers.js', () => ({
  findCustomRealmLinkedUsers: vi.fn(() => Promise.resolve([])),
  disableCustomRealmUser: vi.fn(() => Promise.resolve(null)),
  notifyRealmOwners: vi.fn()
}));

vi.mock('pg', async () => {
  const actual = await vi.importActual('pg');
  return {
    ...actual,
    default: {
      ...actual.default,
      Client: vi.fn().mockImplementation(() => ({
        connect: vi.fn(),
        query: vi.fn(),
        end: vi.fn()
      }))
    }
  };
});

vi.mock('../helpers.js', async () => {
  const originalModule = await vi.importActual('../helpers.js');
  return {
    ...originalModule,
    getAdminClient: vi.fn(() =>
      Promise.resolve({
        users: {
          find: vi.fn((query) => {
            if (query.realm === 'standard') {
              return Promise.resolve([makeMockUser()]);
            }
            const users = Array.from({ length: 100 }, () => makeMockUser());
            return Promise.resolve(users);
          }),
          listRoleMappings: vi.fn(() =>
            Promise.resolve({
              realmMappings: [],
              clientMappings: []
            })
          ),
          del: vi.fn(() => Promise.resolve(true))
        },
        reauth: vi.fn()
      })
    ),
    removeUserFromKc: vi.fn(() => Promise.resolve()),
    getUserRolesMappings: vi.fn(() =>
      Promise.resolve({
        clientRoles,
        realmRoles
      })
    )
  };
});

vi.mock('axios', () => ({
  default: vi.fn()
}));

describe('removeUserFromCssApp', () => {
  it('Calls the CSS api with userdata, clientdata and environment', async () => {
    axios.post = vi.fn().mockResolvedValue({ status: 200 });
    const user = { id: 1, username: 'test' };
    const clientData = [{ client: 'client', roles: ['role1', 'role2'] }];
    await removeUserFromCssApp({ id: 1, username: 'test' }, [{ client: 'client', roles: ['role1', 'role2'] }], 'dev');

    expect(axios.post).toHaveBeenCalledTimes(1);
    const firstCallArgs = axios.post.mock.calls[0];
    expect(firstCallArgs[1]).toEqual({ ...user, clientData, env: 'dev' });
  });
});

describe('removeStaleUsersByEnv', () => {
  const opts = {
    realm: 'idir',
    insertSql:
      'INSERT INTO kc_deleted_idir_users (realm, environment, user_data, realm_roles, client_roles, css_app_deleted) VALUES($1, $2, $3, $4, $5, $6)',
    shouldSkip: vi.fn(async () => false),
    shouldDelete: vi.fn(async () => true)
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Stops deleting once maximum is reached', async () => {
    axios.post = vi.fn().mockResolvedValue({ status: 200 });
    await removeStaleUsersByEnv('dev', pgMock, 'runnername', 0, () => {}, opts);

    // Each deleted user removes one user from idir and one from standard.
    expect(opts.shouldDelete).toHaveBeenCalledTimes(MAX_DELETED_USERS_PER_RUNNER);
    expect(axios.post).toHaveBeenCalledTimes(MAX_DELETED_USERS_PER_RUNNER);
  });

  it('Saves deletion record to the database', async () => {
    axios.post = vi.fn().mockResolvedValue({ status: 200 });
    await removeStaleUsersByEnv('dev', pgMock, 'runnername', 0, () => {}, opts);
    expect(pgMock.connect).toHaveBeenCalledTimes(1);

    // Each deletion inserts one record for idir and one for standard.
    expect(pgMock.query).toHaveBeenCalledTimes(MAX_DELETED_USERS_PER_RUNNER * 2);
    pgMock.query.mock.calls.forEach((args, i) => {
      const pgValues = args[0].values;
      const isIdirInsert = i % 2 === 0;
      const savedUser = JSON.parse(pgValues[2]);

      if (isIdirInsert) {
        expect(pgValues[0]).toBe('idir');
        expect(pgValues[1]).toBe('dev');
        expect(savedUser.id).toBe(mockUser.id);
        expect(savedUser.username).toBe(mockUser.username);
        expect(pgValues[3]).toEqual([]);
        expect(pgValues[4]).toEqual([]);
        expect(pgValues[5]).toBe(false);
      } else {
        expect(pgValues[0]).toBe('standard');
        expect(pgValues[1]).toBe('dev');
        expect(savedUser.id).toBe(mockUser.id);
        expect(savedUser.username).toBe(mockUser.username);
        expect(pgValues[3]).toEqual([]);
        expect(pgValues[4]).toEqual([]);
        expect(pgValues[5]).toBe(true);
      }
    });
  });

  it('Records whether CSS App callout was successful to the database', async () => {
    // Fail axios calls with not found
    axios.post = vi.fn().mockResolvedValue({ status: 404 });
    await removeStaleUsersByEnv('test', pgMock, 'runnername', 0, () => {}, opts);

    expect(pgMock.query).toHaveBeenCalledTimes(MAX_DELETED_USERS_PER_RUNNER * 2);
    pgMock.query.mock.calls.forEach((args, i) => {
      const pgValues = args[0].values;
      const isIdirInsert = i % 2 === 0;
      const savedUser = JSON.parse(pgValues[2]);

      if (isIdirInsert) {
        expect(pgValues[0]).toBe('idir');
        expect(pgValues[1]).toBe('test');
        expect(savedUser.id).toBe(mockUser.id);
        expect(savedUser.username).toBe(mockUser.username);
        expect(pgValues[3]).toEqual([]);
        expect(pgValues[4]).toEqual([]);
        expect(pgValues[5]).toBe(false);
      } else {
        expect(pgValues[0]).toBe('standard');
        expect(pgValues[1]).toBe('test');
        expect(savedUser.id).toBe(mockUser.id);
        expect(savedUser.username).toBe(mockUser.username);
        expect(pgValues[3]).toEqual([]);
        expect(pgValues[4]).toEqual([]);
        // Records the CSS Failure
        expect(pgValues[5]).toBe(false);
      }
    });
  });

  it('Calls the realm registry at the expected url when users are deleted from production', async () => {
    axios.delete = vi.fn().mockResolvedValue({ status: 200 });

    // When deleted from lower env no need to call realm registry
    await removeStaleUsersByEnv('test', pgMock, 'runnername', 0, () => {}, opts);
    expect(axios.delete).not.toHaveBeenCalled();

    // Should call when deleted from production
    await removeStaleUsersByEnv('prod', pgMock, 'runnername', 0, () => {}, opts);
    expect(axios.delete).toHaveBeenCalled();
    const firstCallURL = axios.delete.mock.calls[0][0];
    expect(firstCallURL).toContain(`/users/${mockUser.attributes.idir_user_guid}`);
  });
});

describe('deleteUserAndRecordData custom realm cascade', () => {
  const adminClient = {
    users: {
      find: vi.fn(() => Promise.resolve([])),
      del: vi.fn(() => Promise.resolve(true))
    }
  };
  const pgClient = { query: vi.fn(() => Promise.resolve()) };
  const customRealmCleanup = {
    kcPgClient: { query: vi.fn() },
    realmConfigs: [
      { name: 'realm-1', notifyOnDeletion: true, notifications: ['owner1@example.com'] },
      { name: 'realm-2', notifyOnDeletion: true, notifications: ['owner2@example.com'] }
    ],
    tableName: 'kc_deleted_idir_users',
    disabledUsersByRealm: new Map()
  };

  beforeEach(() => {
    vi.clearAllMocks();
    adminClient.users.del.mockResolvedValue(true);
    adminClient.users.find.mockResolvedValue([]);
    customRealmCleanup.disabledUsersByRealm.clear();
  });

  it('does nothing when no custom realm cleanup config is provided', async () => {
    await deleteUserAndRecordData('idir', makeMockUser(), adminClient, 'dev', pgClient, 'INSERT SQL', 'runner');
    expect(findCustomRealmLinkedUsers).not.toHaveBeenCalled();
  });

  it('skips the cascade when the user has no usable guid', async () => {
    const userWithoutGuid = { ...makeMockUser(), attributes: {} };
    await deleteUserAndRecordData(
      'idir',
      userWithoutGuid,
      adminClient,
      'dev',
      pgClient,
      'INSERT SQL',
      'runner',
      customRealmCleanup
    );
    expect(findCustomRealmLinkedUsers).not.toHaveBeenCalled();
  });

  it('disables every matching custom realm user found for the deleted guid', async () => {
    findCustomRealmLinkedUsers.mockResolvedValueOnce([
      { userId: 'user-a', realmName: 'realm-1' },
      { userId: 'user-b', realmName: 'realm-2' }
    ]);
    const disabledUserA = { id: 'user-a', username: 'user-a@realm-1' };
    const disabledUserB = { id: 'user-b', username: 'user-b@realm-2' };
    disableCustomRealmUser.mockResolvedValueOnce(disabledUserA).mockResolvedValueOnce(disabledUserB);

    await deleteUserAndRecordData(
      'idir',
      makeMockUser(),
      adminClient,
      'dev',
      pgClient,
      'INSERT SQL',
      'runner',
      customRealmCleanup
    );

    expect(findCustomRealmLinkedUsers).toHaveBeenCalledWith(
      customRealmCleanup.kcPgClient,
      String(mockUser.attributes.idir_user_guid).toLowerCase(),
      'idir',
      ['realm-1', 'realm-2']
    );
    expect(disableCustomRealmUser).toHaveBeenCalledTimes(2);
    expect(disableCustomRealmUser).toHaveBeenCalledWith(
      adminClient,
      'realm-1',
      'user-a',
      'dev',
      pgClient,
      'kc_deleted_idir_users'
    );
    expect(notifyRealmOwners).not.toHaveBeenCalled();
    expect(customRealmCleanup.disabledUsersByRealm.get('realm-1')).toEqual([disabledUserA]);
    expect(customRealmCleanup.disabledUsersByRealm.get('realm-2')).toEqual([disabledUserB]);
  });

  it('runs the cascade before deleting the parent account', async () => {
    const callOrder = [];
    findCustomRealmLinkedUsers.mockImplementationOnce(async () => {
      callOrder.push('cascade-lookup');
      return [{ userId: 'user-a', realmName: 'realm-1' }];
    });
    disableCustomRealmUser.mockImplementationOnce(async () => {
      callOrder.push('cascade-disable');
      return { id: 'user-a' };
    });
    adminClient.users.del.mockImplementationOnce(async () => {
      callOrder.push('parent-delete');
      return true;
    });

    await deleteUserAndRecordData(
      'idir',
      makeMockUser(),
      adminClient,
      'dev',
      pgClient,
      'INSERT SQL',
      'runner',
      customRealmCleanup
    );

    expect(callOrder).toEqual(['cascade-lookup', 'cascade-disable', 'parent-delete']);
  });

  it('does not delete the parent account when the cascade lookup fails, so it can be retried next run', async () => {
    findCustomRealmLinkedUsers.mockRejectedValueOnce(new Error('db unavailable'));

    await deleteUserAndRecordData(
      'idir',
      makeMockUser(),
      adminClient,
      'dev',
      pgClient,
      'INSERT SQL',
      'runner',
      customRealmCleanup
    );

    expect(adminClient.users.del).not.toHaveBeenCalled();
  });

  it('does not delete the parent account when disabling a cascade match fails, so it can be retried next run', async () => {
    findCustomRealmLinkedUsers.mockResolvedValueOnce([{ userId: 'user-a', realmName: 'realm-1' }]);
    disableCustomRealmUser.mockRejectedValueOnce(new Error('kc unavailable'));

    await deleteUserAndRecordData(
      'idir',
      makeMockUser(),
      adminClient,
      'dev',
      pgClient,
      'INSERT SQL',
      'runner',
      customRealmCleanup
    );

    expect(adminClient.users.del).not.toHaveBeenCalled();
  });

  it('returns false (not true) when the cascade lookup fails, so the caller does not miscount it as deleted', async () => {
    findCustomRealmLinkedUsers.mockRejectedValueOnce(new Error('db unavailable'));

    const result = await deleteUserAndRecordData(
      'idir',
      makeMockUser(),
      adminClient,
      'dev',
      pgClient,
      'INSERT SQL',
      'runner',
      customRealmCleanup
    );

    expect(result).toBe(false);
  });

  it('returns true once the parent account is actually deleted', async () => {
    const result = await deleteUserAndRecordData(
      'idir',
      makeMockUser(),
      adminClient,
      'dev',
      pgClient,
      'INSERT SQL',
      'runner',
      customRealmCleanup
    );

    expect(result).toBe(true);
  });
});

describe('processUserBatch false deletion count fix', () => {
  it('does not count or log a user as deleted when the underlying deletion fails (e.g. a cascade or Keycloak failure)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    // adminClient.users.del is missing, so removeRealmUserFromKc (called internally by the real
    // deleteUserAndRecordData) fails and the batch must not count this as a deletion.
    const count = await processUserBatch(
      [makeMockUser()],
      { users: {} },
      'dev',
      { query: vi.fn() },
      'INSERT SQL',
      'runner',
      {
        realm: 'idir',
        shouldSkip: vi.fn(async () => false),
        shouldDelete: vi.fn(async () => true),
        customRealmCleanup: undefined
      }
    );
    logSpy.mockRestore();
    expect(count).toBe(0);
  });
});

describe('removeRealmUserFromKc', () => {
  it('treats a 404 response as already deleted (success)', async () => {
    const notFoundErr = Object.assign(new Error('not found'), { response: { status: 404 } });
    const adminClient = { users: { del: vi.fn(() => Promise.reject(notFoundErr)) } };

    const result = await removeRealmUserFromKc(adminClient, 'realm-1', 'user-1');

    expect(result).toBe(true);
  });

  it('returns false for other errors', async () => {
    const adminClient = { users: { del: vi.fn(() => Promise.reject(new Error('boom'))) } };

    const result = await removeRealmUserFromKc(adminClient, 'realm-1', 'user-1');

    expect(result).toBe(false);
  });
});
