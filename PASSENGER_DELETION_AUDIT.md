# Passenger Account Deletion — Targeted Audit

**Scope:** Passenger account deletion only (Apple App Store Guideline 5.1.1(v)).  
**Date:** 2026-03-16  
**Repo:** backend_rydu (CorRyde / DriveWize Node.js + PostgreSQL)

---

## 1. Current behavior

| Item | Finding |
|------|---------|
| Flutter-called endpoint | `POST /api/v1/passenger/profile/deactivate` |
| Effect | Soft-deactivates only (`customers.status = 'deactivated'`) |
| Permanence | Account row and PII remain; Auth0 user remains |
| Login after deactivate | Blocked via `assertAccountActive` |
| Permanent delete API | **Does not exist** |

### Deactivate pipeline today

1. `src/routes/v1/passenger/profile.ts` → `POST /deactivate`
2. `deactivatePassengerHandler` (`profile.controller.ts`) — identity from JWT `user.userId` only
3. `deactivatePassengerAccount` (`profile.service.ts`):
   - `updateCustomerProfile({ status: 'deactivated' })`
   - `clearCustomerSession`
   - `sessionUtils.deleteAllForUser`
   - `invalidatePassengerPushTargets` (best-effort)
4. Does **not** delete Auth0, avatar files, places, bookings, or PII

---

## 2. Relevant files and functions

| Area | Path | Symbols |
|------|------|---------|
| Routes | `src/routes/v1/passenger/profile.ts` | `POST /deactivate`; mount under `/api/v1/passenger/profile` |
| Controller | `src/controllers/profile.controller.ts` | `deactivatePassengerHandler`, `resolveSelfCustomerId` |
| Service | `src/services/profile.service.ts` | `deactivatePassengerAccount` |
| Validator | `src/validators/profile.ts` | `profileDeactivateSchema` (`confirm: true`) |
| Auth | `src/middleware/auth.ts`, `rbac.ts` | `requireAuth`, `extractUserInfo`, `requireCustomer` |
| Account gate | `src/services/accountStatus.service.ts` | `assertAccountActive`, `ACCOUNT_STATUS_DEACTIVATED` |
| Login | `src/services/passengerAuth.service.ts` | `loginPassenger` → `assertAccountActive` |
| Customer repo | `src/repositories/customer.repository.ts` | CRUD / session / places |
| Auth0 | `src/services/auth0Management.ts` | `deleteUser` (used by admin/driver rollback only) |
| Push | `src/services/passengerPushToken.service.ts` | `invalidatePassengerPushTargets` |
| Avatar | `src/services/avatar-storage.service.ts` | `deleteManagedAvatar` |
| Bookings | `src/repositories/booking.repository.ts` | `findActiveBookingByCustomer` |
| Statuses | `src/constants/bookingStatus.ts` | `PASSENGER_ONGOING_BOOKING_STATUSES` |
| Stripe | `src/services/stripePaymentIntent.service.ts` | PaymentIntents with metadata only — **no Stripe Customer on passengers** |

---

## 3. Database: tables and foreign keys

### Core: `customers`

Identity link: `auth0_id` (unique), `email` (unique), PII columns, `status` (varchar; no enum CHECK).

### FKs referencing `customers.id`

| Table | Column | ON DELETE | Classification impact |
|-------|--------|-----------|------------------------|
| `bookings` | `customer_id` NOT NULL | **CASCADE** | Hard-delete customer would cascade-delete bookings |
| `customer_places` | `customer_id` | CASCADE | Safe to delete with account |
| `booking_idempotency_keys` | `customer_id` | CASCADE | Safe to delete with account |
| `passenger_push_tokens` | `customer_id` | CASCADE | Safe to delete with account |
| `trips` | `customer_id` | SET NULL | Trip rows retained if customer removed |
| `video_sessions` | `passenger_id` | SET NULL | Video rows retained |
| `meter_sessions` | `customer_id` | SET NULL | Meter rows retained |

### Why hard-delete of `customers` is unsafe when history exists

| Child of `bookings` | ON DELETE |
|---------------------|-----------|
| `booking_payments` | **RESTRICT** |
| `booking_settlements` | **RESTRICT** |
| `meter_sessions.booking_id` | **RESTRICT** |
| `meter_payments.booking_id` | **RESTRICT** |

Deleting a customer with paid/settled/metered bookings fails: CASCADE tries to delete `bookings`, which is blocked by RESTRICT children.

`sessions.user_id` has **no FK** to `customers` (loose UUID).

---

## 4. Classification: Delete / Anonymize / Retain / Investigate

