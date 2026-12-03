import { vi, expect, describe, it, beforeEach } from 'vitest';
import {
  extractGuid,
  fetchCleanupConfig,
  findCustomRealmLinkedUsers,
  findAllCustomRealmLinkedUsers,
  disableCustomRealmUser,
  sweepDisabledCustomRealmUsers,
  sweepStaleCustomRealmUsers,
  notifyRealmOwners,
  ensureBackfillScanTable,
  getScannedRealms,
  markRealmScanned
} from '../utils/custom-realm-helpers.js';
import axios from 'axios';

vi.mock('axios', () => ({
  default: { get: vi.fn() }
}));

const { getPgClientMock, getAdminClientMock } = vi.hoisted(() => ({
  getPgClientMock: vi.fn(),
  getAdminClientMock: vi.fn()
}));

vi.mock('../helpers.js', async () => {
  const actual = await vi.importActual('../helpers.js');
  return {
    ...actual,
    getPgClient: getPgClientMock,
    getAdminClient: getAdminClientMock
  };
});

describe('extractGuid', () => {
  it('extracts the guid from a standard realm style link', () => {
    expect(extractGuid({ userId: '3ab123456cd78910ab1234c56de789a0@idir' })).toBe('3ab123456cd78910ab1234c56de789a0');
  });

  it('extracts the guid from a direct siteminder style link', () => {
    expect(extractGuid({ userId: '3AB123456CD78910AB1234C56DE789A0' })).toBe('3ab123456cd78910ab1234c56de789a0');
  });

  it('returns null for a link that is not a recognizable guid (e.g. straight-to-entra)', () => {
    expect(extractGuid({ userId: 'someone@example.com' })).toBeNull();
    expect(extractGuid({ userId: 'not-a-guid' })).toBeNull();
    expect(extractGuid({})).toBeNull();
  });

  it('also accepts a raw string identifier', () => {
    expect(extractGuid('3ab123456cd78910ab1234c56de789a0@azureidir')).toBe('3ab123456cd78910ab1234c56de789a0');
  });
});

describe('fetchCleanupConfig', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.REALM_REGISTRY_URL = 'https://registry.example.com';
    process.env.REALM_REGISTRY_AUTH_SECRET = 'secret';
  });

  it('returns the realms array from the cleanup endpoint', async () => {
    axios.get.mockResolvedValueOnce({ data: { realms: [{ name: 'realm-1' }] } });
    const realms = await fetchCleanupConfig();
    expect(realms).toEqual([{ name: 'realm-1' }]);
    expect(axios.get).toHaveBeenCalledWith(
      'https://registry.example.com/api/users/cleanup',
      expect.objectContaining({ headers: { Authorization: 'secret' } })
    );
  });

  it('throws when the request fails, so callers can block deletion rather than silently treating it as no opted-in realms', async () => {
    axios.get.mockRejectedValueOnce(new Error('boom'));
    await expect(fetchCleanupConfig()).rejects.toThrow('boom');
  });
});

describe('findAllCustomRealmLinkedUsers', () => {
  it('returns an empty array when there are no involved realms', async () => {
    const kcPgClient = { query: vi.fn() };
    expect(await findAllCustomRealmLinkedUsers(kcPgClient, [])).toEqual([]);
    expect(kcPgClient.query).not.toHaveBeenCalled();
  });

  it('scans the given realms for idir/azureidir links and derives guid + parent realm', async () => {
    const kcPgClient = {
      query: vi.fn(() =>
        Promise.resolve({
          rows: [
            { user_id: 'user-1', realm_name: 'realm-1', federated_user_id: '3ab123456cd78910ab1234c56de789a0@idir' },
            {
              user_id: 'user-2',
              realm_name: 'realm-1',
              federated_user_id: '3ab123456cd78910ab1234c56de789a0@azureidir'
            }
          ]
        })
      )
    };

    const results = await findAllCustomRealmLinkedUsers(kcPgClient, ['realm-1']);

    expect(results).toEqual([
      { userId: 'user-1', realmName: 'realm-1', parentRealm: 'idir', guid: '3ab123456cd78910ab1234c56de789a0' },
      { userId: 'user-2', realmName: 'realm-1', parentRealm: 'azureidir', guid: '3ab123456cd78910ab1234c56de789a0' }
    ]);
    const [{ text, values }] = kcPgClient.query.mock.calls[0];
    expect(text).toContain("@idir$' OR fi.federated_user_id ~* '@azureidir$'");
    expect(values).toEqual([['realm-1']]);
  });

  it('skips rows whose federated_user_id does not resolve to a usable guid', async () => {
    const kcPgClient = {
      query: vi.fn(() =>
        Promise.resolve({
          rows: [{ user_id: 'user-1', realm_name: 'realm-1', federated_user_id: 'not-a-guid@idir' }]
        })
      )
    };

    expect(await findAllCustomRealmLinkedUsers(kcPgClient, ['realm-1'])).toEqual([]);
  });
});

