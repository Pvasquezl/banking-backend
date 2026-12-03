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

## Financial assistant (stage 2 backend)

`financialAssistant` is an authenticated v2 callable in `us-central1`. It offers
general financial education in Spanish or English and reads the authenticated
user's active accounts and balances through manual `getAccounts` function calling.
It cannot access movements, spending, beneficiaries or banking operations, and
cannot execute transfers. It never writes Firestore. No Flutter changes,
feature flags, version negotiation or additional endpoints are included.

The exact request is:

```json
{
  "message": "How can I start saving?",
  "locale": "en",
  "history": [
    {"role": "user", "text": "What is a budget?"},
    {"role": "assistant", "text": "A plan for your income and expenses."}
  ]
}
```

All three fields are required; send `history: []` for a new conversation.
The root and every history entry reject extra fields. No UID, system prompt,
model, tools or generation configuration is accepted from clients.

| Field | Limit after surrounding whitespace is trimmed |
| --- | --- |
| `message` | String, 1-1000 characters |
| `locale` | Exactly `es` or `en` |
| `history` | At most 12 entries |
| `history[].role` | Exactly `user` or `assistant` |
| `history[].text` | String, 1-4000 characters |
| `message` plus all history texts | At most 12000 characters |

Character counts use JavaScript UTF-16 string length. History is untrusted;
its order and repeated messages are preserved, without truncation, deduplication
or role-alternation requirements. The client must exclude the current message
from history. The backend appends it exactly once and maps `assistant` to the
provider's `model` role. Every request builds a fresh context. A reused SDK client
has no conversation state; there are no shared chats, conversation IDs, message
caches or persisted conversations.

An educational successful response remains:

```json
{
  "success": true,
  "message": "Start with a small, regular savings goal.",
  "components": []
}
```

The trimmed response must contain 1-4000 characters. Components contain zero or
one strictly validated `balance_summary` or `account_list`.
Blocked, empty, non-text, incomplete, token-limited or oversized responses are
errors, never partial successes. Internal thoughts, signatures and raw SDK
responses are not returned. The server owns the system instruction and language
selection; it prohibits invented user finances, claims of completed operations,
requests for credentials or full card numbers, certified-advisor claims and
guaranteed returns. History cannot supply current balances or authorization.

### Internal tool and verified components

The only declaration is `getAccounts`. Its strict arguments are:

```json
{
  "name": "getAccounts",
  "parametersJsonSchema": {
    "type": "object",
    "properties": {
      "accountType": {"type": "string", "enum": ["monetary", "savings", "card"]},
      "currency": {"type": "string", "enum": ["GTQ", "USD"]},
      "presentation": {
        "type": "string",
        "enum": ["balance_summary", "account_list"]
      }
    },
    "required": ["presentation"],
    "additionalProperties": false
  }
}
```

`presentation` is internal and mandatory, not a new public request field.
Missing arguments, `{}`, unknown tools, UID, account IDs, paths and extra fields
are rejected before reading. Presentation alone selects the component:
`balance_summary` for balances/totals and `account_list` for listing/identifying.
It does not alter the query; the optional type/currency filters do.

The repository reads only `users/{authenticatedUid}/accounts`, with
`status == active` and optional equality filters applied before `limit(51)`.
It explicitly selects status for validation and the six projection fields below.
51 matches produce `resource-exhausted`, not a partial result. No new collections,
rules or indexes are needed under default single-field equality indexes.
Production index exemptions have not been remotely verified.

Accounts require a trimmed nonempty name of at most 100 characters, an approved
type/currency, exactly four asterisks and four ASCII digits, an explicit boolean
`isPrimary`, and a finite nonnegative balance exactly representable in safe cents.
Missing fields are errors, never defaults. The local Flutter Home model confirms
`name` and `isPrimary`; its permissive missing-boolean default is not used here.
`isPrimary` describes an account, not a device. Card balances do not imply debt,
credit limits or available credit.

Calculations reuse the existing monetary helpers without changing Transfers.
Cent sums and conversion back to currency units must preserve every cent.
Totals are separated by currency and cover exactly the filtered accounts.
The internal function result includes the applied filters for Gemini; the public
response does not add filters or other fields.

Example filtered balance summary:

