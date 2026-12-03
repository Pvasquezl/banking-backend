const assert = require("node:assert/strict");
const {randomInt, randomUUID} = require("node:crypto");
const {after, test} = require("node:test");
const {getAuth} = require("firebase-admin/auth");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getFirestore, Timestamp} = require("firebase-admin/firestore");

const projectId = process.env.GCLOUD_PROJECT;
assert.ok(projectId?.startsWith("demo-"), "Tests require a demo project");
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, "Firestore emulator is required");
assert.ok(process.env.FIREBASE_AUTH_EMULATOR_HOST, "Auth emulator is required");

const app = initializeApp({projectId}, "beneficiaries-integration");
const db = getFirestore(app);
const auth = getAuth(app);
const callableBase = `http://127.0.0.1:5001/${projectId}/us-central1`;

after(async () => {
  await db.terminate();
  await deleteApp(app);
});

function newAccountNumber() {
  return String(randomInt(0, 10_000_000_000)).padStart(10, "0");
}

async function createUser() {
  const response = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}` +
    "/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key",
    {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({returnSecureToken: true}),
    },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(typeof body.idToken, "string");
  assert.equal(typeof body.localId, "string");
  return {uid: body.localId, token: body.idToken};
}

async function invoke(identity, data) {
  const headers = {"content-type": "application/json"};
  if (identity) headers.authorization = `Bearer ${identity.token}`;
  const response = await fetch(`${callableBase}/addBeneficiary`, {
    method: "POST",
    headers,
    body: JSON.stringify({data}),
  });
  const body = await response.json();
  if (body.error) {
    const error = new Error(body.error.message);
    error.status = body.error.status;
    error.details = body.error.details;
    throw error;
  }
  assert.equal(response.status, 200);
  return body.result;
}

function accountData(accountNumber, overrides = {}) {
  return {
    accountNumber,
    accountNumberMasked: `****${accountNumber.slice(-4)}`,
    accountType: "savings",
    status: "active",
    currency: "GTQ",
    balance: 50000,
    ...overrides,
  };
}

async function seedAccount({
  accountNumber = newAccountNumber(),
  ownerUid,
  accountId = randomUUID(),
  profile = {firstName: "Ada", lastName: "Lovelace"},
  account = {},
  profilePath = true,
}) {
  if (profilePath) {
    await db.doc(`users/${ownerUid}`).set(profile);
  }
  const ref = db.doc(`users/${ownerUid}/accounts/${accountId}`);
  await ref.set(accountData(accountNumber, account));
  return {accountNumber, accountId, ref};
}

async function fixture(options = {}) {
  const requester = options.requester ?? await createUser();
  const owner = options.owner ?? await createUser();
  const seeded = await seedAccount({
    ownerUid: owner.uid,
    ...options,
  });
  return {requester, owner, ...seeded};
}

test("all active GTQ account types can be added without exposing private fields", async () => {
  for (const accountType of ["monetary", "savings", "card"]) {
    const {requester, accountNumber} = await fixture({
      account: {accountType},
    });
    const result = await invoke(requester, {accountNumber});
    assert.deepEqual(result, {
      success: true,
      beneficiary: {
        accountNumber,
        accountNumberMasked: `****${accountNumber.slice(-4)}`,
        holderName: "Ada Lovelace",
        accountType,
        currency: "GTQ",
      },
    });
    assert.doesNotMatch(JSON.stringify(result), /balance|50000|uid|email/);
  }
});

test("callable requires authentication and a strict ten-digit request", async () => {
  const requester = await createUser();
  await assert.rejects(invoke(null, {accountNumber: newAccountNumber()}), {
    status: "UNAUTHENTICATED",
  });
  for (const data of [
    null, [], {}, {accountNumber: "123"}, {accountNumber: "123456789A"},
    {accountNumber: newAccountNumber(), uid: requester.uid},
  ]) {
    await assert.rejects(invoke(requester, data), {
      status: "INVALID_ARGUMENT",
    });
  }
  const {owner, accountNumber} = await fixture({requester});
  const result = await invoke(requester, {
    accountNumber: ` ${accountNumber} `,
  });
  assert.equal(result.beneficiary.accountNumber, accountNumber);
  assert.notEqual(owner.uid, requester.uid);
});

test("missing, ineligible, malformed and self-owned accounts are rejected", async () => {
  const requester = await createUser();
  await assert.rejects(invoke(requester, {accountNumber: newAccountNumber()}), {
    status: "NOT_FOUND",
  });

  const ownAccount = await seedAccount({ownerUid: requester.uid});
  await assert.rejects(invoke(requester, {
    accountNumber: ownAccount.accountNumber,
  }), {status: "FAILED_PRECONDITION"});

  for (const overrides of [
    {account: {status: "inactive"}},
    {account: {currency: "USD"}},
    {account: {accountType: "unsupported"}},
    {account: {accountNumberMasked: "****9999"}},
    {profile: {firstName: " ", lastName: "Lovelace"}},
    {profilePath: false},
  ]) {
    const target = await fixture({requester, ...overrides});
    await assert.rejects(invoke(requester, {
      accountNumber: target.accountNumber,
    }), {status: "NOT_FOUND"});
  }
});

test("duplicate numbers and account paths outside users are rejected", async () => {
  const requester = await createUser();
  const firstOwner = await createUser();
  const duplicateNumber = newAccountNumber();
  await seedAccount({ownerUid: firstOwner.uid, accountNumber: duplicateNumber});
  const secondOwner = await createUser();
  await seedAccount({ownerUid: secondOwner.uid, accountNumber: duplicateNumber});
  await assert.rejects(invoke(requester, {
    accountNumber: duplicateNumber,
  }), {status: "FAILED_PRECONDITION"});

  const unexpectedNumber = newAccountNumber();
  const externalOwner = await createUser();
  await db.doc(`externalUsers/${externalOwner.uid}`).set({
    firstName: "Grace", lastName: "Hopper",
  });
  await db.doc(
    `externalUsers/${externalOwner.uid}/accounts/${randomUUID()}`,
  ).set(accountData(unexpectedNumber));
  await assert.rejects(invoke(requester, {
    accountNumber: unexpectedNumber,
  }), {status: "FAILED_PRECONDITION"});
});

test("missing and disabled Firebase Authentication owners are not found", async () => {
  const requester = await createUser();
  const missingUid = `missing-${randomUUID()}`;
  const missing = await seedAccount({ownerUid: missingUid});
  await assert.rejects(invoke(requester, {
    accountNumber: missing.accountNumber,
  }), {status: "NOT_FOUND"});

  const disabledOwner = await createUser();
  const disabled = await seedAccount({ownerUid: disabledOwner.uid});
  await auth.updateUser(disabledOwner.uid, {disabled: true});
  await assert.rejects(invoke(requester, {
    accountNumber: disabled.accountNumber,
  }), {status: "NOT_FOUND"});
});

test("registration is idempotent, preserves createdAt and refreshes changed details", async () => {
  const target = await fixture();
  const {requester, owner, accountNumber} = target;
  const beneficiaryRef = db.doc(
    `users/${requester.uid}/beneficiaries/${accountNumber}`,
  );

  const first = await invoke(requester, {accountNumber});
  assert.equal(first.success, true);
  const firstDocument = await beneficiaryRef.get();
  const firstUpdateTime = firstDocument.updateTime;
  const firstCreatedAt = firstDocument.get("createdAt");
  assert.ok(firstCreatedAt instanceof Timestamp);

  await invoke(requester, {accountNumber});
  const repeatedDocument = await beneficiaryRef.get();
  assert.deepEqual(repeatedDocument.updateTime, firstUpdateTime);
  assert.deepEqual(repeatedDocument.get("createdAt"), firstCreatedAt);

  await db.doc(`users/${owner.uid}`).update({
    firstName: "Augusta",
    lastName: "Lovelace",
  });
  await db.doc(`users/${owner.uid}/accounts/${target.accountId}`).update({
    accountType: "monetary",
  });
  const refreshed = await invoke(requester, {accountNumber});
  assert.equal(refreshed.beneficiary.holderName, "Augusta Lovelace");
  assert.equal(refreshed.beneficiary.accountType, "monetary");
  assert.deepEqual(
    (await beneficiaryRef.get()).get("createdAt"),
    firstCreatedAt,
  );
});

test("concurrent calls create one beneficiary and inconsistent documents are rejected", async () => {
  const {requester, accountNumber} = await fixture();
  const outcomes = await Promise.all([
    invoke(requester, {accountNumber}),
    invoke(requester, {accountNumber}),
  ]);
  assert.ok(outcomes.every((outcome) => outcome.success));
  assert.equal(
    (await db.collection(`users/${requester.uid}/beneficiaries`).get()).size,
    1,
  );

  const corruptTarget = await fixture({requester});
  const corruptRef = db.doc(
    `users/${requester.uid}/beneficiaries/${corruptTarget.accountNumber}`,
  );
  await corruptRef.set({
    accountNumber: corruptTarget.accountNumber,
    accountNumberMasked: "****0000",
    holderName: "Invalid",
    accountType: "savings",
    currency: "GTQ",
  });
  const before = await corruptRef.get();
  await assert.rejects(invoke(requester, {
    accountNumber: corruptTarget.accountNumber,
  }), {status: "FAILED_PRECONDITION"});
  assert.deepEqual((await corruptRef.get()).data(), before.data());
});

test("account, balance and transaction data are not changed", async () => {
  const target = await fixture();
  const accountBefore = (await target.ref.get()).data();
  await invoke(target.requester, {accountNumber: target.accountNumber});
  assert.deepEqual((await target.ref.get()).data(), accountBefore);
  assert.equal(
    (await db.collection(`users/${target.requester.uid}/transactions`).get()).size,
    0,
  );
});
