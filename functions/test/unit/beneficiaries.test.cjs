const assert = require("node:assert/strict");
const {test, mock} = require("node:test");
const {Timestamp} = require("firebase-admin/firestore");
const {authenticatedCallable} = require("../../lib/shared/callable");
const {
  addBeneficiarySchema,
} = require("../../lib/modules/beneficiaries/schemas/beneficiary-schemas");
const {
  BeneficiaryService,
} = require("../../lib/modules/beneficiaries/services/beneficiary-service");

const accountNumber = "0000004521";

function account(overrides = {}) {
  return {
    accountNumber,
    accountNumberMasked: "****4521",
    accountType: "savings",
    status: "active",
    currency: "GTQ",
    ...overrides,
  };
}

function transactionState(overrides = {}) {
  return {
    accounts: [{ownerUid: "account-owner", data: account()}],
    profile: {firstName: "Ada", lastName: "Lovelace"},
    beneficiary: null,
    saveBeneficiary: mock.fn(),
    ...overrides,
  };
}

function serviceWith({
  initialAccount = account(),
  state = transactionState(),
  ownerUid = "account-owner",
  authError,
  disabled = false,
} = {}) {
  const repository = {
    findAccountsByNumber: mock.fn(async () => [{
      ownerUid, data: initialAccount,
    }]),
    runTransaction: mock.fn(async (_uid, _number, operation) =>
      operation(state)),
  };
  const auth = {
    getUser: mock.fn(async () => {
      if (authError) throw authError;
      return {disabled};
    }),
  };
  return {
    service: new BeneficiaryService(repository, auth),
    repository,
    auth,
    state,
  };
}

test("request schema trims outer whitespace and preserves leading zeroes", () => {
  assert.deepEqual(addBeneficiarySchema.parse({
    accountNumber: " 0000004521 ",
  }), {accountNumber});

  for (const input of [
    null, [], {}, {accountNumber: 123}, {accountNumber, uid: "untrusted"},
    {accountNumber: "000004521"}, {accountNumber: "000000452A"},
    {accountNumber: "0000004521 " + "x"},
  ]) {
    assert.equal(addBeneficiarySchema.safeParse(input).success, false);
  }
});

test("registration returns only public details and writes one beneficiary", async () => {
  const {service, repository, auth, state} = serviceWith();
  const result = await service.addBeneficiary("requester", {accountNumber});

  assert.deepEqual(result, {
    success: true,
    beneficiary: {
      accountNumber,
      accountNumberMasked: "****4521",
      holderName: "Ada Lovelace",
      accountType: "savings",
      currency: "GTQ",
    },
  });
  assert.equal(auth.getUser.mock.calls[0].arguments[0], "account-owner");
  assert.equal(repository.runTransaction.mock.callCount(), 1);
  assert.deepEqual(
    repository.runTransaction.mock.calls[0].arguments.slice(0, 2),
    ["requester", accountNumber],
  );
  assert.deepEqual(
    state.saveBeneficiary.mock.calls[0].arguments,
    [result.beneficiary, true],
  );
  assert.equal(state.saveBeneficiary.mock.callCount(), 1);
});

test("own and ineligible accounts are rejected without writes", async () => {
  const own = serviceWith({ownerUid: "requester"});
  await assert.rejects(
    own.service.addBeneficiary("requester", {accountNumber}),
    {code: "failed-precondition"},
  );
  assert.equal(own.auth.getUser.mock.callCount(), 0);

  for (const invalidAccount of [
    account({status: "inactive"}),
    account({currency: "USD"}),
    account({accountType: "unsupported"}),
    account({accountNumberMasked: "****9999"}),
  ]) {
    const setup = serviceWith({initialAccount: invalidAccount});
    await assert.rejects(
      setup.service.addBeneficiary("requester", {accountNumber}),
      {code: "not-found"},
    );
    assert.equal(setup.repository.runTransaction.mock.callCount(), 0);
  }
});

test("transaction revalidation rejects a destination that became ineligible", async () => {
  const state = transactionState({
    accounts: [{ownerUid: "account-owner", data: account({status: "inactive"})}],
  });
  const {service} = serviceWith({state});
  await assert.rejects(
    service.addBeneficiary("requester", {accountNumber}),
    {code: "not-found"},
  );
  assert.equal(state.saveBeneficiary.mock.callCount(), 0);
});

test("existing beneficiaries are validated and updated only when details change", async () => {
  const createdAt = new Timestamp(10, 0);
  const existing = {
    accountNumber,
    accountNumberMasked: "****4521",
    holderName: "Ada Lovelace",
    accountType: "savings",
    currency: "GTQ",
    createdAt,
  };
  const state = transactionState({beneficiary: existing});
  const {service} = serviceWith({state});
  await service.addBeneficiary("requester", {accountNumber});
  assert.equal(state.saveBeneficiary.mock.callCount(), 0);

  state.profile = {firstName: "Augusta", lastName: "Lovelace"};
  const updated = await service.addBeneficiary("requester", {accountNumber});
  assert.equal(updated.beneficiary.holderName, "Augusta Lovelace");
  assert.equal(state.saveBeneficiary.mock.callCount(), 1);
  assert.deepEqual(state.saveBeneficiary.mock.calls[0].arguments, [
    {
      accountNumber,
      accountNumberMasked: "****4521",
      holderName: "Augusta Lovelace",
      accountType: "savings",
      currency: "GTQ",
    },
    false,
  ]);
  assert.equal(existing.createdAt, createdAt);
});

test("missing and disabled account owners map to not-found", async () => {
  const missing = serviceWith({
    authError: Object.assign(new Error("private auth detail"), {
      code: "auth/user-not-found",
    }),
  });
  await assert.rejects(
    missing.service.addBeneficiary("requester", {accountNumber}),
    {code: "not-found"},
  );

  const disabled = serviceWith({disabled: true});
  await assert.rejects(
    disabled.service.addBeneficiary("requester", {accountNumber}),
    {code: "not-found"},
  );
});

test("operational Authentication errors are sanitized by the shared callable", async (t) => {
  const log = t.mock.method(require("firebase-functions").logger, "error", () => {});
  const authError = Object.assign(new Error("private auth response"), {
    code: "auth/network-request-failed",
  });
  const {service} = serviceWith({authError});
  const callable = authenticatedCallable(
    addBeneficiarySchema,
    (uid, input) => service.addBeneficiary(uid, input),
  );

  await assert.rejects(callable.run({
    auth: {uid: "requester"},
    data: {accountNumber},
  }), (error) => {
    assert.equal(error.code, "internal");
    assert.equal(error.message, "Operation failed.");
    assert.equal(error.details, undefined);
    return true;
  });
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /private auth response/);
});

test("inconsistent existing beneficiary data is rejected without repair", async () => {
  const state = transactionState({
    beneficiary: {
      accountNumber,
      accountNumberMasked: "****4521",
      holderName: "Ada Lovelace",
      accountType: "savings",
      currency: "GTQ",
    },
  });
  const {service} = serviceWith({state});
  await assert.rejects(
    service.addBeneficiary("requester", {accountNumber}),
    {code: "failed-precondition"},
  );
  assert.equal(state.saveBeneficiary.mock.callCount(), 0);
});
