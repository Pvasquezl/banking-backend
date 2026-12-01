import {z} from "zod";
import {
  deviceInstallationSchema,
  deviceSchema,
  deviceSettingsSchema,
  registerDeviceSchema,
  setPrimaryDeviceSchema,
} from "../schemas/device-schemas";

export type Device = z.infer<typeof deviceSchema>;
export type DevicePlatform = Device["platform"];
export type DeviceInstallation = z.infer<typeof deviceInstallationSchema>;
export type DeviceSettings = z.infer<typeof deviceSettingsSchema>;
export type RegisterDeviceInput = z.infer<typeof registerDeviceSchema>;
export type SetPrimaryDeviceInput = z.infer<typeof setPrimaryDeviceSchema>;
export type UnregisterDeviceInput = SetPrimaryDeviceInput;

export interface RegisterDeviceResult {
  success: true;
  deviceId: string;
  isPrimary: boolean;
  requiresPrimaryConfirmation: boolean;
}

export interface SetPrimaryDeviceResult {
  success: true;
  deviceId: string;
  isPrimary: true;
}

export interface UnregisterDeviceResult {
  success: true;
}

export interface PrimaryDeviceState {
  device: Device | null;
  installation: DeviceInstallation | null;
}

export interface PrimaryNotificationTarget {
  deviceId: string;
  fcmToken: string;
}

export const DEVICE_ALREADY_ASSOCIATED = "DEVICE_ALREADY_ASSOCIATED";
