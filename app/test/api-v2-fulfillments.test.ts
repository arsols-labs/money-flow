// CRUD API v2 — existing-operation fulfillment and planned-to-operation conversion.
import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { errorBody, errorOf } from './api-error-helpers';
import {
  setupApiV2Suite,
  api,
  createAccount,
  createPlannedItem,
  createRecurringItem,
  createOperation,
} from './helpers/api-v2-helpers';
import { seedTestRecurringPolicies } from './seed-test-rules';

setupApiV2Suite();

describe('existing-operation fulfillment', () => {
  it('links an existing operation to a planned item without changing provenance, count, or balance', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const accountId = account.id as number;
    const { planned_item: planned } = await createPlannedItem(accountId, {
      date: '2026-09-01', amount_minor: -1000, currency: 'USD', category: 'Housing',
    });
    const { operation } = await createOperation(accountId, {
      date: '2026-09-01', amount_minor: -1000, item: 'Аренда', category: 'Housing',
    });
    await env.DB.prepare("UPDATE operations SET source = 'agent' WHERE id = ?").bind(operation.id).run();
    operation.source = 'agent';
    const before = await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>();
    const beforeCount = await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first<{ count: number }>();

    const response = await api('POST', `/api/v2/planned-items/${planned.id}/fulfill-existing`, {
      operation_id: operation.id,
    });
    expect(response.status).toBe(201);
    const body: any = await response.json();
    expect(body.status).toBe('linked');
    expect(body.planned_item).toMatchObject({ done: true, fulfillment: { type: 'linked', operation_id: operation.id } });
    expect(body.operation).toMatchObject({ id: operation.id, source: 'agent', planned_item_id: null });
    expect(await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first()).toEqual(before);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first()).toEqual(beforeCount);

    const replay = await api('POST', `/api/v2/planned-items/${planned.id}/fulfill-existing`, { operation_id: operation.id });
    expect(replay.status).toBe(200);
    expect((await replay.json() as any).status).toBe('already-linked');

    const reopened = await api('PATCH', `/api/v2/planned-items/${planned.id}`, { done: false });
    expect(reopened.status).toBe(200);
    expect((await reopened.json()) as Record<string, unknown>).toMatchObject({
      planned_item: { id: planned.id, done: false, fulfillment: null },
    });
    expect((await env.DB.prepare('SELECT source FROM operations WHERE id = ?').bind(operation.id).first<{ source: string }>())?.source).toBe('agent');
    expect(await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first()).toEqual(before);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first()).toEqual(beforeCount);
  });

  it('links several existing operations to one recurring occurrence and rejects incompatible reuse', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const accountId = account.id as number;
    const { recurring_item: recurring } = await createRecurringItem(accountId, {
      title: 'Продукты', category: 'Продукты', next_due_date: '2026-09-01', amount_minor: -1300,
    });
    const first = (await createOperation(accountId, {
      date: '2026-09-01', item: 'Хлеб', category: 'Продукты', amount_minor: -600,
    })).operation;
    const second = (await createOperation(accountId, {
      date: '2026-09-01', item: 'Молоко', category: 'Продукты', amount_minor: -700,
    })).operation;
    const before = await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>();
    const beforeCount = await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first<{ count: number }>();

    const response = await api('POST', `/api/v2/recurring-items/${recurring.id}/fulfill-existing`, {
      period_due_date: '2026-09-01', operation_ids: [second.id, first.id],
    });
    expect(response.status).toBe(201);
    const body: any = await response.json();
    expect(body.status).toBe('linked');
    expect(body.fulfillment).toMatchObject({
      recurring_item_id: recurring.id, period_due_date: '2026-09-01', outcome: 'linked',
      evidence_quantity: 1,
      operation_ids: [first.id, second.id],
    });
    expect(body.recurring_item.next_due_date).toBe('2026-09-02');
    expect(await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first()).toEqual(before);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first()).toEqual(beforeCount);

    const replay = await api('POST', `/api/v2/recurring-items/${recurring.id}/fulfill-existing`, {
      period_due_date: '2026-09-01', operation_ids: [first.id, second.id],
    });
    expect(replay.status).toBe(200);
    expect((await replay.json() as any).status).toBe('already-linked');

    const conflict = await api('POST', `/api/v2/recurring-items/${recurring.id}/fulfill-existing`, {
      period_due_date: '2026-09-01', operation_ids: [first.id],
    });
    expect(conflict.status).toBe(409);
  });

  it('uses explicit evidence_quantity only to validate discrete units and advances exactly one occurrence', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const recurring = (await createRecurringItem(account.id, {
      title: 'Сигареты', category: 'Smoking', next_due_date: '2026-09-01', amount_minor: -53000,
    })).recurring_item;
    const operation = (await createOperation(account.id, {
      date: '2026-09-01', item: '3 packs', category: 'Smoking', amount_minor: -159000,
    })).operation;

    const withoutQuantity = await api('POST', `/api/v2/recurring-items/${recurring.id}/fulfill-existing`, {
      period_due_date: '2026-09-01', operation_ids: [operation.id],
    });
    expect(withoutQuantity.status).toBe(400);

    const linked = await api('POST', `/api/v2/recurring-items/${recurring.id}/fulfill-existing`, {
      period_due_date: '2026-09-01', operation_ids: [operation.id], evidence_quantity: 3,
    });
    expect(linked.status).toBe(201);
    expect(await linked.json()).toMatchObject({
      evidence_quantity: 3,
      recurring_item: { next_due_date: '2026-09-02' },
      fulfillment: { evidence_quantity: 3, period_due_date: '2026-09-01' },
    });

    const mismatchedReplay = await api('POST', `/api/v2/recurring-items/${recurring.id}/fulfill-existing`, {
      period_due_date: '2026-09-01', operation_ids: [operation.id], evidence_quantity: 2,
    });
    expect(mismatchedReplay.status).toBe(409);
  });

  it('rejects recurring fulfillment across accounts and leaves the ledger unchanged', async () => {
    const firstAccount = (await createAccount({ name: 'A', balance_minor: 100000 })).account;
    const secondAccount = (await createAccount({ name: 'B', balance_minor: 50000 })).account;
    const recurring = (await createRecurringItem(firstAccount.id, { category: 'Продукты' })).recurring_item;
    const operation = (await createOperation(secondAccount.id, {
      date: '2026-09-01', category: 'Продукты', amount_minor: -1000,
    })).operation;
    const before = (await env.DB.prepare('SELECT id, balance_minor FROM accounts ORDER BY id').all()).results;

    const response = await api('POST', `/api/v2/recurring-items/${recurring.id}/fulfill-existing`, {
      period_due_date: '2026-09-01', operation_ids: [operation.id],
    });
    expect(response.status).toBe(400);
    expect((await env.DB.prepare('SELECT id, balance_minor FROM accounts ORDER BY id').all()).results).toEqual(before);
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_period_fulfillments').first<{ count: number }>())?.count).toBe(0);
  });

  it('does not use a refund to fulfill a planned income with the same amount', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const planned = (await createPlannedItem(account.id, {
      date: '2026-09-01', title: 'Доход', amount_minor: 1000,
    })).planned_item;
    const operation = (await createOperation(account.id, {
      date: '2026-09-01', kind: 'refund', item: 'Возврат', amount_minor: 1000,
    })).operation;
    const response = await api('POST', `/api/v2/planned-items/${planned.id}/fulfill-existing`, {
      operation_id: operation.id,
    });
    expect(response.status).toBe(400);
    expect((await errorBody(response)).code).toBe('FULFILLMENT_KIND_MISMATCH');
  });

  it('does not delete an operation that is durable evidence for a recurring occurrence', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const recurring = (await createRecurringItem(account.id, {
      category: 'Продукты', next_due_date: '2026-09-01',
    })).recurring_item;
    const operation = (await createOperation(account.id, {
      date: '2026-09-01', category: 'Продукты', amount_minor: -1000,
    })).operation;
    expect((await api('POST', `/api/v2/recurring-items/${recurring.id}/fulfill-existing`, {
      period_due_date: '2026-09-01', operation_ids: [operation.id],
    })).status).toBe(201);

    const response = await api('DELETE', `/api/v2/operations/${operation.id}`);
    expect(response.status).toBe(409);
    expect((await errorBody(response)).code).toBe('OPERATION_FULFILLS_RECURRING');
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations WHERE id = ?').bind(operation.id).first<{ count: number }>())?.count).toBe(1);
    expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(account.id).first<{ balance_minor: number }>())?.balance_minor).toBe(99000);
  });

  describe('cancel-period-fulfillment', () => {
    it('cancels a materialized period, leaves the operation, then delete succeeds', async () => {
      const { account } = await createAccount({ balance_minor: 100000 });
      const recurring = (await createRecurringItem(account.id, {
        title: 'Ежедневные', next_due_date: '2026-09-20',
      })).recurring_item;
      const closed = await api('POST', `/api/v2/recurring-items/${recurring.id}/close-period`, {});
      expect(closed.status).toBe(201);
      const closedBody = await closed.json() as {
        operation: { id: number; amount_minor: number };
        recurring_item: { next_due_date: string };
      };
      expect(closedBody.recurring_item.next_due_date).toBe('2026-09-21');
      expect((await api('DELETE', `/api/v2/operations/${closedBody.operation.id}`)).status).toBe(409);

      const cancel = await api('POST', `/api/v2/recurring-items/${recurring.id}/cancel-period-fulfillment`, {
        period_due_date: '2026-09-20',
      });
      expect(cancel.status).toBe(200);
      expect(await cancel.json()).toMatchObject({
        recurring_item: { id: recurring.id, next_due_date: '2026-09-20', active: true },
        canceled: {
          recurring_item_id: recurring.id,
          period_due_date: '2026-09-20',
          outcome: 'materialized',
          operation_ids: [closedBody.operation.id],
        },
      });
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operation_fulfillment_links').first<{ count: number }>())?.count).toBe(0);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_period_fulfillments').first<{ count: number }>())?.count).toBe(0);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations WHERE id = ?').bind(closedBody.operation.id).first<{ count: number }>())?.count).toBe(1);
      expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(account.id).first<{ balance_minor: number }>())?.balance_minor).toBe(99000);

      expect((await api('DELETE', `/api/v2/operations/${closedBody.operation.id}`)).status).toBe(204);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations WHERE id = ?').bind(closedBody.operation.id).first<{ count: number }>())?.count).toBe(0);
      expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(account.id).first<{ balance_minor: number }>())?.balance_minor).toBe(100000);
    });

    it('cancels a linked period so leftover operations become deletable', async () => {
      const { account } = await createAccount({ balance_minor: 100000 });
      const recurring = (await createRecurringItem(account.id, {
        category: 'Продукты', next_due_date: '2026-09-20',
      })).recurring_item;
      const operation = (await createOperation(account.id, {
        date: '2026-09-20', category: 'Продукты', amount_minor: -1000,
      })).operation;
      expect((await api('POST', `/api/v2/recurring-items/${recurring.id}/fulfill-existing`, {
        period_due_date: '2026-09-20', operation_ids: [operation.id],
      })).status).toBe(201);

      const cancel = await api('POST', `/api/v2/recurring-items/${recurring.id}/cancel-period-fulfillment`, {
        period_due_date: '2026-09-20',
      });
      expect(cancel.status).toBe(200);
      expect((await cancel.json() as { canceled: { outcome: string } }).canceled.outcome).toBe('linked');
      expect((await env.DB.prepare('SELECT next_due_date FROM recurring_items WHERE id = ?').bind(recurring.id).first<{ next_due_date: string }>())?.next_due_date).toBe('2026-09-20');
      expect((await api('DELETE', `/api/v2/operations/${operation.id}`)).status).toBe(204);
    });

    it('cancels a skip so skip_period can be re-applied later', async () => {
      const { account } = await createAccount({ balance_minor: 50000 });
      const recurring = (await createRecurringItem(account.id, {
        title: 'Аналитика', next_due_date: '2026-09-20',
      })).recurring_item;
      expect((await api('POST', `/api/v2/recurring-items/${recurring.id}/skip-period`, {})).status).toBe(200);
      expect((await env.DB.prepare('SELECT next_due_date FROM recurring_items WHERE id = ?').bind(recurring.id).first<{ next_due_date: string }>())?.next_due_date).toBe('2026-09-21');

      const cancel = await api('POST', `/api/v2/recurring-items/${recurring.id}/cancel-period-fulfillment`, {
        period_due_date: '2026-09-20',
      });
      expect(cancel.status).toBe(200);
      expect((await cancel.json() as { canceled: { outcome: string } }).canceled.outcome).toBe('skipped');
      expect((await env.DB.prepare('SELECT next_due_date FROM recurring_items WHERE id = ?').bind(recurring.id).first<{ next_due_date: string }>())?.next_due_date).toBe('2026-09-20');
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first<{ count: number }>())?.count).toBe(0);
      expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(account.id).first<{ balance_minor: number }>())?.balance_minor).toBe(50000);

      const skippedAgain = await api('POST', `/api/v2/recurring-items/${recurring.id}/skip-period`, {});
      expect(skippedAgain.status).toBe(200);
      expect((await skippedAgain.json() as { fulfillment: { outcome: string; period_due_date: string } }).fulfillment)
        .toMatchObject({ outcome: 'skipped', period_due_date: '2026-09-20' });
    });

    it('fails closed on bad ids and unknown periods without mutating history', async () => {
      const { account } = await createAccount({ balance_minor: 100000 });
      const recurring = (await createRecurringItem(account.id, {
        next_due_date: '2026-09-20',
      })).recurring_item;
      expect((await api('POST', `/api/v2/recurring-items/${recurring.id}/skip-period`, {})).status).toBe(200);

      expect((await api('POST', '/api/v2/recurring-items/999999/cancel-period-fulfillment', {
        period_due_date: '2026-09-20',
      })).status).toBe(404);
      expect((await api('POST', '/api/v2/recurring-items/abc/cancel-period-fulfillment', {
        period_due_date: '2026-09-20',
      })).status).toBe(404);
      const badDate = await api('POST', `/api/v2/recurring-items/${recurring.id}/cancel-period-fulfillment`, {
        period_due_date: '20-09-2026',
      });
      expect(badDate.status).toBe(400);
      const missingPeriod = await api('POST', `/api/v2/recurring-items/${recurring.id}/cancel-period-fulfillment`, {
        period_due_date: '2026-09-21',
      });
      expect(missingPeriod.status).toBe(404);
      expect((await errorBody(missingPeriod)).code).toBe('RECURRING_PERIOD_FULFILLMENT_NOT_FOUND');
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_period_fulfillments').first<{ count: number }>())?.count).toBe(1);
    });

    it('does not rewind the schedule when a later period remains fulfilled', async () => {
      const { account } = await createAccount({ balance_minor: 100000 });
      const recurring = (await createRecurringItem(account.id, {
        next_due_date: '2026-09-20',
      })).recurring_item;
      expect((await api('POST', `/api/v2/recurring-items/${recurring.id}/close-period`, {})).status).toBe(201);
      expect((await api('POST', `/api/v2/recurring-items/${recurring.id}/skip-period`, {})).status).toBe(200);

      const cancel = await api('POST', `/api/v2/recurring-items/${recurring.id}/cancel-period-fulfillment`, {
        period_due_date: '2026-09-20',
      });
      expect(cancel.status).toBe(200);
      expect((await cancel.json() as { recurring_item: { next_due_date: string } }).recurring_item.next_due_date).toBe('2026-09-22');
      const history = await api('GET', `/api/v2/recurring-fulfillments?recurring_item_id=${recurring.id}`);
      expect(await history.json()).toMatchObject({
        recurring_fulfillments: [{ period_due_date: '2026-09-21', outcome: 'skipped' }],
      });
    });

    it('reactivates a finished rule when its last closed period is canceled', async () => {
      const { account } = await createAccount({ balance_minor: 100000 });
      const recurring = (await createRecurringItem(account.id, {
        frequency: 'monthly',
        day_of_month: 20,
        next_due_date: '2026-09-20',
        end_date: '2026-09-20',
      })).recurring_item;
      const closed = await api('POST', `/api/v2/recurring-items/${recurring.id}/close-period`, {});
      expect(closed.status).toBe(201);
      expect((await closed.json() as { recurring_item: { active: boolean } }).recurring_item.active).toBe(false);

      const cancel = await api('POST', `/api/v2/recurring-items/${recurring.id}/cancel-period-fulfillment`, {
        period_due_date: '2026-09-20',
      });
      expect(cancel.status).toBe(200);
      expect(await cancel.json()).toMatchObject({
        recurring_item: { active: true, next_due_date: '2026-09-20' },
      });
    });
  });

  describe('booking guards', () => {
    async function seedAnalyticalRule(accountId: number, id: 16 | 17, title: string) {
      await env.DB.prepare(
        `INSERT INTO recurring_items
           (id, title, amount_minor, currency, account_id, category, frequency, interval_count,
            day_of_month, month_of_year, next_due_date, end_date, active)
         VALUES (?, ?, -1000, 'USD', ?, ?, 'daily', 1, NULL, NULL, '2026-09-20', NULL, 1)`,
      ).bind(id, title, accountId, title).run();
      await seedTestRecurringPolicies(env.DB, [id]);
    }

    it('rejects close_period and fulfill-existing on analytical ids 16 and 17; skip_period still works', async () => {
      const { account } = await createAccount({ balance_minor: 100000 });
      const accountId = account.id as number;
      await seedAnalyticalRule(accountId, 16, 'Продукты');
      await seedAnalyticalRule(accountId, 17, 'Ежедневные');
      const operation = (await createOperation(account.id, {
        date: '2026-09-20', item: 'Хлеб', amount_minor: -1000, category: 'Продукты',
      })).operation;

      for (const id of [16, 17] as const) {
        const close = await api('POST', `/api/v2/recurring-items/${id}/close-period`, {});
        expect(close.status).toBe(409);
        expect((await errorBody(close)).code).toBe('ANALYTICAL_RECURRING_SKIP_ONLY');
        const fulfill = await api('POST', `/api/v2/recurring-items/${id}/fulfill-existing`, {
          period_due_date: '2026-09-20', operation_ids: [operation.id],
        });
        expect(fulfill.status).toBe(409);
        expect((await errorBody(fulfill)).code).toBe('ANALYTICAL_RECURRING_SKIP_ONLY');
      }

      const skipped = await api('POST', '/api/v2/recurring-items/16/skip-period', {});
      expect(skipped.status).toBe(200);
      expect((await skipped.json() as { fulfillment: { outcome: string } }).fulfillment.outcome).toBe('skipped');
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first<{ count: number }>())?.count).toBe(1);
    });

    it('rejects a new expense that repeats a Wolt/order id or the same date/account/store/amount', async () => {
      const { account } = await createAccount({ balance_minor: 100000 });
      const first = await api('POST', '/api/v2/operations', {
        date: '2026-09-20', account_id: account.id, kind: 'expense',
        item: 'Wolt order ABC12345', store: 'Wolt', amount_minor: -283169, comment: 'order ABC12345',
      });
      expect(first.status).toBe(201);
      const firstId = (await first.json() as { operation: { id: number } }).operation.id;

      const byOrder = await api('POST', '/api/v2/operations', {
        date: '2026-09-21', account_id: account.id, kind: 'expense',
        item: 'Dinner', store: 'Other', amount_minor: -100, comment: 'Wolt ABC12345',
      });
      expect(byOrder.status).toBe(409);
      expect(await errorBody(byOrder)).toMatchObject({
        code: 'DUPLICATE_EXPENSE',
        params: { existingOperationId: firstId },
      });

      const byFingerprint = await api('POST', '/api/v2/operations', {
        date: '2026-09-20', account_id: account.id, kind: 'expense',
        item: 'Same shop trip', store: 'Wolt', amount_minor: -283169,
      });
      expect(byFingerprint.status).toBe(409);
      expect((await errorBody(byFingerprint)).code).toBe('DUPLICATE_EXPENSE');

      const distinct = await api('POST', '/api/v2/operations', {
        date: '2026-09-20', account_id: account.id, kind: 'expense',
        item: 'Bread', store: 'Maxi', amount_minor: -400,
      });
      expect(distinct.status).toBe(201);
    });

    it('allows same-PFR multi-line expenses and still 409s an exact line as ValidationError', async () => {
      const { account } = await createAccount({ balance_minor: 100000 });
      const pfr = 'JDEKKL35-GESE6HO0-136069';
      const receiptUrl = 'https://suf.purs.gov.rs/v/?vl=corner-cafe';
      const first = await api('POST', '/api/v2/operations', {
        date: '2026-09-20', account_id: account.id, kind: 'expense',
        item: 'Espresso', store: 'Corner Cafe', amount_minor: -25000,
        fiscal_receipt_id: pfr, receipt_url: receiptUrl,
      });
      expect(first.status).toBe(201);
      const firstId = (await first.json() as { operation: { id: number } }).operation.id;

      const second = await api('POST', '/api/v2/operations', {
        date: '2026-09-20', account_id: account.id, kind: 'expense',
        item: 'Croissant', store: 'Corner Cafe', amount_minor: -18000,
        fiscal_receipt_id: pfr, receipt_url: receiptUrl,
      });
      expect(second.status).toBe(201);

      const duplicate = await api('POST', '/api/v2/operations', {
        date: '2026-09-20', account_id: account.id, kind: 'expense',
        item: 'Espresso', store: 'Corner Cafe', amount_minor: -25000,
        fiscal_receipt_id: pfr, receipt_url: receiptUrl,
      });
      expect(duplicate.status).toBe(409);
      expect(await errorBody(duplicate)).toMatchObject({
        code: 'DUPLICATE_EXPENSE',
        params: { existingOperationId: firstId },
      });
    });

    it('accepts a delivery fee that shares an order id with a different seller receipt', async () => {
      const { account } = await createAccount({ name: 'RSD synthetic', currency: 'RSD', balance_minor: 500000 });
      const seller = {
        date: '2026-10-06',
        account_id: account.id,
        kind: 'expense',
        store: 'Apoteka Synth',
        category: 'Pharmacy',
        comment: 'Delivery order SYNTH77',
        fiscal_receipt_id: 'SYNTH-PFR-SELLER-001',
        receipt_url: 'https://receipts.example.test/seller/synth-001',
      };
      const goodsA = await api('POST', '/api/v2/operations', {
        ...seller, item: 'Goods A', amount_minor: -18900,
      });
      expect(goodsA.status).toBe(201);
      const goodsAId = (await goodsA.json() as { operation: { id: number } }).operation.id;
      const goodsB = await api('POST', '/api/v2/operations', {
        ...seller, item: 'Goods B', amount_minor: -79900,
      });
      expect(goodsB.status).toBe(201);

      const fee = await api('POST', '/api/v2/operations', {
        date: '2026-10-06',
        account_id: account.id,
        kind: 'expense',
        item: 'Delivery fee',
        store: 'Wolt d.o.o.',
        category: 'Cafe',
        subcategory: 'Delivery',
        amount_minor: -8398,
        comment: 'Wolt order SYNTH77',
        fiscal_receipt_id: 'SYNTH-PFR-COURIER-002',
        receipt_url: 'https://receipts.example.test/courier/synth-002',
      });
      expect(fee.status).toBe(201);
      const feeBody = await fee.json() as { operation: { id: number; amount_minor: number; fiscal_receipt_id: string } };
      expect(feeBody.operation.amount_minor).toBe(-8398);
      expect(feeBody.operation.fiscal_receipt_id).toBe('SYNTH-PFR-COURIER-002');
      expect(feeBody.operation.id).not.toBe(goodsAId);

      const sameLine = await api('POST', '/api/v2/operations', {
        date: '2026-10-06',
        account_id: account.id,
        kind: 'expense',
        item: 'Delivery fee',
        store: 'Wolt d.o.o.',
        amount_minor: -8398,
        comment: 'posted again',
        fiscal_receipt_id: 'SYNTH-PFR-COURIER-002',
        receipt_url: 'https://receipts.example.test/courier/synth-002',
      });
      expect(sameLine.status).toBe(409);
      expect(await errorBody(sameLine)).toMatchObject({
        code: 'DUPLICATE_EXPENSE',
        params: { existingOperationId: feeBody.operation.id },
      });

      const sameFingerprint = await api('POST', '/api/v2/operations', {
        date: '2026-10-06',
        account_id: account.id,
        kind: 'expense',
        item: 'Relabeled fee',
        store: 'Wolt d.o.o.',
        amount_minor: -8398,
        fiscal_receipt_id: 'SYNTH-PFR-OTHER-003',
        receipt_url: 'https://receipts.example.test/courier/synth-003',
      });
      expect(sameFingerprint.status).toBe(409);
      expect((await errorBody(sameFingerprint)).code).toBe('DUPLICATE_EXPENSE');

      const goodsLineAgain = await api('POST', '/api/v2/operations', {
        ...seller, item: 'Goods A', amount_minor: -18900,
      });
      expect(goodsLineAgain.status).toBe(409);
      expect(await errorBody(goodsLineAgain)).toMatchObject({
        code: 'DUPLICATE_EXPENSE',
        params: { existingOperationId: goodsAId },
      });
    });

    it('keeps the order-id guard for URL variants, the same PFR, and an arbitrary URL', async () => {
      const { account } = await createAccount({ name: 'RSD url identity', currency: 'RSD', balance_minor: 500000 });
      const sellerPfr = 'SYNTHPFR-SELLER01-189';
      const sellerUrl = `https://suf.purs.gov.rs/v/?vl=${encodeURIComponent(sellerPfr)}`;
      const goods = await api('POST', '/api/v2/operations', {
        date: '2026-10-06', account_id: account.id, kind: 'expense',
        item: 'Goods A', store: 'Apoteka Synth', amount_minor: -18900,
        comment: 'Delivery order SYNTH77', receipt_url: sellerUrl,
      });
      expect(goods.status).toBe(201);
      const goodsId = (await goods.json() as { operation: { id: number } }).operation.id;

      const variant = await api('POST', '/api/v2/operations', {
        date: '2026-10-06', account_id: account.id, kind: 'expense',
        item: 'Delivery fee', store: 'Wolt d.o.o.', amount_minor: -8398,
        comment: 'Wolt order SYNTH77',
        receipt_url: `http://www.purs.gov.rs/v/?fbclid=z&vl=${encodeURIComponent(sellerPfr)}&utm_source=qr`,
      });
      expect(variant.status).toBe(409);
      expect(await errorBody(variant)).toMatchObject({
        code: 'DUPLICATE_EXPENSE',
        params: { existingOperationId: goodsId },
      });

      const samePfr = await api('POST', '/api/v2/operations', {
        date: '2026-10-06', account_id: account.id, kind: 'expense',
        item: 'Goods A', store: 'Apoteka Synth', amount_minor: -18900,
        fiscal_receipt_id: sellerPfr,
        receipt_url: 'https://cdn.example/wrapped-copy',
      });
      expect(samePfr.status).toBe(409);
      expect((await errorBody(samePfr)).code).toBe('DUPLICATE_EXPENSE');

      const garbage = await api('POST', '/api/v2/operations', {
        date: '2026-10-06', account_id: account.id, kind: 'expense',
        item: 'Delivery fee', store: 'Wolt d.o.o.', amount_minor: -16140,
        comment: 'Wolt order SYNTH77',
        receipt_url: 'https://tracking.example/click?id=1',
      });
      expect(garbage.status).toBe(409);
      expect((await errorBody(garbage)).code).toBe('DUPLICATE_EXPENSE');
    });

    it('rejects a shared order id when the verification URL has no extractable fiscal id', async () => {
      const { account } = await createAccount({ name: 'RSD opaque url', currency: 'RSD', balance_minor: 500000 });
      const sellerOpaque = 'SYNTHOPAQUESELLER01';
      const goods = await api('POST', '/api/v2/operations', {
        date: '2026-10-06', account_id: account.id, kind: 'expense',
        item: 'Goods A', store: 'Apoteka Synth', amount_minor: -18900,
        comment: 'Delivery order SYNTH77',
        receipt_url: `https://suf.purs.gov.rs/v/?vl=${sellerOpaque}`,
      });
      expect(goods.status).toBe(201);
      const goodsId = (await goods.json() as { operation: { id: number } }).operation.id;

      const otherOpaque = await api('POST', '/api/v2/operations', {
        date: '2026-10-06', account_id: account.id, kind: 'expense',
        item: 'Delivery fee', store: 'Wolt d.o.o.', amount_minor: -8398,
        comment: 'Wolt order SYNTH77',
        receipt_url: 'https://suf.purs.gov.rs/v/?vl=SYNTHOPAQUECOURIER02',
      });
      expect(otherOpaque.status).toBe(409);
      expect(await errorBody(otherOpaque)).toMatchObject({
        code: 'DUPLICATE_EXPENSE',
        params: { existingOperationId: goodsId },
      });

      const opaqueAgainstPfr = await api('POST', '/api/v2/operations', {
        date: '2026-10-06', account_id: account.id, kind: 'expense',
        item: 'Delivery fee', store: 'Wolt d.o.o.', amount_minor: -15453,
        comment: 'Wolt order SYNTH77',
        receipt_url: 'https://suf.purs.gov.rs/v/?vl=SYNTHPFR-SELLER01-189',
      });
      expect(opaqueAgainstPfr.status).toBe(409);
      expect((await errorBody(opaqueAgainstPfr)).code).toBe('DUPLICATE_EXPENSE');

      const sameOpaque = await api('POST', '/api/v2/operations', {
        date: '2026-10-06', account_id: account.id, kind: 'expense',
        item: 'Delivery fee', store: 'Wolt d.o.o.', amount_minor: -14940,
        comment: null,
        receipt_url: `http://www.purs.gov.rs/v/?utm_source=qr&vl=${sellerOpaque}`,
      });
      expect(sameOpaque.status).toBe(409);
      expect((await errorBody(sameOpaque)).code).toBe('DUPLICATE_EXPENSE');
    });
  });

  it('blocks semantic edits of externally linked facts but allows descriptive edits', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const planned = (await createPlannedItem(account.id, {
      date: '2026-09-01', title: 'Rent', amount_minor: -1000, category: 'Housing',
    })).planned_item;
    const operation = (await createOperation(account.id, {
      date: '2026-09-01', item: 'Rent', amount_minor: -1000, category: 'Housing',
    })).operation;
    await env.DB.prepare("UPDATE operations SET source = 'agent' WHERE id = ?").bind(operation.id).run();
    operation.source = 'agent';
    expect((await api('POST', `/api/v2/planned-items/${planned.id}/fulfill-existing`, {
      operation_id: operation.id,
    })).status).toBe(201);

    expect((await api('PATCH', `/api/v2/operations/${operation.id}`, { amount_minor: -2000 })).status).toBe(409);
    expect((await api('PATCH', `/api/v2/planned-items/${planned.id}`, { amount_minor: -2000 })).status).toBe(409);
    expect((await api('PATCH', `/api/v2/operations/${operation.id}`, { item: 'Corrected rent label' })).status).toBe(200);
    expect((await api('PATCH', `/api/v2/planned-items/${planned.id}`, { title: 'Corrected plan label' })).status).toBe(200);

    const recurring = (await createRecurringItem(account.id, {
      category: 'Food', next_due_date: '2026-09-02', amount_minor: -500,
    })).recurring_item;
    const food = (await createOperation(account.id, {
      date: '2026-09-02', category: 'Food', amount_minor: -500,
    })).operation;
    expect((await api('POST', `/api/v2/recurring-items/${recurring.id}/fulfill-existing`, {
      period_due_date: '2026-09-02', operation_ids: [food.id],
    })).status).toBe(201);
    expect((await api('PATCH', `/api/v2/operations/${food.id}`, { date: '2026-09-03' })).status).toBe(409);
  });

  it('deleting a planned-linked operation explicitly removes the link and reopens the plan', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const planned = (await createPlannedItem(account.id, { amount_minor: -1000 })).planned_item;
    const operation = (await createOperation(account.id, {
      date: '2026-09-01', item: 'Аренда', amount_minor: -1000,
    })).operation;
    await env.DB.prepare("UPDATE operations SET source = 'agent' WHERE id = ?").bind(operation.id).run();
    operation.source = 'agent';
    expect((await api('POST', `/api/v2/planned-items/${planned.id}/fulfill-existing`, {
      operation_id: operation.id,
    })).status).toBe(201);

    expect((await api('DELETE', `/api/v2/operations/${operation.id}`)).status).toBe(204);
    expect((await env.DB.prepare('SELECT done FROM planned_items WHERE id = ?').bind(planned.id).first<{ done: number }>())?.done).toBe(0);
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operation_fulfillment_links').first<{ count: number }>())?.count).toBe(0);
    expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(account.id).first<{ balance_minor: number }>())?.balance_minor).toBe(100000);
  });

  it('allows only one concurrent operation group to fulfill a recurring occurrence', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const recurring = (await createRecurringItem(account.id, {
      category: 'Продукты', next_due_date: '2026-09-01',
    })).recurring_item;
    const first = (await createOperation(account.id, {
      date: '2026-09-01', category: 'Продукты', amount_minor: -1000,
    })).operation;
    const second = (await createOperation(account.id, {
      date: '2026-09-01', category: 'Продукты', amount_minor: -1000,
    })).operation;

    const [left, right] = await Promise.all([
      api('POST', `/api/v2/recurring-items/${recurring.id}/fulfill-existing`, {
        period_due_date: '2026-09-01', operation_ids: [first.id],
      }),
      api('POST', `/api/v2/recurring-items/${recurring.id}/fulfill-existing`, {
        period_due_date: '2026-09-01', operation_ids: [second.id],
      }),
    ]);
    expect([left.status, right.status].sort()).toEqual([201, 409]);
    const links = (await env.DB.prepare(
      `SELECT operation_id FROM operation_fulfillment_links
       WHERE recurring_item_id = ? AND period_due_date = '2026-09-01'`,
    ).bind(recurring.id).all<{ operation_id: number }>()).results;
    expect(links).toHaveLength(1);
    expect([first.id, second.id]).toContain(links[0].operation_id);
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_period_fulfillments').first<{ count: number }>())?.count).toBe(1);
  });
});

