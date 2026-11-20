import { timingSafeEqual } from 'node:crypto';

import type { Hex } from 'viem';

import type { Module } from '../../lib/module-factory';
import {
  reconcileServiceDeposit,
  settleServiceDeposit,
  verifyServiceDeposit,
} from '../../lib/services/facilitator';
import { parseServiceDeposit, parseServiceTerms } from '../../lib/services/protocol';
import { serviceContext, serviceEnabled } from '../../lib/services/runtime';

const authenticated = (provided: unknown) => {
  const expected = process.env.SERVICE_FACILITATOR_API_KEY;
  if (!expected || expected.length < 32 || typeof provided !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
};
// The service rail is deliberately separate from Paywall verify/settle, with no dev authentication bypass.
// Catch errors locally: the app-wide error logger records request bodies and must never see buyer signatures.
const ServicesModule: Module = {
  prefix: '/services',
  routes: ['verify', 'settle', 'reconcile'].map((operation) => (app) => {
    app.post(
      `/${operation}`,
      {
        bodyLimit: 16 * 1024,
        onRequest: async (request, reply) => {
          if (!authenticated(request.headers['x-api-key']))
            return reply.code(401).send({ error: 'SERVICE_UNAUTHORIZED' });
          if (!serviceEnabled())
            return reply.code(503).send({ error: 'SERVICE_ESCROW_DISABLED' });
        },
        errorHandler: (_error, _request, reply) =>
          reply.code(400).send({ error: 'INVALID_SERVICE_REQUEST' }),
      },
      async (request, reply) => {
        try {
          if (operation === 'reconcile') {
            const body = request.body as { terms?: unknown; transaction?: string };
            const terms = parseServiceTerms(body?.terms);
            if (body?.transaction && !/^0x[0-9a-f]{64}$/i.test(body.transaction))
              return reply.code(400).send({ error: 'INVALID_SERVICE_TRANSACTION' });
            return reply.send(
              await reconcileServiceDeposit(
                terms,
                await serviceContext(),
                body.transaction as Hex | undefined,
              ),
            );
          }
          const deposit = parseServiceDeposit(request.body);
          const context = await serviceContext();
          return reply.send(
            operation === 'verify'
              ? await verifyServiceDeposit(deposit, context)
              : await settleServiceDeposit(deposit, context),
          );
        } catch (error: any) {
          const code =
            typeof error?.message === 'string' &&
            /^(SERVICE_|INVALID_SERVICE_|INVALID_REFUND_)[A-Z_]+$/.test(error.message)
              ? error.message
              : 'SERVICE_OPERATION_UNAVAILABLE';
          return reply
            .code(code.startsWith('INVALID_') ? 400 : 503)
            .send({ error: code });
        }
      },
    );
  }),
};
export default ServicesModule;
