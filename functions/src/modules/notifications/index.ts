import {messaging} from "../../shared/firebase";
import {deviceService} from "../devices";
import {NotificationService} from "./services/notification-service";

export const notificationService = new NotificationService(
  deviceService, messaging,
);
