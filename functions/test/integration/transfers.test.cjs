const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {after, test} = require("node:test");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getAuth} = require("firebase-admin/auth");
const {getFirestore, Timestamp} = require("firebase-admin/firestore");
const {
  TransferRepository,
} = require("../../lib/modules/transfers/repositories/transfer-repository");
const {
  TransferService,
} = require("../../lib/modules/transfers/services/transfer-service");

const projectId = process.env.GCLOUD_PROJECT;
assert.ok(projectId?.startsWith("demo-"), "Tests require a demo project");
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, "Firestore emulator is required");
assert.ok(process.env.FIREBASE_AUTH_EMULATOR_HOST, "Auth emulator is required");
const app = initializeApp({projectId}, "transfers-integration");
const db = getFirestore(app);
const auth = getAuth(app);
const base = `http://127.0.0.1:5001/${projectId}/us-central1`;
let numberSequence = 7000000000;

after(async () => {
  await db.terminate();
  await deleteApp(app);
});

async function user() {
  const response = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}` +
    "/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({returnSecureToken: true}),
    });
  assert.equal(response.status, 200);
  const data = await response.json();
  return {uid: data.localId, token: data.idToken};
}

async function invoke(name, actor, data) {
  const response = await fetch(`${base}/${name}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(actor ? {authorization: `Bearer ${actor.token}`} : {}),
    },
    body: JSON.stringify({data}),
  });
  const body = await response.json();
  if (body.error) {
    throw Object.assign(new Error(body.error.message), {
      status: body.error.status, details: body.error.details,
    });
  }
  assert.equal(response.status, 200);
  return body.result;
}

async function account(owner, overrides = {}) {
  const accountNumber = String(++numberSequence);
  const ref = db.doc(`users/${owner.uid}/accounts/${randomUUID()}`);
  await db.doc(`users/${owner.uid}`).set({
    firstName: "Test", lastName: "User",
  });
  await ref.set({
    accountNumber, accountNumberMasked: `****${accountNumber.slice(-4)}`,
    accountType: "savings", status: "active", currency: "GTQ",
    balance: 100, ...overrides,
  });
  return {ref, accountNumber};
}

async function fixture({own = false, accountType = "savings",
  sourceBalance = 100, destinationBalance = 10, addBeneficiary = true} = {}) {
  const sender = await user();
  const recipient = own ? sender : await user();
  const source = await account(sender, {accountType, balance: sourceBalance});
  const destination = await account(recipient, {
    accountType, balance: destinationBalance,
  });
  if (!own && addBeneficiary) {
    await invoke("addBeneficiary", sender, {
      accountNumber: destination.accountNumber,
    });
  }
  const data = {
    sourceAccountId: source.ref.id,
    destinationAccountNumber: destination.accountNumber,
    amount: 12.34,
    description: "Test transfer",
    requestId: randomUUID(),
  };
  return {sender, recipient, source, destination, data};
}

async function snapshot(f) {
  const [source, destination, outgoing, incoming, requests] = await Promise.all([
    f.source.ref.get(),
    f.destination.ref.get(),
    db.collection(`users/${f.sender.uid}/transactions`).get(),
    db.collection(`users/${f.recipient.uid}/transactions`).get(),
    db.collection(`users/${f.sender.uid}/transferRequests`).get(),
  ]);
  return {
    source: source.data(),
    destination: destination.data(),
    outgoing: outgoing.docs.map((d) => d.data()),
    incoming: incoming.docs.map((d) => d.data()),
    requests: requests.docs.map((d) => d.data()),
  };
}

async function rejectsWithoutWrites(f, {status, reason} = {}) {
  const before = await snapshot(f);
  await assert.rejects(invoke("createTransfer", f.sender, f.data), (error) => {
    assert.equal(error.status, status);
    if (reason) assert.deepEqual(error.details, {reason});
    return true;
  });
  assert.deepEqual(await snapshot(f), before);
}

