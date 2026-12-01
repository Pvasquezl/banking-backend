import {Message, Messaging} from "firebase-admin/messaging";
import {logger} from "firebase-functions";
import {DeviceService} from "../../devices/services/device-service";

const INVALID_TOKEN_CODES = new Set([
  "messaging/invalid-registration-token",
  "messaging/registration-token-not-registered",
]);

export type NotificationResult =
  {status: "sent"} |
  {status: "skipped"; reason: "no-primary-token"} |
  {status: "failed"; reason: "invalid-token" | "delivery-error"};

/** Best-effort push delivery for already committed business operations. */
export class NotificationService {
  /**
   * @param {DeviceService} devices Primary device selection.
   * @param {Messaging} messaging FCM client.
   */
  constructor(
    private readonly devices: DeviceService,
    private readonly messaging: Pick<Messaging, "send">,
  ) {}

  /**
   * Returns an explicit delivery outcome without throwing into business flows.
   * @param {string} uid Recipient.
   * @param {object} notification Non-sensitive display text.
   * @return {Promise} Delivery outcome.
   */
  async sendToPrimaryDevice(
    uid: string,
    notification: NonNullable<Message["notification"]>,
  ): Promise<NotificationResult> {
    try {
      const target = await this.devices.getPrimaryNotificationTarget(uid);
      if (!target) {
        logger.info("Push notification skipped: no primary token.");
        return {status: "skipped", reason: "no-primary-token"};
      }

      try {
        await this.messaging.send({token: target.fcmToken, notification});
        return {status: "sent"};
      } catch (error: unknown) {
        const code = typeof error === "object" && error !== null &&
          "code" in error ? error.code : undefined;
        if (typeof code === "string" && INVALID_TOKEN_CODES.has(code)) {
          await this.devices.clearInvalidToken(uid, target);
          logger.warn("Push token rejected and conditionally cleared.");
          return {status: "failed", reason: "invalid-token"};
        }
        throw error;
      }
    } catch {
      // Admin errors can include the token or request; never log raw errors.
      logger.error("Push notification delivery failed.");
      return {status: "failed", reason: "delivery-error"};
    }
  }
}
