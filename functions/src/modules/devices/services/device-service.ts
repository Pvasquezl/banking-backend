import {HttpsError} from "firebase-functions/v2/https";
import {DeviceRepository} from "../repositories/device-repository";
import {
  DEVICE_ALREADY_ASSOCIATED,
  PrimaryDeviceState,
  PrimaryNotificationTarget,
  RegisterDeviceInput,
  RegisterDeviceResult,
  SetPrimaryDeviceInput,
  SetPrimaryDeviceResult,
  UnregisterDeviceInput,
  UnregisterDeviceResult,
} from "../types/device-types";

/**
 * Rejects inactive devices and inconsistent ownership.
 * @param {string} uid Expected owner.
 * @param {PrimaryDeviceState} primary Primary candidate.
 * @return {boolean} Whether the candidate is valid.
 */
function isValidPrimary(uid: string, primary: PrimaryDeviceState): boolean {
  return primary.device?.isActive === true &&
    primary.installation?.ownerUid === uid;
}

/** Coordinates device business rules without accessing Firestore directly. */
export class DeviceService {
  /** @param {DeviceRepository} repository Device persistence. */
  constructor(private readonly repository: DeviceRepository) {}

  /**
   * Registers an installation and recovers a missing or invalid primary.
   * @param {string} uid Authenticated owner.
   * @param {RegisterDeviceInput} input Validated request.
   * @return {Promise} Committed registration status.
   */
  async registerOrCheckDevice(
    uid: string,
    input: RegisterDeviceInput,
  ): Promise<RegisterDeviceResult> {
    return this.repository.runTransaction(uid, input.deviceId, (state) => {
      if (state.installation && state.installation.ownerUid !== uid) {
        throw new HttpsError(
          "failed-precondition",
          "Installation is already associated.",
          {reason: DEVICE_ALREADY_ASSOCIATED},
        );
      }
      if (Boolean(state.device) !== Boolean(state.installation)) {
        throw new HttpsError(
          "failed-precondition", "Device association is inconsistent.",
        );
      }

      const isPrimary = state.settings?.primaryDeviceId === input.deviceId ||
        !isValidPrimary(uid, state.primary);
      state.saveRegistration(input);
      if (isPrimary && state.settings?.primaryDeviceId !== input.deviceId) {
        state.setPrimary(input.deviceId);
      }
      return {
        success: true,
        deviceId: input.deviceId,
        isPrimary,
        requiresPrimaryConfirmation: !isPrimary,
      };
    });
  }

  /**
   * Applies an explicit primary selection for an active associated device.
   * @param {string} uid Authenticated owner.
   * @param {SetPrimaryDeviceInput} input Validated request.
   * @return {Promise} Committed primary status.
   */
  async setPrimaryDevice(
    uid: string,
    input: SetPrimaryDeviceInput,
  ): Promise<SetPrimaryDeviceResult> {
    return this.repository.runTransaction(uid, input.deviceId, (state) => {
      if (state.installation && state.installation.ownerUid !== uid) {
        throw new HttpsError("permission-denied", "Device access denied.");
      }
      if (!state.device) {
        throw new HttpsError("not-found", "Device not found.");
      }
      if (!state.installation || !state.device.isActive) {
        throw new HttpsError(
          "failed-precondition", "Device is not actively associated.",
        );
      }
      if (state.settings?.primaryDeviceId !== input.deviceId) {
        state.setPrimary(input.deviceId);
      }
      return {success: true, deviceId: input.deviceId, isPrimary: true};
    });
  }

  /**
   * Releases ownership without promoting another installation.
   * @param {string} uid Authenticated owner.
   * @param {UnregisterDeviceInput} input Validated request.
   * @return {Promise} Committed disassociation result.
   */
  async unregisterDevice(
    uid: string,
    input: UnregisterDeviceInput,
  ): Promise<UnregisterDeviceResult> {
    return this.repository.runTransaction(uid, input.deviceId, (state) => {
      if (state.installation && state.installation.ownerUid !== uid) {
        throw new HttpsError("permission-denied", "Device access denied.");
      }
      const isPrimary = state.settings?.primaryDeviceId === input.deviceId;
      if (!state.installation && !state.device && !isPrimary) {
        return {success: true};
      }
      if (!state.installation || !state.device) {
        throw new HttpsError(
          "failed-precondition", "Device association is inconsistent.",
        );
      }
      state.removeAssociation();
      if (isPrimary) {
        state.setPrimary(null);
      }
      return {success: true};
    });
  }

  /**
   * Resolves the sole permitted push target; never falls back to a secondary.
   * @param {string} uid Recipient.
   * @return {Promise} Primary token or no eligible target.
   */
  async getPrimaryNotificationTarget(
    uid: string,
  ): Promise<PrimaryNotificationTarget | null> {
    const primary = await this.repository.findPrimaryDevice(uid);
    if (!isValidPrimary(uid, primary) || !primary.device?.fcmToken) {
      return null;
    }
    return {
      deviceId: primary.device.deviceId,
      fcmToken: primary.device.fcmToken,
    };
  }

  /**
   * Clears only the rejected token without changing device ownership.
   * @param {string} uid Recipient.
   * @param {PrimaryNotificationTarget} target Rejected delivery target.
   */
  async clearInvalidToken(
    uid: string,
    target: PrimaryNotificationTarget,
  ): Promise<void> {
    await this.repository.clearTokenIfUnchanged(
      uid, target.deviceId, target.fcmToken,
    );
  }
}
