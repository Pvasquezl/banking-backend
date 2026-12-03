const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {test, after, mock} = require("node:test");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getFirestore} = require("firebase-admin/firestore");
const {authenticatedCallable} = require("../../lib/shared/callable");
const {AccountsRepository} = require("../../lib/modules/financial-assistant/repositories/accounts-repository");
const {AssistantService} = require("../../lib/modules/financial-assistant/services/assistant-service");
const {createGeminiClient} = require("../../lib/modules/financial-assistant/gemini-client");
const {assistantRequestSchema} = require("../../lib/modules/financial-assistant/schemas/assistant-schemas");

const projectId = process.env.GCLOUD_PROJECT;
assert.ok(projectId?.startsWith("demo-"), "Tests require a demo project");
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, "Firestore emulator is required");
const app = initializeApp({projectId}, "assistant-accounts-integration");
const db = getFirestore(app);
const network = mock.method(globalThis, "fetch", async () => {
  assert.fail("Gemini network access is forbidden");
});
after(async () => {
  network.mock.restore();
  await db.terminate();
  await deleteApp(app);
});

const record = (overrides = {}) => ({
  status: "active", name: "Savings", accountType: "savings",
  currency: "GTQ", balance: 0.1, accountNumberMasked: "****1234",
  isPrimary: true, accountNumber: "0123451234", card: {private: "excluded"},
  ...overrides,
});
async function seed(uid, records) {
  const batch = db.batch();
  const refs = records.map((data, index) => {
    const ref = db.collection("users").doc(uid).collection("accounts")
      .doc(String(index).padStart(3, "0"));
    batch.set(ref, data);
    return ref;
  });
  await batch.commit();
  return refs;
}
function fixture(t, args) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.match(String(url), /^https:\/\/generativelanguage\.googleapis\.com\/v1\//);
    const body = JSON.parse(options.body);
    calls.push(body);
    const parts = calls.length === 1 ? [{
      functionCall: {name: "getAccounts", args, id: "synthetic-call"},
      thoughtSignature: "synthetic-signature",
    }] : [{text: "Verified accounts are shown in the component."}];
    assert.ok(calls.length <= 2, "No extra provider requests allowed");
    return new Response(JSON.stringify({
      candidates: [{finishReason: "STOP", content: {role: "model", parts}}],
    }), {headers: {"content-type": "application/json"}});
  });
  const service = new AssistantService(
    createGeminiClient("fake-test-key", "gemini-3.8-flash"),
    new AccountsRepository(db),
  );
  const fn = authenticatedCallable(
    assistantRequestSchema, (uid, input) => service.reply(uid, input),
  );
  return {
    calls,
    invoke: (uid) => fn.run({
      auth: {uid}, data: {message: "Show my accounts", locale: "en", history: []},
    }),
  };
}

test("emulator read isolates owners, excludes inactive accounts and never writes", async (t) => {
  const uid = randomUUID();
  const other = randomUUID();
  const refs = await seed(uid, [
    record(), record({name: "Inactive", status: "inactive", balance: 99}),
    record({name: "Blocked", status: "blocked", balance: 99}),
    record({name: "Dollar", currency: "USD", balance: 0.2}),
  ]);
  await seed(other, [record({name: "Other owner", balance: 999})]);
  const before = await Promise.all(refs.map(ref => ref.get().then(doc => doc.data())));
  const f = fixture(t, {presentation: "balance_summary"});
  const result = await f.invoke(uid);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(result.components[0].data.totals, [
    {currency: "GTQ", totalBalance: 0.1},
    {currency: "USD", totalBalance: 0.2},
  ]);
  assert.equal(result.components[0].data.accounts.length, 2);
  assert.doesNotMatch(JSON.stringify([result, f.calls[1]]),
    /Other owner|Inactive|Blocked|0123451234|excluded/);
  assert.ok(!JSON.stringify(f.calls).includes(uid));
  assert.deepEqual(await Promise.all(refs.map(ref => ref.get().then(doc => doc.data()))), before);
});

test("emulator filters apply before the limit and independently of presentation", async (t) => {
  const uid = randomUUID();
  await seed(uid, [
    ...Array.from({length: 51}, () => record({accountType: "card", currency: "USD"})),
    record({accountType: "savings", balance: 0.1}),
    record({accountType: "savings", balance: 0.2}),
    record({accountType: "monetary", balance: 7}),
  ]);
  const cases = [
    [{presentation: "balance_summary", accountType: "savings", currency: "GTQ"}, 2, 0.3],
    [{presentation: "account_list", currency: "GTQ"}, 3],
    [{presentation: "balance_summary", accountType: "monetary"}, 1, 7],
  ];
  for (const [args, count, total] of cases) {
    const f = fixture(t, args);
    const result = await f.invoke(uid);
    assert.equal(result.components[0].type, args.presentation);
    assert.equal(result.components[0].data.accounts.length, count);
    if (total !== undefined) {
      assert.deepEqual(result.components[0].data.totals, [{currency: "GTQ", totalBalance: total}]);
    }
    assert.equal(f.calls.length, 2);
  }
});

test("emulator accepts 50 matches and rejects 51 without partial results", async (t) => {
  for (const count of [50, 51]) {
    const uid = randomUUID();
    await seed(uid, Array.from({length: count}, () => record()));
    const f = fixture(t, {presentation: "account_list"});
    if (count === 50) {
      assert.equal((await f.invoke(uid)).components[0].data.accounts.length, 50);
      assert.equal(f.calls.length, 2);
    } else {
      await assert.rejects(f.invoke(uid), {code: "resource-exhausted"});
      assert.equal(f.calls.length, 1);
    }
  }
});

test("emulator empty scopes return empty components without invented currencies", async (t) => {
  const uid = randomUUID();
  await seed(uid, [record({status: "inactive"})]);
  for (const presentation of ["balance_summary", "account_list"]) {
    const f = fixture(t, {presentation, currency: "USD"});
    const result = await f.invoke(uid);
    assert.match(result.message, /No active accounts/);
    assert.deepEqual(result.components[0].data.accounts, []);
    if (presentation === "balance_summary") {
      assert.deepEqual(result.components[0].data.totals, []);
    }
  }
});

test("emulator invalid balances and missing required fields are explicit failures", async (t) => {
  for (const invalid of [
    record({balance: -1}), record({balance: "10"}),
    record({balance: 0.001}), record({name: ""}),
    Object.fromEntries(Object.entries(record()).filter(([key]) => key !== "isPrimary")),
  ]) {
    const uid = randomUUID();
    await seed(uid, [record(), invalid]);
    const f = fixture(t, {presentation: "balance_summary"});
    await assert.rejects(f.invoke(uid), {code: "internal"});
    assert.equal(f.calls.length, 1);
  }
});