```json
{
  "success": true,
  "message": "El total de las cuentas de ahorro consultadas es Q150.25.",
  "components": [{
    "type": "balance_summary",
    "data": {
      "totals": [{"currency": "GTQ", "totalBalance": 150.25}],
      "accounts": [{
        "name": "Ahorro",
        "accountType": "savings",
        "accountNumberMasked": "****1234",
        "currency": "GTQ",
        "balance": 150.25,
        "isPrimary": true
      }]
    }
  }]
}
```

Example unfiltered account list:

```json
{
  "success": true,
  "message": "Estas son tus cuentas activas.",
  "components": [{
    "type": "account_list",
    "data": {
      "accounts": [{
        "name": "Monetaria",
        "accountType": "monetary",
        "accountNumberMasked": "****5678",
        "currency": "USD",
        "balance": 20,
        "isPrimary": false
      }]
    }
  }]
}
```

Examples use fictitious data. Backend projections, not Gemini-generated numbers,
build the components in deterministic order. Empty reads retain the selected
component with `accounts: []` and, for summaries, `totals: []`; after validating
the final model response the backend supplies a localized no-matches notice.
No currencies or zero totals are invented for absent accounts.

### Provider and configuration

The only new direct dependency is `@google/genai`, pinned to `3.7.0` (Node 22+;
this backend uses Node 24). It uses Gemini Developer API, explicitly `v1`,
`models.generateContent`, and `GEMINI_MODEL` as a backend-only Firebase string
parameter with default `gemini-3.8-flash`. Parameter values are resolved by the
Firebase CLI during deployment; the SDK client is created lazily after validation.
There is no fallback to another model or API.

One candidate, `maxOutputTokens: 1024`, `thinkingLevel: LOW`,
`includeThoughts: false`, `automaticContinuation: false`, `store: false`,
and `retryOptions: {attempts: 1}` are explicitly configured.
`automaticFunctionCalling: {disable: true}` is explicit. `temperature`, `topP`
and `topK` are not set; no streaming is enabled.

The backend permits at most two generations and one tool execution. The first
uses `AUTO`; the second uses `NONE`, rejecting any new call without execution.
Multiple calls are rejected before reading any account. The original
`candidate.content` is appended intact before a user-role FunctionResponse,
preserving part order, signatures, metadata and the original call ID.
Thoughts/signatures never enter the public response or Flutter history.

A request-local monotonic deadline of 40 seconds covers both generations,
Firestore waiting and response construction. Each HTTP timeout uses the remaining
budget and the same application cancellation signal. The callable timeout is
50 seconds; Flutter must subsequently use 60 seconds. Cancellation remains active
while the SDK reads the body, and timers/listeners are released on completion.
There are no application retries, automatic SDK tool calls or continuations.

**Firestore limitation:** `Query.get()` has no public cancellation signal and
may retry internally. At the logical deadline the application stops waiting,
aborts Gemini, ignores late read values/rejections and does not start another
generation or deliver late components. It does not guarantee physical RPC
cancellation and does not change shared Firestore settings or use private APIs.
Cancellation also cannot guarantee the provider stops processing or billing.

