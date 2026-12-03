const assert = require("node:assert/strict");
const {test, mock, after} = require("node:test");
const {logger} = require("firebase-functions");
const {defineSecret, defineString} = require("firebase-functions/params");
const {authenticatedCallable} = require("../../lib/shared/callable");
const {
  assistantRequestSchema,
} = require("../../lib/modules/financial-assistant/schemas/assistant-schemas");
const {
  AssistantService,
} = require("../../lib/modules/financial-assistant/services/assistant-service");
const {
  createGeminiClient,
} = require("../../lib/modules/financial-assistant/gemini-client");

// Only this process is intercepted; no fake-provider switch exists in production.
const network = mock.method(globalThis, "fetch", async () => {
  assert.fail("Assistant integration tests must never access the network");
});
after(() => network.mock.restore());

const data = (overrides = {}) => ({
  message: "How do I save?", locale: "en", history: [], ...overrides,
});
const providerResponse = (text = "Save regularly.", finishReason = "STOP") => ({
  candidates: [{
    content: {role: "model", parts: [{text}]},
    finishReason,
  }],
});
const jsonResponse = (body, status = 200) => new Response(
  JSON.stringify(body), {status, headers: {"content-type": "application/json"}},
);

function transport(t, respond) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.match(String(url),
      /^https:\/\/generativelanguage\.googleapis\.com\/v1\/models\/gemini-/);
    const body = JSON.parse(options.body);
    const call = {url: String(url), options, body};
    calls.push(call);
    return respond(call);
  });
  return calls;
}

function callable() {
  const service = new AssistantService(
    createGeminiClient("fake-test-key", "gemini-3.8-flash"),
    {listActive: async () => assert.fail("Educational requests must not read accounts")},
  );
  return authenticatedCallable(
    assistantRequestSchema, (uid, input) => service.reply(uid, input),
  );
}

function safeError(code) {
  return (error) => {
    assert.equal(error.code, code);
    assert.equal(error.details, undefined);
    assert.doesNotMatch(error.message, /sensitive|fake-test-key|private-user/);
    return true;
  };
}

test("real SDK serializes the approved v1 configuration and exact contract", async (t) => {
  const calls = transport(t, () => {
    const result = providerResponse();
    result.candidates[0].content.parts.unshift(
      {text: "sensitive-reasoning", thought: true},
    );
    result.candidates[0].content.parts[1].thoughtSignature = "sensitive-signature";
    return jsonResponse(result);
  });
  const result = await callable().run({
    auth: {uid: "private-user"},
    data: data({
      message: " Current message ",
      history: [
        {role: "assistant", text: " Previous answer "},
        {role: "assistant", text: " Previous answer "},
      ],
    }),
  });
  assert.deepEqual(result, {
    success: true, message: "Save regularly.", components: [],
  });
  assert.equal(calls.length, 1);
  const {url, options, body} = calls[0];
  assert.equal(url,
    "https://generativelanguage.googleapis.com/v1/models/" +
    "gemini-3.8-flash:generateContent");
  assert.equal(options.method, "POST");
  assert.equal(body.store, false);
  assert.deepEqual(body.generationConfig, {
    candidateCount: 1,
    maxOutputTokens: 1024,
    responseMimeType: "text/plain",
    thinkingConfig: {thinkingLevel: "LOW", includeThoughts: false},
  });
  assert.match(JSON.stringify(body.systemInstruction), /in English/);
  assert.deepEqual(body.contents, [
    {role: "model", parts: [{text: "Previous answer"}]},
    {role: "model", parts: [{text: "Previous answer"}]},
    {role: "user", parts: [{text: "Current message"}]},
  ]);
  assert.doesNotMatch(JSON.stringify(body), /private-user|fake-test-key/);
  assert.equal(body.tools.length, 1);
  const declaration = body.tools[0].functionDeclarations[0];
  assert.equal(declaration.name, "getAccounts");
  assert.deepEqual(declaration.parametersJsonSchema.required, ["presentation"]);
  assert.equal(declaration.parametersJsonSchema.additionalProperties, false);
  assert.deepEqual(body.toolConfig, {functionCallingConfig: {mode: "AUTO"}});
  assert.equal(options.signal.aborted, false);
});

