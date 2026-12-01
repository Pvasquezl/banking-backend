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
