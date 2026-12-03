import {z} from "zod";
import {
  addBeneficiarySchema,
  beneficiaryAccountSchema,
} from "../schemas/beneficiary-schemas";

export type AddBeneficiaryInput = z.infer<typeof addBeneficiarySchema>;
export type BeneficiaryAccount = z.infer<typeof beneficiaryAccountSchema>;

export interface BeneficiaryDetails {
  accountNumber: string;
  accountNumberMasked: string;
  holderName: string;
  accountType: BeneficiaryAccount["accountType"];
  currency: "GTQ";
}

export interface AddBeneficiaryResult {
  success: true;
  beneficiary: BeneficiaryDetails;
}

export interface AccountRecord {
  ownerUid: string | null;
  data: unknown;
}

export interface BeneficiaryTransactionState {
  accounts: AccountRecord[];
  profile: unknown | null;
  beneficiary: unknown | null;
  saveBeneficiary(details: BeneficiaryDetails, create: boolean): void;
}