for (const [status, code] of [
  [429, "resource-exhausted"],
  [500, "unavailable"],
  [502, "unavailable"],
  [503, "unavailable"],
  [408, "deadline-exceeded"],
  [504, "deadline-exceeded"],
  [400, "internal"],
  [401, "internal"],
  [403, "internal"],
  [404, "internal"],
]) {
  test(`HTTP ${status} maps to ${code} with exactly one SDK request`, async (t) => {
    const log = t.mock.method(logger, "error", () => {});
    const calls = transport(t, () => jsonResponse({
      error: {code: status, message: "sensitive-provider-error"},
    }, status));
    await assert.rejects(callable().run({
      auth: {uid: "private-user"}, data: data(),
    }), safeError(code));
    assert.equal(calls.length, 1);
    assert.equal(log.mock.callCount(), 1);
    assert.doesNotMatch(JSON.stringify(log.mock.calls),
      /sensitive|fake-test-key|private-user|How do I save/);
  });
}

for (const finishReason of ["CONTINUATION", "MAX_TOKENS", "SAFETY"]) {
  test(`${finishReason} output is rejected without continuation or logs of text`, async (t) => {
    const log = t.mock.method(logger, "error", () => {});
    const warn = t.mock.method(console, "warn", () => {});
    const calls = transport(t, () => jsonResponse({
      ...providerResponse("sensitive-partial-answer", finishReason),
      continuationToken: "sensitive-continuation-token",
    }));
    await assert.rejects(callable().run({
      auth: {uid: "private-user"}, data: data(),
    }), safeError("internal"));
    assert.equal(calls.length, 1);
    assert.doesNotMatch(JSON.stringify([
      log.mock.calls, warn.mock.calls,
    ]), /sensitive|private-user|fake-test-key/);
  });
}

test("network and unexpected SDK failures are sanitized without retries", async (t) => {
  const log = t.mock.method(logger, "error", () => {});
  for (const [failure, code] of [
    [new TypeError("fetch failed", {
      cause: Object.assign(new Error("sensitive-host"), {code: "ECONNRESET"}),
    }), "unavailable"],
    [new TypeError("fetch failed", {
      cause: Object.assign(new Error("sensitive-host"), {code: "ETIMEDOUT"}),
    }), "deadline-exceeded"],
    [new Error("sensitive-unexpected-error"), "internal"],
  ]) {
    const calls = transport(t, () => { throw failure; });
    await assert.rejects(callable().run({
      auth: {uid: "private-user"}, data: data(),
    }), safeError(code));
    assert.equal(calls.length, 1);
  }
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /sensitive|private-user/);
});

test("deadline remains active while the real SDK reads the response body", async (t) => {
  t.mock.method(logger, "error", () => {});
  t.mock.timers.enable({apis: ["setTimeout"]});
  const calls = transport(t, ({options}) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"candidates":'));
      options.signal.addEventListener("abort", () => {
        controller.error(new DOMException("sensitive-abort", "AbortError"));
      }, {once: true});
    },
  }), {headers: {"content-type": "application/json"}}));
  const result = assert.rejects(callable().run({
    auth: {uid: "private-user"}, data: data(),
  }), safeError("deadline-exceeded"));
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(39999);
  assert.equal(calls[0].options.signal.aborted, false);
  t.mock.timers.tick(1);
  await result;
  assert.equal(calls[0].options.signal.aborted, true);
  assert.equal(calls.length, 1);
});

