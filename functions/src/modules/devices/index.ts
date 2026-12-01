import {authenticatedCallable} from "../../shared/callable";
import {firestore} from "../../shared/firebase";
import {DeviceRepository} from "./repositories/device-repository";
import {
  registerDeviceSchema,
  setPrimaryDeviceSchema,
  unregisterDeviceSchema,
} from "./schemas/device-schemas";
import {DeviceService} from "./services/device-service";

export const deviceService = new DeviceService(new DeviceRepository(firestore));

export const registerOrCheckDevice = authenticatedCallable(
  registerDeviceSchema,
  (uid, input) => deviceService.registerOrCheckDevice(uid, input),
);

export const setPrimaryDevice = authenticatedCallable(
  setPrimaryDeviceSchema,
  (uid, input) => deviceService.setPrimaryDevice(uid, input),
);

export const unregisterDevice = authenticatedCallable(
  unregisterDeviceSchema,
  (uid, input) => deviceService.unregisterDevice(uid, input),
);
