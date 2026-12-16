import { db } from '../db/connection';
import {
  customers,
  customerPlaces,
  bookingIdempotencyKeys,
  bookings,
  trips,
  videoSessions,
} from '../db/schema';
import { eq, and, desc, or, ilike, sql, inArray, asc } from 'drizzle-orm';
import {
  ACCOUNT_STATUS_ACTIVE,
  ACCOUNT_STATUS_DEACTIVATED,
  ACCOUNT_STATUS_DELETED,
  ACCOUNT_STATUS_PENDING_DELETION,
} from '../services/accountStatus.service';

const PLACE_TYPES = ['home', 'work', 'favorite', 'recent'] as const;
export type CustomerPlaceType = (typeof PLACE_TYPES)[number];

export async function findCustomerByAuth0Id(auth0Id: string) {
  const rows = await db.select().from(customers).where(eq(customers.auth0Id, auth0Id)).limit(1);
  return rows[0] ?? null;
}

export async function findCustomerByEmail(email: string) {
  const rows = await db.select().from(customers).where(eq(customers.email, email)).limit(1);
  return rows[0] ?? null;
}

export async function findCustomerById(id: string) {
  const rows = await db.select().from(customers).where(eq(customers.id, id)).limit(1);
  return rows[0] ?? null;
}

export async function insertCustomer(data: typeof customers.$inferInsert) {
  const [row] = await db.insert(customers).values(data).returning();
  return row;
}

export async function updateCustomerSession(
  customerId: string,
  session: { activeSessionId: string; activeDeviceId?: string; activeDeviceInfo?: string }
) {
  const [row] = await db
    .update(customers)
    .set({
      activeSessionId: session.activeSessionId,
      activeDeviceId: session.activeDeviceId ?? null,
      activeDeviceInfo: session.activeDeviceInfo ?? null,
      lastLoginAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(customers.id, customerId))
    .returning();
  return row;
}

export async function clearCustomerSession(customerId: string) {
  await db
    .update(customers)
    .set({
      activeSessionId: null,
      activeDeviceId: null,
      activeDeviceInfo: null,
      updatedAt: new Date(),
    })
    .where(eq(customers.id, customerId));
}

export async function updateCustomerProfile(
  customerId: string,
  patch: {
    name?: string;
    phoneCountryCode?: string | null;
    phoneNumber?: string | null;
    profileImageUrl?: string | null;
    status?: string;
  }
) {
  const [row] = await db
    .update(customers)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(customers.id, customerId))
    .returning();
  return row ?? null;
}

export async function listCustomersForAdmin(params: {
  page: number;
  limit: number;
  search?: string;
}) {
  const { page, limit, search } = params;
  const offset = (page - 1) * limit;
  const pattern = search ? `%${search}%` : null;
  const where = pattern
    ? or(ilike(customers.name, pattern), ilike(customers.email, pattern))
    : undefined;

  const [totalRow] = where
    ? await db.select({ count: sql<number>`count(*)` }).from(customers).where(where)
    : await db.select({ count: sql<number>`count(*)` }).from(customers);

  const rows = where
    ? await db
        .select({
          id: customers.id,
          name: customers.name,
          email: customers.email,
          phoneCountryCode: customers.phoneCountryCode,
          phoneNumber: customers.phoneNumber,
          profileImageUrl: customers.profileImageUrl,
          status: customers.status,
          createdAt: customers.createdAt,
        })
        .from(customers)
        .where(where)
        .orderBy(desc(customers.createdAt))
        .limit(limit)
        .offset(offset)
    : await db
        .select({
          id: customers.id,
          name: customers.name,
          email: customers.email,
          phoneCountryCode: customers.phoneCountryCode,
          phoneNumber: customers.phoneNumber,
          profileImageUrl: customers.profileImageUrl,
          status: customers.status,
          createdAt: customers.createdAt,
        })
        .from(customers)
        .orderBy(desc(customers.createdAt))
        .limit(limit)
        .offset(offset);

  return { rows, total: Number(totalRow?.count ?? 0) };
}

export async function listCustomerPlaces(customerId: string, limit = 20) {
  return db
    .select()
    .from(customerPlaces)
    .where(eq(customerPlaces.customerId, customerId))
    .orderBy(desc(customerPlaces.lastUsedAt))
    .limit(limit);
}