test("one SDK client isolates concurrent users, history and response order", async (t) => {
  const pending = new Map();
  const calls = transport(t, ({body}) => new Promise((resolve) => {
    pending.set(body.contents.at(-1).parts[0].text, resolve);
  }));
  const fn = callable();
  const first = fn.run({
    auth: {uid: "private-user-a"},
    data: data({
      message: "Question A", locale: "es",
      history: [{role: "user", text: "History A"}],
    }),
  });
  const second = fn.run({
    auth: {uid: "private-user-b"},
    data: data({
      message: "Question B",
      history: [{role: "assistant", text: "History B"}],
    }),
  });
  await new Promise(setImmediate);
  assert.equal(calls.length, 2);
  pending.get("Question B")(jsonResponse(providerResponse("Answer B")));
  pending.get("Question A")(jsonResponse(providerResponse("Answer A")));
  assert.equal((await first).message, "Answer A");
  assert.equal((await second).message, "Answer B");
  const a = calls.find(({body}) => body.contents.at(-1).parts[0].text === "Question A");
  const b = calls.find(({body}) => body.contents.at(-1).parts[0].text === "Question B");
  assert.match(JSON.stringify(a.body.systemInstruction), /in Spanish/);
  assert.match(JSON.stringify(b.body.systemInstruction), /in English/);
  assert.doesNotMatch(JSON.stringify(a.body), /History B|Question B|private-user/);
  assert.doesNotMatch(JSON.stringify(b.body), /History A|Question A|private-user/);
  assert.notEqual(a.options.signal, b.options.signal);
});

test("exported callable binds its secret exclusively and reads it only after validation", async (t) => {
  const secret = defineSecret("GEMINI_API_KEY");
  const readSecret = t.mock.method(
    Object.getPrototypeOf(secret), "value", () => "fake-test-key",
  );
  const model = defineString("GEMINI_MODEL");
  const readModel = t.mock.method(
    Object.getPrototypeOf(model), "value", () => "gemini-3.8-flash",
  );
  const calls = transport(t, () => jsonResponse(providerResponse()));
  const functions = require("../../lib");
  const fn = functions.financialAssistant;
  assert.equal(readSecret.mock.callCount(), 0);
  assert.equal(readModel.mock.callCount(), 0);
  assert.deepEqual(fn.__endpoint.region, ["us-central1"]);
  assert.equal(fn.__endpoint.timeoutSeconds, 50);
  assert.equal(fn.__endpoint.maxInstances, 10);
  assert.deepEqual(fn.__endpoint.secretEnvironmentVariables, [
    {key: "GEMINI_API_KEY"},
  ]);
  for (const [name, other] of Object.entries(functions)) {
    if (name !== "financialAssistant") {
      assert.equal(other.__endpoint.secretEnvironmentVariables, undefined);
    }
  }
  await assert.rejects(fn.run({data: data()}), safeError("unauthenticated"));
  await assert.rejects(fn.run({
    auth: {uid: "private-user"}, data: data({model: "other"}),
  }), safeError("invalid-argument"));
  assert.equal(readSecret.mock.callCount(), 0);
  assert.equal(readModel.mock.callCount(), 0);
  assert.equal(calls.length, 0);
  for (const uid of ["private-user-a", "private-user-b"]) {
    assert.deepEqual(await fn.run({auth: {uid}, data: data()}), {
      success: true, message: "Save regularly.", components: [],
    });
  }
  assert.equal(readSecret.mock.callCount(), 1);
  assert.equal(readModel.mock.callCount(), 1);
  assert.equal(calls.length, 2);
});

const record = (overrides = {}) => ({
  status: "active", name: "Savings", accountType: "savings",
  currency: "GTQ", balance: 0.1, accountNumberMasked: "****1234",
  isPrimary: true, ...overrides,
});
function functionResponse(args = {presentation: "balance_summary"}, overrides = {}) {
  return {
    candidates: [{
      finishReason: "STOP",
      content: {role: "model", parts: [{
        functionCall: {name: "getAccounts", args, id: "opaque-call", ...overrides},
        thoughtSignature: "opaque-signature",
      }]},
    }],
  };
}
function accountsCallable(reader) {
  const service = new AssistantService(
    createGeminiClient("fake-test-key", "gemini-3.8-flash"), reader,
  );
  return authenticatedCallable(
    assistantRequestSchema, (uid, input) => service.reply(uid, input),
  );
}

