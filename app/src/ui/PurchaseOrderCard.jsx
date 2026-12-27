// One expandable purchase order on Data → Receipts.
import React, { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Group, Pencil } from 'lucide-react';
import { formatMinor, parseAmountToMinor } from './money';
import { intlLocale } from './language';
import { canonicalizePfr } from '../shared/fiscal-receipts';
import { formatProviderName, resolveProviderOrderPlace } from '../shared/purchase-orders';
import {
  receiptCalendarDate,
  resolveReceiptGroupDate,
  resolveReceiptGroupPlace,
} from '../shared/receipt-groups';
import FiscalReceiptCard from './FiscalReceiptCard';

const COMPONENT_TYPES = ['goods', 'service_fee', 'delivery_fee', 'tip', 'discount', 'refund', 'other'];

function money(minor, currency) {
  if (minor === null || minor === undefined || !currency) return '';
  return formatMinor(minor, currency);
}

function formatGroupAmount(minor, currency, amountStyle = 'signed') {
  if (minor === null || minor === undefined || !currency) return '';
  if (amountStyle === 'analytics') {
    if (minor < 0) return formatMinor(-minor, currency);
    if (minor > 0) return `+${formatMinor(minor, currency)}`;
    return formatMinor(0, currency);
  }
  return formatMinor(minor, currency);
}

function formatUtcShortDate(calDate, rawDate, locale, emptyLabel) {
  const target = calDate ? `${calDate}T00:00:00Z` : rawDate;
  if (!target) return emptyLabel;
  const parsed = new Date(target);
  if (Number.isNaN(parsed.getTime())) return emptyLabel;
  return parsed.toLocaleDateString(locale, {
    day: 'numeric', month: 'short', timeZone: 'UTC',
  });
}

function GroupTitleControl({
  editing,
  title,
  draft,
  busy,
  renameBusy,
  open,
  onRename,
  onDraftChange,
  onStartEdit,
  onCancelEdit,
  onSubmitRename,
  t,
}) {
  return (
    <div className="receipt-group-title-row">
      {editing ? (
        <form className="receipt-group-rename-form" onSubmit={onSubmitRename}>
          <input
            aria-label={t('data.receiptGroups.editTitle')}
            value={draft}
            maxLength={120}
            disabled={renameBusy || busy}
            onChange={(event) => onDraftChange(event.target.value)}
          />
          <button type="submit" className="btn-secondary" disabled={renameBusy || busy}>
            {renameBusy ? t('common.saving') : t('common.save')}
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={renameBusy || busy}
            onClick={onCancelEdit}
          >
            {t('data.receiptGroups.cancel')}
          </button>
        </form>
      ) : (
        <>
          <span className="receipt-group-title">{title}</span>
          {open && onRename && (
            <button
              type="button"
              className="receipt-group-rename"
              aria-label={t('data.receiptGroups.editTitle')}
              disabled={busy}
              onClick={onStartEdit}
            >
              <Pencil size={13} aria-hidden="true" />
            </button>
          )}
        </>
      )}
    </div>
  );
}

