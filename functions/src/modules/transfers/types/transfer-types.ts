import {z} from "zod";
import {AccountMatch} from "../../../shared/account-lookup";
import {
  createTransferSchema,
  transferPayloadSchema,
  transferResultSchema,
} from "../schemas/transfer-schemas";

export type CreateTransferInput = z.infer<typeof createTransferSchema>;
export type TransferPayload = z.infer<typeof transferPayloadSchema>;
export type CreateTransferResult = z.infer<typeof transferResultSchema>;

export interface TransferWrite {
  destination: AccountMatch & {ownerUid: string};
  sourceBalance: number;
  destinationBalance: number;
  payload: TransferPayload;
  result: CreateTransferResult;
}

export interface TransferTransactionState {
  request: unknown | null;
  source: unknown | null;
  destinations: AccountMatch[];
  beneficiary: unknown | null;
  complete(write: TransferWrite): void;
}
