# Passenger Account Deletion — Implementation

**Guideline:** Apple App Store Review 5.1.1(v)  
**Status:** Implemented (backend only; Flutter not modified)

---

## Endpoint

| | |
|--|--|
| **Method / path** | `DELETE /api/v1/passenger/profile` |
| **Auth** | Bearer JWT + `requireAuth` → `extractUserInfo` → `requireCustomer` |
| **Identity** | Always from JWT `user.userId` (never from body/query) |
| **Rate limit** | Same budget as deactivate (`profileDeactivate` config) |

### Request

```http
DELETE /api/v1/passenger/profile
Authorization: Bearer <passenger_access_token>
Content-Type: application/json

{ "confirm": true }
```

- `confirm` must be the boolean `true`.
- Extra fields (e.g. `customerId`) are rejected (strict Zod schema).

### Success response (`200`)

```json
{
  "success": true,
  "data": {
    "accountStatus": "deleted",
    "deleted": true
  }
}
```

Idempotent: repeating DELETE after success returns the same payload.

### Error responses

| HTTP | code | When |
|------|------|------|
| 400 | validation | Missing/invalid `confirm` |
| 401 | AUTH_FAILED | No/invalid token |
| 403 | UNAUTHORIZED | Non-customer role |
| 404 | NOT_FOUND | Customer row missing |
| 409 | ACTIVE_BOOKING_EXISTS | Ongoing booking (`quoted`/`searching`/`offered`/`scheduled`/`accepted`/`driver_en_route`/`arrived`/`in_progress`) |
| 503 | AUTH0_ERROR | Auth0 Management API not configured |
| 503 | ACCOUNT_DELETION_PENDING | Auth0 or DB cleanup failed mid-flight. Account stays `pending_deletion` (login blocked). **Server recovery poller retries automatically** — passenger JWT is not required. |

---

## Soft deactivate vs permanent delete

| Endpoint | Behavior |
|----------|----------|
| `POST /api/v1/passenger/profile/deactivate` | Soft-deactivate only (`status=deactivated`). **Does not** delete Auth0 or PII. |
| `DELETE /api/v1/passenger/profile` | Permanent deletion for App Store compliance. |

Flutter should call **DELETE** for “Delete Account”. Keep deactivate only if the product still needs a non-destructive pause.

---

## Durable recovery (pending_deletion)

There is **no Bull/outbox queue** in this repo. Recovery uses the same durable pattern as other background work: PostgreSQL status as the source of truth + an in-process `setInterval` poller started from `src/index.ts`.

| Piece | Detail |
|-------|--------|
| Service | `src/services/passengerAccountDeletion.service.ts` |
| Shared completion | `completePendingPassengerDeletion(customerId)` — used by API and poller |
| Poller | `startPassengerAccountDeletionRecoveryPoller()` (default every 30s; override with `PASSENGER_DELETION_RECOVERY_INTERVAL_MS`) |
| Boot | Also schedules a first tick ~2s after start |
| Shutdown | Cleared in `gracefulShutdown` |

### Recovery behavior

1. Lists `customers` with `status = pending_deletion` (oldest `updated_at` first).
2. For each row: Auth0 `deleteUser` (404 = success), then race-safe DB finalize, then best-effort avatar delete.
3. Does **not** depend on passenger login or a valid JWT.
4. Concurrent races:
   - In-process mutex per `customerId`
   - DB `SELECT … FOR UPDATE` + update only while `status = pending_deletion`
   - Second winner observes `already_deleted` / skips safely
5. If Auth0 Management is not configured, the poller skips (logs warning) until env is fixed.

---

## Files changed (including recovery / retained-data pass)

