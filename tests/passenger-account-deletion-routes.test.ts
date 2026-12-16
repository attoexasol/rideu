import express from 'express';
import request from 'supertest';

const mockDeletePassengerAccount = jest.fn();
const mockFindCustomerById = jest.fn();

let requireAuthEnabled = true;
let testRole = 'customer';
let testUserId = 'cus-1';

jest.mock('../src/services/profile.service', () => {
  class ProfileError extends Error {
    constructor(
      public code: string,
      message: string,
      public statusCode: number = 400
    ) {
      super(message);
    }
  }
  class AvatarStorageError extends Error {
    constructor(
      public code: string,
      message: string,
      public statusCode: number = 400
    ) {
      super(message);
    }
  }
  return {
    ProfileError,
    AvatarStorageError,
    getPassengerProfile: jest.fn(),
    updatePassengerProfile: jest.fn(),
    uploadPassengerAvatar: jest.fn(),
    removePassengerAvatar: jest.fn(),
    deactivatePassengerAccount: jest.fn(),
    deletePassengerAccount: (...args: unknown[]) => mockDeletePassengerAccount(...args),
    getDriverProfile: jest.fn(),
    updateDriverProfile: jest.fn(),
    uploadDriverAvatar: jest.fn(),
    removeDriverAvatar: jest.fn(),
    deactivateDriverAccount: jest.fn(),
  };
});

jest.mock('../src/repositories/customer.repository', () => ({
  findCustomerById: (...args: unknown[]) => mockFindCustomerById(...args),
}));

jest.mock('../src/db/utils', () => ({
  driverUtils: { findByAuth0Id: jest.fn() },
}));

jest.mock('../src/middleware/auth', () => ({
  requireAuth: (_req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!requireAuthEnabled) {
      res.status(401).json({
        success: false,
        error: { code: 'AUTH_FAILED', message: 'No token provided' },
      });
      return;
    }
    next();
  },
  extractUserInfo: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    (req as any).user = {
      auth0Id: 'auth0|passenger-1',
      role: testRole,
      userId: testUserId,
    };
    (req as any).auth = { sessionId: 'sess-active', role: testRole };
    next();
  },
}));

jest.mock('../src/middleware/rbac', () => ({
  requireDriver: [
    (_req: express.Request, res: express.Response) => {
      res.status(403).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Access denied' },
      });
    },
  ],
  requireCustomer: (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const user = (req as any).user;
    if (!user || user.role !== 'customer') {
      res.status(403).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Access denied. Required role(s): customer' },
      });
      return;
    }
    next();
  },
}));

describe('DELETE /api/v1/passenger/profile', () => {
  let app: express.Express;

  beforeAll(async () => {
    const passengerRoutes = (await import('../src/routes/v1/passenger/profile')).default;
    app = express();
    app.use(express.json());
    app.use('/api/v1/passenger/profile', passengerRoutes);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    requireAuthEnabled = true;
    testRole = 'customer';
    testUserId = 'cus-1';
    mockFindCustomerById.mockResolvedValue({ id: 'cus-1' });
    mockDeletePassengerAccount.mockResolvedValue({
      accountStatus: 'deleted',
      deleted: true,
    });
  });

  it('deletes the authenticated passenger account with confirm true', async () => {
    const res = await request(app)
      .delete('/api/v1/passenger/profile')
      .send({ confirm: true });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { accountStatus: 'deleted', deleted: true },
    });
    expect(mockDeletePassengerAccount).toHaveBeenCalledWith('cus-1');
  });

  it('rejects unauthenticated deletion', async () => {
    requireAuthEnabled = false;
    const res = await request(app)
      .delete('/api/v1/passenger/profile')
      .send({ confirm: true });
    expect(res.status).toBe(401);
    expect(mockDeletePassengerAccount).not.toHaveBeenCalled();
  });

  it('rejects driver role attempting passenger deletion', async () => {
    testRole = 'driver';
    const res = await request(app)
      .delete('/api/v1/passenger/profile')
      .send({ confirm: true });
    expect(res.status).toBe(403);
    expect(mockDeletePassengerAccount).not.toHaveBeenCalled();
  });

  it('always uses JWT userId — never a client-supplied passenger id', async () => {
    testUserId = 'cus-self';
    const res = await request(app)
      .delete('/api/v1/passenger/profile')
      .send({ confirm: true, customerId: 'cus-other', userId: 'cus-other' });

    // Strict schema rejects extra fields
    expect(res.status).toBe(400);
    expect(mockDeletePassengerAccount).not.toHaveBeenCalled();

    const ok = await request(app)
      .delete('/api/v1/passenger/profile')
      .send({ confirm: true });
    expect(ok.status).toBe(200);
    expect(mockDeletePassengerAccount).toHaveBeenCalledWith('cus-self');
    expect(mockDeletePassengerAccount).not.toHaveBeenCalledWith('cus-other');
  });

  it('requires confirm true', async () => {
    const res = await request(app).delete('/api/v1/passenger/profile').send({});
    expect(res.status).toBe(400);
    expect(mockDeletePassengerAccount).not.toHaveBeenCalled();
  });

  it('maps ACTIVE_BOOKING_EXISTS to 409', async () => {
    const { ProfileError } = await import('../src/services/profile.service');
    mockDeletePassengerAccount.mockRejectedValue(
      new ProfileError(
        'ACTIVE_BOOKING_EXISTS',
        'Complete or cancel your active booking before deleting your account',
        409
      )
    );
    const res = await request(app)
      .delete('/api/v1/passenger/profile')
      .send({ confirm: true });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ACTIVE_BOOKING_EXISTS');
  });

  it('maps duplicate deletion completion through service idempotency', async () => {
    mockDeletePassengerAccount.mockResolvedValue({
      accountStatus: 'deleted',
      deleted: true,
    });
    const first = await request(app)
      .delete('/api/v1/passenger/profile')
      .send({ confirm: true });
    const second = await request(app)
      .delete('/api/v1/passenger/profile')
      .send({ confirm: true });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(mockDeletePassengerAccount).toHaveBeenCalledTimes(2);
  });
});
