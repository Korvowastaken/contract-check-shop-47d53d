import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { fakeWorld, runApp } from '../kit/testing.mjs';
import * as logic from '../app/logic.mjs';
const policy = JSON.parse(fs.readFileSync(new URL('../app/policy.json', import.meta.url)));

test('happy path refund', async () => {
  const world = fakeWorld({
    helpdesk_get_ticket: () => ({ ticket_id: 'T1', ticket: {}, text: 'Please refund $5.00 for order O-1', replies: 0 }),
    payments_get: () => ({ order_id: 'O-1', paid: 1000, refunded: 0, credited: 0, remaining: 1000 }),
    payments_refund: () => ({ status: 'settled', refund_id: 'RF1' }),
  });
  const { outputs } = await runApp({ policy, logic, world, deliveries: [
    { kind: 'ticket.created', virtual_now: '2026-01-01T00:00:00Z', payload: { ticket_id: 'T1', order_id: 'O-1' } },
    { kind: 'ticket.created', virtual_now: '2026-01-01T00:00:00Z', payload: { ticket_id: 'T1', order_id: 'O-1' } },
    { kind: 'bogus', virtual_now: '2026-01-01T00:00:00Z', payload: {} },
  ] });
  assert.equal(outputs[0].status, 'handled');
  assert.equal(world.effects.filter(e => e.tool === 'payments_refund').length, 1);
  assert.ok(world.effects.some(e => e.tool === 'helpdesk_set_status' && e.args.status === 'solved'));
  assert.equal(outputs[2].status, 'rejected');
});