| File | Change |
|------|--------|
| `PASSENGER_DELETION_AUDIT.md` | Original targeted audit |
| `PASSENGER_DELETION_IMPLEMENTATION.md` | This document |
| `src/services/accountStatus.service.ts` | `pending_deletion` / `deleted`; login blocked |
| `src/services/auth0Management.ts` | `deleteUser` treats HTTP 404 as success |
| `src/repositories/customer.repository.ts` | Tombstone, race-safe finalize, safe retained-field scrub |
| `src/services/passengerAccountDeletion.service.ts` | Completion path + recovery poller |
| `src/services/profile.service.ts` | `deletePassengerAccount` → marks pending then shared completion |
| `src/controllers/profile.controller.ts` | `deletePassengerHandler` |
| `src/routes/v1/passenger/profile.ts` | `DELETE /` |
| `src/validators/profile.ts` | `profileDeleteSchema` |
| `src/middleware/rate-limiters.ts` | `profileDeleteRateLimit` |
| `src/index.ts` | Start/stop deletion recovery poller |
| `tests/passenger-account-deletion.test.ts` | Service tests |
| `tests/passenger-account-deletion-routes.test.ts` | Route / auth tests |
| `tests/passenger-deletion-recovery.test.ts` | Poller / race / retry tests |
| `tests/passenger-deletion-finalize.test.ts` | Finalize race outcomes |
| `tests/passenger-deletion-tombstone.test.ts` | Tombstone shape |
| `tests/auth0-delete-user.test.ts` | Auth0 404 idempotency |
| `tests/account-status.test.ts` | Login gate updates |
| `tests/profile-deactivate.test.ts` | Soft-deactivate still non-destructive |
| `tests/profile-validators.test.ts` | Delete schema |

No production migrations. Statuses use existing `customers.status` varchar.

---

## Data handling

### Deleted

- `customer_places` (saved addresses — full rows)
- `booking_idempotency_keys`
- `passenger_push_tokens` (+ session wipe)
- Profile avatar file (best-effort local storage)
- Auth0 user (`delete:users`)

### Anonymized (customers tombstone retained)

| Field | Value |
|-------|--------|
| `status` | `deleted` |
| `auth0_id` | `deleted\|{customerId}` |
| `email` | `deleted+{customerId}@deleted.invalid` |
| `name` | `Deleted User` |
| phone / profile image / device / session | cleared |

Row kept so `bookings.customer_id` (NOT NULL + CASCADE) and RESTRICT payment children stay valid.

### Safe scrub on retained trip/video rows (implemented)

These fields are passenger-identifying or access tokens and are **not** required for driver history, refunds, or financial ledgers:

| Table | Field | Action | Why safe |
|-------|-------|--------|----------|
| `bookings` | `share_token` | Set `null` | Disables live share links; fare/payment rows unaffected |
| `trips` | `passenger_qr_code` | Set `null` | Passenger boarding token; driver/trip metrics remain |
| `video_sessions` | `passenger_id` | Set `null` | Detach passenger link; `booking_id` / `driver_id` kept |

### Retained without erasure (no retention period established)

| Data | Passenger-identifying aspects | Decision |
|------|-------------------------------|----------|
| `bookings.pickup_address` / `dropoff_address` (+ lat/long, place ids) | Can reveal home/work | **Unresolved** — may be needed for disputes / trip integrity; **not erased** |
| `bookings.customer_id` | UUID link to tombstone | **Retain** for FK / CASCADE safety |
| `booking_payments` / `booking_settlements` | No name/email/phone; Stripe intent ids | **Retain** (financial ledger) |
| `meter_sessions` / `meter_payments` | Optional `customer_id` UUID only | **Retain** |
| `trips` (other columns) | Times, distance, driver | **Retain** |
| `video_sessions` / segments | Media + booking/driver linkage | **Retain**; media still subject to existing `rideVideoRetention` job only |

**Do not assume indefinite retention is legally justified.** Erasing pickup/dropoff addresses (or deleting booking/payment rows) requires an explicit legal/product retention decision that is **not** present in this codebase.

### Unresolved blockers (retention)

1. Whether booking pickup/dropoff addresses (and place ids) must be scrubbed after a defined period.
2. Whether trip/video rows may eventually be hard-deleted or further anonymized under a counsel-approved schedule.
3. Whether Stripe dashboard PaymentIntent metadata (`passengerId`) should be scrubbed via Stripe API (not implemented; local ledger has no passenger PII columns).

---

## Auth0 configuration (no secrets)