| Data | Action | Rationale |
|------|--------|-----------|
| `customer_places` | **Delete** | Passenger-owned saved addresses |
| `passenger_push_tokens` | **Delete** | Device push registrations |
| `booking_idempotency_keys` | **Delete** | Operational keys only |
| `sessions` (+ `active_session_*`) | **Delete / clear** | End access |
| Profile avatar file + `profile_image_url` | **Delete** | Personal media |
| Customer PII (`name`, `email`, `phone_*`, `auth0_id`) | **Anonymize** (tombstone row) | Unique constraints + FK integrity for retained bookings |
| `customers` row | **Retain as tombstone** (`status = deleted`) | Avoid CASCADE destroying financial trip graph |
| `bookings` (history) | **Retain** | Trip integrity; driver records; RESTRICT payment/settlement FKs |
| `booking_payments` / `booking_settlements` | **Retain** | Financial / accounting ledger |
| `meter_sessions` / `meter_payments` | **Retain** | Meter financial records |
| `trips`, `video_sessions` (+ segments) | **Retain** | Operational/safety history; existing video retention is separate (`rideVideoRetention.service.ts`) |
| Auth0 user | **Delete** (external) | Required so identity cannot be reused/login |
| Stripe Customer / saved PMs | **N/A** | No `stripe_customer_id` on passengers; catalog `payment_methods` only |
| Stripe PaymentIntents / charges | **Retain** | Historical charges keyed by booking metadata; legal/financial |

### Unresolved legal retention

- No product-defined retention periods for bookings/payments/video beyond video segment `retention_deleted_at`.
- **Do not invent** deletion windows; keep financial and trip records indefinitely unless legal counsel specifies otherwise.
- Video object retention remains the existing scheduled retention path, not account-deletion-scoped.

---

## 5. External services

| Service | Action | Notes |
|---------|--------|-------|
| Auth0 Management API | `deleteUser(auth0Id)` | Treat HTTP 404 as already deleted. Requires `delete:users` scope. |
| Stripe | No customer object to delete | Do not delete PaymentIntent history |
| Local avatar storage | `deleteManagedAvatar` | Best-effort after DB anonymization |
| Job/outbox | **None today** | Use smallest inline retry: `pending_deletion` status + idempotent re-DELETE |

---

## 6. Recommended deletion sequence

1. Authenticate; resolve passenger **only** from JWT (`user.userId`).
2. Require `{ confirm: true }`.
3. If `status === deleted` → idempotent success.
4. If ongoing booking (`findActiveBookingByCustomer` / `PASSENGER_ONGOING_BOOKING_STATUSES`) → **409** refuse.
5. Require Auth0 Management configured (else 503).
6. Mark `pending_deletion`, clear sessions/devices, invalidate push tokens (blocks login immediately).
7. Delete Auth0 user (404 = OK). On failure → leave `pending_deletion`, return recoverable error (retry via same DELETE).
8. In a DB transaction: delete places, idempotency keys; anonymize PII to unique tombstone values; set `status = deleted`.
9. Best-effort delete avatar file.
10. Return success `{ accountStatus: 'deleted', deleted: true }`.

### Idempotency / failure recovery

- Duplicate DELETE on `deleted` → 200 success.
- Retry on `pending_deletion` → re-attempt Auth0 delete, then complete anonymization.
- Login while `pending_deletion` or `deleted` → blocked by extended `assertAccountActive`.

### Active bookings

Refuse deletion while passenger has an ongoing booking; do not cancel rides from this API.

---

## 7. Required API changes

| Change | Detail |
|--------|--------|
| New endpoint | `DELETE /api/v1/passenger/profile` with body `{ confirm: true }` |
| Auth | Existing `[requireAuth, extractUserInfo, requireCustomer]` |
| Keep deactivate | Soft-deactivate only; **must not** silently hard-delete |
| Status values | Add `pending_deletion`, `deleted` (varchar; no migration required) |
| Account gate | Block login for `pending_deletion` and `deleted` |
| Auth0 | Wire `deleteUser`; 404 = success |
| Flutter | Switch account-deletion UX to new DELETE endpoint |

---

## 8. Reusable helpers

- `auth0Management.deleteUser`
- `clearCustomerSession`, `sessionUtils.deleteAllForUser`
- `invalidatePassengerPushTargets`
- `deleteManagedAvatar` / `removePassengerAvatar` pattern
- `findActiveBookingByCustomer`
- `profileDeactivateSchema` pattern for confirmation
- `ProfileError` + `sendSuccess` / `sendError`

---

## 9. Open blockers / config

- Auth0 Management API env (`AUTH0_DOMAIN`, `AUTH0_MANAGEMENT_CLIENT_ID`, `AUTH0_MANAGEMENT_CLIENT_SECRET`) with `delete:users`.
- Legal counsel may later define booking/payment/video retention; implementation retains them by design.
- No production migrations or destructive prod operations in this change set.