The installed SDK types and simulated transport tests verify v1 serialization
and bounded manual cycles, not live Function Calling acceptance. Stage 1 was
reported as successfully tested against Gemini; a real stage 2 Function Calling
test is still pending separate authorization. See the official
[SDK](https://googleapis.github.io/js-genai/release_docs/index.html),
[versioned source](https://github.com/googleapis/js-genai/tree/v3.7.0), and
[model documentation](https://aistudio.google.com/docs/models/gemini-3.8-flash).

### Secrets and manual setup

The owner must create and restrict a Gemini API key separately, verify model
access and quotas, and configure billing/budget alerts. Do not paste the key
into code, Flutter, command arguments, logs or chat. Store it interactively:

```powershell
firebase functions:secrets:set GEMINI_API_KEY --project <PROJECT_ID>
```

`defineSecret("GEMINI_API_KEY")` is bound exclusively to `financialAssistant`.
Its value is read only after authentication and Zod validation, never during
module evaluation. Other functions do not receive the secret. `GEMINI_MODEL`
may be set through backend Firebase parameter configuration; no model setting
is accepted from Flutter. Only Flash model identifiers are accepted.

For manual emulator use only, Firebase supports an unversioned
`functions/.secret.local`; it is already excluded by `functions/.gitignore`'s
`*.local` rule. No credential file is included or required by automated tests.
When changing a secret or backend parameter, explicitly redeploy only this
function after deployment authorization:

```powershell
firebase deploy --only functions:financialAssistant --project <PROJECT_ID>
```

These are instructions, not automatically executed actions.

### Errors, verification and pending protections

| Callable code | Meaning |
| --- | --- |
| `unauthenticated` | Firebase Authentication is missing |
| `invalid-argument` | Request shape, fields or limits are invalid |
| `resource-exhausted` | Provider quota / HTTP 429 or more than 50 matched accounts |
| `unavailable` | Temporary provider or network failure |
| `deadline-exceeded` | Provider/local timeout |
| `internal` | Invalid configuration/account data/tool call, blocked/incomplete output, unexpected failure |

Errors are sanitized `HttpsError`s, not `{success: false}` responses. Logs contain
only fixed event names and safe error categories, never UID, chat text, history,
responses, account data, credentials or original SDK errors. The shared callable
helper already supports its optional third options argument and is unchanged in
stage 2, as are other modules, region and global `maxInstances`.

Run `npm run build`, `npm run lint`, `npm test`, `npm run test:integration`
(JDK 21, demo project), and `git diff --check` from the root. Assistant unit and
in-process integration tests inject clients or intercept the real SDK's fetch
transport; all Gemini network access is blocked. They cover limits, malformed
requests, options, retryable failures, continuation, response-body timeouts,
thought exclusion, signed function turns, filtered totals, invalid arguments,
late read rejection handling and concurrent isolation. Emulator tests exercise
the actual owner-scoped repository with fictitious accounts. Existing regressions
still
exercise Devices, Beneficiaries and Transfers. There is no production mock mode.

This is a private prototype for fictitious data only. App Check, persistent
per-user quotas/rate limiting and abuse controls are pending before public
exposure. Authentication, request limits and `maxInstances` are not rate limits.
Budget alerts are not hard spending caps. `store: false` is not a guarantee of
zero provider retention; review terms and privacy before real data is considered.
Financial components have backend-verified provenance and arithmetic. The model's
free text is not an authoritative balance source and may still contain mistakes;
prompts and mocks cannot guarantee factual accuracy, language compliance or
resistance to prompt injection. History and account names remain untrusted.
Gemini must distinguish filtered subtotals from global totals and must not compare
currencies as equivalent. A later authorized live Function Calling test is needed.

**Flutter synchronization and activation pending:** earlier clients reject
nonempty components. Do not deploy this backend until the updated client is ready.
Flutter must accept the strict union above, render native verified components,
keep educational `[]` responses, and use a 60-second timeout. Keep text-only
history, request limits (including 4000 per historical text), and per-session
isolation/late-response guards. No Flutter files were modified, and no deployment
or real Gemini call was performed for this implementation.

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

## Transfers

`createTransfer` is an authenticated v2 callable for simulated GTQ funds.
Only this request shape is accepted:

```json
{
  "sourceAccountId": "account_001",
  "destinationAccountNumber": "1000000002",
  "amount": 500,
  "description": "Pago personal",
  "requestId": "550e8400-e29b-41d4-a716-446655440000"
}
```

The source ID must be a valid Firestore document ID without path separators.
The destination is exactly ten ASCII digits, with surrounding whitespace
trimmed. Description is trimmed and must contain 1-150 characters. Amount must
be a finite, positive GTQ number with at most two decimal places and safely
representable integer cents. No rounding of invalid input is performed.

The response contains no balances or recipient identifiers:

```json
{
  "success": true,
  "transferId": "ca335006-d77b-4bb7-ac4a-613b727ff575",
  "amount": 500,
  "currency": "GTQ",
  "status": "completed"
}
```

`transferId` is a server-generated UUID, not the client `requestId`. Both
accounts must be active, use GTQ and have type `monetary`, `savings` or `card`.
For this prototype, even `card.balance` is available money, not a credit line.
The source must belong to the authenticated user. Transfers between different
own accounts need no beneficiary; third-party destinations need a valid
existing beneficiary. Account lookup uses the same bounded collection-group
query and exact path validation as Beneficiaries.

### Atomic balances and idempotency

Calculations use integer cents internally. Existing `balance` fields remain
numbers in GTQ. Invalid balances, insufficient funds, unsafe totals and totals
that cannot be persisted without losing cents are rejected. Only `balance`
and `updatedAt` are updated on the two accounts; no migration is performed.

One Firestore transaction commits both balances, history and the idempotency
record. All reads and business validations occur before writes. Conflicting
transactions retry against the current balances, preventing overdrafts.
Destination Auth validation is outside the callback; the destination path and
UID must still match inside the transaction. Auth and Firestore cannot be
validated atomically together.

Internal record: `users/{uid}/transferRequests/{requestId}`:

```json
{
  "payload": {
    "sourceAccountId": "account_001",
    "destinationAccountNumber": "1000000002",
    "amountCents": 50000,
    "description": "Pago personal"
  },
  "result": {
    "success": true,
    "transferId": "ca335006-d77b-4bb7-ac4a-613b727ff575",
    "amount": 500,
    "currency": "GTQ",
    "status": "completed"
  },
  "createdAt": "<server Timestamp>"
}
```

Generate one `requestId` per user intention and reuse it for transport retries.
Normalized destination/description and integer cents define the payload.
A matching request returns its original result before mutable account/Auth
validations and is checked again inside the transaction. A different payload
using the same key is rejected. Do not delete these records if retries must
remain idempotent; no expiry or cleanup is implemented.

### History examples

All movement document IDs are server-generated UUIDs under each user's
`transactions` collection. The timestamps below are placeholders for Firestore
server Timestamp values, not strings stored by the backend.

Between own accounts, one movement under `users/{uid}/transactions/{id}`:

```json
{
  "type": "transfer",
  "status": "completed",
  "amount": 500,
  "currency": "GTQ",
  "description": "Pago personal",
  "fromAccountId": "account_001",
  "toAccountId": "account_002",
  "transferId": "ca335006-d77b-4bb7-ac4a-613b727ff575",
  "direction": "internal",
  "createdAt": "<server Timestamp>",
  "updatedAt": "<server Timestamp>"
}
```

For a third party, the sender's movement:

```json
{
  "type": "transfer",
  "status": "completed",
  "amount": 500,
  "currency": "GTQ",
  "description": "Pago personal",
  "fromAccountId": "account_001",
  "transferId": "ca335006-d77b-4bb7-ac4a-613b727ff575",
  "direction": "outgoing",
  "createdAt": "<server Timestamp>",
  "updatedAt": "<server Timestamp>"
}
```

The recipient's movement under their own `transactions` collection:

```json
{
  "type": "transfer",
  "status": "completed",
  "amount": 500,
  "currency": "GTQ",
  "description": "Pago personal",
  "toAccountId": "recipient_account_001",
  "transferId": "ca335006-d77b-4bb7-ac4a-613b727ff575",
  "direction": "incoming",
  "createdAt": "<server Timestamp>",
  "updatedAt": "<server Timestamp>"
}
```

No movement exposes another user's account ID or UID. These fields follow the
approved backend contract; compatibility with the actual Home parser remains
to be verified in the frontend repository. `direction` and `transferId` are
additive, and this work does not change Flutter.

### Transfer errors

| Code | Condition / `details.reason` |
| --- | --- |
| `unauthenticated` | Missing authenticated identity. |
| `invalid-argument` | Invalid request, amount, description, IDs or extra fields. |
| `not-found` | Source/destination unavailable or third-party Auth owner missing/disabled. |
| `failed-precondition` | Insufficient funds: `INSUFFICIENT_FUNDS`. |
| `failed-precondition` | Same source and destination: `SAME_ACCOUNT`. |
| `failed-precondition` | Missing/inconsistent beneficiary: `BENEFICIARY_REQUIRED`. |
| `failed-precondition` | Same request ID with another payload: `REQUEST_ID_CONFLICT`. |
| `failed-precondition` | Duplicate number, unexpected/changed destination path or invalid monetary data; no additional reason. |
| `unavailable` | Temporary SDK error as mapped by the shared callable wrapper. |
| `internal` | Unexpected failure, including malformed stored idempotency data; sanitized by the wrapper. |

### Preparing and testing transfers

Use fictitious data only. No account or profile is created by `createTransfer`.
In Firebase Console, manually prepare two enabled Auth users and their
`users/{uid}` profiles with `firstName` and `lastName`. Create two own accounts
and a recipient account under `users/{uid}/accounts/{accountId}`, with fields:

```json
{
  "accountNumber": "1000000002",
  "accountNumberMasked": "****0002",
  "accountType": "savings",
  "status": "active",
  "currency": "GTQ",
  "balance": 1000
}
```

Assign each account its own globally unique, stable, non-reusable number.
Invoke `addBeneficiary` while signed in as the sender before testing third-party
transfers. Then use the Firebase callable client SDK's `createTransfer`
operation with the exact request above. Do not send UID, balances or currency.
Verify both balances, the appropriate movement(s) and the request record from
the Console. Repeating the same request must not add another debit or movement.
Do not grant direct client write access to test this operation.

For local verification, run `npm run test:integration` with JDK 21+ in
`JAVA_HOME` and its `bin` first on `PATH`. The suite seeds isolated demo data,
uses Auth/Firestore/Functions emulators and includes existing regression tests.
Console data is not used by emulator tests. No new index is required beyond
the Beneficiaries `accounts.accountNumber` collection-group index.

This is a controlled, fictitious-money prototype. App Check and per-user rate
limits remain pending; `maxInstances` is not rate limiting. No fees, credit,
external bank integration, PIN/OTP or transfer reversal exists.
Descriptions appear in both users' history; do not put secrets in them.
Client access remains subject to existing rules, which are not changed here.

### Transfer notifications

After a new transfer between different users commits, `createTransfer` awaits
one best-effort attempt through `NotificationService.sendToPrimaryDevice`.
Only the recipient's eligible primary device is targeted. Own transfers,
rejected transfers and all idempotent replays do not send a notification.
Missing/inactive/unassociated primary devices or a missing token cause a skip,
never a fallback to secondary devices. FCM token rejections use the existing
conditional cleanup without changing device ownership or primary selection.

The notification-only payload is in Spanish, with no `data` fields:

```json
{
  "title": "Transferencia recibida",
  "body": "Has recibido Q250.00 en tu cuenta terminada en 0003."
}
```

The amount is formatted from confirmed integer cents with two decimal places;
the suffix comes from the destination number validated by the transaction.
No sender name, full account number, balance, description or internal ID is
included. The amount may be visible on a locked screen, an accepted limitation
for this fictitious-money prototype.

Only the outcome returned by the transaction attempt that finally commits
determines notification delivery. No FCM calls or external mutable flags are
used inside the callback, including on transaction retries. Internal delivery
metadata is neither returned to clients nor added to the idempotency record.
Notification failures, skips and unexpected exceptions preserve the original
successful response and never roll back balances or history.

There are no application-level delivery retries, triggers, queues, outbox,
notification history or additional collections. A process ending between
commit and delivery can lose the notification; neither delivery nor exactly
one FCM display is guaranteed. A replay will not try delivery again, even if a
previous notification was lost or failed. Automated notification tests inject
FCM fakes, while emulator callable tests use recipients without push targets;
no real notification is sent.

When deployment is explicitly approved, update only this callable:

```sh
firebase deploy --only functions:createTransfer
```

This implementation does not execute deployment or modify remote configuration.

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
or token is absent. There is no secondary-device fallback. Transfer text is
limited to the confirmed amount and account suffix approved for this prototype;
other sensitive financial or personal details are not included.

Only `messaging/invalid-registration-token` and
`messaging/registration-token-not-registered` trigger token cleanup. Cleanup is
transactional and conditional on the rejected token still being current.
It never changes ownership or primary selection. Temporary and ambiguous
payload errors preserve tokens. Logs do not include tokens or raw SDK errors.

The service returns an explicit `sent`, `skipped` or `failed` status and logs
failures without throwing into already committed business operations. This is
not a delivery-retry queue. `createTransfer` reuses it only after committing a
new transfer between different users.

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