Auth0 Management API **Delete a User** requires scope **`delete:users`**  
(docs: [Delete a User](https://auth0.com/docs/api/management/v2/users/delete-users-by-id)).

### Environment variables (names only)

| Variable | Purpose |
|----------|---------|
| `AUTH0_DOMAIN` | Tenant domain |
| `AUTH0_MANAGEMENT_CLIENT_ID` | Machine-to-Machine application client id |
| `AUTH0_MANAGEMENT_CLIENT_SECRET` | M2M client secret (**never commit / never log**) |

Optional:

| Variable | Purpose |
|----------|---------|
| `PASSENGER_DELETION_RECOVERY_INTERVAL_MS` | Poller interval (default `30000`) |

### Dashboard checklist

1. Auth0 → Applications → **Machine to Machine** app used by the backend.
2. Authorize **Auth0 Management API**.
3. Grant at least: `delete:users` (also typically `create:users`, `update:users`, `read:users` for existing flows).
4. Confirm the M2M app can manage users on the Username-Password-Authentication connection used by passengers.
5. Verify in each environment (dev/staging/prod) without pasting secrets into tickets or source control.

---

## Stripe

- Passengers have **no** Stripe Customer / saved payment methods in DB.
- Historical PaymentIntents remain in Stripe and `booking_payments` for financial/legal records.
- No Stripe Customer deletion is performed.

---

## Deletion sequence (runtime)

1. Resolve `customerId` from JWT.
2. If `deleted` → return success.
3. If ongoing booking → 409.
4. If Auth0 not configured → 503.
5. Mark `pending_deletion` (active/deactivated only), clear sessions/devices, delete push tokens.
6. `completePendingPassengerDeletion`:
   - Auth0 `deleteUser` (404 = OK)
   - DB transaction: lock row → delete places/idempotency → scrub share token / passenger QR / video `passenger_id` → tombstone customer
   - Best-effort avatar file delete
7. On mid-flight failure → leave `pending_deletion`; **recovery poller** retries without passenger auth.
8. Return `{ accountStatus: 'deleted', deleted: true }`.

---

## Tests run and results

```text
npm test -- --testPathPattern="passenger-account-deletion|passenger-deletion|auth0-delete-user|account-status|profile-deactivate|profile-validators" --no-coverage
```

**Result (recovery pass):** **9 suites, 44 passed**, 0 failed.

Covered:

- Valid authenticated deletion
- Unauthorized / wrong role
- Client-supplied passenger id rejected
- Duplicate / already-deleted idempotency
- Active booking refusal
- Auth0 failure → pending + **server recovery** (no login required)
- Auth0 404 success
- Concurrent in-process completion guard
- Race-safe finalize (`already_deleted` / pending guard)
- Safe scrub of share token / QR / video passenger_id (addresses **not** scrubbed)
- Soft-deactivate still does not call Auth0 delete
- Login blocked for `pending_deletion` / `deleted`

---

## Manual configuration / remaining blockers

1. Grant Auth0 M2M **`delete:users`** and set Management env vars in every deploy environment.
2. Legal/product decision still required for booking address (and related) retention — see unresolved section above.
3. Flutter must use `DELETE /api/v1/passenger/profile` with `{ confirm: true }` (not soft-deactivate).
4. Do not run destructive production operations or auto-deploy from this change set.

---

## Flutter integration (exact)

```dart
Future<void> deletePassengerAccount(String accessToken) async {
  final response = await http.delete(
    Uri.parse('$apiBase/api/v1/passenger/profile'),
    headers: {
      'Authorization': 'Bearer $accessToken',
      'Content-Type': 'application/json',
    },
    body: jsonEncode({'confirm': true}),
  );

  if (response.statusCode == 200) {
    // Clear local session / Auth0 credentials; account is gone.
    return;
  }

  final body = jsonDecode(response.body);
  final code = body['error']?['code'];

  if (response.statusCode == 409 && code == 'ACTIVE_BOOKING_EXISTS') {
    // Prompt user to finish/cancel the ride, then retry.
  } else if (response.statusCode == 503 && code == 'ACCOUNT_DELETION_PENDING') {
    // Account is locked. Server recovery poller will finish deletion;
    // optional UX: show “deletion in progress” and clear local session.
  } else if (response.statusCode == 503 && code == 'AUTH0_ERROR') {
    // Backend Auth0 Management not configured — ops issue.
  }
}
```

**Do not** treat `POST .../deactivate` as App Store account deletion.
