const mockFindCustomer = jest.fn();
const mockMarkPending = jest.fn();
const mockFinalize = jest.fn();
const mockListPending = jest.fn();
const mockFindActiveBooking = jest.fn();
const mockDeleteAllForUser = jest.fn();
const mockInvalidatePush = jest.fn();
const mockDeleteManagedAvatar = jest.fn();
const mockAuth0Configured = jest.fn();
const mockAuth0DeleteUser = jest.fn();

jest.mock('../src/db/connection', () => ({
  db: {
    query: { drivers: { findFirst: jest.fn() } },
    update: jest.fn(),
    delete: jest.fn(),
    transaction: jest.fn(),
  },
}));

jest.mock('../src/db/utils', () => ({
  driverUtils: { clearSessionInfo: jest.fn() },
  sessionUtils: { deleteAllForUser: (...args: unknown[]) => mockDeleteAllForUser(...args) },
}));

jest.mock('../src/repositories/customer.repository', () => ({
  findCustomerById: (...args: unknown[]) => mockFindCustomer(...args),
  updateCustomerProfile: jest.fn(),
  clearCustomerSession: jest.fn(),
  markCustomerPendingDeletion: (...args: unknown[]) => mockMarkPending(...args),
  finalizePassengerAccountDeletion: (...args: unknown[]) => mockFinalize(...args),
  listCustomersPendingDeletion: (...args: unknown[]) => mockListPending(...args),
  listCustomersForAdmin: jest.fn(),
}));

jest.mock('../src/repositories/booking.repository', () => ({
  findActiveBookingByCustomer: (...args: unknown[]) => mockFindActiveBooking(...args),
}));

jest.mock('../src/services/passengerPushToken.service', () => ({
  invalidatePassengerPushTargets: (...args: unknown[]) => mockInvalidatePush(...args),
}));

jest.mock('../src/services/driverPushToken.service', () => ({
  invalidateDriverPushTargets: jest.fn(),
}));

jest.mock('../src/services/avatar-storage.service', () => ({
  AvatarStorageError: class AvatarStorageError extends Error {
    constructor(
      public code: string,
      message: string,
      public statusCode: number = 400
    ) {
      super(message);
    }
  },
  deleteManagedAvatar: (...args: unknown[]) => mockDeleteManagedAvatar(...args),
  storeAvatar: jest.fn(),
}));

jest.mock('../src/services/auth0Management', () => ({
  auth0Management: {
    isConfigured: (...args: unknown[]) => mockAuth0Configured(...args),
    deleteUser: (...args: unknown[]) => mockAuth0DeleteUser(...args),
    updateUserName: jest.fn(),
  },
}));

jest.mock('../src/services/duty.service', () => ({
  DutyError: class DutyError extends Error {
    constructor(
      public code: string,
      message: string
    ) {
      super(message);
    }
  },
  driverHasActiveRide: jest.fn(),
  endDuty: jest.fn(),
}));

jest.mock('../src/config/redis', () => ({
  realtimeCache: { setDriverStatus: jest.fn() },
}));

