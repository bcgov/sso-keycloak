import { beforeEach, describe, expect, it, vi } from 'vitest';

const removeStaleUsersByEnvMock = vi.fn();
const sendRcNotificationMock = vi.fn(async () => true);
const deleteLegacyDataMock = vi.fn(async () => true);
const deleteLegacyAuditDataMock = vi.fn(async () => true);
const getPgClientMock = vi.fn(() => ({ name: 'pgClient' }));
const acquireTokenByClientCredentialMock = vi.fn(async () => ({ accessToken: 'fake-token' }));
const axiosGetMock = vi.fn();

let parallelResults = [];

vi.mock('async', () => ({
  reflectAll: vi.fn((tasks) => tasks),
  parallel: vi.fn((tasks, done) => {
    for (const task of tasks) {
      task(() => {});
    }
    done(null, parallelResults);
  })
}));

const getKcEnvPgClientMock = vi.fn(() => ({ connect: vi.fn(), query: vi.fn(), end: vi.fn() }));
const fetchCleanupConfigMock = vi.fn(async () => []);
const sweepStaleCustomRealmUsersMock = vi.fn(async () => ({ deletedCount: 0, errors: [] }));
const notifyRealmOwnersMock = vi.fn();

vi.mock('../helpers.js', () => ({
  getPgClient: getPgClientMock,
  getKcEnvPgClient: getKcEnvPgClientMock,
  sendRcNotification: sendRcNotificationMock,
  deleteLegacyData: deleteLegacyDataMock,
  deleteLegacyAuditData: deleteLegacyAuditDataMock,
  log: vi.fn(),
  handleError: vi.fn()
}));

vi.mock('../utils/custom-realm-helpers.js', () => ({
  fetchCleanupConfig: fetchCleanupConfigMock,
  sweepStaleCustomRealmUsers: sweepStaleCustomRealmUsersMock,
  notifyRealmOwners: notifyRealmOwnersMock
}));

vi.mock('../utils/inactive-user-helpers.js', () => ({
  removeStaleUsersByEnv: removeStaleUsersByEnvMock
}));

vi.mock('@azure/msal-node', () => ({
  ConfidentialClientApplication: vi.fn(function () {
    return { acquireTokenByClientCredential: acquireTokenByClientCredentialMock };
  })
}));

vi.mock('axios', () => ({
  default: {
    get: axiosGetMock
  }
}));

async function importScript({ results = [], retentionDays } = {}) {
  vi.resetModules();
  parallelResults = results;

  process.env.MS_GRAPH_API_AUTHORITY_DEV = 'https://login.microsoftonline.com/dev';
  process.env.MS_GRAPH_API_CLIENT_ID_DEV = 'dev-client-id';
  process.env.MS_GRAPH_API_CLIENT_SECRET_DEV = 'dev-secret';
  process.env.MS_GRAPH_API_AUTHORITY_TEST = 'https://login.microsoftonline.com/test';
  process.env.MS_GRAPH_API_CLIENT_ID_TEST = 'test-client-id';
  process.env.MS_GRAPH_API_CLIENT_SECRET_TEST = 'test-secret';
  process.env.MS_GRAPH_API_AUTHORITY_PROD = 'https://login.microsoftonline.com/prod';
  process.env.MS_GRAPH_API_CLIENT_ID_PROD = 'prod-client-id';
  process.env.MS_GRAPH_API_CLIENT_SECRET_PROD = 'prod-secret';
  process.env.NAMESPACE = 'test-ns';

  if (typeof retentionDays === 'undefined') {
    delete process.env.INACTIVE_IDIR_USERS_RETENTION_DAYS;
  } else {
    process.env.INACTIVE_IDIR_USERS_RETENTION_DAYS = String(retentionDays);
  }

  await import('../remove-inactive-idir-mfa-users.js');
  await Promise.resolve();
}

