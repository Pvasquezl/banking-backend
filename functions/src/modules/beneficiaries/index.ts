import {authenticatedCallable} from "../../shared/callable";
import {auth, firestore} from "../../shared/firebase";
import {BeneficiaryRepository} from "./repositories/beneficiary-repository";
import {addBeneficiarySchema} from "./schemas/beneficiary-schemas";
import {BeneficiaryService} from "./services/beneficiary-service";

const beneficiaryService = new BeneficiaryService(
  new BeneficiaryRepository(firestore),
  auth,
);

export const addBeneficiary = authenticatedCallable(
  addBeneficiarySchema,
  (uid, input) => beneficiaryService.addBeneficiary(uid, input),
);
