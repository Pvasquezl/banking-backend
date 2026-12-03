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
  );
  return authenticatedCallable(
    assistantRequestSchema, (_uid, input) => service.reply(input),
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
  assert.equal(body.tools, undefined);
  assert.equal(body.toolConfig, undefined);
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
  t.mock.timers.tick(19999);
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
  assert.equal(fn.__endpoint.timeoutSeconds, 30);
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
