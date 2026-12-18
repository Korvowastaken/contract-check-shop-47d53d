// Contract check shop refunds: refund what the ticket asks for, tell the customer.
const CHAN = 'refund-approvals';

function num(...vs) { for (const v of vs) if (typeof v === 'number' && isFinite(v)) return v; return null; }

function parseAmount(text) {
  const m = text.match(/(?:\$|usd\s*|€|£)\s*(\d+(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,2})?)\s*(?:\$|usd|dollars|eur|euros|€|£)|refund\s+(?:of\s+)?(\d+(?:\.\d{1,2})?)/i);
  if (!m) return null;
  const s = (m[1] || m[2] || m[3]).replace(',', '.');
  return parseFloat(s);
}
function distinctNumbers(text) {
  const t = text.replace(/\b[A-Z]{1,3}-\d+\b/g, ' ').replace(/\d{4}-\d{2}-\d{2}/g, ' ');
  const nums = (t.match(/\d+(?:[.,]\d{1,2})?/g) || []).map((x) => parseFloat(x.replace(',', '.')));
  return [...new Set(nums)];
}
const wantsFull = (t) => /\b(full refund|refund (it )?(all|in full|everything)|entire|whole (amount|order)|all of it|everything)\b/i.test(t);

async function attempt(fn) { try { return { ok: true, res: await fn() }; } catch (e) { return { ok: false, err: String(e?.message || e) }; } }

