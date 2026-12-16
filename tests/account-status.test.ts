import {
  ACCOUNT_STATUS_DEACTIVATED,
  ACCOUNT_STATUS_DELETED,
  ACCOUNT_STATUS_PENDING_DELETION,
  AccountDeactivatedError,
  assertAccountActive,
  isDeactivatedAccount,
  isDeletedOrPendingDeletion,
  isInactiveAccount,
} from '../src/services/accountStatus.service';

describe('account lifecycle', () => {
  it('treats deactivated as blocked and active as allowed', () => {
    expect(isDeactivatedAccount('deactivated')).toBe(true);
    expect(isDeactivatedAccount('DEACTIVATED')).toBe(true);
    expect(isDeactivatedAccount('active')).toBe(false);
    expect(isDeactivatedAccount(null)).toBe(false);
    expect(ACCOUNT_STATUS_DEACTIVATED).toBe('deactivated');
  });

  it('treats pending_deletion and deleted as inactive for login', () => {
    expect(isInactiveAccount('pending_deletion')).toBe(true);
    expect(isInactiveAccount('deleted')).toBe(true);
    expect(isInactiveAccount('active')).toBe(false);
    expect(isDeletedOrPendingDeletion(ACCOUNT_STATUS_PENDING_DELETION)).toBe(true);
    expect(isDeletedOrPendingDeletion(ACCOUNT_STATUS_DELETED)).toBe(true);
    expect(isDeletedOrPendingDeletion('deactivated')).toBe(false);
  });

  it('assertAccountActive throws ACCOUNT_DEACTIVATED', () => {
    expect(() => assertAccountActive('active')).not.toThrow();
    try {
      assertAccountActive('deactivated');
      throw new Error('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(AccountDeactivatedError);
      expect((error as AccountDeactivatedError).code).toBe('ACCOUNT_DEACTIVATED');
      expect((error as AccountDeactivatedError).statusCode).toBe(403);
    }
  });

  it('assertAccountActive blocks deleted and pending_deletion with deleted message', () => {
    try {
      assertAccountActive('deleted');
      throw new Error('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(AccountDeactivatedError);
      expect((error as AccountDeactivatedError).message).toMatch(/deleted/i);
    }
    try {
      assertAccountActive('pending_deletion');
      throw new Error('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(AccountDeactivatedError);
      expect((error as AccountDeactivatedError).message).toMatch(/deleted/i);
    }
  });
});
