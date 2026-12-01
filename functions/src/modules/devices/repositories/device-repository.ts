import {FieldValue, Firestore} from "firebase-admin/firestore";
import {
  deviceInstallationSchema,
  deviceSchema,
  deviceSettingsSchema,
} from "../schemas/device-schemas";
import {
  Device,
  DeviceInstallation,
  DeviceSettings,
  PrimaryDeviceState,
  RegisterDeviceInput,
} from "../types/device-types";

export interface DeviceTransaction {
  device: Device | null;
  installation: DeviceInstallation | null;
  settings: DeviceSettings | null;
  primary: PrimaryDeviceState;
  saveRegistration(input: RegisterDeviceInput): void;
  setPrimary(deviceId: string | null): void;
  removeAssociation(): void;
}

/** Owns atomic reads and writes for device associations. */
export class DeviceRepository {
  /** @param {Firestore} db Firestore instance. */
  constructor(private readonly db: Firestore) {}

  /**
   * Reads a consistent state before exposing transaction-scoped writes.
   * @param {string} uid Authenticated owner.
   * @param {string} deviceId Installation identifier.
   * @param {Function} operation Synchronous business operation.
   * @return {Promise} Committed operation result.
   */
  async runTransaction<Result>(
    uid: string,
    deviceId: string,
    operation: (state: DeviceTransaction) => Result,
  ): Promise<Result> {
    const deviceRef = this.db.doc(`users/${uid}/devices/${deviceId}`);
    const installationRef = this.db.doc(`deviceInstallations/${deviceId}`);
    const settingsRef = this.db.doc(`users/${uid}/settings/device`);

    return this.db.runTransaction(async (transaction) => {
      const documents = await transaction.getAll(
        deviceRef, installationRef, settingsRef,
      );
      const [deviceDoc, installationDoc, settingsDoc] = documents;
      const device = deviceDoc.exists ?
        deviceSchema.parse(deviceDoc.data()) : null;
      const installation = installationDoc.exists ?
        deviceInstallationSchema.parse(installationDoc.data()) : null;
      const settings = settingsDoc.exists ?
        deviceSettingsSchema.parse(settingsDoc.data()) : null;
      const primaryId = settings?.primaryDeviceId;
      let primary: PrimaryDeviceState = {device: null, installation: null};

      if (primaryId === deviceId) {
        primary = {device, installation};
      } else if (primaryId) {
        const [primaryDoc, primaryInstallationDoc] = await transaction.getAll(
          this.db.doc(`users/${uid}/devices/${primaryId}`),
          this.db.doc(`deviceInstallations/${primaryId}`),
        );
        primary = {
          device: primaryDoc.exists ?
            deviceSchema.parse(primaryDoc.data()) : null,
          installation: primaryInstallationDoc.exists ?
            deviceInstallationSchema.parse(primaryInstallationDoc.data()) :
            null,
        };
      }

      // Complete every read before allowing the service to schedule writes.
      return operation({
        device,
        installation,
        settings,
        primary,
        saveRegistration: (input) => {
          const now = FieldValue.serverTimestamp();
          transaction.set(deviceRef, {
            ...input,
            isActive: true,
            createdAt: device?.createdAt ?? now,
            updatedAt: now,
            lastSeenAt: now,
          }, {merge: true});
          transaction.set(installationRef, {
            ownerUid: uid,
            createdAt: installation?.createdAt ?? now,
            updatedAt: now,
            lastSeenAt: now,
          });
        },
        setPrimary: (primaryDeviceId) => {
          transaction.set(settingsRef, {
            primaryDeviceId,
            updatedAt: FieldValue.serverTimestamp(),
          });
        },
        removeAssociation: () => {
          transaction.delete(deviceRef);
          transaction.delete(installationRef);
        },
      });
    });
  }

  /**
   * Reads primary settings, device and association from one snapshot.
   * @param {string} uid Recipient.
   * @return {Promise} Primary device state.
   */
  async findPrimaryDevice(uid: string): Promise<PrimaryDeviceState> {
    return this.db.runTransaction(async (transaction) => {
      const settingsDoc = await transaction.get(
        this.db.doc(`users/${uid}/settings/device`),
      );
      const settings = settingsDoc.exists ?
        deviceSettingsSchema.parse(settingsDoc.data()) : null;
      const deviceId = settings?.primaryDeviceId;
      if (!deviceId) {
        return {device: null, installation: null};
      }

      const [deviceDoc, installationDoc] = await transaction.getAll(
        this.db.doc(`users/${uid}/devices/${deviceId}`),
        this.db.doc(`deviceInstallations/${deviceId}`),
      );
      return {
        device: deviceDoc.exists ? deviceSchema.parse(deviceDoc.data()) : null,
        installation: installationDoc.exists ?
          deviceInstallationSchema.parse(installationDoc.data()) : null,
      };
    });
  }

  /**
   * Preserves a token renewed while an earlier send was in flight.
   * @param {string} uid Recipient.
   * @param {string} deviceId Installation identifier.
   * @param {string} rejectedToken Token rejected by FCM.
   */
  async clearTokenIfUnchanged(
    uid: string,
    deviceId: string,
    rejectedToken: string,
  ): Promise<void> {
    const ref = this.db.doc(`users/${uid}/devices/${deviceId}`);
    await this.db.runTransaction(async (transaction) => {
      const doc = await transaction.get(ref);
      if (doc.exists && doc.get("fcmToken") === rejectedToken) {
        transaction.update(ref, {
          fcmToken: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    });
  }
}
