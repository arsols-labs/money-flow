import { applyD1Migrations, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

const NOW = '2026-10-15T12:00:00Z';

async function dropAllUserTables(): Promise<void> {
  // Drop all non-internal SQLite objects iteratively so arbitrary foreign key graphs
  // can be torn down without relying on persistent PRAGMA state across D1 calls.
  for (let pass = 0; pass < 8; pass += 1) {
    const { results } = await env.DB.prepare(
      `SELECT name, type FROM sqlite_master
       WHERE type IN ('view', 'trigger', 'table')
         AND name NOT LIKE 'sqlite_%'
         AND name NOT LIKE '_cf_%'`,
    ).all<{ name: string; type: 'view' | 'trigger' | 'table' }>();

    if (results.length === 0) return;

    let droppedAny = false;
    for (const obj of results) {
      const escaped = obj.name.replaceAll('"', '""');
      const keyword = obj.type === 'view' ? 'VIEW' : obj.type === 'trigger' ? 'TRIGGER' : 'TABLE';
      try {
        await env.DB.prepare(`DROP ${keyword} IF EXISTS "${escaped}"`).run();
        droppedAny = true;
      } catch {
        // Retry on next pass after child referencing tables are dropped.
      }
    }
    if (!droppedAny) {
      throw new Error(`Unable to clear remaining schema objects: ${results.map((r) => r.name).join(', ')}`);
    }
  }
}

describe('incremental migration upgrade path (0001..0020 -> seed -> 0021..0030)', () => {
  it('preserves existing v0020 ledger data cleanly when applying 0021..0030 and enables all new schema features', async () => {
    const migrations = env.TEST_MIGRATIONS;
    const pre0021 = migrations.filter((m) => m.name.localeCompare('0021_') < 0);
    const post0020 = migrations.filter((m) => m.name.localeCompare('0021_') >= 0);

    expect(post0020.length).toBeGreaterThanOrEqual(10);
    expect(pre0021[0]?.name).toBe('0001_initial_schema.sql');
    expect([1, 20]).toContain(pre0021.length);
    if (pre0021.length === 20) {
      expect(pre0021.at(-1)?.name).toBe('0020_operations_fiscal_receipt_id.sql');
    }

    // 1. Start from an empty D1 database and apply ONLY 0001..0020
    await dropAllUserTables();
    await applyD1Migrations(env.DB, pre0021);

    // Ensure 0021+ tables do not exist yet at schema version 0020
    const preTables = await env.DB.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table'`,
    ).all<{ name: string }>();
    const preTableNames = new Set(preTables.results.map((r) => r.name));
    expect(preTableNames.has('accounts')).toBe(true);
    expect(preTableNames.has('operations')).toBe(true);
    expect(preTableNames.has('import_batches')).toBe(false);
    expect(preTableNames.has('rule_sets')).toBe(false);

    // 2. Seed realistic representative rows into the v0020 schema
    await env.DB.prepare(
      `INSERT INTO settings (key, value) VALUES ('base_currency', 'USD')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run();

    const checking = await env.DB.prepare(
      `INSERT INTO accounts (name, bank, type, owner, country, currency, balance_minor, balance_updated_at, sort, account_number)
       VALUES ('Upgrade Checking', 'First Bank', 'Checking', 'Household', 'USA', 'USD', 125000, ?, 0, 'ACCT-001')
       RETURNING id`,
    ).bind(NOW).first<{ id: number }>();

    const savings = await env.DB.prepare(
      `INSERT INTO accounts (name, bank, type, owner, country, currency, balance_minor, balance_updated_at, sort)
       VALUES ('Upgrade Savings', 'First Bank', 'Savings', 'Household', 'USA', 'EUR', 300000, ?, 1)
       RETURNING id`,
    ).bind(NOW).first<{ id: number }>();

    await env.DB.prepare(
      `INSERT INTO account_aliases (account_id, alias_text, alias_norm, created_at)
       VALUES (?, 'Visa *4242', 'visa 4242', ?)`,
    ).bind(checking!.id, NOW).run();

    await env.DB.prepare(
      `INSERT INTO fx_rates (code, rate_e9, updated_at) VALUES ('EUR', 1085000000, ?)`,
    ).bind(NOW).run();

    const planned = await env.DB.prepare(
      `INSERT INTO planned_items (date, title, amount_minor, currency, account_id, category, done)
       VALUES ('2026-11-05', 'Annual Insurance', -45000, 'USD', ?, 'Insurance', 0)
       RETURNING id`,
    ).bind(checking!.id).first<{ id: number }>();

    const recurring = await env.DB.prepare(
      `INSERT INTO recurring_items (title, amount_minor, currency, account_id, category, frequency, interval_count, day_of_month, next_due_date, active)
       VALUES ('Fiber Internet', -4999, 'USD', ?, 'Utilities', 'monthly', 1, 15, '2026-11-15', 1)
       RETURNING id`,
    ).bind(checking!.id).first<{ id: number }>();

    const manualOp = await env.DB.prepare(
      `INSERT INTO operations (date, account_id, kind, store, item, category, subcategory, amount_minor, source, comment, receipt_url, fiscal_receipt_id)
       VALUES ('2026-10-14', ?, 'expense', 'Harbor Market', 'Weekly groceries', 'Food', 'Groceries', -8450, 'manual', 'Receipt archived', 'https://example.com/r/100', 'PFR-100')
       RETURNING id`,
    ).bind(checking!.id).first<{ id: number }>();

    const bareOp = await env.DB.prepare(
      `INSERT INTO operations (date, account_id, kind, store, item, category, amount_minor, source)
       VALUES ('2026-10-14', ?, 'expense', 'Corner Store', 'Cash adjustment', 'Food', -250, 'manual')
       RETURNING id`,
    ).bind(checking!.id).first<{ id: number }>();

    const transfer = await env.DB.prepare(
      `INSERT INTO transfers DEFAULT VALUES RETURNING id`,
    ).first<{ id: number }>();

    await env.DB.prepare(
      `INSERT INTO operations (date, account_id, kind, item, amount_minor, source, transfer_id)
       VALUES
         ('2026-10-15', ?, 'transfer_out', 'EUR allocation', -10850, 'manual', ?),
         ('2026-10-15', ?, 'transfer_in', 'EUR allocation', 10000, 'manual', ?)`,
    ).bind(checking!.id, transfer!.id, savings!.id, transfer!.id).run();

    // 3. Apply incremental upgrades 0021..0029 first, seed a legacy 0025-era PFR component
    // without receipt_membership, then apply 0030 and verify it backfills the claim.
    const pre0030 = post0020.filter((m) => m.name.localeCompare('0030_') < 0);
    const from0030 = post0020.filter((m) => m.name.localeCompare('0030_') >= 0);
    await applyD1Migrations(env.DB, pre0030);
    await env.DB.prepare(
      `INSERT INTO settings (key, value) VALUES ('purchase_orders_epoch', '00000000-0000-4000-8000-000000000099')
       ON CONFLICT(key) DO NOTHING`,
    ).run();
    const legacyPo = await env.DB.prepare(
      `INSERT INTO purchase_orders (provider, provider_order_id, order_date, order_total_minor, order_total_currency, order_total_source, created_via, created_at, updated_at)
       VALUES ('wolt', 'LEGACY-0025', '2026-10-14', 8450, 'USD', 'provider_document', 'api', ?, ?) RETURNING id`,
    ).bind(NOW, NOW).first<{ id: number }>();
    await env.DB.prepare(
      `INSERT INTO purchase_order_components (order_id, component_type, target_kind, pfr_canonical, ledger_epoch, label, created_at)
       VALUES (?, 'goods', 'pfr', 'PFR-100', '00000000-0000-4000-8000-000000000099', 'Legacy basket', ?)`,
    ).bind(legacyPo!.id, NOW).run();

    await applyD1Migrations(env.DB, from0030);

    const backfilledLegacyMembership = await env.DB.prepare(
      `SELECT order_id, receipt_key, ledger_epoch, role, label
         FROM receipt_membership WHERE receipt_key = 'pfr:PFR-100'`,
    ).first<{ order_id: number; receipt_key: string; ledger_epoch: string; role: string | null; label: string | null }>();
    expect(backfilledLegacyMembership).toEqual({
      order_id: legacyPo!.id,
      receipt_key: 'pfr:PFR-100',
      ledger_epoch: '00000000-0000-4000-8000-000000000099',
      role: 'goods',
      label: 'Legacy basket',
    });

    // 4. Verify all seeded v0020 rows and relationships survived intact
    const baseCurr = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'base_currency'`).first<{ value: string }>();
    expect(baseCurr?.value).toBe('USD');

    const accRows = await env.DB.prepare(
      `SELECT id, name, owner, country, currency, balance_minor, account_number FROM accounts ORDER BY id`,
    ).all<{ id: number; name: string; owner: string; country: string; currency: string; balance_minor: number; account_number: string | null }>();
    expect(accRows.results).toHaveLength(2);
    expect(accRows.results[0]).toMatchObject({
      name: 'Upgrade Checking',
      owner: 'Household',
      country: 'USA',
      currency: 'USD',
      balance_minor: 125000,
      account_number: 'ACCT-001',
    });

    const aliasRow = await env.DB.prepare(
      `SELECT account_id, alias_text, alias_norm FROM account_aliases`,
    ).first<{ account_id: number; alias_text: string; alias_norm: string }>();
    expect(aliasRow).toEqual({ account_id: checking!.id, alias_text: 'Visa *4242', alias_norm: 'visa 4242' });

    const fxRow = await env.DB.prepare(`SELECT code, rate_e9 FROM fx_rates WHERE code = 'EUR'`).first<{ code: string; rate_e9: number }>();
    expect(fxRow).toEqual({ code: 'EUR', rate_e9: 1085000000 });

    const plannedRow = await env.DB.prepare(`SELECT id, title, amount_minor, done, active FROM planned_items WHERE id = ?`).bind(planned!.id).first<{
      id: number;
      title: string;
      amount_minor: number;
      done: number;
      active: number;
    }>();
    expect(plannedRow).toEqual({ id: planned!.id, title: 'Annual Insurance', amount_minor: -45000, done: 0, active: 1 });

    const opRow = await env.DB.prepare(
      `SELECT id, item, amount_minor, comment, receipt_url, fiscal_receipt_id, import_batch_id FROM operations WHERE id = ?`,
    ).bind(manualOp!.id).first<{
      id: number;
      item: string;
      amount_minor: number;
      comment: string | null;
      receipt_url: string | null;
      fiscal_receipt_id: string | null;
      import_batch_id: number | null;
    }>();
    expect(opRow).toEqual({
      id: manualOp!.id,
      item: 'Weekly groceries',
      amount_minor: -8450,
      comment: 'Receipt archived',
      receipt_url: 'https://example.com/r/100',
      fiscal_receipt_id: 'PFR-100',
      import_batch_id: null,
    });

    const transferOps = await env.DB.prepare(
      `SELECT kind, amount_minor, transfer_id FROM operations WHERE transfer_id = ? ORDER BY kind DESC`,
    ).bind(transfer!.id).all<{ kind: string; amount_minor: number; transfer_id: number }>();
    expect(transferOps.results).toHaveLength(2);

    // 5. Verify new 0021..0029 schema tables and columns are live and writable
    const recRow = await env.DB.prepare(
      `SELECT auto_skip_overdue, auto_skip_after_days FROM recurring_items WHERE id = ?`,
    ).bind(recurring!.id).first<{ auto_skip_overdue: number; auto_skip_after_days: number }>();
    expect(recRow).toEqual({ auto_skip_overdue: 0, auto_skip_after_days: 1 });

    await env.DB.prepare(
      `UPDATE recurring_items SET auto_skip_overdue = 1, auto_skip_after_days = 3 WHERE id = ?`,
    ).bind(recurring!.id).run();
    const recUpdated = await env.DB.prepare(
      `SELECT auto_skip_overdue, auto_skip_after_days FROM recurring_items WHERE id = ?`,
    ).bind(recurring!.id).first<{ auto_skip_overdue: number; auto_skip_after_days: number }>();
    expect(recUpdated).toEqual({ auto_skip_overdue: 1, auto_skip_after_days: 3 });

    const batch = await env.DB.prepare(
      `INSERT INTO import_batches (idempotency_key, category_mode, status, file_count, row_count, created_at)
       VALUES ('upgrade-test-batch-1', 'manual', 'committed', 1, 1, ?) RETURNING id`,
    ).bind(NOW).first<{ id: number }>();
    expect(batch?.id).toBeTypeOf('number');

    const po = await env.DB.prepare(
      `INSERT INTO purchase_orders (provider, provider_order_id, order_date, order_total_minor, order_total_currency, order_total_source, created_via, created_at, updated_at)
       VALUES ('wolt', 'ORD-99', '2026-10-15', 1500, 'USD', 'provider_document', 'api', ?, ?) RETURNING id, revision`,
    ).bind(NOW, NOW).first<{ id: number; revision: number }>();
    expect(po?.id).toBeTypeOf('number');
    expect(po?.revision).toBe(0);

    // 6. Verify 0030 backfilled UUIDv4 tokens on both URL-less and PFR operations, left transfers null,
    // added role/label on receipt_membership, integrity_guard CHECK works, and all 3 triggers fire.
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const opTokens = await env.DB.prepare(
      'SELECT id, kind, receipt_identity_token FROM operations ORDER BY id',
    ).all<{ id: number; kind: string; receipt_identity_token: string | null }>();
    for (const row of opTokens.results) {
      if (row.kind === 'transfer_out' || row.kind === 'transfer_in') {
        expect(row.receipt_identity_token).toBeNull();
      } else {
        expect(row.receipt_identity_token).toMatch(uuidRe);
      }
    }
    expect(opTokens.results.find((r) => r.id === bareOp!.id)?.receipt_identity_token).toMatch(uuidRe);

    await env.DB.prepare(
      `INSERT INTO operations (date, account_id, kind, store, item, amount_minor, source)
       VALUES ('2026-10-16', ?, 'expense', 'Post Upgrade', 'Triggered op', -100, 'manual')`,
    ).bind(checking!.id).run();
    const postUpgradeOp = await env.DB.prepare(
      `SELECT id, receipt_identity_token FROM operations WHERE item = 'Triggered op'`,
    ).first<{ id: number; receipt_identity_token: string | null }>();
    expect(postUpgradeOp?.receipt_identity_token).toMatch(uuidRe);

    await env.DB.prepare(
      `INSERT INTO receipt_membership (order_id, receipt_key, ledger_epoch, role, label, created_at)
       VALUES (?, ?, '00000000-0000-4000-8000-000000000001', 'other', 'Upgraded note', ?)`,
    ).bind(po!.id, `op:${postUpgradeOp!.receipt_identity_token}`, NOW).run();

    await expect(env.DB.prepare('INSERT INTO integrity_guard (ok) VALUES (0)').run()).rejects.toThrow();

    await env.DB.prepare('DELETE FROM operations WHERE id = ?').bind(postUpgradeOp!.id).run();
    const released = await env.DB.prepare(
      'SELECT 1 FROM receipt_membership WHERE receipt_key = ?',
    ).bind(`op:${postUpgradeOp!.receipt_identity_token}`).first();
    expect(released).toBeNull();

    const ruleSet = await env.DB.prepare(
      `INSERT INTO rule_sets (domain, scope_country, scope_locale, set_key, version, state, label, provenance_source, created_at, updated_at)
       VALUES ('currency_standards', 'SHARED', '', 'upgrade-currencies', 1, 'active', 'Upgrade Currencies', 'api', ?, ?) RETURNING id`,
    ).bind(NOW, NOW).first<{ id: number }>();
    expect(ruleSet?.id).toBeTypeOf('number');

    // 7. Verify 0031 created oauth_consent_nonces with primary-key atomic claim semantics
    const claimFirst = await env.DB.prepare(
      `INSERT OR IGNORE INTO oauth_consent_nonces (nonce_key, expires_at) VALUES ('consent_once:upgrade', 9999999999)`,
    ).run();
    const claimSecond = await env.DB.prepare(
      `INSERT OR IGNORE INTO oauth_consent_nonces (nonce_key, expires_at) VALUES ('consent_once:upgrade', 9999999999)`,
    ).run();
    expect(claimFirst.meta?.changes).toBe(1);
    expect(claimSecond.meta?.changes).toBe(0);

    // 8. Verify 0032 added active flag + partial index on planned_items and enforces done/active invariant
    await env.DB.prepare(`UPDATE planned_items SET active = 0 WHERE id = ?`).bind(planned!.id).run();
    const pausedPlanned = await env.DB.prepare(
      `SELECT active FROM planned_items WHERE id = ?`,
    ).bind(planned!.id).first<{ active: number }>();
    expect(pausedPlanned?.active).toBe(0);
    await expect(
      env.DB.prepare(`UPDATE planned_items SET done = 1 WHERE id = ?`).bind(planned!.id).run(),
    ).rejects.toThrow(/constraint failed/i);
  });
});
