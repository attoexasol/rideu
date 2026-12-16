const mockExecute = jest.fn();
const mockTxDelete = jest.fn();
const mockTxUpdate = jest.fn();
const mockTxSelect = jest.fn();

jest.mock('../src/db/connection', () => ({
  db: {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        execute: (...args: unknown[]) => mockExecute(...args),
        delete: (...args: unknown[]) => mockTxDelete(...args),
        update: (...args: unknown[]) => mockTxUpdate(...args),
        select: (...args: unknown[]) => mockTxSelect(...args),
      }),
  },
}));

describe('finalizePassengerAccountDeletion', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    mockExecute.mockResolvedValue([]);

    const whereReturning = (rows: unknown[]) => ({
      where: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue(rows),
        limit: jest.fn().mockResolvedValue(rows),
      }),
    });

    mockTxDelete.mockReturnValue({
      where: jest.fn().mockResolvedValue([]),
    });

    mockTxSelect.mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          limit: jest.fn().mockResolvedValue([
            {
              id: 'cus-1',
              status: 'pending_deletion',
              auth0Id: 'auth0|x',
            },
          ]),
        }),
      }),
    });

    // Sequence: bookings scrub, trips scrub, video scrub, customer tombstone
    mockTxUpdate
      .mockReturnValueOnce({ set: () => whereReturning([]) }) // bookings shareToken
      .mockReturnValueOnce({ set: () => whereReturning([]) }) // trips qr
      .mockReturnValueOnce({ set: () => whereReturning([]) }) // video passengerId
      .mockReturnValueOnce({
        set: () =>
          whereReturning([
            {
              id: 'cus-1',
              status: 'deleted',
              auth0Id: 'deleted|cus-1',
              email: 'deleted+cus-1@deleted.invalid',
              name: 'Deleted User',
            },
          ]),
      });
  });

  it('returns deleted outcome and keeps race-safe pending_deletion guard', async () => {
    const { finalizePassengerAccountDeletion } = await import(
      '../src/repositories/customer.repository'
    );
    const result = await finalizePassengerAccountDeletion('cus-1');
    expect(result.outcome).toBe('deleted');
    if (result.outcome === 'deleted') {
      expect(result.customer.status).toBe('deleted');
    }
    expect(mockExecute).toHaveBeenCalled();
    expect(mockTxUpdate).toHaveBeenCalledTimes(4);
    expect(mockTxDelete).toHaveBeenCalledTimes(2);
  });

  it('returns already_deleted when customer is already a tombstone', async () => {
    mockTxSelect.mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          limit: jest.fn().mockResolvedValue([{ id: 'cus-1', status: 'deleted' }]),
        }),
      }),
    });
    const { finalizePassengerAccountDeletion } = await import(
      '../src/repositories/customer.repository'
    );
    const result = await finalizePassengerAccountDeletion('cus-1');
    expect(result.outcome).toBe('already_deleted');
    expect(mockTxDelete).not.toHaveBeenCalled();
  });
});
