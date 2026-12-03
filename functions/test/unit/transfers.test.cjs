const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {test, mock} = require("node:test");
const {Timestamp} = require("firebase-admin/firestore");
const {logger} = require("firebase-functions");
const {authenticatedCallable} = require("../../lib/shared/callable");
const {toCents, fromCents} = require("../../lib/modules/transfers/money");
const {
  createTransferSchema,
} = require("../../lib/modules/transfers/schemas/transfer-schemas");
const {
  TransferService,
} = require("../../lib/modules/transfers/services/transfer-service");

const destinationAccountNumber = "0000000002";
const input = () => ({
  sourceAccountId: "source",
  destinationAccountNumber,
  amount: 1.1,
  description: "Test payment",
  requestId: randomUUID(),
});
const account = (balance = 10) => ({
  status: "active", currency: "GTQ", accountType: "savings", balance,
});
const destination = (ownerUid = "recipient", accountId = "destination") => ({
  path: `users/${ownerUid}/accounts/${accountId}`,
  accountId,
  ownerUid,
  data: {...account(), accountNumber: destinationAccountNumber},
});
const beneficiary = () => ({
  accountNumber: destinationAccountNumber,
  accountNumberMasked: "****0002",
  holderName: "Test Recipient",
  accountType: "savings",
  currency: "GTQ",
  createdAt: Timestamp.now(),
});

function storedRequest(data = input()) {
  return {
    payload: {
      sourceAccountId: data.sourceAccountId,
      destinationAccountNumber: data.destinationAccountNumber,
      amountCents: toCents(data.amount),
      description: data.description,
    },
    result: {
      success: true, transferId: randomUUID(), amount: data.amount,
      currency: "GTQ", status: "completed",
    },
    createdAt: Timestamp.now(),
  };
}

function setup({request = null, state = {}, matches, authError} = {}) {
  const transaction = {
    request: null,
    source: account(),
    destinations: [destination()],
    beneficiary: beneficiary(),
    complete: mock.fn(),
    ...state,
  };
  const repository = {
    findRequest: mock.fn(async () => request),
    findDestination: mock.fn(async () => matches ?? [destination()]),
    runTransaction: mock.fn(async (_uid, _input, operation) =>
      operation(transaction)),
  };
  const auth = {
    getUser: mock.fn(async () => {
      if (authError) throw authError;
      return {disabled: false};
    }),
  };
  const service = new TransferService(repository, auth);
  return {service, repository, transaction, auth};
}

test("money conversion preserves valid cents without rounding invalid fractions", () => {
  for (const [gtq, cents] of [[0, 0], [0.01, 1], [1.1, 110], [19.99, 1999]]) {
    assert.equal(toCents(gtq), cents);
    assert.equal(fromCents(cents), gtq);
  }
  for (const value of [
    NaN, Infinity, -Infinity, -1, 0.001, 1.005, 0.1 + 0.2,
    "1.00", null, undefined, Number.MAX_SAFE_INTEGER,
  ]) {
    assert.equal(toCents(value), null, String(value));
  }
  assert.equal(fromCents(Number.MAX_SAFE_INTEGER + 1), null);
  assert.equal(fromCents(-1), null);
  assert.equal(fromCents(1.5), null);
  assert.equal(fromCents(9007199254740991), null);
});

test("request validation is strict and normalizes only allowed whitespace", () => {
  const data = input();
  assert.deepEqual(createTransferSchema.parse({
    ...data,
    destinationAccountNumber: ` ${destinationAccountNumber} `,
    description: " Test payment ",
  }), data);
  for (const invalid of [
    null, [], {}, {...data, uid: "forged"}, {...data, balance: 100},
    {...data, currency: "USD"}, {...data, sourceAccountId: "../source"},
    {...data, sourceAccountId: "a\\b"}, {...data, sourceAccountId: "."},
    {...data, sourceAccountId: ".."}, {...data, sourceAccountId: "__name__"},
    {...data, sourceAccountId: "x".repeat(1501)},
    {...data, destinationAccountNumber: "１２３４５６７８９０"},
    {...data, amount: 0}, {...data, amount: -1}, {...data, amount: 0.001},
    {...data, amount: "1"}, {...data, amount: NaN},
    {...data, amount: Infinity}, {...data, description: "   "},
    {...data, description: "x".repeat(151)}, {...data, requestId: "bad"},
  ]) {
    assert.equal(createTransferSchema.safeParse(invalid).success, false);
  }
});

test("completed replay ignores current account, balance and Auth state", async () => {
  const data = input();
  const request = storedRequest(data);
  const {service, repository, auth} = setup({request});
  assert.deepEqual(await service.createTransfer("sender", data), request.result);
  assert.equal(repository.findDestination.mock.callCount(), 0);
  assert.equal(repository.runTransaction.mock.callCount(), 0);
  assert.equal(auth.getUser.mock.callCount(), 0);

  for (const changed of [
    {sourceAccountId: "other"}, {destinationAccountNumber: "0000000003"},
    {amount: 2}, {description: "Other payment"},
  ]) {
    await assert.rejects(service.createTransfer("sender", {...data, ...changed}),
      (error) => {
        assert.equal(error.code, "failed-precondition");
        assert.deepEqual(error.details, {reason: "REQUEST_ID_CONFLICT"});
        return true;
      });
  }
});

test("transactional replay wins over stale preflight and schedules no writes", async () => {
  const data = input();
  const request = storedRequest(data);
  const {service, transaction} = setup({state: {request, source: null}});
  assert.deepEqual(await service.createTransfer("sender", data), request.result);
  assert.equal(transaction.complete.mock.callCount(), 0);
});