test("real SDK preserves the complete signed turn and executes exactly one manual tool", async (t) => {
  const log = t.mock.method(logger, "error", () => {});
  const first = functionResponse({
    presentation: "balance_summary", currency: "GTQ", accountType: "savings",
  });
  first.candidates[0].content.parts.unshift(
    {text: "sensitive-thought", thought: true, thoughtSignature: "opaque-thought", partMetadata: {probe: "preserve"}},
    {text: "Internal prelude", thoughtSignature: "opaque-text"},
  );
  const calls = transport(t, () => {
    if (calls.length === 1) return jsonResponse(first);
    const final = providerResponse("The verified filtered total is in the component.");
    final.candidates[0].content.parts.unshift(
      {text: "sensitive-final-thought", thought: true, thoughtSignature: "opaque-final"},
    );
    return jsonResponse(final);
  });
  const read = t.mock.fn(async () => [
    record({accountNumber: "0123451234", uid: "private-owner", card: {secret: "sensitive-card"}}),
    record({balance: 0.2, isPrimary: false}),
  ]);
  const result = await accountsCallable({listActive: read}).run({
    auth: {uid: "private-user"}, data: data(),
  });
  assert.equal(calls.length, 2);
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(read.mock.calls[0].arguments.slice(0, 2),
    ["private-user", {accountType: "savings", currency: "GTQ"}]);
  const second = calls[1].body;
  assert.deepEqual(second.contents.at(-2), first.candidates[0].content);
  const response = second.contents.at(-1).parts[0].functionResponse;
  assert.equal(response.id, "opaque-call");
  assert.equal(response.name, "getAccounts");
  assert.deepEqual(response.response.output.filters, {currency: "GTQ", accountType: "savings"});
  assert.deepEqual(response.response.output.totals, [{currency: "GTQ", totalBalance: 0.3}]);
  assert.equal(second.toolConfig.functionCallingConfig.mode, "NONE");
  assert.deepEqual(second.tools, calls[0].body.tools);
  // The SDK wraps the shared application signal separately for each HTTP call.
  assert.equal(calls[0].options.signal.aborted, false);
  assert.equal(calls[1].options.signal.aborted, false);
  assert.equal(result.components[0].type, "balance_summary");
  assert.deepEqual(result.components[0].data.totals, [{currency: "GTQ", totalBalance: 0.3}]);
  assert.doesNotMatch(JSON.stringify([second, result, log.mock.calls]),
    /0123451234|sensitive-card|private-owner|private-user/);
  assert.doesNotMatch(JSON.stringify(result), /opaque-|sensitive|Internal prelude/);
});

test("real SDK invalid or multiple calls cannot trigger reads or additional generations", async (t) => {
  t.mock.method(logger, "error", () => {});
  const multiple = functionResponse();
  multiple.candidates[0].content.parts.push(...functionResponse().candidates[0].content.parts);
  for (const first of [
    functionResponse({}, {args: undefined}),
    functionResponse({}),
    functionResponse({presentation: "other"}),
    functionResponse({presentation: "account_list", accountId: "arbitrary"}),
    functionResponse({presentation: "balance_summary", uid: "private-other"}),
    functionResponse({presentation: "account_list", path: "users/other/accounts"}),
    functionResponse({presentation: "account_list"}, {name: "createTransfer"}),
    multiple,
  ]) {
    const calls = transport(t, () => jsonResponse(first));
    const read = t.mock.fn(async () => []);
    await assert.rejects(accountsCallable({listActive: read}).run({
      auth: {uid: "private-user"}, data: data(),
    }), safeError("internal"));
    assert.equal(calls.length, 1);
    assert.equal(read.mock.callCount(), 0);
  }
});

