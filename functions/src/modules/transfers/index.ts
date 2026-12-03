import {authenticatedCallable} from "../../shared/callable";
import {auth, firestore} from "../../shared/firebase";
import {TransferRepository} from "./repositories/transfer-repository";
import {createTransferSchema} from "./schemas/transfer-schemas";
import {TransferService} from "./services/transfer-service";

const transferService = new TransferService(
  new TransferRepository(firestore), auth,
);

export const createTransfer = authenticatedCallable(
  createTransferSchema,
  (uid, input) => transferService.createTransfer(uid, input),
);