test("a commit during a failing preflight can still be replayed", async () => {
  const data = input();
  const request = storedRequest(data);
  const {service, repository} = setup({matches: []});
  let reads = 0;
  repository.findRequest = mock.fn(async () => ++reads === 1 ? null : request);
  assert.deepEqual(await service.createTransfer("sender", data), request.result);
  assert.equal(repository.runTransaction.mock.callCount(), 0);
});

test("source, destination and beneficiary are revalidated before writing", async () => {
  const cases = [
    [{source: null}, "not-found"],
    [{source: {...account(), status: "inactive"}}, "not-found"],
    [{source: {...account(), currency: "USD"}}, "not-found"],
    [{source: {...account(), accountType: "other"}}, "not-found"],
    [{source: account(-1)}, "failed-precondition"],
    [{source: account(NaN)}, "failed-precondition"],
    [{source: account(1.001)}, "failed-precondition"],
    [{destinations: []}, "not-found"],
    [{destinations: [destination(), destination()]}, "failed-precondition"],
    [{destinations: [{...destination(), ownerUid: null}]}, "failed-precondition"],
    [{destinations: [destination("different")]}, "failed-precondition"],
    [{destinations: [destination("recipient", "different")]}, "failed-precondition"],
    [{destinations: [{...destination(), data: account(Infinity)}]},
      "failed-precondition"],
    [{beneficiary: null}, "failed-precondition"],
    [{beneficiary: {...beneficiary(), accountNumber: "0000000003"}},
      "failed-precondition"],
    [{beneficiary: {...beneficiary(), accountNumberMasked: "****9999"}},
      "failed-precondition"],
  ];
  for (const [state, code] of cases) {
    const {service, transaction} = setup({state});
    await assert.rejects(service.createTransfer("sender", input()), {code});
    assert.equal(transaction.complete.mock.callCount(), 0);
  }
});

test("insufficient funds and overflow never schedule writes", async () => {
  const insufficient = setup({state: {source: account(1)}});
  await assert.rejects(insufficient.service.createTransfer("sender", input()),
    (error) => {
      assert.deepEqual(error.details, {reason: "INSUFFICIENT_FUNDS"});
      return true;
    });
  assert.equal(insufficient.transaction.complete.mock.callCount(), 0);

  const overflow = setup({state: {
    destinations: [{...destination(), data: account(90071992547409.9)}],
  }});
  await assert.rejects(overflow.service.createTransfer("sender", input()),
    {code: "failed-precondition"});
  assert.equal(overflow.transaction.complete.mock.callCount(), 0);
});

test("same account is rejected and own destinations skip Auth and beneficiaries", async () => {
  const own = destination("sender");
  const transfer = setup({
    matches: [own], state: {destinations: [own], beneficiary: null},
  });
  const result = await transfer.service.createTransfer("sender", input());
  assert.equal(result.success, true);
  assert.equal(transfer.auth.getUser.mock.callCount(), 0);
  assert.equal(transfer.transaction.complete.mock.callCount(), 1);
  const write = transfer.transaction.complete.mock.calls[0].arguments[0];
  assert.equal(write.sourceBalance, 8.9);
  assert.equal(write.destinationBalance, 11.1);
  assert.deepEqual(Object.keys(result).sort(),
    ["success", "transferId", "amount", "currency", "status"].sort());

  const same = destination("sender", "source");
  const rejected = setup({matches: [same], state: {destinations: [same]}});
  await assert.rejects(rejected.service.createTransfer("sender", input()),
    (error) => {
      assert.deepEqual(error.details, {reason: "SAME_ACCOUNT"});
      return true;
    });
  assert.equal(rejected.transaction.complete.mock.callCount(), 0);
});

test("missing and disabled owners are unavailable, operational failures stay errors", async (t) => {
  const {service, auth} = setup();
  auth.getUser = mock.fn(async () => ({disabled: true}));
  await assert.rejects(service.createTransfer("sender", input()),
    {code: "not-found"});
  const missing = setup({authError: {code: "auth/user-not-found"}});
  await assert.rejects(missing.service.createTransfer("sender", input()),
    {code: "not-found"});

  const log = t.mock.method(logger, "error", () => {});
  const operational = setup({authError: new Error("private SDK response")});
  const callable = authenticatedCallable(createTransferSchema,
    (uid, data) => operational.service.createTransfer(uid, data));
  await assert.rejects(callable.run({auth: {uid: "sender"}, data: input()}),
    {code: "internal", message: "Operation failed."});
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /private SDK response/);
});

test("persistence failure does not return a successful result", async () => {
  const {service, repository} = setup();
  repository.runTransaction = async () => { throw new Error("write failed"); };
  await assert.rejects(service.createTransfer("sender", input()),
    {message: "write failed"});
});

test("malformed idempotency records fail explicitly without touching accounts", async (t) => {
  const data = input();
  const log = t.mock.method(logger, "error", () => {});
  const record = storedRequest(data);
  record.result.amount = 99;
  const {service, repository} = setup({request: record});
  const callable = authenticatedCallable(createTransferSchema,
    (uid, request) => service.createTransfer(uid, request));
  await assert.rejects(callable.run({auth: {uid: "sender"}, data}),
    {code: "internal", message: "Operation failed."});
  assert.equal(repository.findDestination.mock.callCount(), 0);
  assert.equal(repository.runTransaction.mock.callCount(), 0);
  assert.equal(log.mock.callCount(), 1);
});