test("own and beneficiary transfers support all types and write exact movements", async () => {
  for (const own of [false, true]) {
    for (const accountType of ["monetary", "savings", "card"]) {
      const f = await fixture({own, accountType});
      const response = await invoke("createTransfer", f.sender, f.data);
      assert.deepEqual(Object.keys(response).sort(),
        ["success", "transferId", "amount", "currency", "status"].sort());
      assert.equal(response.success, true);
      assert.equal(response.amount, 12.34);
      assert.equal(response.currency, "GTQ");
      assert.equal(response.status, "completed");
      assert.notEqual(response.transferId, f.data.requestId);
      const stored = await snapshot(f);
      assert.equal(stored.source.balance, 87.66);
      assert.equal(stored.destination.balance, 22.34);
      assert.ok(stored.source.updatedAt instanceof Timestamp);
      assert.ok(stored.destination.updatedAt instanceof Timestamp);
      const common = {
        type: "transfer", status: "completed", amount: 12.34,
        currency: "GTQ", description: f.data.description,
        transferId: response.transferId,
      };
      assert.equal(stored.outgoing.length, 1);
      const outgoing = stored.outgoing[0];
      assert.ok(outgoing.createdAt instanceof Timestamp);
      assert.deepEqual(outgoing.updatedAt, outgoing.createdAt);
      assert.deepEqual(outgoing, {
        ...common,
        direction: own ? "internal" : "outgoing",
        fromAccountId: f.source.ref.id,
        ...(own ? {toAccountId: f.destination.ref.id} : {}),
        createdAt: outgoing.createdAt, updatedAt: outgoing.updatedAt,
      });
      if (!own) {
        assert.equal(stored.incoming.length, 1);
        assert.deepEqual(stored.incoming[0], {
          ...common, direction: "incoming",
          toAccountId: f.destination.ref.id,
          createdAt: outgoing.createdAt, updatedAt: outgoing.updatedAt,
        });
      }
      assert.equal(stored.requests.length, 1);
      assert.deepEqual(stored.requests[0], {
        payload: {
          sourceAccountId: f.source.ref.id,
          destinationAccountNumber: f.destination.accountNumber,
          amountCents: 1234,
          description: f.data.description,
        },
        result: response,
        createdAt: outgoing.createdAt,
      });
    }
  }
});

test("exact available balance can be transferred without leaving a negative cent", async () => {
  const f = await fixture({sourceBalance: 1.1});
  f.data.amount = 1.1;
  await invoke("createTransfer", f.sender, f.data);
  const stored = await snapshot(f);
  assert.equal(stored.source.balance, 0);
  assert.equal(stored.destination.balance, 11.1);
});

test("different source and destination account types can exchange funds", async () => {
  const f = await fixture({accountType: "monetary", own: true});
  await f.destination.ref.update({accountType: "card"});
  await invoke("createTransfer", f.sender, f.data);
  const stored = await snapshot(f);
  assert.equal(stored.source.accountType, "monetary");
  assert.equal(stored.destination.accountType, "card");
  assert.equal(stored.source.balance, 87.66);
  assert.equal(stored.destination.balance, 22.34);
});

test("authentication and malformed requests are rejected without writes", async () => {
  const f = await fixture();
  await assert.rejects(invoke("createTransfer", null, f.data),
    {status: "UNAUTHENTICATED"});
  const original = {...f.data};
  for (const changes of [
    {amount: 0}, {amount: -1}, {amount: 1.001}, {amount: "12"},
    {uid: f.recipient.uid}, {currency: "USD"}, {balance: 1000},
    {sourceAccountId: "../other"}, {description: "  "},
    {requestId: "bad"}, {destinationAccountNumber: "short"},
  ]) {
    f.data = {...original, ...changes};
    await rejectsWithoutWrites(f, {status: "INVALID_ARGUMENT"});
  }
});

test("same account, missing beneficiary and insufficient funds are atomic failures", async () => {
  const same = await fixture({own: true});
  same.data.destinationAccountNumber = same.source.accountNumber;
  await rejectsWithoutWrites(same, {
    status: "FAILED_PRECONDITION", reason: "SAME_ACCOUNT",
  });
  const noBeneficiary = await fixture({addBeneficiary: false});
  await rejectsWithoutWrites(noBeneficiary, {
    status: "FAILED_PRECONDITION", reason: "BENEFICIARY_REQUIRED",
  });
  const insufficient = await fixture({sourceBalance: 1});
  await rejectsWithoutWrites(insufficient, {
    status: "FAILED_PRECONDITION", reason: "INSUFFICIENT_FUNDS",
  });
});

