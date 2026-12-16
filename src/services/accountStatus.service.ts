/**
 * Account lifecycle is separate from driver duty status (online/offline/busy).
 * Driver: drivers.account_status
 * Passenger: customers.status
 */

export const ACCOUNT_STATUS_ACTIVE = 'active';
export const ACCOUNT_STATUS_DEACTIVATED = 'deactivated';
/** Passenger deletion in progress; login blocked until Auth0 + anonymization finish. */
export const ACCOUNT_STATUS_PENDING_DELETION = 'pending_deletion';
/** Passenger tombstone after permanent deletion (PII anonymized; row retained for FKs). */
export const ACCOUNT_STATUS_DELETED = 'deleted';

export class AccountDeactivatedError extends Error {
  readonly code = 'ACCOUNT_DEACTIVATED';
  readonly statusCode = 403;

  constructor(message = 'This account has been deactivated') {
    super(message);
    this.name = 'AccountDeactivatedError';
  }
}

function normalizeStatus(status: string | null | undefined): string {
  return (status ?? '').trim().toLowerCase();
}

export function isDeactivatedAccount(status: string | null | undefined): boolean {
  return normalizeStatus(status) === ACCOUNT_STATUS_DEACTIVATED;
}

/** Soft-deactivated, deletion in progress, or permanently deleted tombstone. */
export function isInactiveAccount(status: string | null | undefined): boolean {
  const normalized = normalizeStatus(status);
  return (
    normalized === ACCOUNT_STATUS_DEACTIVATED ||
    normalized === ACCOUNT_STATUS_PENDING_DELETION ||
    normalized === ACCOUNT_STATUS_DELETED
  );
}

export function isDeletedOrPendingDeletion(status: string | null | undefined): boolean {
  const normalized = normalizeStatus(status);
  return (
    normalized === ACCOUNT_STATUS_PENDING_DELETION || normalized === ACCOUNT_STATUS_DELETED
  );
}

export function assertAccountActive(status: string | null | undefined): void {
  const normalized = normalizeStatus(status);
  if (normalized === ACCOUNT_STATUS_DELETED || normalized === ACCOUNT_STATUS_PENDING_DELETION) {
    throw new AccountDeactivatedError('This account has been deleted');
  }
  if (normalized === ACCOUNT_STATUS_DEACTIVATED) {
    throw new AccountDeactivatedError();
  }
}
