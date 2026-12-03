import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendRcNotificationMock = vi.fn(async () => true);
const logMock = vi.fn();
const handleErrorMock = vi.fn();

const trackingPgClient = { connect: vi.fn(), end: vi.fn(), query: vi.fn(() => Promise.resolve()) };
const kcPgClient = { connect: vi.fn(), end: vi.fn(), query: vi.fn(() => Promise.resolve({ rows: [] })) };
const getPgClientMock = vi.fn(() => trackingPgClient);
const getKcEnvPgClientMock = vi.fn(() => kcPgClient);
const getAdminClientMock = vi.fn(async () => ({ users: {}, refreshAsNeeded: vi.fn() }));

vi.mock('../helpers.js', () => ({
  getPgClient: getPgClientMock,
  getKcEnvPgClient: getKcEnvPgClientMock,
  getAdminClient: getAdminClientMock,
  sendRcNotification: sendRcNotificationMock,
  log: logMock,
  handleError: handleErrorMock
}));

const checkUserExistsAtIDIMMock = vi.fn();
const checkUserExistsAtEntraMock = vi.fn();

vi.mock('../utils/bceid-webservice.js', () => ({
  checkUserExistsAtIDIM: checkUserExistsAtIDIMMock
}));

vi.mock('../utils/ms-graph.js', () => ({
  checkUserExistsAtEntra: checkUserExistsAtEntraMock
}));

const fetchCleanupConfigMock = vi.fn(async () => []);
const findAllCustomRealmLinkedUsersMock = vi.fn(async () => []);
const disableCustomRealmUserMock = vi.fn(async () => null);
const notifyRealmOwnersMock = vi.fn();
const ensureBackfillScanTableMock = vi.fn(async () => undefined);
const getScannedRealmsMock = vi.fn(async () => new Set());
const markRealmScannedMock = vi.fn(async () => undefined);

vi.mock('../utils/custom-realm-helpers.js', () => ({
  fetchCleanupConfig: fetchCleanupConfigMock,
  findAllCustomRealmLinkedUsers: findAllCustomRealmLinkedUsersMock,
  disableCustomRealmUser: disableCustomRealmUserMock,
  notifyRealmOwners: notifyRealmOwnersMock,
  ensureBackfillScanTable: ensureBackfillScanTableMock,
  getScannedRealms: getScannedRealmsMock,
  markRealmScanned: markRealmScannedMock
}));

async function importScript() {
  vi.resetModules();
  process.env.NAMESPACE = 'test-ns';
  await import('../backfill-deleted-custom-realm-users.js');
  await Promise.resolve();
}

