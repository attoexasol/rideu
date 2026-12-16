/**
 * Passenger account deletion completion + durable recovery.
 *
 * There is no outbox/Bull queue in this codebase. Recovery follows the same
 * in-process setInterval poller pattern as vehicle-exchange / offer expiration.
 * Pending rows are durable in PostgreSQL (`customers.status = pending_deletion`)
 * and do not require passenger login to finish Auth0 + DB cleanup.
 */

import { logger } from '../middleware/logger';
import {
  finalizePassengerAccountDeletion,
  findCustomerById,
  listCustomersPendingDeletion,
} from '../repositories/customer.repository';
import {
  ACCOUNT_STATUS_DELETED,
  ACCOUNT_STATUS_PENDING_DELETION,
} from './accountStatus.service';
import { auth0Management } from './auth0Management';
import { deleteManagedAvatar } from './avatar-storage.service';

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const DEFAULT_BATCH_SIZE = 20;

let recoveryInterval: NodeJS.Timeout | undefined;
/** Prevents overlapping poll ticks on a single process. */
let pollInFlight = false;
/** Per-customer in-process mutex (API + poller on same instance). */
const inFlightCustomerIds = new Set<string>();

export class PassengerDeletionCompletionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number = 503
  ) {
    super(message);
    this.name = 'PassengerDeletionCompletionError';
  }
}

export interface PassengerDeletionCompletionResult {
  accountStatus: typeof ACCOUNT_STATUS_DELETED;
  deleted: true;
}

function isTombstoneAuth0Id(auth0Id: string | null | undefined): boolean {
  return Boolean(auth0Id?.startsWith('deleted|'));
}

/**
 * Completes Auth0 deletion (idempotent) + PostgreSQL finalize for a
 * pending_deletion customer. Safe to call from the API or the recovery poller.
 * Concurrent callers for the same id are serialized; DB finalize is race-safe.
 */
export async function completePendingPassengerDeletion(
  customerId: string
): Promise<PassengerDeletionCompletionResult> {
  if (inFlightCustomerIds.has(customerId)) {
    throw new PassengerDeletionCompletionError(
      'ACCOUNT_DELETION_PENDING',
      'Account deletion is already being processed; automatic retry will continue.',
      503
    );
  }

  inFlightCustomerIds.add(customerId);
  try {
    const customer = await findCustomerById(customerId);
    if (!customer) {
      throw new PassengerDeletionCompletionError('NOT_FOUND', 'Customer not found', 404);
    }

    if (customer.status === ACCOUNT_STATUS_DELETED) {
      return { accountStatus: ACCOUNT_STATUS_DELETED, deleted: true };
    }

    if (customer.status !== ACCOUNT_STATUS_PENDING_DELETION) {
      throw new PassengerDeletionCompletionError(
        'ACCOUNT_DELETION_PENDING',
        'Customer is not pending deletion',
        409
      );
    }

    if (!auth0Management.isConfigured()) {
      throw new PassengerDeletionCompletionError(
        'AUTH0_ERROR',
        'Auth0 Management API is not configured; account deletion cannot complete',
        503
      );
    }

    const profileImageUrl = customer.profileImageUrl;
    const auth0Id = customer.auth0Id;

    try {
      if (auth0Id && !isTombstoneAuth0Id(auth0Id)) {
        await auth0Management.deleteUser(auth0Id);
      }
    } catch (error) {
      logger.error({
        event: 'passenger.deletion.auth0_failed',
        customerId,
        message: error instanceof Error ? error.message : 'unknown',
      });
      throw new PassengerDeletionCompletionError(
        'ACCOUNT_DELETION_PENDING',
        'Account deletion is in progress. Auth0 cleanup failed; server will retry automatically.',
        503
      );
    }

    let finalizeResult;
    try {
      finalizeResult = await finalizePassengerAccountDeletion(customerId);
    } catch (error) {
      logger.error({
        event: 'passenger.deletion.db_failed',
        customerId,
        message: error instanceof Error ? error.message : 'unknown',
      });
      throw new PassengerDeletionCompletionError(
        'ACCOUNT_DELETION_PENDING',
        'Account deletion is in progress. Database cleanup failed; server will retry automatically.',
        503
      );
    }

    if (finalizeResult.outcome === 'skipped_busy_or_missing') {
      throw new PassengerDeletionCompletionError(
        'ACCOUNT_DELETION_PENDING',
        'Account deletion is in progress; server will retry automatically.',
        503
      );
    }

    try {
      await deleteManagedAvatar(profileImageUrl, 'passengers');
    } catch (error) {
      logger.warn({
        event: 'passenger.deletion.avatar_failed',
        customerId,
        message: error instanceof Error ? error.message : 'unknown',
      });
    }

    logger.info({
      event: 'passenger.deletion.completed',
      customerId,
      outcome: finalizeResult.outcome,
    });

    return { accountStatus: ACCOUNT_STATUS_DELETED, deleted: true };
  } finally {
    inFlightCustomerIds.delete(customerId);
  }
}

export async function processPendingPassengerDeletions(
  limit = DEFAULT_BATCH_SIZE
): Promise<{ scanned: number; completed: number; failed: number }> {
  if (!auth0Management.isConfigured()) {
    logger.warn({
      event: 'passenger.deletion.recovery_skipped',
      reason: 'auth0_not_configured',
    });
    return { scanned: 0, completed: 0, failed: 0 };
  }

  const pending = await listCustomersPendingDeletion(limit);
  let completed = 0;
  let failed = 0;

  for (const row of pending) {
    try {
      await completePendingPassengerDeletion(row.id);
      completed += 1;
    } catch (error) {
      failed += 1;
      logger.warn({
        event: 'passenger.deletion.recovery_item_failed',
        customerId: row.id,
        code: error instanceof PassengerDeletionCompletionError ? error.code : 'UNKNOWN',
        message: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  if (pending.length > 0) {
    logger.info({
      event: 'passenger.deletion.recovery_batch',
      scanned: pending.length,
      completed,
      failed,
    });
  }

  return { scanned: pending.length, completed, failed };
}

export function startPassengerAccountDeletionRecoveryPoller(
  intervalMs = Number(process.env.PASSENGER_DELETION_RECOVERY_INTERVAL_MS) ||
    DEFAULT_POLL_INTERVAL_MS
): NodeJS.Timeout {
  if (recoveryInterval) {
    return recoveryInterval;
  }

  const tick = () => {
    if (pollInFlight) return;
    pollInFlight = true;
    processPendingPassengerDeletions()
      .catch((err) =>
        console.error('[PassengerDeletionRecovery] Poll failed:', err)
      )
      .finally(() => {
        pollInFlight = false;
      });
  };

  recoveryInterval = setInterval(tick, Math.max(5_000, intervalMs));
  // Run once shortly after boot so stranded pending_deletion rows recover quickly.
  setTimeout(tick, 2_000).unref?.();
  console.log(
    `[PassengerDeletionRecovery] Poller started (every ${Math.max(5_000, intervalMs)}ms)`
  );
  return recoveryInterval;
}

export function stopPassengerAccountDeletionRecoveryPoller(): void {
  if (recoveryInterval) {
    clearInterval(recoveryInterval);
    recoveryInterval = undefined;
  }
}