describe('backfill scan tracking', () => {
  it('creates the tracking table', async () => {
    const pgClient = { query: vi.fn(() => Promise.resolve()) };
    await ensureBackfillScanTable(pgClient);
    expect(pgClient.query).toHaveBeenCalledTimes(1);
    expect(pgClient.query.mock.calls[0][0]).toContain('kc_custom_realm_backfill_scans');
  });

  it('returns the set of realms already scanned for an environment', async () => {
    const pgClient = { query: vi.fn(() => Promise.resolve({ rows: [{ realm: 'realm-1' }, { realm: 'realm-2' }] })) };
    const scanned = await getScannedRealms(pgClient, 'dev');
    expect(scanned).toEqual(new Set(['realm-1', 'realm-2']));
    const [{ text, values }] = pgClient.query.mock.calls[0];
    expect(text).toContain('kc_custom_realm_backfill_scans');
    expect(values).toEqual(['dev']);
  });

  it('marks a realm scanned, upserting on (environment, realm) conflict', async () => {
    const pgClient = { query: vi.fn(() => Promise.resolve()) };
    await markRealmScanned(pgClient, 'dev', 'realm-1');
    const [{ text, values }] = pgClient.query.mock.calls[0];
    expect(text).toContain('ON CONFLICT (environment, realm)');
    expect(values).toEqual(['dev', 'realm-1']);
  });
});

describe('findCustomRealmLinkedUsers', () => {
  it('returns an empty array when there is no guid or no involved realms', async () => {
    const kcPgClient = { query: vi.fn() };
    expect(await findCustomRealmLinkedUsers(kcPgClient, '', 'idir', ['realm-1'])).toEqual([]);
    expect(await findCustomRealmLinkedUsers(kcPgClient, 'abc', 'idir', [])).toEqual([]);
    expect(kcPgClient.query).not.toHaveBeenCalled();
  });

  it('queries federated_identity by the exact federated_user_id, restricted to involved realms', async () => {
    const kcPgClient = {
      query: vi.fn(() => Promise.resolve({ rows: [{ user_id: 'user-1', realm_name: 'realm-1' }] }))
    };

    const results = await findCustomRealmLinkedUsers(kcPgClient, '3ab123456cd78910ab1234c56de789a0', 'idir', [
      'realm-1',
      'realm-2'
    ]);

    expect(results).toEqual([{ userId: 'user-1', realmName: 'realm-1' }]);
    const [{ text, values }] = kcPgClient.query.mock.calls[0];
    expect(text).toContain('federated_user_id = $1');
    expect(values).toEqual(['3ab123456cd78910ab1234c56de789a0@idir', ['realm-1', 'realm-2']]);
  });
});

describe('disableCustomRealmUser', () => {
  it('disables an enabled user and records the disablement', async () => {
    const user = { id: 'user-1', username: 'someuser', enabled: true };
    const adminClient = {
      users: {
        findOne: vi.fn(() => Promise.resolve(user)),
        update: vi.fn(() => Promise.resolve())
      }
    };
    const pgClient = { query: vi.fn(() => Promise.resolve()) };

    const disabled = await disableCustomRealmUser(
      adminClient,
      'realm-1',
      'user-1',
      'dev',
      pgClient,
      'kc_deleted_idir_users'
    );

    expect(disabled).toEqual(user);
    expect(adminClient.users.update).toHaveBeenCalledWith({ realm: 'realm-1', id: 'user-1' }, { enabled: false });
    expect(pgClient.query).toHaveBeenCalledTimes(1);
    const [{ text, values }] = pgClient.query.mock.calls[0];
    expect(text).toContain('kc_deleted_idir_users');
    expect(text).toContain('disabled_at');
    expect(values[0]).toBe('realm-1');
    expect(values[1]).toBe('dev');
  });

  it('does not disable or record a user that is already disabled', async () => {
    const adminClient = {
      users: {
        findOne: vi.fn(() => Promise.resolve({ id: 'user-1', enabled: false })),
        update: vi.fn()
      }
    };
    const pgClient = { query: vi.fn(() => Promise.resolve({ rows: [{ x: 1 }] })) };

    const disabled = await disableCustomRealmUser(
      adminClient,
      'realm-1',
      'user-1',
      'dev',
      pgClient,
      'kc_deleted_idir_users'
    );

    expect(disabled).toBeNull();
    expect(adminClient.users.update).not.toHaveBeenCalled();
    const [{ text }] = pgClient.query.mock.calls[0];
    expect(text).toContain('SELECT 1');
  });

  it('tracks an already-disabled user for deletion when it has no pending tracking row yet', async () => {
    const user = { id: 'user-1', username: 'someuser', enabled: false };
    const adminClient = {
      users: {
        findOne: vi.fn(() => Promise.resolve(user)),
        update: vi.fn()
      }
    };
    const pgClient = { query: vi.fn(() => Promise.resolve({ rows: [] })) };

    const disabled = await disableCustomRealmUser(
      adminClient,
      'realm-1',
      'user-1',
      'dev',
      pgClient,
      'kc_deleted_idir_users'
    );

    expect(disabled).toEqual(user);
    expect(adminClient.users.update).not.toHaveBeenCalled();
    expect(pgClient.query).toHaveBeenCalledTimes(2);
    const insertCall = pgClient.query.mock.calls.find(([arg]) => arg.text.includes('INSERT INTO'));
    expect(insertCall[0].text).toContain('kc_deleted_idir_users');
  });

  it('throws when the user cannot be fetched (so the caller can retry rather than lose the link)', async () => {
    const adminClient = {
      users: {
        findOne: vi.fn(() => Promise.reject(new Error('not found'))),
        update: vi.fn()
      }
    };
    const pgClient = { query: vi.fn() };

    await expect(
      disableCustomRealmUser(adminClient, 'realm-1', 'user-1', 'dev', pgClient, 'kc_deleted_idir_users')
    ).rejects.toThrow('not found');
    expect(adminClient.users.update).not.toHaveBeenCalled();
  });
});