describe('backfill-deleted-custom-realm-users script', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    fetchCleanupConfigMock.mockResolvedValue([]);
    findAllCustomRealmLinkedUsersMock.mockResolvedValue([]);
    getScannedRealmsMock.mockResolvedValue(new Set());
    getAdminClientMock.mockResolvedValue({ users: {}, refreshAsNeeded: vi.fn() });
  });

  it('skips realms already marked as scanned for an environment', async () => {
    fetchCleanupConfigMock.mockResolvedValue([{ name: 'realm-1' }, { name: 'realm-2' }]);
    getScannedRealmsMock.mockResolvedValue(new Set(['realm-1']));

    await importScript();

    expect(findAllCustomRealmLinkedUsersMock).toHaveBeenCalledWith(kcPgClient, ['realm-2']);
    expect(findAllCustomRealmLinkedUsersMock).not.toHaveBeenCalledWith(kcPgClient, ['realm-1']);
    // once per env (dev/test/prod) for the one pending realm
    expect(findAllCustomRealmLinkedUsersMock).toHaveBeenCalledTimes(3);
  });

  it('disables users whose upstream idir/azureidir account no longer exists and marks the realm scanned', async () => {
    fetchCleanupConfigMock.mockResolvedValue([{ name: 'realm-1', notifyOnDeletion: false, notifications: [] }]);
    findAllCustomRealmLinkedUsersMock.mockResolvedValue([
      { userId: 'user-1', realmName: 'realm-1', parentRealm: 'idir', guid: 'guid-1' },
      { userId: 'user-2', realmName: 'realm-1', parentRealm: 'azureidir', guid: 'guid-2' }
    ]);
    checkUserExistsAtIDIMMock.mockResolvedValue('notexists');
    checkUserExistsAtEntraMock.mockResolvedValue('exists');
    disableCustomRealmUserMock.mockResolvedValue({ id: 'user-1', username: 'someuser' });

    await importScript();

    expect(disableCustomRealmUserMock).toHaveBeenCalledWith(
      expect.any(Object),
      'realm-1',
      'user-1',
      'dev',
      trackingPgClient,
      'kc_deleted_idir_users'
    );
    expect(disableCustomRealmUserMock).not.toHaveBeenCalledWith(
      expect.any(Object),
      'realm-1',
      'user-2',
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
    expect(markRealmScannedMock).toHaveBeenCalledWith(trackingPgClient, 'dev', 'realm-1');
  });

  it('does not mark a realm scanned when scanning it throws, so it can be retried', async () => {
    fetchCleanupConfigMock.mockResolvedValue([{ name: 'realm-1' }]);
    findAllCustomRealmLinkedUsersMock.mockRejectedValue(new Error('boom'));

    await importScript();

    expect(markRealmScannedMock).not.toHaveBeenCalled();
    expect(handleErrorMock).toHaveBeenCalled();
  });

  it('does not mark a realm scanned when a per-user upstream check errors, so it can be retried', async () => {
    fetchCleanupConfigMock.mockResolvedValue([{ name: 'realm-1' }]);
    findAllCustomRealmLinkedUsersMock.mockResolvedValue([
      { userId: 'user-1', realmName: 'realm-1', parentRealm: 'idir', guid: 'guid-1' },
      { userId: 'user-2', realmName: 'realm-1', parentRealm: 'idir', guid: 'guid-2' }
    ]);
    checkUserExistsAtIDIMMock.mockImplementation(({ matchKey }) =>
      Promise.resolve(matchKey === 'guid-1' ? 'error' : 'notexists')
    );

    await importScript();

    // the second (non-errored) user in the same realm is still processed, for every environment
    expect(disableCustomRealmUserMock).toHaveBeenCalledWith(
      expect.any(Object),
      'realm-1',
      'user-2',
      'dev',
      trackingPgClient,
      'kc_deleted_idir_users'
    );
    expect(markRealmScannedMock).not.toHaveBeenCalled();
  });

  it('refreshes the admin token before checking each linked user', async () => {
    const refreshAsNeeded = vi.fn();
    getAdminClientMock.mockResolvedValue({ users: {}, refreshAsNeeded });
    fetchCleanupConfigMock.mockResolvedValue([{ name: 'realm-1' }]);
    findAllCustomRealmLinkedUsersMock.mockResolvedValue([
      { userId: 'user-1', realmName: 'realm-1', parentRealm: 'idir', guid: 'guid-1' },
      { userId: 'user-2', realmName: 'realm-1', parentRealm: 'idir', guid: 'guid-2' }
    ]);
    checkUserExistsAtIDIMMock.mockResolvedValue('exists');

    await importScript();

    // 2 linked users, scanned once per environment (dev/test/prod)
    expect(refreshAsNeeded).toHaveBeenCalledTimes(6);
  });

  it('sends a single RC summary notification', async () => {
    await importScript();

    expect(sendRcNotificationMock).toHaveBeenCalledTimes(1);
    const [jobName, message, hasError] = sendRcNotificationMock.mock.calls[0];
    expect(jobName).toBe('backfill-deleted-custom-realm-users');
    expect(message).toContain('Successfully completed custom realm backfill');
    expect(hasError).toBeFalsy();
  });

  it('sets a non-zero exit code when a realm fails to scan', async () => {
    fetchCleanupConfigMock.mockResolvedValue([{ name: 'realm-1' }]);
    findAllCustomRealmLinkedUsersMock.mockRejectedValue(new Error('boom'));

    await importScript();

    expect(process.exitCode).toBe(1);
  });
});