test("second-generation retryable errors, truncation and calls never cause retries or partial success", async (t) => {
  const log = t.mock.method(logger, "error", () => {});
  for (const [final, status, code] of [
    [{error: {message: "sensitive-error", code: 429}}, 429, "resource-exhausted"],
    [{error: {message: "sensitive-error", code: 503}}, 503, "unavailable"],
    [providerResponse("sensitive-partial", "MAX_TOKENS"), 200, "internal"],
    [providerResponse("sensitive-continuation", "CONTINUATION"), 200, "internal"],
    [functionResponse(), 200, "internal"],
  ]) {
    const calls = transport(t, () => jsonResponse(
      calls.length === 1 ? functionResponse() : final,
      calls.length === 1 ? 200 : status,
    ));
    const read = t.mock.fn(async () => [record()]);
    await assert.rejects(accountsCallable({listActive: read}).run({
      auth: {uid: "private-user"}, data: data(),
    }), safeError(code));
    assert.equal(calls.length, 2);
    assert.equal(read.mock.callCount(), 1);
  }
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /sensitive|private-user|Savings|0\.1/);
});

test("signed tool cycles remain isolated for concurrent users on one SDK client", async (t) => {
  const pendingReads = new Map();
  const calls = transport(t, ({body}) => {
    const query = body.contents[0].parts[0].text;
    const output = body.contents.at(-1).parts[0].functionResponse;
    if (!output) return jsonResponse(functionResponse({presentation: "account_list"}));
    return jsonResponse(providerResponse(`Answer ${query}`));
  });
  const read = t.mock.fn((uid) => new Promise(resolve => pendingReads.set(uid, resolve)));
  const fn = accountsCallable({listActive: read});
  const a = fn.run({auth: {uid: "private-user-a"}, data: data({message: "A"})});
  const b = fn.run({auth: {uid: "private-user-b"}, data: data({message: "B"})});
  await new Promise(setImmediate);
  pendingReads.get("private-user-b")([record({name: "Account B", balance: 0.2})]);
  pendingReads.get("private-user-a")([record({name: "Account A", balance: 0.1})]);
  const results = await Promise.all([a, b]);
  assert.equal(calls.length, 4);
  assert.equal(read.mock.callCount(), 2);
  assert.equal(results[0].components[0].data.accounts[0].name, "Account A");
  assert.equal(results[1].components[0].data.accounts[0].name, "Account B");
  for (const query of ["A", "B"]) {
    const cycle = calls.filter(({body}) => body.contents[0].parts[0].text === query);
    assert.equal(cycle.length, 2);
    assert.doesNotMatch(JSON.stringify(cycle[1].body),
      new RegExp(query === "A" ? "Account B" : "Account A"));
  }
  assert.notEqual(calls[0].options.signal, calls[1].options.signal);
});

test("SDK orchestration stops waiting for Firestore and never sends late function results", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const calls = transport(t, () => jsonResponse(functionResponse()));
  let resolveRead;
  const read = t.mock.fn(() => new Promise(resolve => { resolveRead = resolve; }));
  const pending = assert.rejects(accountsCallable({listActive: read}).run({
    auth: {uid: "private-user"}, data: data(),
  }), safeError("deadline-exceeded"));
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  assert.equal(read.mock.callCount(), 1);
  t.mock.timers.tick(40000);
  await pending;
  resolveRead([record({name: "sensitive-late-account"})]);
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.signal.aborted, true);
});

test("the shared deadline cancels the second SDK response body without a third request", async (t) => {
  t.mock.method(logger, "error", () => {});
  t.mock.timers.enable({apis: ["setTimeout"]});
  const calls = transport(t, ({options}) => {
    if (calls.length === 1) return jsonResponse(functionResponse());
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"candidates":'));
        options.signal.addEventListener("abort", () => {
          controller.error(new DOMException("sensitive-abort", "AbortError"));
        }, {once: true});
      },
    }), {headers: {"content-type": "application/json"}});
  });
  const pending = assert.rejects(accountsCallable({
    listActive: async () => [record()],
  }).run({auth: {uid: "private-user"}, data: data()}), safeError("deadline-exceeded"));
  await new Promise(setImmediate);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(40000);
  await pending;
  assert.equal(calls[1].options.signal.aborted, true);
  assert.equal(calls.length, 2);
});