export async function findCustomerPlaceById(customerId: string, placeId: string) {
  const rows = await db
    .select()
    .from(customerPlaces)
    .where(and(eq(customerPlaces.id, placeId), eq(customerPlaces.customerId, customerId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function upsertCustomerPlace(data: typeof customerPlaces.$inferInsert) {
  const placeType = (data.placeType ?? 'recent') as CustomerPlaceType;

  if (placeType === 'home' || placeType === 'work') {
    await db
      .delete(customerPlaces)
      .where(
        and(eq(customerPlaces.customerId, data.customerId), eq(customerPlaces.placeType, placeType))
      );
  }

  if (placeType === 'recent' && data.placeId) {
    await db
      .delete(customerPlaces)
      .where(
        and(
          eq(customerPlaces.customerId, data.customerId),
          eq(customerPlaces.placeType, 'recent'),
          eq(customerPlaces.placeId, data.placeId)
        )
      );
  }

  const [row] = await db.insert(customerPlaces).values(data).returning();
  return row;
}

export async function updateCustomerPlace(
  customerId: string,
  placeId: string,
  patch: Partial<typeof customerPlaces.$inferInsert>
) {
  const [row] = await db
    .update(customerPlaces)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(customerPlaces.id, placeId), eq(customerPlaces.customerId, customerId)))
    .returning();
  return row ?? null;
}

export async function deleteCustomerPlace(customerId: string, placeId: string) {
  const result = await db
    .delete(customerPlaces)
    .where(and(eq(customerPlaces.id, placeId), eq(customerPlaces.customerId, customerId)))
    .returning();
  return result[0] ?? null;
}

/** Unique tombstone values so email/auth0 unique indexes stay satisfied after deletion. */
export function buildDeletedCustomerTombstone(customerId: string) {
  return {
    auth0Id: `deleted|${customerId}`,
    email: `deleted+${customerId}@deleted.invalid`,
    name: 'Deleted User',
    phoneCountryCode: null as string | null,
    phoneNumber: null as string | null,
    profileImageUrl: null as string | null,
    status: ACCOUNT_STATUS_DELETED,
    activeSessionId: null as string | null,
    activeDeviceId: null as string | null,
    activeDeviceInfo: null as string | null,
    emailVerifiedAt: null as Date | null,
    phoneVerifiedAt: null as Date | null,
  };
}

/**
 * Transition active/deactivated → pending_deletion only.
 * Returns null if already pending/deleted or missing (race-safe).
 */
export async function markCustomerPendingDeletion(customerId: string) {
  const [row] = await db
    .update(customers)
    .set({
      status: ACCOUNT_STATUS_PENDING_DELETION,
      activeSessionId: null,
      activeDeviceId: null,
      activeDeviceInfo: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(customers.id, customerId),
        inArray(customers.status, [ACCOUNT_STATUS_ACTIVE, ACCOUNT_STATUS_DEACTIVATED])
      )
    )
    .returning();
  return row ?? null;
}

export async function listCustomersPendingDeletion(limit = 20) {
  const safeLimit = Math.max(1, Math.min(limit, 100));
  return db
    .select({
      id: customers.id,
      auth0Id: customers.auth0Id,
      profileImageUrl: customers.profileImageUrl,
      status: customers.status,
      updatedAt: customers.updatedAt,
    })
    .from(customers)
    .where(eq(customers.status, ACCOUNT_STATUS_PENDING_DELETION))
    .orderBy(asc(customers.updatedAt))
    .limit(safeLimit);
}

export type FinalizePassengerDeletionResult =
  | { outcome: 'deleted'; customer: typeof customers.$inferSelect }
  | { outcome: 'already_deleted'; customer: typeof customers.$inferSelect }
  | { outcome: 'skipped_busy_or_missing' };

/**
 * Permanently remove passenger-owned rows, scrub safe retained identifiers,
 * and anonymize the customer tombstone.
 *
 * Race-safe: only one concurrent caller wins the `pending_deletion` → `deleted`
 * update. Others observe `already_deleted` or `skipped_busy_or_missing`.
 *
 * Keeps the customers row so booking/payment FKs and RESTRICT children remain valid.
 * Does NOT erase booking pickup/dropoff addresses (retention decision unresolved).
 */
export async function finalizePassengerAccountDeletion(
  customerId: string
): Promise<FinalizePassengerDeletionResult> {
  return db.transaction(async (tx) => {
    // Serialize concurrent finalize attempts for this customer.
    await tx.execute(
      sql`select id from customers where id = ${customerId}::uuid for update`
    );

    const [current] = await tx
      .select()
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);

    if (!current) {
      return { outcome: 'skipped_busy_or_missing' };
    }
    if (current.status === ACCOUNT_STATUS_DELETED) {
      return { outcome: 'already_deleted', customer: current };
    }
    if (current.status !== ACCOUNT_STATUS_PENDING_DELETION) {
      return { outcome: 'skipped_busy_or_missing' };
    }

    await tx.delete(customerPlaces).where(eq(customerPlaces.customerId, customerId));
    await tx
      .delete(bookingIdempotencyKeys)
      .where(eq(bookingIdempotencyKeys.customerId, customerId));

    // Safe retained-record scrub: share links and passenger tokens are not needed
    // for financial ledgers, refunds, or driver trip integrity.
    await tx
      .update(bookings)
      .set({ shareToken: null, updatedAt: new Date() })
      .where(eq(bookings.customerId, customerId));
    await tx
      .update(trips)
      .set({ passengerQrCode: null, updatedAt: new Date() })
      .where(eq(trips.customerId, customerId));
    await tx
      .update(videoSessions)
      .set({ passengerId: null, updatedAt: new Date() })
      .where(eq(videoSessions.passengerId, customerId));

    const tombstone = buildDeletedCustomerTombstone(customerId);
    const [row] = await tx
      .update(customers)
      .set({
        ...tombstone,
        updatedAt: new Date(),
      })
      .where(
        and(eq(customers.id, customerId), eq(customers.status, ACCOUNT_STATUS_PENDING_DELETION))
      )
      .returning();

    if (!row) {
      const [again] = await tx
        .select()
        .from(customers)
        .where(eq(customers.id, customerId))
        .limit(1);
      if (again?.status === ACCOUNT_STATUS_DELETED) {
        return { outcome: 'already_deleted', customer: again };
      }
      return { outcome: 'skipped_busy_or_missing' };
    }

    return { outcome: 'deleted', customer: row };
  });
}

export async function listCustomerPlaceSuggestions(customerId: string, limit = 15) {
  const places = await listCustomerPlaces(customerId, 50);
  const pinned = places.filter((p) => ['home', 'work', 'favorite'].includes(p.placeType));
  const recent = places.filter((p) => p.placeType === 'recent');

  const seen = new Set<string>();
  const merged = [...pinned, ...recent].filter((p) => {
    const key = p.placeId ?? `${p.latitude},${p.longitude}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return merged.slice(0, limit);
}

export { PLACE_TYPES };