describe('remove-inactive-idir-mfa-users script', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    parallelResults = [];
    fetchCleanupConfigMock.mockResolvedValue([]);
    sweepStaleCustomRealmUsersMock.mockResolvedValue({ deletedCount: 0, errors: [] });
  });

  it('wires all environment runners with expected options', async () => {
    await importScript();

    expect(removeStaleUsersByEnvMock).toHaveBeenCalledTimes(7);

    const firstCall = removeStaleUsersByEnvMock.mock.calls[0];
    expect(firstCall[0]).toBe('dev');
    expect(firstCall[2]).toBe('dev');
    expect(firstCall[3]).toBe(0);
    expect(typeof firstCall[4]).toBe('function');
    expect(firstCall[5]).toMatchObject({
      realm: 'azureidir'
    });
    expect(firstCall[5].insertSql).toContain('INSERT INTO kc_deleted_idir_mfa_users');
    expect(typeof firstCall[5].shouldSkip).toBe('function');
    expect(typeof firstCall[5].shouldDelete).toBe('function');

    const lastCall = removeStaleUsersByEnvMock.mock.calls[6];
    expect(lastCall[0]).toBe('prod');
    expect(lastCall[2]).toBe('prod-05');
    expect(lastCall[3]).toBe(40000);
  });

  it('aborts the entire run without processing any environment when the cleanup config cannot be fetched', async () => {
    fetchCleanupConfigMock.mockRejectedValueOnce(new Error('registry unavailable'));

    await importScript();

    expect(removeStaleUsersByEnvMock).not.toHaveBeenCalled();
    expect(sweepStaleCustomRealmUsersMock).not.toHaveBeenCalled();
    expect(sendRcNotificationMock).toHaveBeenCalledTimes(1);
    const [, message, hasError] = sendRcNotificationMock.mock.calls[0];
    expect(message).toContain('Failed to remove inactive IDIR MFA users');
    expect(message).toContain('registry unavailable');
    expect(hasError).toBe(true);
  });

  it('skips deletion only for the environment whose cascade database connection is unavailable', async () => {
    getKcEnvPgClientMock.mockImplementation((env) => ({
      connect: env === 'test' ? vi.fn(() => Promise.reject(new Error('db down'))) : vi.fn(),
      query: vi.fn(),
      end: vi.fn()
    }));

    await importScript();

    expect(removeStaleUsersByEnvMock).toHaveBeenCalledTimes(6);
    expect(
      removeStaleUsersByEnvMock.mock.calls.some(([env, , runnerName]) => env === 'test' && runnerName === 'test')
    ).toBe(false);

    getKcEnvPgClientMock.mockImplementation(() => ({ connect: vi.fn(), query: vi.fn(), end: vi.fn() }));
  });

  it('sends one summary notification per realm covering every user disabled during the run', async () => {
    fetchCleanupConfigMock.mockResolvedValue([
      { name: 'realm-1', notifyOnDeletion: true, notifications: ['owner1@example.com'] },
      { name: 'realm-2', notifyOnDeletion: true, notifications: ['owner2@example.com'] }
    ]);
    const disabledUserA = { id: 'user-a' };
    const disabledUserB = { id: 'user-b' };
    const disabledUserC = { id: 'user-c' };
    removeStaleUsersByEnvMock.mockImplementation((env, pgClient, runnerName, startFrom, callback, opts) => {
      const { disabledUsersByRealm } = opts.customRealmCleanup;
      if (runnerName === 'dev') {
        disabledUsersByRealm.set('realm-1', [disabledUserA]);
      }
      if (runnerName === 'test') {
        const existing = disabledUsersByRealm.get('realm-1') || [];
        disabledUsersByRealm.set('realm-1', [...existing, disabledUserB]);
        disabledUsersByRealm.set('realm-2', [disabledUserC]);
      }
      callback(null, { runnerName });
    });

    await importScript();

    expect(notifyRealmOwnersMock).toHaveBeenCalledTimes(2);
    expect(notifyRealmOwnersMock).toHaveBeenCalledWith(
      { name: 'realm-1', notifyOnDeletion: true, notifications: ['owner1@example.com'] },
      [disabledUserA, disabledUserB]
    );
    expect(notifyRealmOwnersMock).toHaveBeenCalledWith(
      { name: 'realm-2', notifyOnDeletion: true, notifications: ['owner2@example.com'] },
      [disabledUserC]
    );
  });

  it('sends success notification when no runner errors are reported', async () => {
    sweepStaleCustomRealmUsersMock.mockResolvedValue({ deletedCount: 3, errors: [] });
    await importScript({ results: [{ value: { runnerName: 'dev' } }, { value: { runnerName: 'test' } }] });

    expect(sweepStaleCustomRealmUsersMock).toHaveBeenCalledWith(
      'kc_deleted_idir_mfa_users',
      7,
      'kc_deleted_idir_mfa_users_audit'
    );
    expect(sendRcNotificationMock).toHaveBeenCalledTimes(1);
    const [jobName, message, hasError] = sendRcNotificationMock.mock.calls[0];
    expect(jobName).toBe('cron-remove-inactive-idir-mfa-users');
    expect(message).toContain('Successfully removed inactive IDIR MFA users');
    expect(message).toContain('Swept 3 previously disabled custom realm user(s) for deletion.');
    expect(hasError).toBeFalsy();
  });

  it('sends failed notification when any runner reports an error', async () => {
    await importScript({ results: [{ value: { runnerName: 'dev' } }, { error: 'boom' }] });

    expect(sendRcNotificationMock).toHaveBeenCalledTimes(1);
    const [, message, hasError] = sendRcNotificationMock.mock.calls[0];
    expect(message).toContain('Failed to remove inactive IDIR MFA users');
    expect(hasError).toBeTruthy();
  });

  it('sends failed notification when the custom realm sweep reports errors, even if all runners succeed', async () => {
    sweepStaleCustomRealmUsersMock.mockResolvedValue({ deletedCount: 1, errors: ['[dev] boom'] });
    await importScript({ results: [{ value: { runnerName: 'dev' } }] });

    expect(sendRcNotificationMock).toHaveBeenCalledTimes(1);
    const [, message, hasError] = sendRcNotificationMock.mock.calls[0];
    expect(message).toContain('Failed to remove inactive IDIR MFA users');
    expect(message).toContain('Custom realm sweep errors:\n[dev] boom');
    expect(hasError).toBeTruthy();
  });

  it('uses retention env override when provided', async () => {
    await importScript({ retentionDays: 45 });

    expect(deleteLegacyDataMock).toHaveBeenCalledWith('kc_deleted_idir_mfa_users', 45, 'AND deleted = true');
  });

  it('defaults retention days to 60 when env value is missing', async () => {
    await importScript();

    expect(deleteLegacyDataMock).toHaveBeenCalledWith('kc_deleted_idir_mfa_users', 60, 'AND deleted = true');
    expect(deleteLegacyAuditDataMock).toHaveBeenCalledWith('kc_deleted_idir_mfa_users_audit', 180);
  });

  it('exposes skip/delete callbacks in opts with expected decisions', async () => {
    await importScript();

    const opts = removeStaleUsersByEnvMock.mock.calls[0][5];

    expect(await opts.shouldSkip({ attributes: {} })).toBe(true);
    expect(await opts.shouldSkip({ attributes: { idir_user_guid: 'abc' } })).toBe(false);

    axiosGetMock.mockResolvedValueOnce({ data: { value: [] } });
    const shouldDeleteMissing = await opts.shouldDelete(
      { username: 'user1', attributes: { idir_user_guid: 'abc' } },
      {},
      'dev'
    );
    expect(shouldDeleteMissing).toBe(true);

    axiosGetMock.mockResolvedValueOnce({ data: { value: [{ id: 'entra-user' }] } });
    const shouldDeleteExisting = await opts.shouldDelete(
      { username: 'user2', attributes: { idir_user_guid: 'abc' } },
      {},
      'dev'
    );
    expect(shouldDeleteExisting).toBe(false);

    expect(acquireTokenByClientCredentialMock).toHaveBeenCalled();
    expect(axiosGetMock).toHaveBeenCalledTimes(2);
  });
});