test("ineligible or unavailable accounts and malformed balances leave no partial writes", async () => {
  for (const side of ["source", "destination"]) {
    for (const changes of [
      {status: "inactive"}, {currency: "USD"}, {accountType: "invalid"},
      {balance: -1}, {balance: 1.001}, {balance: "100"},
      {balance: NaN}, {balance: Infinity},
    ]) {
      const f = await fixture();
      await f[side].ref.update(changes);
      await rejectsWithoutWrites(f, {
        status: "balance" in changes ? "FAILED_PRECONDITION" : "NOT_FOUND",
      });
    }
    const missing = await fixture();
    await missing[side].ref.delete();
    await rejectsWithoutWrites(missing, {status: "NOT_FOUND"});
  }
  const foreignSource = await fixture();
  foreignSource.data.sourceAccountId = foreignSource.destination.ref.id;
  await rejectsWithoutWrites(foreignSource, {status: "NOT_FOUND"});
  const overflow = await fixture({destinationBalance: 90071992547409.9});
  await rejectsWithoutWrites(overflow, {status: "FAILED_PRECONDITION"});
});

test("duplicate numbers, unexpected paths and corrupt beneficiaries are rejected", async () => {
  const duplicate = await fixture();
  await account(await user(), {
    accountNumber: duplicate.destination.accountNumber, status: "inactive",
  });
  await rejectsWithoutWrites(duplicate, {status: "FAILED_PRECONDITION"});

  const unexpected = await fixture();
  const destinationData = (await unexpected.destination.ref.get()).data();
  await unexpected.destination.ref.delete();
  await db.doc(`externalUsers/owner/accounts/${randomUUID()}`).set(destinationData);
  await rejectsWithoutWrites(unexpected, {status: "FAILED_PRECONDITION"});

  const corrupt = await fixture();
  await db.doc(
    `users/${corrupt.sender.uid}/beneficiaries/${corrupt.destination.accountNumber}`,
  ).update({accountNumberMasked: "****wrong"});
  await rejectsWithoutWrites(corrupt, {
    status: "FAILED_PRECONDITION", reason: "BENEFICIARY_REQUIRED",
  });
});

test("missing and disabled destination owners are unavailable", async () => {
  for (const action of ["disable", "delete"]) {
    const f = await fixture();
    if (action === "disable") {
      await auth.updateUser(f.recipient.uid, {disabled: true});
    } else {
      await auth.deleteUser(f.recipient.uid);
    }
    await rejectsWithoutWrites(f, {status: "NOT_FOUND"});
  }
});

test("normalized replay survives removed destinations and disabled Auth owners", async () => {
  const f = await fixture();
  f.data.description = "  Test transfer  ";
  f.data.destinationAccountNumber = ` ${f.destination.accountNumber} `;
  const result = await invoke("createTransfer", f.sender, f.data);
  f.data.description = "Test transfer";
  f.data.destinationAccountNumber = f.destination.accountNumber;
  await f.destination.ref.delete();
  await f.source.ref.update({balance: 0, status: "inactive"});
  await auth.updateUser(f.recipient.uid, {disabled: true});
  const before = await snapshot(f);
  assert.deepEqual(await invoke("createTransfer", f.sender, f.data), result);
  assert.deepEqual(await snapshot(f), before);
  f.data.amount += 1;
  await rejectsWithoutWrites(f, {
    status: "FAILED_PRECONDITION", reason: "REQUEST_ID_CONFLICT",
  });
});

test("concurrent identical requests debit once with one stable result", async () => {
  const f = await fixture();
  const results = await Promise.all([
    invoke("createTransfer", f.sender, f.data),
    invoke("createTransfer", f.sender, f.data),
  ]);
  assert.deepEqual(results[0], results[1]);
  const stored = await snapshot(f);
  assert.equal(stored.source.balance, 87.66);
  assert.equal(stored.destination.balance, 22.34);
  assert.equal(stored.requests.length, 1);
  assert.equal(stored.outgoing.length, 1);
  assert.equal(stored.incoming.length, 1);
});

