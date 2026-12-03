# banking-backend
responsible for managing users, bank accounts, balances, transactions, and financial operations

## Health check

`healthCheck` is an HTTP Cloud Function v2 exported from
[`functions/src/index.ts`](functions/src/index.ts). It returns HTTP 200 with:

```json
{
  "success": true,
  "message": "Backend funcionando correctamente",
  "timestamp": "2026-11-30T12:00:00.000Z"
}
```

`timestamp` is generated at request time in ISO 8601 format. This endpoint checks
that the function responds; it does not check other Firebase services.

Build and lint from the repository root:

```sh
npm --prefix functions run build
npm --prefix functions run lint
```

With the Firebase CLI available, run `npm --prefix functions run serve` to test
locally and use the `healthCheck` URL printed by the Functions emulator.
This starts Functions, Auth and Firestore against the demo project.

## Devices

The backend targets Firestore Standard, database `(default)`. Devices are
managed only through authenticated Cloud Functions v2 HTTPS Callables. The UID
comes from Firebase Authentication, never from request data.

| Callable | Request | Successful response |
| --- | --- | --- |
| `registerOrCheckDevice` | `{ deviceId, platform, fcmToken? }` | `{ success: true, deviceId, isPrimary, requiresPrimaryConfirmation }` |
| `setPrimaryDevice` | `{ deviceId }` | `{ success: true, deviceId, isPrimary: true }` |
| `unregisterDevice` | `{ deviceId }` | `{ success: true }` |

`deviceId` must be a UUID. Supported platforms are `android`, `ios`, `web`,
`macos` and `windows`. Unknown fields are rejected. An optional FCM token must
be a nonblank string; omitting it preserves the stored token.

### Association and primary selection

- The device document is `users/{uid}/devices/{deviceId}`.
- `deviceInstallations/{deviceId}` holds the exclusive current owner.
- `users/{uid}/settings/device.primaryDeviceId` is the only primary reference.
  Device documents do not contain `isPrimary`.
- All association changes and primary selection use Firestore transactions,
  with all reads completed before writes.
- Registration selects the calling device if there is no valid primary. This
  also applies to an existing secondary after the primary was unregistered or
  its reference became invalid, as confirmed for the integration contract.
- With a valid primary, registering a secondary or renewing its token never
  changes the primary. Declining a switch in Flutter requires no backend action.
- Explicit primary selection requires an associated, active device, but no
  FCM token. Repeating the current selection does not write again.
- Unregistering deletes the device and global association atomically and sets
  the primary reference to `null` if necessary. It never promotes a secondary.
  Call this operation before signing out while the old identity is available.
- A consistent, already completed unregister succeeds without further writes.
  A stale request cannot release an installation now owned by another user.
- Existing device/global association pairs that are only partially present
  are rejected as inconsistent; no administrative ownership recovery is added.

### Callable errors

The following mapping was confirmed for the Flutter contract:

| Code | Condition |
| --- | --- |
| `unauthenticated` | Missing Firebase Authentication identity. |
| `invalid-argument` | Invalid request, platform, UUID, token or unexpected fields. |
| `failed-precondition` | Registering an installation owned by another account; `details.reason` is `DEVICE_ALREADY_ASSOCIATED`. |
| `permission-denied` | Selecting or unregistering an installation owned by another account. |
| `not-found` | Selecting a device that does not exist for the caller. |
| `failed-precondition` | Inactive selection, missing association or inconsistent state. |
| `unavailable` | Temporary Firestore failure, exhausted contention retry or deadline. |
| `internal` | Unexpected backend failure, with sanitized message and no SDK details. |

`DEVICE_ALREADY_ASSOCIATED` is the only `details.reason` introduced. Successful
mutation responses are returned only after transaction commit. UUIDs are logical
installation identifiers, not cryptographic device identity. App Check
enforcement is not enabled by this implementation.

## Beneficiaries

`addBeneficiary` is an authenticated Cloud Function v2 callable. It accepts
only `{ accountNumber }`, trims surrounding whitespace, and requires exactly
10 ASCII digits. The account number is searched with an Admin SDK collection
group query; the account must belong to another enabled Auth user and have one
unique matching account document under `users/{uid}/accounts/{accountId}`.

Eligible accounts have an `accountNumberMasked` value in the form `****NNNN`,
an `accountType` of `monetary`, `savings` or `card`, `status: "active"` and
`currency: "GTQ"`. The owner profile must contain nonblank `firstName` and
`lastName`. Account and profile documents are prepared manually; this backend
does not create accounts, profiles or account numbers.

Successful requests return only the masked account number, holder name,
account type and currency. A beneficiary is stored at
`users/{requesterUid}/beneficiaries/{accountNumber}`. Repeated requests
revalidate the destination, preserve `createdAt`, and update descriptive fields
only when they have changed. Firebase Authentication owner validation happens
outside the Firestore transaction and cannot be atomic with it.

The collection-group query requires a single-field index with:

- Collection ID: `accounts`
- Field path: `accountNumber`
- Query scope: Collection group
- Index mode: Ascending

If needed, create/enable it in Firebase Console under Firestore Database >
Indexes > Single-field indexes, for the `accounts` collection group and
`accountNumber` ascending. This repository does not create or deploy indexes.

This controlled prototype has no App Check enforcement or rate limiting.
Authenticated callers can search account numbers and confirm eligible accounts;
anti-enumeration protections must be added before public exposure. The global
`maxInstances` setting is not a request rate limit.

### Notifications

The internal
[`notificationService`](functions/src/modules/notifications/index.ts) exposes
`sendToPrimaryDevice(uid, notification)`. Devices centralizes recipient
selection and checks active state and global ownership in a consistent read.

No notification is sent when the primary reference, active device, association
or token is absent. There is no secondary-device fallback. Callers must provide
non-sensitive display text, with no financial information.

Only `messaging/invalid-registration-token` and
`messaging/registration-token-not-registered` trigger token cleanup. Cleanup is
transactional and conditional on the rejected token still being current.
It never changes ownership or primary selection. Temporary and ambiguous
payload errors preserve tokens. Logs do not include tokens or raw SDK errors.

The service returns an explicit `sent`, `skipped` or `failed` status and logs
failures without throwing into already committed business operations. This is
not a delivery-retry queue. Transactions does not yet exist: connecting this
service after a successful transfer commit remains pending.

### Security Rules and verification

[`firestore.rules`](firestore.rules) denies all direct client reads and writes,
including devices, settings and installation ownership. Admin SDK operations
are authorized by the callable/service checks. These are prototype rules that
need review before production, especially when adding other client data access.

Requirements: Node.js 24, Firebase CLI and Java 21 or later for the current
emulators. Install backend dependencies using `npm --prefix functions ci`.

Run from the repository root:

```sh
npm run lint
npm run build
npm test
npm run test:integration
```

The root build, lint and unit-test scripts delegate to the Functions codebase.
Unit tests use Node's built-in test runner; Zod is the only added dependency.
Integration tests start Auth, Firestore and Functions emulators against the
isolated `demo-banking-devices` project, invoke the Callable HTTP protocol and
assert final Firestore state, concurrency and direct-access denial. They refuse
to run without emulator environment variables and a demo project ID.

FCM transport is injected in tests; no real push messages are sent. Remote
Firestore provisioning, rule deployment and live-device delivery are not
validated by emulator tests. No Firebase Authentication provider configuration
is changed.