describe('sweepDisabledCustomRealmUsers', () => {
  it('deletes tracked disabled users past the retention period and marks the row deleted', async () => {
    const userData = { id: 'user-1', username: 'someuser' };
    const pgClient = {
      query: vi.fn((arg) => {
        if (typeof arg === 'object' && arg.text.startsWith('SELECT')) {
          return Promise.resolve({ rows: [{ id: 1, realm: 'realm-1', user_data: userData }] });
        }
        return Promise.resolve();
      })
    };
    const adminClient = { users: { del: vi.fn(() => Promise.resolve()) }, refreshAsNeeded: vi.fn() };

    const deletedCount = await sweepDisabledCustomRealmUsers(pgClient, 'dev', adminClient, 30, 'kc_deleted_idir_users');

    expect(deletedCount).toBe(1);
    expect(adminClient.refreshAsNeeded).toHaveBeenCalled();
    expect(adminClient.users.del).toHaveBeenCalledWith({ realm: 'realm-1', id: 'user-1' });
    const updateCall = pgClient.query.mock.calls.find(([arg]) => arg.text.startsWith('UPDATE'));
    expect(updateCall[0].text).toContain('kc_deleted_idir_users');
    expect(updateCall[0].values).toEqual([1]);
  });

  it('skips rows that fail to delete from Keycloak', async () => {
    const userData = { id: 'user-1', username: 'someuser' };
    const pgClient = {
      query: vi.fn((arg) => {
        if (typeof arg === 'object' && arg.text.startsWith('SELECT')) {
          return Promise.resolve({ rows: [{ id: 1, realm: 'realm-1', user_data: userData }] });
        }
        return Promise.resolve();
      })
    };
    const adminClient = { users: { del: vi.fn(() => Promise.reject(new Error('boom'))) }, refreshAsNeeded: vi.fn() };

    const deletedCount = await sweepDisabledCustomRealmUsers(pgClient, 'dev', adminClient, 30, 'kc_deleted_idir_users');

    expect(deletedCount).toBe(0);
    expect(pgClient.query.mock.calls.some(([arg]) => arg.text.startsWith('UPDATE'))).toBe(false);
  });

  it('treats a 404 from Keycloak as already-deleted and marks the row completed', async () => {
    const userData = { id: 'user-1', username: 'someuser' };
    const pgClient = {
      query: vi.fn((arg) => {
        if (typeof arg === 'object' && arg.text.startsWith('SELECT')) {
          return Promise.resolve({ rows: [{ id: 1, realm: 'realm-1', user_data: userData }] });
        }
        return Promise.resolve();
      })
    };
    const notFoundErr = Object.assign(new Error('not found'), { response: { status: 404 } });
    const adminClient = { users: { del: vi.fn(() => Promise.reject(notFoundErr)) }, refreshAsNeeded: vi.fn() };

    const deletedCount = await sweepDisabledCustomRealmUsers(pgClient, 'dev', adminClient, 30, 'kc_deleted_idir_users');

    expect(deletedCount).toBe(1);
    const updateCall = pgClient.query.mock.calls.find(([arg]) => arg.text.startsWith('UPDATE'));
    expect(updateCall[0].values).toEqual([1]);
  });

  it('records a row deletion failure into the provided failures accumulator, instead of only logging it', async () => {
    const userData = { id: 'user-1', username: 'someuser' };
    const pgClient = {
      query: vi.fn((arg) => {
        if (typeof arg === 'object' && arg.text.startsWith('SELECT')) {
          return Promise.resolve({ rows: [{ id: 1, realm: 'realm-1', user_data: userData }] });
        }
        return Promise.resolve();
      })
    };
    const adminClient = { users: { del: vi.fn(() => Promise.reject(new Error('boom'))) }, refreshAsNeeded: vi.fn() };
    const failures = [];

    const deletedCount = await sweepDisabledCustomRealmUsers(
      pgClient,
      'dev',
      adminClient,
      30,
      'kc_deleted_idir_users',
      failures
    );

    expect(deletedCount).toBe(0);
    expect(failures).toEqual(['[dev] could not delete tracked disabled user someuser from realm realm-1']);
  });
});

