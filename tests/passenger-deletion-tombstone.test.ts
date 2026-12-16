jest.mock('../src/db/connection', () => ({
  db: {
    transaction: jest.fn(),
    select: jest.fn(),
    insert: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  },
}));

import { buildDeletedCustomerTombstone } from '../src/repositories/customer.repository';

describe('buildDeletedCustomerTombstone', () => {
  it('builds unique anonymized identity fields for FK-safe retention', () => {
    const tombstone = buildDeletedCustomerTombstone('cus-1');
    expect(tombstone.auth0Id).toBe('deleted|cus-1');
    expect(tombstone.email).toBe('deleted+cus-1@deleted.invalid');
    expect(tombstone.name).toBe('Deleted User');
    expect(tombstone.status).toBe('deleted');
    expect(tombstone.phoneCountryCode).toBeNull();
    expect(tombstone.phoneNumber).toBeNull();
    expect(tombstone.profileImageUrl).toBeNull();
    expect(tombstone.activeSessionId).toBeNull();
  });
});
