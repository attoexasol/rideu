const mockFindCustomer = jest.fn();
const mockFinalize = jest.fn();
const mockListPending = jest.fn();
const mockDeleteManagedAvatar = jest.fn();
const mockAuth0Configured = jest.fn();
const mockAuth0DeleteUser = jest.fn();

jest.mock('../src/repositories/customer.repository', () => ({
  findCustomerById: (...args: unknown[]) => mockFindCustomer(...args),
  finalizePassengerAccountDeletion: (...args: unknown[]) => mockFinalize(...args),
  listCustomersPendingDeletion: (...args: unknown[]) => mockListPending(...args),
  markCustomerPendingDeletion: jest.fn(),
}));

jest.mock('../src/services/auth0Management', () => ({
  auth0Management: {
    isConfigured: (...args: unknown[]) => mockAuth0Configured(...args),
    deleteUser: (...args: unknown[]) => mockAuth0DeleteUser(...args),
  },
}));

jest.mock('../src/services/avatar-storage.service', () => ({
  deleteManagedAvatar: (...args: unknown[]) => mockDeleteManagedAvatar(...args),
}));

jest.mock('../src/middleware/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));

describe('passenger deletion recovery poller', () => {
  const pendingCustomer = {
    id: 'cus-pending',
    auth0Id: 'auth0|pending-1',
    profileImageUrl: '/uploads/avatars/passengers/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jpg',
    status: 'pending_deletion',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockAuth0Configured.mockReturnValue(true);
    mockAuth0DeleteUser.mockResolvedValue(undefined);
    mockDeleteManagedAvatar.mockResolvedValue(true);
    mockFindCustomer.mockResolvedValue(pendingCustomer);
    mockFinalize.mockResolvedValue({
      outcome: 'deleted',
      customer: { ...pendingCustomer, status: 'deleted', auth0Id: 'deleted|cus-pending' },
    });
    mockListPending.mockResolvedValue([
      { id: 'cus-pending', auth0Id: 'auth0|pending-1', profileImageUrl: null, status: 'pending_deletion' },
    ]);
  });

  it('completes stranded pending_deletion without passenger login', async () => {
    const { processPendingPassengerDeletions } = await import(
      '../src/services/passengerAccountDeletion.service'
    );

    const result = await processPendingPassengerDeletions(10);

    expect(result).toEqual({ scanned: 1, completed: 1, failed: 0 });
    expect(mockAuth0DeleteUser).toHaveBeenCalledWith('auth0|pending-1');
    expect(mockFinalize).toHaveBeenCalledWith('cus-pending');
  });

  it('treats Auth0 404 path as success when deleteUser resolves after already-deleted user', async () => {
    // auth0Management.deleteUser already maps 404 → resolve; simulate that here.
    mockAuth0DeleteUser.mockResolvedValue(undefined);
    const { completePendingPassengerDeletion } = await import(
      '../src/services/passengerAccountDeletion.service'
    );
    const result = await completePendingPassengerDeletion('cus-pending');
    expect(result).toEqual({ accountStatus: 'deleted', deleted: true });
    expect(mockFinalize).toHaveBeenCalled();
  });

  it('retries after Auth0 success when prior finalize failed', async () => {
    mockFinalize
      .mockResolvedValueOnce({ outcome: 'skipped_busy_or_missing' })
      .mockResolvedValueOnce({
        outcome: 'deleted',
        customer: { ...pendingCustomer, status: 'deleted' },
      });

    const { completePendingPassengerDeletion } = await import(
      '../src/services/passengerAccountDeletion.service'
    );

    await expect(completePendingPassengerDeletion('cus-pending')).rejects.toMatchObject({
      code: 'ACCOUNT_DELETION_PENDING',
    });

    const recovered = await completePendingPassengerDeletion('cus-pending');
    expect(recovered.deleted).toBe(true);
    expect(mockAuth0DeleteUser).toHaveBeenCalledTimes(2);
    expect(mockFinalize).toHaveBeenCalledTimes(2);
  });

  it('is idempotent when another worker already finalized', async () => {
    mockFinalize.mockResolvedValue({
      outcome: 'already_deleted',
      customer: { ...pendingCustomer, status: 'deleted' },
    });
    const { completePendingPassengerDeletion } = await import(
      '../src/services/passengerAccountDeletion.service'
    );
    const result = await completePendingPassengerDeletion('cus-pending');
    expect(result.deleted).toBe(true);
  });

  it('prevents concurrent in-process completion for the same customer', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockAuth0DeleteUser.mockImplementation(async () => {
      await gate;
    });

    const { completePendingPassengerDeletion } = await import(
      '../src/services/passengerAccountDeletion.service'
    );

    const first = completePendingPassengerDeletion('cus-pending');
    await Promise.resolve();
    await expect(completePendingPassengerDeletion('cus-pending')).rejects.toMatchObject({
      code: 'ACCOUNT_DELETION_PENDING',
    });
    release();
    await expect(first).resolves.toEqual({ accountStatus: 'deleted', deleted: true });
  });

  it('skips recovery batch when Auth0 is not configured', async () => {
    mockAuth0Configured.mockReturnValue(false);
    const { processPendingPassengerDeletions } = await import(
      '../src/services/passengerAccountDeletion.service'
    );
    const result = await processPendingPassengerDeletions();
    expect(result).toEqual({ scanned: 0, completed: 0, failed: 0 });
    expect(mockListPending).not.toHaveBeenCalled();
  });

  it('counts Auth0 failures as failed recovery items and leaves rows pending', async () => {
    mockAuth0DeleteUser.mockRejectedValue(new Error('Auth0 down'));
    const { processPendingPassengerDeletions } = await import(
      '../src/services/passengerAccountDeletion.service'
    );
    const result = await processPendingPassengerDeletions();
    expect(result).toEqual({ scanned: 1, completed: 0, failed: 1 });
    expect(mockFinalize).not.toHaveBeenCalled();
  });
});

describe('finalizePassengerAccountDeletion retained-field scrub (source contract)', () => {
  it('scrubs share tokens and passenger QR / video passenger_id without deleting bookings or payments', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'src/repositories/customer.repository.ts'),
      'utf8'
    );
    const start = src.indexOf('export async function finalizePassengerAccountDeletion');
    const fn = src.slice(start);
    expect(fn).toContain('shareToken: null');
    expect(fn).toContain('passengerQrCode: null');
    expect(fn).toContain('passengerId: null');
    expect(fn).toContain('for update');
    expect(fn).not.toMatch(/\.delete\(bookings\)/);
    expect(fn).not.toMatch(/\.delete\(bookingPayments\)/);
    expect(fn).not.toMatch(/pickupAddress:\s*null/);
    expect(fn).not.toMatch(/dropoffAddress:\s*null/);
  });
});