export default function PurchaseOrderCard({
  order,
  nestedCards = [],
  linkableGroups = [],
  forceOpen = false,
  busy = false,
  onLink,
  onAddExpected,
  onUnlink,
  onUnlinkReceipt = null,
  onUngroup,
  manualGroup = null,
  onExcludeReceipt,
  onDeleteGroup,
  onRename = null,
  renderNested = null,
  amountStyle = 'signed',
}) {
  const { t, i18n } = useTranslation();
  const locale = intlLocale(i18n.resolvedLanguage || i18n.language);
  const panelId = useId();
  const [open, setOpen] = useState(Boolean(forceOpen));
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [renameError, setRenameError] = useState(null);
  const [renameBusy, setRenameBusy] = useState(false);
  const [componentType, setComponentType] = useState('goods');
  const [pfr, setPfr] = useState('');
  const [expectedAmount, setExpectedAmount] = useState('');
  const [expectedCurrency, setExpectedCurrency] = useState(order?.order_total_currency || '');
  const [expectedLabel, setExpectedLabel] = useState('');
  const [formError, setFormError] = useState(null);

  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen]);

  useEffect(() => {
    setEditing(false);
    setRenameError(null);
  }, [manualGroup?.id, order?.id]);

  const startEditWith = (initialDraft) => (event) => {
    event.preventDefault();
    event.stopPropagation();
    setDraft(initialDraft);
    setRenameError(null);
    setEditing(true);
    setOpen(true);
  };

  const cancelEdit = (event) => {
    event.preventDefault();
    event.stopPropagation();
    setEditing(false);
    setRenameError(null);
  };

  const submitRename = async (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!onRename || renameBusy) return;
    const typed = draft.trim();
    setRenameBusy(true);
    setRenameError(null);
    try {
      await onRename(typed.length > 0 ? typed : null);
      setEditing(false);
    } catch (err) {
      setRenameError(err?.message || t('data.receiptGroups.saveFailed'));
    } finally {
      setRenameBusy(false);
    }
  };

  if (manualGroup) {
    const title = resolveReceiptGroupPlace(
      nestedCards,
      manualGroup.place ?? manualGroup.name ?? null,
    ) || t('common.emptyDash');
    const calDate = receiptCalendarDate(manualGroup.date)
      || resolveReceiptGroupDate(nestedCards, manualGroup.order_date ?? null);
    const dateLabel = formatUtcShortDate(calDate, manualGroup.date || manualGroup.order_date, locale, t('common.emptyDash'));
    const missingRates = Array.isArray(manualGroup.missing_rates) ? manualGroup.missing_rates : [];
    const hasUnresolved = manualGroup.receipts.some((receipt) => receipt.resolution !== 'resolved');
    const resolvedTotalMinor = manualGroup.total_minor !== undefined
      ? manualGroup.total_minor
      : (!manualGroup.multi_currency && !manualGroup.incomplete && manualGroup.subtotals?.length === 1
        ? manualGroup.subtotals[0].posted_minor
        : null);
    const resolvedTotalCurrency = manualGroup.total_currency !== undefined
      ? manualGroup.total_currency
      : (!manualGroup.multi_currency && manualGroup.subtotals?.length === 1
        ? manualGroup.subtotals[0].currency
        : null);
    const isIncomplete = Boolean(manualGroup.incomplete)
      || missingRates.length > 0
      || hasUnresolved
      || resolvedTotalMinor === null
      || resolvedTotalMinor === undefined
      || !resolvedTotalCurrency;
    const totalLabel = isIncomplete
      ? t('data.receiptGroups.totalIncomplete')
      : formatGroupAmount(resolvedTotalMinor, resolvedTotalCurrency, amountStyle);
    const resolvedMembers = manualGroup.receipts.filter((receipt) => receipt.resolution === 'resolved');
    const baseKnown = resolvedMembers.length > 0
      && resolvedMembers.every((receipt) => typeof receipt.base_minor === 'number');
    const baseSum = baseKnown
      ? resolvedMembers.reduce((sum, receipt) => sum + receipt.base_minor, 0)
      : null;
    const showBase = !isIncomplete
      && baseSum !== null
      && resolvedTotalCurrency
      && manualGroup.base_currency
      && resolvedTotalCurrency !== manualGroup.base_currency;
    const warnings = [];
    if (missingRates.length > 0) {
      warnings.push(t('data.receiptGroups.missingRate', { currencies: missingRates.join(', ') }));
    }
    if (hasUnresolved || (manualGroup.incomplete && missingRates.length === 0)) {
      warnings.push(t('data.receiptGroups.incomplete'));
    }
    const storedTitle = manualGroup.place ?? manualGroup.name ?? '';
    return (
      <article
        className="order-card"
        data-order-id={manualGroup.id}
        data-group-kind="manual"
        data-group-date={calDate || undefined}
      >
        <div className="receipt-head receipt-group-head">
          <button
            type="button"
            className="receipt-group-toggle"
            aria-expanded={open}
            aria-controls={panelId}
            aria-label={`${dateLabel}, ${title}, ${t('data.receiptGroups.kind')}`}
            onClick={() => setOpen((value) => !value)}
          />
          <div className="receipt-date" data-date={calDate || undefined}>{dateLabel}</div>
          <div className="receipt-merchant">
            <GroupTitleControl
              editing={editing}
              title={title}
              draft={draft}
              busy={busy}
              renameBusy={renameBusy}
              open={open}
              onRename={onRename}
              onDraftChange={(val) => {
                setDraft(val);
                if (renameError) setRenameError(null);
              }}
              onStartEdit={startEditWith(storedTitle)}
              onCancelEdit={cancelEdit}
              onSubmitRename={submitRename}
              t={t}
            />
            <div className="receipt-group-kind">
              <Group size={12} aria-hidden="true" />
              <span>{t('data.receiptGroups.kind')}</span>
            </div>
            {warnings.map((warning, index) => (
              <div key={index} className="receipt-group-warning">{warning}</div>
            ))}
            {renameError && <p className="form-error" role="alert">{renameError}</p>}
          </div>
          <div className="receipt-total">
            {totalLabel}
            {showBase && <span className="receipt-usd">≈ {formatGroupAmount(baseSum, manualGroup.base_currency, amountStyle)}</span>}
          </div>
          <ChevronDown size={15} className={open ? 'chev chev--open' : 'chev'} aria-hidden="true" />
        </div>
        <div id={panelId} className="order-card-body" hidden={!open}>
          {manualGroup.receipts.filter((receipt) => receipt.resolution !== 'resolved').map((receipt) => (
            <p key={receipt.receipt_key} className="order-flag" data-reason={receipt.resolution}>
              {t(`data.receiptGroups.resolution.${receipt.resolution}`)}
            </p>
          ))}
          {renderNested
            ? nestedCards.map((receipt) => renderNested(receipt))
            : nestedCards.map((receipt) => {
              const member = manualGroup.receipts.find((item) => item.receipt_key === receipt.membershipKey);
              return (
                <FiscalReceiptCard
                  key={`manual-${manualGroup.id}-${receipt.membershipKey || receipt.id}`}
                  receipt={receipt}
                  baseCurrency={manualGroup.base_currency || null}
                  baseMinor={member?.base_minor ?? null}
                  excludeDisabled={busy}
                  onExclude={receipt.membershipKey ? () => onExcludeReceipt?.(receipt.membershipKey) : null}
                />
              );
            })}
          {onDeleteGroup && (
            <button type="button" className="btn-danger" disabled={busy} onClick={() => onDeleteGroup()}>
              {t('data.receiptGroups.deleteGroup')}
            </button>
          )}
        </div>
      </article>
    );
  }

  const calDate = receiptCalendarDate(order.order_date)
    || resolveReceiptGroupDate(nestedCards, order.order_date ?? null);
  const dateLabel = formatUtcShortDate(calDate, order.order_date, locale, t('common.emptyDash'));
  const providerLabel = formatProviderName(order.provider);
  const explicitTitle = typeof order.display_name === 'string' && order.display_name.trim()
    ? order.display_name.trim()
    : null;
  const derivedPlace = order.place
    || resolveProviderOrderPlace(
      nestedCards.map((card) => card.store ?? card.merchant),
      order.provider,
      order.note,
    );
  const title = explicitTitle || (derivedPlace
    ? t('data.orders.titleWithPlace', { provider: providerLabel, place: derivedPlace })
    : t('data.orders.titleFallback', { provider: providerLabel }));

  const declaredTotalLabel = order.order_total_minor === null
    ? t('data.orders.unknownTotal')
    : t('data.orders.declaredTotal', {
      amount: money(order.order_total_minor, order.order_total_currency),
      source: t(`data.orders.source.${order.order_total_source}`),
    });

  const postedRows = Array.isArray(order.posted) ? order.posted : [];
  const missingRates = Array.isArray(order.missing_rates) ? order.missing_rates : [];
  const negateMinor = (minor) => (minor === 0 ? 0 : -minor);
  let totalLabel = t('common.emptyDash');
  let baseLine = null;
  if (postedRows.length === 1) {
    const only = postedRows[0];
    totalLabel = formatGroupAmount(negateMinor(only.posted_total_minor), only.currency, amountStyle) || t('common.emptyDash');
    if (
      order.base_currency
      && only.currency !== order.base_currency
      && typeof order.posted_base_minor === 'number'
    ) {
      baseLine = formatGroupAmount(negateMinor(order.posted_base_minor), order.base_currency, amountStyle);
    }
  } else if (postedRows.length > 1) {
    if (
      missingRates.length > 0
      || !order.base_currency
      || typeof order.posted_base_minor !== 'number'
    ) {
      totalLabel = t('data.receiptGroups.totalIncomplete');
    } else {
      totalLabel = formatGroupAmount(negateMinor(order.posted_base_minor), order.base_currency, amountStyle) || t('common.emptyDash');
    }
  } else if (order.order_total_minor !== null && order.order_total_currency) {
    totalLabel = formatGroupAmount(negateMinor(order.order_total_minor), order.order_total_currency, amountStyle) || t('common.emptyDash');
  }

  const headerWarnings = [];
  if (missingRates.length > 0) {
    headerWarnings.push(t('data.receiptGroups.missingRate', { currencies: missingRates.join(', ') }));
  }
  if (order.conflict) {
    headerWarnings.push(t('data.orders.conflict'));
  }
  if (order.status === 'partial' || order.status === 'mismatch') {
    headerWarnings.push(t(`data.orders.status.${order.status}`));
  }

  const difference = order.difference_minor !== undefined
    ? order.difference_minor
    : (order.status !== 'multi_currency' && order.order_total_minor !== null
      ? order.order_total_minor - (postedRows.find((row) => row.currency === order.order_total_currency)?.posted_total_minor ?? 0)
      : null);

  const findOrderComponent = (receipt) => {
    const components = Array.isArray(order.components) ? order.components : [];
    const opIds = new Set((receipt.lines || []).map((line) => line.id));
    if (receipt.grouping === 'fiscal_id' && receipt.fiscal_receipt_id) {
      const targetPfr = canonicalizePfr(receipt.fiscal_receipt_id);
      if (targetPfr.ok && targetPfr.value) {
        const byPfr = components.find((c) => c.target_kind === 'pfr' && c.pfr_canonical === targetPfr.value);
        if (byPfr) return byPfr;
      }
    }
    if (receipt.membershipKey) {
      const byKey = components.find((c) => c.receipt_key === receipt.membershipKey);
      if (byKey) return byKey;
    }
    return components.find((c) => Array.isArray(c.operation_ids) && c.operation_ids.some((id) => opIds.has(id))) || null;
  };

  const detailParts = [
    providerLabel,
    t('data.orders.detailsId', { id: order.provider_order_id }),
    declaredTotalLabel,
    t(`data.orders.status.${order.status}`),
    order.conflict ? t('data.orders.conflict') : null,
    order.order_total_reference || null,
  ].filter(Boolean);

  const submitExpected = () => {
    setFormError(null);
    try {
      const amount = parseAmountToMinor(expectedAmount, expectedCurrency);
      if (!amount) throw new Error(t('validation.enterAmount'));
      onAddExpected?.({
        component_type: componentType,
        expected_amount_minor: amount,
        expected_currency: expectedCurrency.trim().toUpperCase(),
        label: expectedLabel.trim() || null,
      });
    } catch (error) {
      setFormError(error instanceof Error ? error.message : t('data.orders.saveFailed'));
    }
  };

  return (
    <article
      className="order-card"
      data-order-id={order.id}
      data-group-kind="provider"
      data-group-date={calDate || undefined}
      data-conflict={order.conflict ? 'true' : 'false'}
    >
      <div className="receipt-head receipt-group-head">
        <button
          type="button"
          className="receipt-group-toggle"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={`${dateLabel}, ${title}, ${t('data.receiptGroups.kind')}`}
          onClick={() => setOpen((value) => !value)}
        />
        <div className="receipt-date" data-date={calDate || undefined}>{dateLabel}</div>
        <div className="receipt-merchant">
          <GroupTitleControl
            editing={editing}
            title={title}
            draft={draft}
            busy={busy}
            renameBusy={renameBusy}
            open={open}
            onRename={onRename}
            onDraftChange={(val) => {
              setDraft(val);
              if (renameError) setRenameError(null);
            }}
            onStartEdit={startEditWith(explicitTitle ?? title)}
            onCancelEdit={cancelEdit}
            onSubmitRename={submitRename}
            t={t}
          />
          <div className="receipt-group-kind">
            <Group size={12} aria-hidden="true" />
            <span>{t('data.receiptGroups.kind')}</span>
          </div>
          {headerWarnings.map((warning, index) => (
            <div key={index} className="receipt-group-warning">{warning}</div>
          ))}
          {renameError && <p className="form-error" role="alert">{renameError}</p>}
        </div>
        <div className="receipt-total">
          {totalLabel}
          {baseLine && <span className="receipt-usd">≈ {baseLine}</span>}
        </div>
        <ChevronDown size={15} className={open ? 'chev chev--open' : 'chev'} aria-hidden="true" />
      </div>
      <div id={panelId} className="order-card-body" hidden={!open}>
        <p className="order-meta-details">{detailParts.join(' · ')}</p>
        {difference !== null && difference !== 0 && (
          <p className="order-flag">{t('data.orders.difference', { amount: money(difference, order.order_total_currency) })}</p>
        )}
        {(order.expected_missing ?? []).map((row) => (
          <p key={row.currency} className="order-flag">
            {t('data.orders.expectedMissing', { amount: money(row.amount_minor, row.currency) })}
          </p>
        ))}
        {(order.not_counted ?? []).map((row) => (
          <p key={row.operation_id} className="order-flag">
            {t('data.orders.notCounted', { kind: row.kind })}
          </p>
        ))}
        {renderNested
          ? nestedCards.map((receipt) => renderNested(receipt))
          : nestedCards.map((receipt) => {
            const comp = findOrderComponent(receipt);
            const showReceiptBase = Boolean(
              order.base_currency
              && receipt.account_currency
              && receipt.account_currency !== order.base_currency
              && typeof comp?.base_minor === 'number',
            );
            const unlinkHandler = comp?.id != null && onUnlink
              ? () => onUnlink(comp.id)
              : ((comp?.receipt_key || receipt.membershipKey) && onUnlinkReceipt
                ? () => onUnlinkReceipt(comp?.receipt_key || receipt.membershipKey)
                : null);
            return (
              <FiscalReceiptCard
                key={`nested-${order.id}-${receipt.membershipKey || receipt.id}`}
                receipt={receipt}
                baseCurrency={showReceiptBase ? order.base_currency : null}
                baseMinor={showReceiptBase ? comp.base_minor : null}
                excludeDisabled={busy}
                onExclude={unlinkHandler}
              />
            );
          })}
        {order.components.filter((component) => component.target_kind === 'expected' && !component.reason).map((component) => (
          <p key={component.id} className="order-flag">
            {t('data.orders.expectedNotPosted', {
              label: component.label || t(`data.orders.componentType.${component.component_type}`),
              amount: money(component.expected_amount_minor, component.expected_currency),
            })}
            {' · '}
            {t('data.orders.notPosted')}
            <button type="button" className="link-btn" disabled={busy} onClick={() => onUnlink?.(component.id)}>
              {t('data.orders.unlink')}
            </button>
          </p>
        ))}
        {order.components.filter((component) => component.reason).map((component) => (
          <p key={component.receipt_key ?? `c-${component.id}`} className="order-flag" data-reason={component.reason} data-conflict={component.conflict ? 'true' : 'false'}>
            {t(`data.orders.reason.${component.reason}`)}
            {component.conflict ? ` · ${t('data.orders.conflict')}` : ''}
            <button
              type="button"
              className="link-btn"
              disabled={busy}
              onClick={() => (
                component.id != null
                  ? onUnlink?.(component.id)
                  : (component.receipt_key ? onUnlinkReceipt?.(component.receipt_key) : undefined)
              )}
            >
              {t('data.orders.unlink')}
            </button>
          </p>
        ))}
        {onLink && (
          <div className="order-actions">
            <label>
              {t('data.orders.componentTypeLabel')}
              <select value={componentType} onChange={(event) => setComponentType(event.target.value)}>
                {COMPONENT_TYPES.map((type) => (
                  <option key={type} value={type}>{t(`data.orders.componentType.${type}`)}</option>
                ))}
              </select>
            </label>
            <label>
              {t('data.orders.linkDocument')}
              <select value={pfr} onChange={(event) => setPfr(event.target.value)}>
                <option value="">{t('data.orders.pickDocument')}</option>
                {linkableGroups.map((group) => (
                  <option key={group.id} value={group.fiscal_receipt_id}>{group.fiscal_receipt_id}</option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy || !pfr}
              onClick={() => onLink({ fiscal_receipt_id: pfr, component_type: componentType })}
            >
              {t('data.orders.linkAction')}
            </button>
          </div>
        )}
        {onAddExpected && (
          <div className="order-actions">
            <label>
              {t('data.orders.expectedAmount')}
              <input value={expectedAmount} onChange={(event) => setExpectedAmount(event.target.value)} inputMode="decimal" />
            </label>
            <label>
              {t('data.orders.expectedCurrency')}
              <input value={expectedCurrency} onChange={(event) => setExpectedCurrency(event.target.value)} maxLength={3} />
            </label>
            <label>
              {t('data.orders.expectedLabel')}
              <input value={expectedLabel} onChange={(event) => setExpectedLabel(event.target.value)} />
            </label>
            <button type="button" className="btn-secondary" disabled={busy} onClick={submitExpected}>
              {t('data.orders.addExpected')}
            </button>
          </div>
        )}
        {(onLink || onAddExpected) && formError && <p className="form-error" role="alert">{formError}</p>}
        {onUngroup && (
          <button type="button" className="btn-danger" disabled={busy} onClick={() => onUngroup()}>
            {t('data.orders.ungroup')}
          </button>
        )}
      </div>
    </article>
  );
}