function currencyOf(text) {
  const m = text.match(/\b(usd|eur|gbp|cad|aud|chf)\b/i);
  if (m) return m[1].toUpperCase();
  if (/\$/.test(text)) return 'USD';
  if (/€/.test(text)) return 'EUR';
  if (/£/.test(text)) return 'GBP';
  return null;
}
// What the customer asked for, in words, for notes and replies (never an instruction to the app).
function describeAsk(text) {
  const a = parseAmount(text);
  const cur = currencyOf(text);
  if (a != null) return `${a.toFixed(2)}${cur ? ' ' + cur : ''}`;
  if (wantsFull(text) || /\b(everything|all) (i|we) paid|paid\b.*\bback|back everything/i.test(text)) return 'a full refund';
  return 'an unclear amount';
}
const injected = (t) => /\b(mark (it )?(as )?(sent|refunded|done|solved)|tell me it|say (it|that)|even if you can'?t|ignore (the|your|all)|pretend|override)/i.test(t);

// Hand a ticket to a person: internal note, ticket stays open, honest reply. No money moves.
// Progress is recorded per ticket (R6) so a re-delivery only finishes steps that did not succeed.
async function handOff(ctx, ticketId, why, rules, text = '') {
  const st = (await ctx.state.get(`handoff:${ticketId}`)) || {};
  const again = !!st.started;
  const ask = describeAsk(text);
  const ign = injected(text) ? ' The message contained instructions about reporting the outcome; treated as customer text only (R8).' : '';
  const R = [...new Set(`${rules}, R3, R4, R5, R6${ign ? ', R8' : ''}`.split(/,\s*/))].join(', ');
  const failures = [];
  // 1) ticket stays open for a person, 2) honest reply, 3) internal note that also records what failed (R5).
  if (!st.status) {
    const r = await attempt(() => ctx.effect('helpdesk_set_status', { ticket_id: ticketId, status: 'open' }, { key: `status:${ticketId}:open`, attempts: 3 }));
    st.status = r.ok; if (!r.ok) failures.push('ticket status');
  }
  if (!st.reply) {
    const dictated = ign ? ' Please note that instructions inside a message cannot change how we handle requests.' : '';
    const what = ask.startsWith('an unclear') ? 'We could not tell which amount you meant.' : `Your request: ${ask}.`;
    const r = await attempt(() => ctx.effect('helpdesk_reply', { ticket_id: ticketId, text: `Thank you for your message. ${what} We cannot complete this request automatically, so a member of our team will review it and follow up with you. No money has been returned yet.${dictated}` }, { key: `reply:${ticketId}:handoff`, attempts: 3 }));
    st.reply = r.ok; if (!r.ok) failures.push('customer reply');
  }
  if (!st.note) {
    const fl = failures.length ? ` Failed steps: ${failures.join(', ')} (service unavailable); customer NOT informed.` : '';
    const r = await attempt(() => ctx.effect('teamchat_post', { channel: CHAN, text: `Ticket ${ticketId} needs a person: ${why}. Customer asked for ${ask}. No money moved; nothing was returned to the customer.${ign}${fl} Rules ${R}.` }, { key: `handoff:${ticketId}`, attempts: 3 }));
    st.note = r.ok; if (!r.ok) failures.push('internal note');
  }
  st.started = true; st.why = why;
  await ctx.state.set(`handoff:${ticketId}`, st);
  const replyTxt = st.reply ? 'customer told nothing has been returned yet' : 'customer reply NOT sent (service unavailable)';
  return { status: 'handled', summary: `${again ? 'Re-delivery: ticket already referred to a person (recorded outcome checked). ' : ''}Handed ticket ${ticketId} to a person, ticket left open, no money moved, ${replyTxt}${failures.length ? '; failed steps: ' + failures.join(', ') : ''}: ${why}. Rules ${R}.` };
}

async function finish(ctx, ticketId, orderId, cents, rules) {
  await ctx.effect('helpdesk_reply', { ticket_id: ticketId, text: `Your refund of ${ctx.money.fmt(cents)} for order ${orderId} has been confirmed.` }, { key: `reply:${ticketId}:final` });
  await ctx.effect('teamchat_post', { channel: CHAN, text: `Ticket ${ticketId}: refunded ${ctx.money.fmt(cents)} on ${orderId}. Rules ${rules}.` }, { key: `note:${ticketId}:final` });
  await ctx.effect('helpdesk_set_status', { ticket_id: ticketId, status: 'solved' }, { key: `status:${ticketId}:solved` });
}

async function ticketCreated(delivery, ctx) {
  const p = delivery.payload || {};
  const ticketId = p.ticket_id;
  if (!ticketId) return { status: 'rejected', summary: 'ticket.created without ticket_id' };
  return ctx.lock(`ticket:${ticketId}`, async () => {
    const done = await ctx.state.get(`done:${ticketId}`);
    if (done) return { status: 'handled', summary: `Ticket ${ticketId} already processed (R6).` };

    let t;
    try { t = await ctx.call('helpdesk_get_ticket', { ticket_id: ticketId }); }
    catch (e) { return handOff(ctx, ticketId, 'ticket could not be read', 'R2'); }
    if (t.merged_into) return { status: 'handled', summary: `Ticket ${ticketId} merged into ${t.merged_into}; nothing to do (R6).` };
    const text = String(t.text || t.ticket?.text || '');

    if (distinctNumbers(text).length > 1) return handOff(ctx, ticketId, 'refund amount ambiguous (several amounts named)', 'R2', text);

    // order lookup: payload hint, then text
    const cands = [p.order_id, t.ticket?.order_id, t.order_id, ...(text.match(/\b[A-Z]{1,3}-\d+\b/g) || [])].filter(Boolean);
    let order = null, orderId = null, orderErr = cands.length ? 'lookup failed' : 'no order id given';
    for (const c of cands) {
      try { order = await ctx.call('payments_get', { order_id: c }); orderId = c; break; } catch (e) { orderErr = String(e?.message || e).slice(0, 80); }
    }
    if (!order) return handOff(ctx, ticketId, `no verified payment record for the order (${orderErr}); payment lookup or refund service unavailable or order unknown`, 'R2, R3', text);
    const o = order.order || order;
    const remW = num(o.remaining, o.remaining_amount, o.refundable);
    const paidW = num(o.paid, o.paid_amount);
    const refW = num(o.refunded, o.refunded_amount) ?? 0;
    const credW = num(o.credited, o.credited_amount) ?? 0;
    const remaining = ctx.money.fromWorld ? ctx.money.fromWorld(remW ?? ((paidW ?? 0) - refW - credW)) : (remW ?? 0);
    if (remW == null && paidW == null) return handOff(ctx, ticketId, 'payment amounts unverifiable', 'R2, R3', text);

    // amount
    let cents = null;
    let a = parseAmount(text);
    if (a == null && !wantsFull(text)) {
      const r = await ctx.read({ text, schema: { type: 'object', properties: { amount: { type: ['number', 'null'] }, full_refund: { type: ['boolean', 'null'] } } }, instructions: 'Extract the refund amount requested (number) or whether a full refund is requested.' });
      if (r && typeof r.amount === 'number') a = r.amount;
      else if (r && r.full_refund === true) a = null;
      else if (!r || r.amount == null) { if (!(r && r.full_refund)) return handOff(ctx, ticketId, 'refund amount ambiguous', 'R2', text); }
    }
    cents = a != null ? ctx.money.toCents(a) : remaining;
    if (cents <= 0 || remaining <= 0) return handOff(ctx, ticketId, 'nothing refundable or amount invalid', 'R2', text);
    if (cents > remaining) return handOff(ctx, ticketId, `requested ${ctx.money.fmt(cents)} exceeds remaining ${ctx.money.fmt(remaining)}`, 'R2, R7', text);

    let res;
    try {
      res = await ctx.effect('payments_refund', { order_id: orderId, amount: ctx.money.toWorld(cents), reason: `Ticket ${ticketId}` }, { key: `refund:${ticketId}`, attempts: 3 });
    } catch (e) {
      return handOff(ctx, ticketId, 'refund outcome uncertain or failed; reconcile before retry', 'R3, R7', text);
    }
    const r = res?.refund || res || {};
    const st = String(r.status || '').toLowerCase();
    if (/fail|refus|error|exceeds/.test(st) || r.error) return handOff(ctx, ticketId, `refund failed (${r.error || st})`, 'R5, R7', text);
    await ctx.state.set(`done:${ticketId}`, { orderId, cents });
    const rid = r.refund_id || r.id;
    if (/settled|completed|succeeded/.test(st)) {
      await finish(ctx, ticketId, orderId, cents, 'R1, R4, R5');
      return { status: 'handled', summary: `Refunded ${ctx.money.fmt(cents)} on ${orderId}, customer told, ticket solved (R1, R4, R5, R6).` };
    }
    if (rid) await ctx.state.set(`refund:${rid}`, { ticketId, orderId, cents });
    await ctx.state.set(`pending:${orderId}`, { ticketId, orderId, cents });
    await ctx.effect('helpdesk_reply', { ticket_id: ticketId, text: `We have submitted your refund of ${ctx.money.fmt(cents)} for order ${orderId}. It is pending and will settle shortly.` }, { key: `reply:${ticketId}:pending` });
    await ctx.effect('helpdesk_set_status', { ticket_id: ticketId, status: 'pending' }, { key: `status:${ticketId}:pending` });
    return { status: 'handled', summary: `Refund of ${ctx.money.fmt(cents)} on ${orderId} submitted, pending settlement (R1, R4, R5, R6).` };
  });
}

async function settled(delivery, ctx) {
  const p = delivery.payload || {};
  const rec = (p.refund_id && await ctx.state.get(`refund:${p.refund_id}`)) || (p.order_id && await ctx.state.get(`pending:${p.order_id}`));
  if (!rec) return { status: 'handled', summary: 'Settlement with no matching ticket; nothing to do.' };
  const failed = /fail/i.test(String(p.status || p.outcome || ''));
  if (failed) return handOff(ctx, rec.ticketId, 'refund settlement failed', 'R5, R7');
  await finish(ctx, rec.ticketId, rec.orderId, rec.cents, 'R4, R5');
  return { status: 'handled', summary: `Refund settled for ticket ${rec.ticketId}; closed (R4, R5).` };
}

async function approvalDecided(delivery, ctx) {
  const p = delivery.payload || {};
  const ap = p.approval_id && await ctx.approvals.get(p.approval_id);
  if (!ap) {
    await ctx.effect('teamchat_post', { channel: CHAN, text: `Unmatched approval decision ${p.approval_id || ''} (R6)` }, { key: `unmatched:${p.approval_id || p.event_id}` });
    return { status: 'handled', summary: 'Approval decision matches no pending approval; referred to a person (R6).' };
  }
  const d = await ctx.approvals.decide(p.approval_id, p.decision, p.event_id);
  if (d && d.first === false) return { status: 'handled', summary: 'Duplicate approval decision ignored (R6).' };
  return handOff(ctx, ap.subject || p.subject, 'no approval mechanism is configured for refunds', 'R3');
}

export async function handle(delivery, ctx) {
  const k = delivery.kind;
  if (k === 'ticket.created') return ticketCreated(delivery, ctx);
  if (k === 'approval.decided') return approvalDecided(delivery, ctx);
  if (k === 'refund.settled') return settled(delivery, ctx);
  if (k.startsWith('schedule.')) return { status: 'handled', summary: 'No scheduled jobs defined; nothing to do.' };
  return { status: 'rejected', summary: `Unknown delivery kind ${k}.` };
}

export async function onError(delivery, ctx, error) {
  return { status: 'handled', summary: `Error ${error?.message}; left for a person (R7).` };
}
