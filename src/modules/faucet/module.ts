import { createModule, createRoute } from '~/lib/module-factory';

import { handleDrip } from './handlers/faucet-handler';
import { dripSchema } from './schemas/faucet-schema';

// * GIWA Sepolia 테스트 USDC faucet — boutlet-server 전용 내부 API
const FaucetModule = createModule({ prefix: '/faucet' }, [
  createRoute('/drip', 'POST', handleDrip, dripSchema),
]);

export default FaucetModule;