describe('planned_items → operation', () => {
  async function listOperations() {
    const res = await api('GET', '/api/v2/operations');
    expect(res.status).toBe(200);
    return ((await res.json()) as { operations: Record<string, unknown>[] }).operations;
  }

  async function balanceOf(accountId: unknown): Promise<number> {
    const res = await api('GET', '/api/v2/accounts');
    const { accounts } = (await res.json()) as { accounts: Record<string, unknown>[] };
    return accounts.find((a) => a.id === accountId)!.balance_minor as number;
  }

  async function stampOf(accountId: unknown): Promise<unknown> {
    const res = await api('GET', '/api/v2/accounts');
    const { accounts } = (await res.json()) as { accounts: Record<string, unknown>[] };
    return accounts.find((a) => a.id === accountId)!.balance_updated_at;
  }

  it('marking done creates an operation and moves the balance', async () => {
    const { account } = await createAccount({ currency: 'USD', balance_minor: 100000 });
    const created = await createPlannedItem(account.id, {
      title: 'Аренда',
      date: '2026-09-01',
      amount_minor: -25000,
      category: 'Дом',
    });
    const stamp = await stampOf(account.id);

    const res = await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, { done: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { planned_item: { done: boolean } }).planned_item.done).toBe(true);

    const ops = await listOperations();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      date: '2026-09-01',
      account_id: account.id,
      kind: 'expense',
      store: null,
      item: 'Аренда',
      category: 'Дом',
      amount_minor: -25000,
      currency: 'USD',
      receipt_id: null,
      source: 'planned',
      planned_item_id: created.planned_item.id,
    });
    expect(await balanceOf(account.id)).toBe(75000);
    expect(await stampOf(account.id)).toBe(stamp);
  });

  it('marking done again does not spawn a second operation and does not move the balance again', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const created = await createPlannedItem(account.id, { amount_minor: -25000 });
    await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, { done: true });
    const again = await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, { done: true });
    expect(again.status).toBe(200);
    expect(await listOperations()).toHaveLength(1);
    expect(await balanceOf(account.id)).toBe(75000);
  });

  it('creating already with done: true behaves like marking done', async () => {
    const { account } = await createAccount({ currency: 'RSD', balance_minor: 50000 });
    const created = await createPlannedItem(account.id, {
      title: 'Зарплата',
      amount_minor: 120000,
      done: true,
    });
    expect(created.planned_item.done).toBe(true);
    const ops = await listOperations();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      kind: 'income',
      item: 'Зарплата',
      amount_minor: 120000,
      source: 'planned',
      planned_item_id: created.planned_item.id,
      currency: 'RSD',
    });
    expect(await balanceOf(account.id)).toBe(170000);
  });

  it('clearing the checkbox deletes the spawned operation and returns the live amount', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const created = await createPlannedItem(account.id, { amount_minor: -25000, title: 'Аренда' });
    await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, { done: true });

    const opId = (await listOperations())[0]!.id;
    const edited = await api('PATCH', `/api/v2/operations/${opId}`, { amount_minor: -40000 });
    expect(edited.status).toBe(200);
    expect(await balanceOf(account.id)).toBe(60000);

    const undone = await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, { done: false });
    expect(undone.status).toBe(200);
    expect(((await undone.json()) as { planned_item: { done: boolean } }).planned_item.done).toBe(false);
    expect(await listOperations()).toEqual([]);
    expect(await balanceOf(account.id)).toBe(100000);
  });

  it('refuses to mark done when the planned-item currency does not equal the account currency', async () => {
    const { account } = await createAccount({ currency: 'USD', balance_minor: 100000 });
    const created = await createPlannedItem(account.id, { currency: 'EUR', amount_minor: -25000 });
    const res = await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, { done: true });
    expect(res.status).toBe(400);
    expect((await errorBody(res)).code).toBe('PLANNED_CURRENCY_MISMATCH');
    expect(await listOperations()).toEqual([]);
    expect(await balanceOf(account.id)).toBe(100000);
    const planned = await api('GET', '/api/v2/planned-items');
    expect(((await planned.json()) as { planned_items: Array<{ done: boolean }> }).planned_items[0]!.done).toBe(false);
  });

  it('deleting the planned item leaves the operation — the fact outlives the plan', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const created = await createPlannedItem(account.id, { amount_minor: -25000, done: true });
    const del = await api('DELETE', `/api/v2/planned-items/${created.planned_item.id}`);
    expect(del.status).toBe(204);
    const ops = await listOperations();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ source: 'planned', planned_item_id: null, amount_minor: -25000 });
    expect(await balanceOf(account.id)).toBe(75000);
  });

  it('manual entry does not accept planned_item_id', async () => {
    const { account } = await createAccount({ balance_minor: 0 });
    const res = await api('POST', '/api/v2/operations', {
      date: '2026-08-10',
      account_id: account.id,
      kind: 'expense',
      item: 'Кофе',
      amount_minor: -350,
      planned_item_id: 1,
    });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatch(/planned_item_id/);
    expect(await listOperations()).toEqual([]);
  });

  it('a repeat done: true repairs an old checkbox that has no operation', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const created = await createPlannedItem(account.id, { amount_minor: -25000, title: 'Аренда' });
    await env.DB.prepare('UPDATE planned_items SET done = 1 WHERE id = ?')
      .bind(created.planned_item.id)
      .run();

    const res = await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, { done: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { planned_item: { done: boolean } }).planned_item.done).toBe(true);
    const ops = await listOperations();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      source: 'planned',
      planned_item_id: created.planned_item.id,
      amount_minor: -25000,
    });
    expect(await balanceOf(account.id)).toBe(75000);
  });

  it('editing the title of a completed planned item that has no operation does not materialize the fact', async () => {
    const { account } = await createAccount({ currency: 'EUR', balance_minor: 100000 });
    const created = await createPlannedItem(account.id, { currency: 'EUR', amount_minor: -25000, title: 'Аренда' });
    // An old checkbox with no operation
    await env.DB.prepare("UPDATE planned_items SET done = 1, currency = 'USD' WHERE id = ?")
      .bind(created.planned_item.id)
      .run();

    const res = await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, { title: 'Новая аренда' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { planned_item: { title: string; done: boolean } }).planned_item.title).toBe('Новая аренда');
    expect(await listOperations()).toEqual([]);
    expect(await balanceOf(account.id)).toBe(100000);
  });

  it('deleting the spawned operation clears done on the planned item and restores the balance', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const created = await createPlannedItem(account.id, { amount_minor: -25000, title: 'Аренда', done: true });
    const opId = (await listOperations())[0]!.id;

    const res = await api('DELETE', `/api/v2/operations/${opId}`);
    expect(res.status).toBe(204);
    expect(await listOperations()).toEqual([]);
    expect(await balanceOf(account.id)).toBe(100000);

    const planned = await api('GET', '/api/v2/planned-items');
    expect(((await planned.json()) as { planned_items: Array<{ done: boolean }> }).planned_items[0]!.done).toBe(false);
  });

  it('a race with an operation someone else already inserted returns 409 and does not rewrite the plan or the balance', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const created = await createPlannedItem(account.id, { amount_minor: -25000, title: 'Аренда' });
    const spy = vi.spyOn(env.DB, 'batch').mockImplementation(async () => {
      await env.DB.prepare(
        `INSERT INTO operations (date, account_id, kind, item, amount_minor, source, planned_item_id)
         VALUES ('2026-09-01', ?, 'expense', 'Аренда', -25000, 'planned', ?)`,
      )
        .bind(account.id, created.planned_item.id)
        .run();
      throw new Error('UNIQUE constraint failed: index idx_operations_planned_item_id');
    });
    try {
      const res = await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, { done: true });
      expect(res.status).toBe(409);
    } finally {
      spy.mockRestore();
    }
    expect(await listOperations()).toHaveLength(1);
    expect(await balanceOf(account.id)).toBe(100000);
    const listed = await api('GET', '/api/v2/planned-items');
    const plan = ((await listed.json()) as { planned_items: Array<{ id: number; done: boolean; title: string }> }).planned_items
      .find((item) => item.id === created.planned_item.id);
    expect(plan).toMatchObject({ done: false, title: 'Аренда' });
  });

  it('concurrent done=true with different data leave plan, operation, and balance consistent', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const created = await createPlannedItem(account.id, { amount_minor: -25000, title: 'Исходный план' });

    const [first, second] = await Promise.all([
      api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, {
        title: 'Победитель A', amount_minor: -25000, category: 'A', done: true,
      }),
      api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, {
        title: 'Победитель B', amount_minor: -30000, category: 'B', done: true,
      }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);

    const listed = await api('GET', '/api/v2/planned-items');
    const plan = ((await listed.json()) as {
      planned_items: Array<{ id: number; date: string; title: string; amount_minor: number; account_id: number; category: string | null; done: boolean }>;
    }).planned_items.find((item) => item.id === created.planned_item.id)!;
    const operations = await listOperations() as Array<{
      planned_item_id: number; date: string; item: string; amount_minor: number; account_id: number; category: string | null;
    }>;
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({
      planned_item_id: plan.id,
      date: plan.date,
      item: plan.title,
      amount_minor: plan.amount_minor,
      account_id: plan.account_id,
      category: plan.category,
    });
    expect(plan.done).toBe(true);
    expect(await balanceOf(account.id)).toBe(100000 + plan.amount_minor);
  });

  it('rejects fulfilling a paused planned item, supports atomic resume+fulfill / reopen+pause, and preserves positional CAS', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const { planned_item: paused } = await createPlannedItem(account.id, {
      date: '2026-09-01',
      title: 'Paused gear',
      amount_minor: -2000,
      category: 'Home',
      active: false,
    });
    const { operation } = await createOperation(account.id, {
      date: '2026-09-01',
      item: 'Paused gear',
      amount_minor: -2000,
      category: 'Home',
    });

    // Cannot fulfill-existing while paused
    const blocked = await api('POST', `/api/v2/planned-items/${paused.id}/fulfill-existing`, {
      operation_id: operation.id,
    });
    expect(blocked.status).toBe(409);
    expect((await errorBody(blocked)).code).toBe('PLANNED_ITEM_INACTIVE_FULFILL');
    expect(await balanceOf(account.id)).toBe(98000);

    // Concurrent pause between snapshot check and CAS batch returns 409 CONCURRENT_UPDATE without linking
    expect((await api('PATCH', `/api/v2/planned-items/${paused.id}`, { active: true })).status).toBe(200);
    const activeSnapshotRow = await env.DB.prepare('SELECT * FROM planned_items WHERE id = ?')
      .bind(paused.id)
      .first<Record<string, unknown>>();
    const realBatch = env.DB.batch.bind(env.DB);
    let racedOnce = false;
    const spy = vi.spyOn(env.DB, 'batch').mockImplementation((async (statements: D1PreparedStatement[]) => {
      if (!racedOnce) {
        racedOnce = true;
        await env.DB.prepare('UPDATE planned_items SET active = 0 WHERE id = ?').bind(paused.id).run();
      }
      return realBatch(statements);
    }) as never);
    try {
      const raced = await api('POST', `/api/v2/planned-items/${paused.id}/fulfill-existing`, {
        operation_id: operation.id,
        __mcp_expected_snapshot: { type: 'planned_fulfill', ...activeSnapshotRow },
      });
      expect(raced.status).toBe(409);
      expect((await errorBody(raced)).code).toBe('CONCURRENT_UPDATE');
    } finally {
      spy.mockRestore();
    }
    expect(await env.DB.prepare('SELECT * FROM operation_fulfillment_links WHERE planned_item_id = ?').bind(paused.id).first()).toBeNull();

    // Resume and link existing operation using full snapshot CAS
    expect((await api('PATCH', `/api/v2/planned-items/${paused.id}`, { active: true })).status).toBe(200);
    const freshRow = await env.DB.prepare('SELECT * FROM planned_items WHERE id = ?')
      .bind(paused.id)
      .first<Record<string, unknown>>();
    const linked = await api('POST', `/api/v2/planned-items/${paused.id}/fulfill-existing`, {
      operation_id: operation.id,
      __mcp_expected_snapshot: { type: 'planned_fulfill', ...freshRow },
    });
    expect(linked.status).toBe(201);
    expect((await linked.json()) as Record<string, unknown>).toMatchObject({
      status: 'linked',
      planned_item: { id: paused.id, done: true, active: true, fulfillment: { type: 'linked', operation_id: operation.id } },
    });

    // Pausing a linked-fact done item hits PLANNED_ITEM_DONE_CANNOT_PAUSE before linked-fact check
    const pauseLinked = await api('PATCH', `/api/v2/planned-items/${paused.id}`, { active: false });
    expect(pauseLinked.status).toBe(409);
    expect((await errorBody(pauseLinked)).code).toBe('PLANNED_ITEM_DONE_CANNOT_PAUSE');

    // Atomic reopen + pause unlinks without touching operation or balance
    const unlinkPause = await api('PATCH', `/api/v2/planned-items/${paused.id}`, { done: false, active: false });
    expect(unlinkPause.status).toBe(200);
    expect((await unlinkPause.json()) as Record<string, unknown>).toMatchObject({
      planned_item: { id: paused.id, done: false, active: false, fulfillment: null },
    });
    expect(await listOperations()).toHaveLength(1);
    expect(await balanceOf(account.id)).toBe(98000);

    // Atomic resume + materialize creates operation and moves balance, then reopen + pause reverses it
    const resumeMaterialize = await api('PATCH', `/api/v2/planned-items/${paused.id}`, { active: true, done: true });
    expect(resumeMaterialize.status).toBe(200);
    expect((await resumeMaterialize.json()) as Record<string, unknown>).toMatchObject({
      planned_item: { id: paused.id, done: true, active: true },
    });
    expect(await listOperations()).toHaveLength(2);
    expect(await balanceOf(account.id)).toBe(96000);

    const undoPause = await api('PATCH', `/api/v2/planned-items/${paused.id}`, { done: false, active: false });
    expect(undoPause.status).toBe(200);
    expect(await listOperations()).toHaveLength(1);
    expect(await balanceOf(account.id)).toBe(98000);
  });
});