describe('sweepStaleCustomRealmUsers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('aggregates deleted counts across dev/test/prod using per-env pg and admin clients', async () => {
    const pgClients = {
      dev: { connect: vi.fn(), end: vi.fn(), query: vi.fn(() => Promise.resolve({ rows: [] })) },
      test: { connect: vi.fn(), end: vi.fn(), query: vi.fn(() => Promise.resolve({ rows: [] })) },
      prod: { connect: vi.fn(), end: vi.fn(), query: vi.fn(() => Promise.resolve({ rows: [] })) }
    };
    let callIndex = 0;
    const envOrder = ['dev', 'test', 'prod'];
    getPgClientMock.mockImplementation(() => pgClients[envOrder[callIndex++]]);
    getAdminClientMock.mockResolvedValue({ users: { del: vi.fn() } });

    const { deletedCount, errors } = await sweepStaleCustomRealmUsers('kc_deleted_idir_users', 30);

    expect(deletedCount).toBe(0);
    expect(errors).toEqual([]);
    expect(getAdminClientMock).toHaveBeenCalledWith('dev');
    expect(getAdminClientMock).toHaveBeenCalledWith('test');
    expect(getAdminClientMock).toHaveBeenCalledWith('prod');
    expect(pgClients.dev.connect).toHaveBeenCalled();
    expect(pgClients.dev.end).toHaveBeenCalled();
    expect(pgClients.test.end).toHaveBeenCalled();
    expect(pgClients.prod.end).toHaveBeenCalled();
  });

  it('surfaces per-row Keycloak deletion failures in the returned errors, not just whole-environment errors', async () => {
    const userData = { id: 'user-1', username: 'someuser' };
    const pgClient = {
      connect: vi.fn(),
      end: vi.fn(),
      query: vi.fn((arg) => {
        if (typeof arg === 'object' && arg.text.startsWith('SELECT')) {
          return Promise.resolve({ rows: [{ id: 1, realm: 'realm-1', user_data: userData }] });
        }
        return Promise.resolve();
      })
    };
    getPgClientMock.mockReturnValue(pgClient);
    getAdminClientMock.mockResolvedValue({
      users: { del: vi.fn(() => Promise.reject(new Error('boom'))) },
      refreshAsNeeded: vi.fn()
    });

    const { deletedCount, errors } = await sweepStaleCustomRealmUsers('kc_deleted_idir_users', 30);

    expect(deletedCount).toBe(0);
    expect(errors).toEqual([
      '[dev] could not delete tracked disabled user someuser from realm realm-1',
      '[test] could not delete tracked disabled user someuser from realm realm-1',
      '[prod] could not delete tracked disabled user someuser from realm realm-1'
    ]);
  });

  it('continues to the next environment, still closes the client, and reports the error when one environment errors', async () => {
    const pgClient = { connect: vi.fn(), end: vi.fn(), query: vi.fn(() => Promise.resolve({ rows: [] })) };
    getPgClientMock.mockReturnValue(pgClient);
    getAdminClientMock.mockResolvedValueOnce(null).mockResolvedValue({ users: { del: vi.fn() } });

    const { deletedCount, errors } = await sweepStaleCustomRealmUsers('kc_deleted_idir_users', 30);

    expect(deletedCount).toBe(0);
    expect(errors).toEqual(['[dev] could not get the admin client for dev']);
    expect(getAdminClientMock).toHaveBeenCalledTimes(3);
    expect(pgClient.end).toHaveBeenCalledTimes(3);
  });
});

describe('notifyRealmOwners', () => {
  it('does nothing when the realm has not opted in to notifications', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    notifyRealmOwners({ notifyOnDeletion: false, notifications: ['a@example.com'] }, [{}]);
    expect(logSpy).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it('does nothing when there are no deleted users', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    notifyRealmOwners({ notifyOnDeletion: true, notifications: ['a@example.com'] }, []);
    expect(logSpy).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });
});
