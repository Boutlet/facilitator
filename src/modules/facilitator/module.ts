import { createModule, createRoute } from '~/lib/module-factory';

import {
  handleGetSupported,
  handleSettle,
  handleVerify,
} from './handlers/facilitator-handler';
import {
  getSupportedSchema,
  settleSchema,
  verifySchema,
} from './schemas/facilitator-schema';
import ServicesModule from './services-module';

// * x402 facilitator — boutlet 리소스 서버가 결제 검증/정산에 사용하는 내부 API
//   verify: 오프체인 사전 검증 (서명·잔고·nonce·유효기간·payTo)
//   settle: RevenueRouter.settle() 제출 → 수취 + curation 상태별 원자 분배
const FacilitatorModule = createModule({ prefix: '/facilitator' }, [
  ServicesModule,
  createRoute('/supported', 'GET', handleGetSupported, getSupportedSchema),
  createRoute('/verify', 'POST', handleVerify, verifySchema),
  createRoute('/settle', 'POST', handleSettle, settleSchema),
]);

export default FacilitatorModule;
