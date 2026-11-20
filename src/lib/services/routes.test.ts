import assert from 'node:assert/strict';
import { test } from 'node:test';

import Fastify from 'fastify';

import ServicesModule from '../../modules/facilitator/services-module';
import { registerModule } from '../module-factory';

test('service routes fail closed without a dedicated key even in development', async () => {
  const beforeKey = process.env.SERVICE_FACILITATOR_API_KEY;
  const beforeEnabled = process.env.SERVICE_ESCROW_ENABLED;
  delete process.env.SERVICE_FACILITATOR_API_KEY;
  process.env.SERVICE_ESCROW_ENABLED = 'false';
  const app = Fastify({ logger: false });
  registerModule(app, ServicesModule);
  try {
    for (const action of ['verify', 'settle', 'reconcile']) {
      assert.equal(
        (await app.inject({ method: 'POST', url: `/services/${action}`, payload: {} }))
          .statusCode,
        401,
      );
    }
    process.env.SERVICE_FACILITATOR_API_KEY = 'k'.repeat(32);
    const disabled = await app.inject({
      method: 'POST',
      url: '/services/verify',
      headers: { 'x-api-key': 'k'.repeat(32) },
      payload: {},
    });
    assert.equal(disabled.statusCode, 503);
    assert.equal(disabled.json().error, 'SERVICE_ESCROW_DISABLED');
    process.env.SERVICE_ESCROW_ENABLED = 'true';
    const invalid = await app.inject({
      method: 'POST',
      url: '/services/verify',
      headers: { 'x-api-key': 'k'.repeat(32) },
      payload: { signature: 'DO_NOT_ECHO_ME' },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.body.includes('DO_NOT_ECHO_ME'), false);
    const oversized = await app.inject({
      method: 'POST',
      url: '/services/verify',
      headers: { 'x-api-key': 'k'.repeat(32) },
      payload: { data: 'x'.repeat(17000) },
    });
    assert.equal(oversized.statusCode, 400);
  } finally {
    if (beforeKey === undefined) delete process.env.SERVICE_FACILITATOR_API_KEY;
    else process.env.SERVICE_FACILITATOR_API_KEY = beforeKey;
    if (beforeEnabled === undefined) delete process.env.SERVICE_ESCROW_ENABLED;
    else process.env.SERVICE_ESCROW_ENABLED = beforeEnabled;
    await app.close();
  }
});
