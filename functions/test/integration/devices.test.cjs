const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {after, test} = require("node:test");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getFirestore, Timestamp} = require("firebase-admin/firestore");
const {
  DeviceRepository,
} = require("../../lib/modules/devices/repositories/device-repository");
const {
  DeviceService,
} = require("../../lib/modules/devices/services/device-service");
const {
  NotificationService,
} = require("../../lib/modules/notifications/services/notification-service");

const projectId = process.env.GCLOUD_PROJECT;
assert.ok(projectId?.startsWith("demo-"), "Tests require a demo project");
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, "Firestore emulator is required");
assert.ok(process.env.FIREBASE_AUTH_EMULATOR_HOST, "Auth emulator is required");
const app = initializeApp({projectId}, "devices-integration");
const db = getFirestore(app);
const devices = new DeviceService(new DeviceRepository(db));
const callableBase = `http://127.0.0.1:5001/${projectId}/us-central1`;
const displayNotification = {
  title: "Account update", body: "Open the app for details.",
};
after(async () => {
  await db.terminate();
  await deleteApp(app);
});

async function user() {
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

async function invoke(name, identity, data) {
  const headers = {"content-type": "application/json"};
  if (identity) headers.authorization = `Bearer ${identity.token}`;
  const response = await fetch(`${callableBase}/${name}`, {
    method: "POST", headers, body: JSON.stringify({data}),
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

function register(identity, deviceId, fcmToken) {
  return invoke("registerOrCheckDevice", identity, {
    deviceId, platform: "android",
    ...(fcmToken === undefined ? {} : {fcmToken}),
  });
}

async function state(identity, deviceId) {
  const [device, installation, settings] = await Promise.all([
    db.doc(`users/${identity.uid}/devices/${deviceId}`).get(),
    db.doc(`deviceInstallations/${deviceId}`).get(),
    db.doc(`users/${identity.uid}/settings/device`).get(),
  ]);
  return {
    device: device.data(), installation: installation.data(),
    settings: settings.data(),
  };
}

async function pair() {
  const identity = await user();
  const primaryId = randomUUID();
  const secondaryId = randomUUID();
  await register(identity, primaryId, "primary-token");
  await register(identity, secondaryId, "secondary-token");
  return {identity, primaryId, secondaryId};
}

test("first registration creates exactly the contracted documents and primary", async () => {
  const identity = await user();
  const deviceId = randomUUID();
  assert.deepEqual(await register(identity, deviceId), {
    success: true, deviceId, isPrimary: true,
    requiresPrimaryConfirmation: false,
  });
  const stored = await state(identity, deviceId);
  assert.equal(stored.device.deviceId, deviceId);
  assert.equal(stored.device.platform, "android");
  assert.equal(stored.device.isActive, true);
  assert.equal(stored.device.fcmToken, undefined);
  assert.equal(stored.device.isPrimary, undefined);
  assert.equal(stored.installation.ownerUid, identity.uid);
  assert.equal(stored.installation.fcmToken, undefined);
  assert.equal(stored.settings.primaryDeviceId, deviceId);
  for (const document of [stored.device, stored.installation]) {
    for (const key of ["createdAt", "updatedAt", "lastSeenAt"]) {
      assert.ok(document[key] instanceof Timestamp);
    }
  }
  assert.ok(stored.settings.updatedAt instanceof Timestamp);
});

test("secondary registration and declining a switch preserve the current primary", async () => {
  const {identity, primaryId, secondaryId} = await pair();
  const before = await state(identity, primaryId);
  for (let count = 0; count < 2; count++) {
    assert.deepEqual(await register(identity, secondaryId, "secondary-token"), {
      success: true, deviceId: secondaryId, isPrimary: false,
      requiresPrimaryConfirmation: true,
    });
  }
  assert.deepEqual((await state(identity, primaryId)).settings, before.settings);
  assert.equal((await db.collection(`users/${identity.uid}/devices`).get()).size, 2);
});

test("repeated primary registration preserves creation and updates activity", async () => {
  const identity = await user();
  const deviceId = randomUUID();
  await register(identity, deviceId, "original-token");
  const before = await state(identity, deviceId);
  await register(identity, deviceId, "original-token");
  const after = await state(identity, deviceId);
  assert.deepEqual(after.device.createdAt, before.device.createdAt);
  assert.deepEqual(after.installation.createdAt, before.installation.createdAt);
  assert.deepEqual(after.settings, before.settings);
  assert.ok(after.device.updatedAt.toMillis() >= before.device.updatedAt.toMillis());
  assert.ok(after.device.lastSeenAt.toMillis() >= before.device.lastSeenAt.toMillis());
  assert.equal((await db.collection(`users/${identity.uid}/devices`).get()).size, 1);
});

test("explicit primary changes are atomic and repeated selection does not write", async () => {
  const {identity, primaryId, secondaryId} = await pair();
  const previous = await state(identity, primaryId);
  assert.deepEqual(await invoke("setPrimaryDevice", identity, {
    deviceId: secondaryId,
  }), {success: true, deviceId: secondaryId, isPrimary: true});
  const selected = await state(identity, secondaryId);
  assert.equal(selected.settings.primaryDeviceId, secondaryId);
  assert.deepEqual((await state(identity, primaryId)).device, previous.device);
  await invoke("setPrimaryDevice", identity, {deviceId: secondaryId});
  assert.deepEqual(await state(identity, secondaryId), selected);
});

test("primary selection does not require an FCM token", async () => {
  const identity = await user();
  await register(identity, randomUUID());
  const deviceId = randomUUID();
  await register(identity, deviceId);
  await invoke("setPrimaryDevice", identity, {deviceId});
  assert.equal((await state(identity, deviceId)).settings.primaryDeviceId, deviceId);
});

test("nonexistent, inactive and disassociated primary selections fail without writes", async () => {
  const identity = await user();
  const deviceId = randomUUID();
  await assert.rejects(invoke("setPrimaryDevice", identity, {deviceId}), {
    status: "NOT_FOUND",
  });
  await register(identity, deviceId);
  const ref = db.doc(`users/${identity.uid}/devices/${deviceId}`);
  await ref.update({isActive: false});
  const before = await state(identity, deviceId);
  await assert.rejects(invoke("setPrimaryDevice", identity, {deviceId}), {
    status: "FAILED_PRECONDITION",
  });
  assert.deepEqual(await state(identity, deviceId), before);
  await ref.update({isActive: true});
  await db.doc(`deviceInstallations/${deviceId}`).delete();
  await assert.rejects(invoke("setPrimaryDevice", identity, {deviceId}), {
    status: "FAILED_PRECONDITION",
  });
});

test("another account cannot acquire, select or unregister an owned installation", async () => {
  const owner = await user();
  const outsider = await user();
  const deviceId = randomUUID();
  await register(owner, deviceId, "private-owner-token");
  const before = await state(owner, deviceId);
  await assert.rejects(register(outsider, deviceId, "outsider-token"), (error) => {
    assert.equal(error.status, "FAILED_PRECONDITION");
    assert.deepEqual(error.details, {reason: "DEVICE_ALREADY_ASSOCIATED"});
    assert.doesNotMatch(JSON.stringify(error), /private-owner-token/);
    assert.ok(!JSON.stringify(error).includes(owner.uid));
    return true;
  });
  for (const operation of ["setPrimaryDevice", "unregisterDevice"]) {
    await assert.rejects(invoke(operation, outsider, {deviceId}), {
      status: "PERMISSION_DENIED",
    });
  }
  assert.deepEqual(await state(owner, deviceId), before);
  assert.equal((await state(outsider, deviceId)).device, undefined);
});

test("token renewal and omitted tokens never replace a valid primary", async () => {
  const {identity, primaryId, secondaryId} = await pair();
  const before = await state(identity, secondaryId);
  await register(identity, secondaryId, "renewed-token");
  assert.equal((await state(identity, secondaryId)).device.fcmToken, "renewed-token");
  await register(identity, secondaryId);
  const after = await state(identity, secondaryId);
  assert.equal(after.device.fcmToken, "renewed-token");
  assert.deepEqual(after.device.createdAt, before.device.createdAt);
  assert.deepEqual(after.settings, before.settings);
  await register(identity, primaryId, "renewed-primary-token");
  await register(identity, primaryId);
  assert.equal((await state(identity, primaryId)).device.fcmToken, "renewed-primary-token");
  assert.equal(after.settings.primaryDeviceId, primaryId);
});

test("unregistering the primary clears ownership without promoting secondaries", async () => {
  const {identity, primaryId, secondaryId} = await pair();
  const secondaryBefore = (await state(identity, secondaryId)).device;
  assert.deepEqual(await invoke("unregisterDevice", identity, {
    deviceId: primaryId,
  }), {success: true});
  const after = await state(identity, primaryId);
  assert.equal(after.device, undefined);
  assert.equal(after.installation, undefined);
  assert.equal(after.settings.primaryDeviceId, null);
  assert.deepEqual((await state(identity, secondaryId)).device, secondaryBefore);
  await invoke("unregisterDevice", identity, {deviceId: primaryId});
  assert.deepEqual(await state(identity, primaryId), after);
  const recovered = await register(identity, secondaryId);
  assert.equal(recovered.isPrimary, true);
  assert.equal((await state(identity, secondaryId)).settings.primaryDeviceId, secondaryId);
});

test("secondary unregister and repeated unregister leave the primary untouched", async () => {
  const {identity, primaryId, secondaryId} = await pair();
  const primaryBefore = await state(identity, primaryId);
  await invoke("unregisterDevice", identity, {deviceId: secondaryId});
  await invoke("unregisterDevice", identity, {deviceId: secondaryId});
  const after = await state(identity, secondaryId);
  assert.equal(after.device, undefined);
  assert.equal(after.installation, undefined);
  assert.deepEqual(await state(identity, primaryId), primaryBefore);
});

test("logout frees the installation for another account without releasing its new owner", async () => {
  const owner = await user();
  const nextOwner = await user();
  const deviceId = randomUUID();
  await register(owner, deviceId);
  await invoke("unregisterDevice", owner, {deviceId});
  await register(nextOwner, deviceId);
  await assert.rejects(invoke("unregisterDevice", owner, {deviceId}), {
    status: "PERMISSION_DENIED",
  });
  assert.equal((await state(nextOwner, deviceId)).installation.ownerUid, nextOwner.uid);
  assert.equal((await state(owner, deviceId)).device, undefined);
});

test("registration repairs a missing or inactive primary within its transaction", async () => {
  for (const corruption of ["missing", "inactive"]) {
    const {identity, primaryId, secondaryId} = await pair();
    const ref = db.doc(`users/${identity.uid}/devices/${primaryId}`);
    if (corruption === "missing") await ref.delete();
    else await ref.update({isActive: false});
    const result = await register(identity, secondaryId);
    assert.equal(result.isPrimary, true);
    assert.equal(result.requiresPrimaryConfirmation, false);
    assert.equal((await state(identity, secondaryId)).settings.primaryDeviceId, secondaryId);
  }
});

test("inconsistent association and repeated-unregister states are not reported as success", async () => {
  const identity = await user();
  const deviceId = randomUUID();
  await register(identity, deviceId);
  await db.doc(`deviceInstallations/${deviceId}`).delete();
  const before = await state(identity, deviceId);
  await assert.rejects(register(identity, deviceId), {
    status: "FAILED_PRECONDITION",
  });
  await assert.rejects(invoke("unregisterDevice", identity, {deviceId}), {
    status: "FAILED_PRECONDITION",
  });
  assert.deepEqual(await state(identity, deviceId), before);
});

test("simultaneous initial registrations produce exactly one primary", async () => {
  const identity = await user();
  const ids = [randomUUID(), randomUUID()];
  const results = await Promise.all(ids.map((id) => register(identity, id)));
  assert.equal(results.filter((result) => result.isPrimary).length, 1);
  const primaryId = results.find((result) => result.isPrimary).deviceId;
  for (const deviceId of ids) {
    const stored = await state(identity, deviceId);
    assert.equal(stored.installation.ownerUid, identity.uid);
    assert.equal(stored.settings.primaryDeviceId, primaryId);
    assert.equal(stored.device.isPrimary, undefined);
  }
  assert.equal((await db.collection(`users/${identity.uid}/devices`).get()).size, 2);
});

test("simultaneous claims of one installation have a single owner and no losing device", async () => {
  const identities = await Promise.all([user(), user()]);
  const deviceId = randomUUID();
  const results = await Promise.allSettled(identities.map(
    (identity) => register(identity, deviceId),
  ));
  const winner = results.findIndex((result) => result.status === "fulfilled");
  const loser = 1 - winner;
  assert.notEqual(winner, -1);
  assert.equal(results[loser].status, "rejected");
  assert.equal(results[loser].reason.status, "FAILED_PRECONDITION");
  assert.deepEqual(results[loser].reason.details, {
    reason: "DEVICE_ALREADY_ASSOCIATED",
  });
  assert.equal((await state(identities[winner], deviceId)).installation.ownerUid,
    identities[winner].uid);
  assert.equal((await state(identities[loser], deviceId)).device, undefined);
  assert.equal((await state(identities[loser], deviceId)).settings, undefined);
});

test("concurrent primary changes serialize into a single settings reference", async () => {
  const {identity, primaryId, secondaryId} = await pair();
  await Promise.all([primaryId, secondaryId].map((deviceId) => invoke(
    "setPrimaryDevice", identity, {deviceId},
  )));
  const settings = (await state(identity, primaryId)).settings;
  assert.ok([primaryId, secondaryId].includes(settings.primaryDeviceId));
  assert.deepEqual(Object.keys(settings).sort(), ["primaryDeviceId", "updatedAt"]);
  const target = await devices.getPrimaryNotificationTarget(identity.uid);
  assert.equal(target.deviceId, settings.primaryDeviceId);
});

test("registration concurrent with a primary switch preserves both associations", async () => {
  const {identity, secondaryId} = await pair();
  const thirdId = randomUUID();
  const [registered] = await Promise.all([
    register(identity, thirdId),
    invoke("setPrimaryDevice", identity, {deviceId: secondaryId}),
  ]);
  assert.equal(registered.isPrimary, false);
  const stored = await state(identity, thirdId);
  assert.equal(stored.settings.primaryDeviceId, secondaryId);
  assert.equal(stored.installation.ownerUid, identity.uid);
  assert.equal((await db.collection(`users/${identity.uid}/devices`).get()).size, 3);
});

test("all callables reject unauthenticated and malformed input before writing", async () => {
  const identity = await user();
  const deviceId = randomUUID();
  for (const operation of ["registerOrCheckDevice", "setPrimaryDevice", "unregisterDevice"]) {
    await assert.rejects(invoke(operation, null, {deviceId}), {
      status: "UNAUTHENTICATED",
    });
    for (const data of [null, [], {}, {deviceId: "../other"}, {deviceId, uid: identity.uid}]) {
      await assert.rejects(invoke(operation, identity, data), {
        status: "INVALID_ARGUMENT",
      });
    }
  }
  for (const data of [
    {deviceId, platform: "unknown"},
    {deviceId, platform: "android", fcmToken: ""},
    {deviceId, platform: "android", fcmToken: null},
  ]) {
    await assert.rejects(invoke("registerOrCheckDevice", identity, data), {
      status: "INVALID_ARGUMENT",
    });
  }
  assert.equal((await state(identity, deviceId)).device, undefined);
  assert.equal((await state(identity, deviceId)).installation, undefined);
});

test("unexpected stored data yields a sanitized internal error without success or writes", async () => {
  const identity = await user();
  const deviceId = randomUUID();
  await db.doc(`deviceInstallations/${deviceId}`).set({
    ownerUid: "another-private-uid", lastSeenAt: "private-token",
  });
  await assert.rejects(register(identity, deviceId), (error) => {
    assert.equal(error.status, "INTERNAL");
    assert.equal(error.message, "Operation failed.");
    assert.equal(error.details, undefined);
    return true;
  });
  assert.equal((await state(identity, deviceId)).device, undefined);
});

test("notifications select only the primary, including after an explicit switch", async () => {
  const {identity, secondaryId} = await pair();
  const messages = [];
  const notifications = new NotificationService(devices, {
    send: async (message) => { messages.push(message); return "message-id"; },
  });
  assert.deepEqual(await notifications.sendToPrimaryDevice(
    identity.uid, displayNotification,
  ), {status: "sent"});
  await invoke("setPrimaryDevice", identity, {deviceId: secondaryId});
  await notifications.sendToPrimaryDevice(identity.uid, displayNotification);
  assert.deepEqual(messages.map((message) => message.token),
    ["primary-token", "secondary-token"]);
  assert.ok(messages.every((message) => message.data === undefined));
});

test("notifications never fall back when the primary has no token, is inactive or is missing", async () => {
  for (const missing of ["token", "inactive", "device", "association", "settings"]) {
    const {identity, primaryId} = await pair();
    const ref = db.doc(`users/${identity.uid}/devices/${primaryId}`);
    if (missing === "token") {
      const {FieldValue} = require("firebase-admin/firestore");
      await ref.update({fcmToken: FieldValue.delete()});
    } else if (missing === "inactive") await ref.update({isActive: false});
    else if (missing === "device") await ref.delete();
    else if (missing === "association") {
      await db.doc(`deviceInstallations/${primaryId}`).delete();
    } else {
      await db.doc(`users/${identity.uid}/settings/device`).update({
        primaryDeviceId: null,
      });
    }
    const notifications = new NotificationService(devices, {
      send: async () => assert.fail("secondary must never receive a fallback"),
    });
    assert.deepEqual(await notifications.sendToPrimaryDevice(
      identity.uid, displayNotification,
    ), {status: "skipped", reason: "no-primary-token"});
  }
});

test("permanent invalid-token errors clear only the token, preserving association and primary", async () => {
  for (const code of [
    "messaging/invalid-registration-token",
    "messaging/registration-token-not-registered",
  ]) {
    const {identity, primaryId} = await pair();
    const before = await state(identity, primaryId);
    const notifications = new NotificationService(devices, {
      send: async () => { throw {code, message: "private-token"}; },
    });
    assert.deepEqual(await notifications.sendToPrimaryDevice(
      identity.uid, displayNotification,
    ), {status: "failed", reason: "invalid-token"});
    const after = await state(identity, primaryId);
    assert.equal(after.device.fcmToken, undefined);
    assert.deepEqual(after.installation, before.installation);
    assert.deepEqual(after.settings, before.settings);
    assert.equal(after.device.isActive, true);
    assert.deepEqual(after.device.createdAt, before.device.createdAt);
  }
});

test("transient, rate-limit and payload errors preserve tokens and business state", async () => {
  const {identity, primaryId} = await pair();
  for (const code of [
    "messaging/server-unavailable", "messaging/internal-error",
    "messaging/message-rate-exceeded", "messaging/invalid-argument",
  ]) {
    const before = await state(identity, primaryId);
    const notifications = new NotificationService(devices, {
      send: async () => { throw {code, message: "private-token"}; },
    });
    assert.deepEqual(await notifications.sendToPrimaryDevice(
      identity.uid, displayNotification,
    ), {status: "failed", reason: "delivery-error"});
    assert.deepEqual(await state(identity, primaryId), before);
  }
});

test("token renewal during a failed send is not erased by stale cleanup", async () => {
  const {identity, primaryId} = await pair();
  const notifications = new NotificationService(devices, {
    send: async () => {
      await register(identity, primaryId, "new-token-during-send");
      throw {code: "messaging/registration-token-not-registered"};
    },
  });
  await notifications.sendToPrimaryDevice(identity.uid, displayNotification);
  const stored = await state(identity, primaryId);
  assert.equal(stored.device.fcmToken, "new-token-during-send");
  assert.equal(stored.settings.primaryDeviceId, primaryId);
  assert.equal(stored.installation.ownerUid, identity.uid);
});

test("primary changes and unregister during failed sends do not mutate ownership", async () => {
  for (const action of ["switch", "unregister"]) {
    const {identity, primaryId, secondaryId} = await pair();
    const notifications = new NotificationService(devices, {
      send: async () => {
        await invoke(action === "switch" ? "setPrimaryDevice" : "unregisterDevice",
          identity, {deviceId: action === "switch" ? secondaryId : primaryId});
        throw {code: "messaging/registration-token-not-registered"};
      },
    });
    await notifications.sendToPrimaryDevice(identity.uid, displayNotification);
    const stored = await state(identity, primaryId);
    assert.equal(stored.settings.primaryDeviceId,
      action === "switch" ? secondaryId : null);
    if (action === "switch") {
      assert.equal(stored.installation.ownerUid, identity.uid);
      assert.equal(stored.device.fcmToken, undefined);
    } else {
      assert.equal(stored.device, undefined);
      assert.equal(stored.installation, undefined);
    }
  }
});

test("security rules deny client reads and writes, including owners and anonymous requests", async () => {
  const {identity, primaryId} = await pair();
  const outsider = await user();
  const base = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/` +
    `projects/${projectId}/databases/(default)/documents`;
  for (const path of [
    `users/${identity.uid}/devices/${primaryId}`,
    `users/${identity.uid}/settings/device`,
    `deviceInstallations/${primaryId}`,
    `users/${identity.uid}/devices`,
    "deviceInstallations",
  ]) {
    for (const actor of [null, identity, outsider]) {
      const headers = {"content-type": "application/json"};
      if (actor) headers.authorization = `Bearer ${actor.token}`;
      const response = await fetch(`${base}/${path}`, {headers});
      assert.equal(response.status, 403, `read must be denied: ${path}`);
    }
  }
  for (const path of [
    `users/${identity.uid}/devices/${primaryId}`,
    `users/${identity.uid}/devices/${randomUUID()}`,
    `users/${identity.uid}/settings/device`,
    `deviceInstallations/${primaryId}`,
    `deviceInstallations/${randomUUID()}`,
  ]) {
    for (const method of ["PATCH", "DELETE"]) {
      const response = await fetch(`${base}/${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${identity.token}`,
        },
        ...(method === "PATCH" ? {
          body: JSON.stringify({fields: {isActive: {booleanValue: false}}}),
        } : {}),
      });
      assert.equal(response.status, 403, `${method} must be denied: ${path}`);
    }
  }
  assert.equal((await state(identity, primaryId)).device.isActive, true);
});