test("concurrent different payloads sharing one key allow exactly one transfer", async () => {
  const f = await fixture();
  const outcomes = await Promise.allSettled([
    invoke("createTransfer", f.sender, f.data),
    invoke("createTransfer", f.sender, {...f.data, amount: 20}),
  ]);
  const successes = outcomes.filter((outcome) => outcome.status === "fulfilled");
  assert.equal(successes.length, 1);
  const failure = outcomes.find((outcome) => outcome.status === "rejected");
  assert.equal(failure.reason.status, "FAILED_PRECONDITION");
  assert.deepEqual(failure.reason.details, {reason: "REQUEST_ID_CONFLICT"});
  const stored = await snapshot(f);
  assert.equal(stored.source.balance, 100 - successes[0].value.amount);
  assert.equal(stored.destination.balance, 10 + successes[0].value.amount);
  assert.equal(stored.outgoing.length, 1);
  assert.equal(stored.incoming.length, 1);
  assert.equal(stored.requests.length, 1);
});

test("two different concurrent debits cannot overdraw the source", async () => {
  const f = await fixture({sourceBalance: 100});
  f.data.amount = 60;
  const results = await Promise.allSettled([
    invoke("createTransfer", f.sender, f.data),
    invoke("createTransfer", f.sender, {...f.data, requestId: randomUUID()}),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const failure = results.find((r) => r.status === "rejected");
  assert.equal(failure.reason.status, "FAILED_PRECONDITION");
  assert.deepEqual(failure.reason.details, {reason: "INSUFFICIENT_FUNDS"});
  const stored = await snapshot(f);
  assert.equal(stored.source.balance, 40);
  assert.equal(stored.destination.balance, 70);
  assert.equal(stored.requests.length, 1);
  assert.equal(stored.outgoing.length, 1);
  assert.equal(stored.incoming.length, 1);
});

test("destination identity and eligibility are revalidated after external Auth check", async () => {
  for (const change of ["owner", "path", "inactive"]) {
    const f = await fixture();
    const before = await snapshot(f);
    const replacementOwner = await user();
    const repository = new TransferRepository(db);
    const service = new TransferService(repository, {
      getUser: async (uid) => {
        assert.equal(uid, f.recipient.uid);
        const owner = await auth.getUser(uid);
        if (change === "inactive") {
          await f.destination.ref.update({status: "inactive"});
        } else {
          const value = (await f.destination.ref.get()).data();
          await f.destination.ref.delete();
          const nextUid = change === "owner" ? replacementOwner.uid :
            f.recipient.uid;
          await db.doc(`users/${nextUid}/accounts/${randomUUID()}`).set(value);
        }
        return owner;
      },
    });
    await assert.rejects(service.createTransfer(f.sender.uid, f.data),
      {code: change === "inactive" ? "not-found" : "failed-precondition"});
    const after = await snapshot(f);
    assert.deepEqual(after.source, before.source);
    assert.deepEqual(after.outgoing, []);
    assert.deepEqual(after.incoming, []);
    assert.deepEqual(after.requests, []);
  }
});

test("a late Firestore write failure rolls back every transfer write", async () => {
  const f = await fixture();
  const before = await snapshot(f);
  const repository = new TransferRepository(db);
  const original = repository.runTransaction.bind(repository);
  repository.runTransaction = (uid, data, operation) =>
    original(uid, data, (state) => {
      const complete = state.complete;
      state.complete = (write) => {
        complete(write);
        throw new Error("injected post-write failure");
      };
      return operation(state);
    });
  const service = new TransferService(repository, auth);
  await assert.rejects(service.createTransfer(f.sender.uid, f.data),
    {message: "injected post-write failure"});
  assert.deepEqual(await snapshot(f), before);
});

test("client writes to balances, movements and transfer requests remain denied", async () => {
  const f = await fixture();
  const rest = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/` +
    `projects/${projectId}/databases/(default)/documents`;
  for (const path of [
    f.source.ref.path,
    f.destination.ref.path,
    `users/${f.sender.uid}/transactions/fake`,
    `users/${f.sender.uid}/transferRequests/${f.data.requestId}`,
  ]) {
    const response = await fetch(`${rest}/${path}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${f.sender.token}`,
      },
      body: JSON.stringify({fields: {balance: {doubleValue: 999}}}),
    });
    assert.equal(response.status, 403);
  }
});
