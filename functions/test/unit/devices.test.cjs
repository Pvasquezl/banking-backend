const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {test, mock} = require("node:test");
const {logger} = require("firebase-functions");
const {HttpsError} = require("firebase-functions/v2/https");
const {authenticatedCallable} = require("../../lib/shared/callable");
const {
  registerDeviceSchema,
  setPrimaryDeviceSchema,
} = require("../../lib/modules/devices/schemas/device-schemas");
const {
  NotificationService,
} = require("../../lib/modules/notifications/services/notification-service");

const deviceId = randomUUID();

test("device schemas accept supported platforms and optional tokens", () => {
  for (const platform of ["android", "ios", "web", "macos", "windows"]) {
    assert.deepEqual(registerDeviceSchema.parse({deviceId, platform}), {
      deviceId, platform,
    });
    assert.equal(registerDeviceSchema.parse({
      deviceId, platform, fcmToken: "valid-token",
    }).fcmToken, "valid-token");
  }
});

test("schemas reject unexpected fields, shapes, invalid IDs and tokens", () => {
  const valid = {deviceId, platform: "android"};
  for (const input of [
    null, [], "device", {}, {...valid, uid: "untrusted"},
    {...valid, platform: "linux"}, {...valid, deviceId: "../other"},
    {...valid, fcmToken: ""}, {...valid, fcmToken: "   "},
    {...valid, fcmToken: null}, {...valid, fcmToken: 1},
  ]) {
    assert.equal(registerDeviceSchema.safeParse(input).success, false);
  }
  assert.equal(setPrimaryDeviceSchema.safeParse({
    deviceId, isPrimary: true,
  }).success, false);
});

test("callables authenticate and validate before executing business logic", async () => {
  const handler = mock.fn(async (uid, input) => ({uid, ...input}));
  const callable = authenticatedCallable(setPrimaryDeviceSchema, handler);
  await assert.rejects(callable.run({data: {deviceId}}), {
    code: "unauthenticated",
  });
  await assert.rejects(callable.run({
    auth: {uid: "trusted"}, data: {deviceId, uid: "untrusted"},
  }), {code: "invalid-argument"});
  assert.equal(handler.mock.callCount(), 0);
  assert.deepEqual(await callable.run({
    auth: {uid: "trusted"}, data: {deviceId},
  }), {uid: "trusted", deviceId});
});

test("callables preserve agreed business errors and sanitize SDK failures", async (t) => {
  const log = t.mock.method(logger, "error", () => {});
  const business = new HttpsError(
    "failed-precondition", "Installation is already associated.",
    {reason: "DEVICE_ALREADY_ASSOCIATED"},
  );
  const errorFn = (error) => authenticatedCallable(
    setPrimaryDeviceSchema, async () => { throw error; },
  );
  const request = {auth: {uid: "trusted"}, data: {deviceId}};
  await assert.rejects(errorFn(business).run(request), (error) => {
    assert.equal(error, business);
    return true;
  });
  for (const code of [4, 8, 10, 14, "unavailable"]) {
    await assert.rejects(errorFn({
      code, message: "private token and other-owner-uid",
    }).run(request), {code: "unavailable"});
  }
  await assert.rejects(errorFn(new Error(
    "private token and other-owner-uid",
  )).run(request), (error) => {
    assert.equal(error.code, "internal");
    assert.equal(error.message, "Operation failed.");
    assert.equal(error.details, undefined);
    return true;
  });
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /private token|other-owner/);
});

test("notification lookup failures are explicit and cannot reject business work", async (t) => {
  const log = t.mock.method(logger, "error", () => {});
  const service = new NotificationService({
    getPrimaryNotificationTarget: async () => {
      throw new Error("private token");
    },
  }, {send: async () => assert.fail("must not send")});
  assert.deepEqual(await service.sendToPrimaryDevice("owner", {
    title: "Account update",
  }), {status: "failed", reason: "delivery-error"});
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /private token/);
});

test("failed invalid-token cleanup is surfaced without leaking SDK errors", async (t) => {
  const log = t.mock.method(logger, "error", () => {});
  const service = new NotificationService({
    getPrimaryNotificationTarget: async () => ({deviceId, fcmToken: "private"}),
    clearInvalidToken: async () => { throw new Error("private cleanup"); },
  }, {
    send: async () => {
      throw {code: "messaging/registration-token-not-registered"};
    },
  });
  assert.deepEqual(await service.sendToPrimaryDevice("owner", {
    title: "Account update",
  }), {status: "failed", reason: "delivery-error"});
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /private/);
});
