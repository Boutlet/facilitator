import { Schema } from 'mongoose';

import { generateModel, MongoDB } from '../mongoose';

export type ServiceDepositJournal = {
  _id: string;
  chainId: number;
  escrow: string;
  orderId: string;
  relayer: string;
  nonce: number;
  payloadHash: string;
  rawTransaction?: string;
  transaction?: string;
  createdAt: Date;
  data: string;
  gas: string;
  gasPrice: string;
  termsBindingHash: string;
};
const schema = new Schema<ServiceDepositJournal>(
  {
    _id: { type: String, required: true },
    chainId: { type: Number, required: true },
    escrow: { type: String, required: true },
    orderId: { type: String, required: true },
    relayer: { type: String, required: true },
    nonce: { type: Number, required: true },
    payloadHash: { type: String, required: true },
    rawTransaction: String,
    transaction: String,
    termsBindingHash: { type: String, required: true },
    data: { type: String, required: true },
    gas: { type: String, required: true },
    gasPrice: { type: String, required: true },
    createdAt: { type: Date, default: Date.now },
  },
  { writeConcern: { w: 'majority', j: true } },
);
// A dedicated service signer is required. All replicas share this durable nonce allocation.
schema.index({ chainId: 1, relayer: 1, nonce: 1 }, { unique: true });
// No TTL: ambiguous broadcasts must remain reconcilable after restarts or cache eviction.
const models = generateModel<ServiceDepositJournal>(
  [MongoDB.DB],
  'ServiceDepositJournal',
  schema,
);
export const serviceDepositJournalModel = models.getModel;
export default models.getModel;
