import {Timestamp} from "firebase-admin/firestore";
import {z} from "zod";

const deviceIdSchema = z.uuid();
const platformSchema = z.enum(["android", "ios", "web", "macos", "windows"]);
const fcmTokenSchema = z.string().min(1).refine((value) => /\S/.test(value));

export const registerDeviceSchema = z.object({
  deviceId: deviceIdSchema,
  platform: platformSchema,
  fcmToken: fcmTokenSchema.optional(),
}).strict();

export const setPrimaryDeviceSchema = z.object({
  deviceId: deviceIdSchema,
}).strict();

export const unregisterDeviceSchema = setPrimaryDeviceSchema;

export const deviceSchema = registerDeviceSchema.extend({
  isActive: z.boolean(),
  createdAt: z.instanceof(Timestamp),
  updatedAt: z.instanceof(Timestamp),
  lastSeenAt: z.instanceof(Timestamp),
});

export const deviceInstallationSchema = z.object({
  ownerUid: z.string().min(1),
  createdAt: z.instanceof(Timestamp),
  updatedAt: z.instanceof(Timestamp),
  lastSeenAt: z.instanceof(Timestamp),
}).strict();

export const deviceSettingsSchema = z.object({
  primaryDeviceId: deviceIdSchema.nullable(),
  updatedAt: z.instanceof(Timestamp),
}).strict();