jest.mock('../src/middleware/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));

describe('deletePassengerAccount', () => {
  const baseCustomer = {
    id: 'cus-1',
    auth0Id: 'auth0|passenger-1',
    email: 'p@example.com',
    name: 'Passenger',
    phoneCountryCode: '+880',
    phoneNumber: '1712345678',
    profileImageUrl: '/uploads/avatars/passengers/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jpg',
    status: 'active',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockFindCustomer.mockImplementation(async () => {
      if (mockMarkPending.mock.calls.length > 0) {
        return { ...baseCustomer, status: 'pending_deletion' };
      }
      return { ...baseCustomer };
    });
    mockFindActiveBooking.mockResolvedValue(null);
    mockAuth0Configured.mockReturnValue(true);
    mockAuth0DeleteUser.mockResolvedValue(undefined);
    mockMarkPending.mockResolvedValue({ ...baseCustomer, status: 'pending_deletion' });
    mockFinalize.mockResolvedValue({
      outcome: 'deleted',
      customer: {
        ...baseCustomer,
        status: 'deleted',
        auth0Id: 'deleted|cus-1',
        email: 'deleted+cus-1@deleted.invalid',
        name: 'Deleted User',
        profileImageUrl: null,
      },
    });
    mockDeleteManagedAvatar.mockResolvedValue(true);
    mockInvalidatePush.mockResolvedValue(undefined);
    mockDeleteAllForUser.mockResolvedValue(undefined);
    mockListPending.mockResolvedValue([]);
  });

  it('permanently deletes an authenticated passenger account', async () => {
    const { deletePassengerAccount } = await import('../src/services/profile.service');
    const result = await deletePassengerAccount('cus-1');

    expect(result).toEqual({ accountStatus: 'deleted', deleted: true });
    expect(mockMarkPending).toHaveBeenCalledWith('cus-1');
    expect(mockDeleteAllForUser).toHaveBeenCalledWith('cus-1');
    expect(mockInvalidatePush).toHaveBeenCalledWith('cus-1');
    expect(mockAuth0DeleteUser).toHaveBeenCalledWith('auth0|passenger-1');
    expect(mockFinalize).toHaveBeenCalledWith('cus-1');
    expect(mockDeleteManagedAvatar).toHaveBeenCalledWith(
      baseCustomer.profileImageUrl,
      'passengers'
    );
  });

  it('is idempotent when account is already deleted', async () => {
    mockFindCustomer.mockResolvedValue({ ...baseCustomer, status: 'deleted' });
    const { deletePassengerAccount } = await import('../src/services/profile.service');
    const result = await deletePassengerAccount('cus-1');

    expect(result).toEqual({ accountStatus: 'deleted', deleted: true });
    expect(mockMarkPending).not.toHaveBeenCalled();
    expect(mockAuth0DeleteUser).not.toHaveBeenCalled();
    expect(mockFinalize).not.toHaveBeenCalled();
  });

  it('refuses deletion while an ongoing booking exists', async () => {
    mockFindActiveBooking.mockResolvedValue({ id: 'booking-1', status: 'in_progress' });
    const { deletePassengerAccount, ProfileError } = await import(
      '../src/services/profile.service'
    );

    await expect(deletePassengerAccount('cus-1')).rejects.toMatchObject({
      code: 'ACTIVE_BOOKING_EXISTS',
      statusCode: 409,
    });
    expect(mockMarkPending).not.toHaveBeenCalled();
    expect(mockAuth0DeleteUser).not.toHaveBeenCalled();
    expect(ProfileError).toBeDefined();
  });

  it('leaves pending_deletion and returns recoverable error when Auth0 delete fails', async () => {
    mockAuth0DeleteUser.mockRejectedValue(new Error('Auth0 unavailable'));
    const { deletePassengerAccount } = await import('../src/services/profile.service');

    await expect(deletePassengerAccount('cus-1')).rejects.toMatchObject({
      code: 'ACCOUNT_DELETION_PENDING',
      statusCode: 503,
    });
    expect(mockMarkPending).toHaveBeenCalledWith('cus-1');
    expect(mockFinalize).not.toHaveBeenCalled();
  });

  it('retries pending_deletion without re-marking and completes after Auth0 recovers', async () => {
    mockFindCustomer.mockResolvedValue({
      ...baseCustomer,
      status: 'pending_deletion',
    });
    const { deletePassengerAccount } = await import('../src/services/profile.service');
    const result = await deletePassengerAccount('cus-1');

    expect(result.deleted).toBe(true);
    expect(mockMarkPending).not.toHaveBeenCalled();
    expect(mockAuth0DeleteUser).toHaveBeenCalledWith('auth0|passenger-1');
    expect(mockFinalize).toHaveBeenCalledWith('cus-1');
  });

  it('requires Auth0 Management API configuration', async () => {
    mockAuth0Configured.mockReturnValue(false);
    const { deletePassengerAccount } = await import('../src/services/profile.service');

    await expect(deletePassengerAccount('cus-1')).rejects.toMatchObject({
      code: 'AUTH0_ERROR',
      statusCode: 503,
    });
    expect(mockMarkPending).not.toHaveBeenCalled();
  });

  it('does not hard-delete bookings or payment ledgers', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const profileSrc = fs.readFileSync(
      path.join(__dirname, '..', 'src/services/profile.service.ts'),
      'utf8'
    );
    const deletionSrc = fs.readFileSync(
      path.join(__dirname, '..', 'src/services/passengerAccountDeletion.service.ts'),
      'utf8'
    );
    const start = profileSrc.indexOf('export async function deletePassengerAccount');
    const end = profileSrc.indexOf('export function mapAdminPassenger');
    const fn = profileSrc.slice(start, end);
    expect(fn).not.toMatch(/delete\(bookings\)/);
    expect(fn).not.toMatch(/delete\(bookingPayments\)/);
    expect(fn).toContain('completePendingPassengerDeletion');
    expect(deletionSrc).toContain('auth0Management.deleteUser');
    expect(deletionSrc).toContain('finalizePassengerAccountDeletion');
  });
});
