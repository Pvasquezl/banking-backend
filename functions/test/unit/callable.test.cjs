const assert = require("node:assert/strict");
const {test} = require("node:test");
const {z} = require("zod");
const {defineSecret} = require("firebase-functions/params");
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {logger} = require("firebase-functions");
const {authenticatedCallable} = require("../../lib/shared/callable");

const schema = z.object({message: z.string().trim().min(1)}).strict();

test("omitting callable options preserves the previous onCall defaults", () => {
  const handler = async () => ({success: true});
  assert.deepEqual(
    authenticatedCallable(schema, handler).__endpoint,
    onCall(handler).__endpoint,
  );
});

test("callable options propagate without changing auth or validation", async () => {
  const calls = [];
  const callable = authenticatedCallable(schema, async (uid, input) => {
    calls.push({uid, input});
    return {success: true};
  }, {
    region: "us-central1", timeoutSeconds: 30,
    secrets: [defineSecret("CALLABLE_TEST_SECRET")],
  });
  assert.deepEqual(callable.__endpoint.region, ["us-central1"]);
  assert.equal(callable.__endpoint.timeoutSeconds, 30);
  assert.deepEqual(callable.__endpoint.secretEnvironmentVariables, [
    {key: "CALLABLE_TEST_SECRET"},
  ]);
  await assert.rejects(callable.run({data: {message: "Hi"}}), {
    code: "unauthenticated",
  });
  await assert.rejects(callable.run({
    auth: {uid: "trusted"}, data: {message: "Hi", uid: "other"},
  }), {code: "invalid-argument"});
  assert.equal(calls.length, 0);
  assert.deepEqual(await callable.run({
    auth: {uid: "trusted"}, data: {message: " Hi "},
  }), {success: true});
  assert.deepEqual(calls, [{uid: "trusted", input: {message: "Hi"}}]);
});

test("options preserve business errors and the shared SDK error mapping", async (t) => {
  const log = t.mock.method(logger, "error", () => {});
  const business = new HttpsError(
    "failed-precondition", "Business rule.", {reason: "UNCHANGED"},
  );
  const request = {auth: {uid: "private-uid"}, data: {message: "Hi"}};
  const invoke = (error) => authenticatedCallable(schema, async () => {
    throw error;
  }, {timeoutSeconds: 30}).run(request);
  await assert.rejects(invoke(business), (error) => error === business);
  for (const code of [
    4, 8, 10, 14, "deadline-exceeded", "resource-exhausted",
    "aborted", "unavailable",
  ]) {
    await assert.rejects(invoke({code, message: "private-sdk"}), {
      code: "unavailable", message: "Service temporarily unavailable.",
    });
  }
  await assert.rejects(invoke(new Error("private-sdk")), {
    code: "internal", message: "Operation failed.",
  });
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /private-sdk|private-uid/);
});
