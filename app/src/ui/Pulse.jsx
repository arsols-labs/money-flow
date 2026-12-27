// "Pulse" — the main v2 screen: net worth, forecast, upcoming payments, accounts.
// A port of app/src/ui/Pulse.jsx onto the /api/v2/forecast contract: the server
// already returns amounts in the base currency (overall_minor, by_country, *_base_minor),
// so unlike v1 the client does not have to convert by rates itself —
// only minor→major for display (see forecast.js).
import React, { useState, useEffect, useCallback, useMemo, useRef, useId } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ComposedChart, Area, Line, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, ReferenceDot, ReferenceLine,
} from 'recharts';
import {
  AlertTriangle, ChevronDown, ChevronRight, DatabaseZap, Pause, Play, SlidersHorizontal, RotateCcw,
} from 'lucide-react';
import { api, localizeApiError } from './api';
import { selectPayments, paymentDateLabel, paymentRefreshDue, paymentColors, paymentDateColor } from './payments';
import { useRefreshNonce } from './RefreshContext';
import { loadRuntimeConfig, useRuntimeConfig } from './runtimeConfig';
import { SectionSkeleton, MetricCard, CardGrid, CollapsibleSection, BoundedList, FxFooter } from './components';
import { AiContextButtons } from './aiContext';
import { formatMinor, formatMajor, formatMajorCompact, tryFractionDigits } from './money';
import {
  chartData,
  parseDateOnly,
  resolveForecastGroupMode,
  forecastHasMultiUserSeries,
  forecastSeriesItems,
  forecastYDomain,
  accountsWithForecastSeries,
} from './forecast';
import { balanceColor, relativeColor, moneyScaleColor, emphasis } from './palette';
import {
  WARNING_LIMIT, warningSelection, warningSeverity, warningState, warningRatio,
} from './warnings';
import {
  loadDashboardConfig,
  saveDashboardConfig,
  resetDashboardConfig,
  loadPulseFilters,
  savePulseFilters,
  resolveBlockColumn,
} from './dashboardLayout';
import DashboardSettingsModal from './DashboardSettingsModal';
import i18n from './i18n';
import { intlLocale } from './language';

// chartData() returns points already in MAJOR units (toMajor from forecast.js).
// Axis labels and the min marker use formatMajorCompact: thousands grouping is required,
// cents may be dropped. The fraction must not be cut with a `[.,]\d+` regex — in en-US that
// eats the thousands place (`$17,521.60` → `$17.60`).

const FORECAST_PERIODS = [
  { key: 'month', days: 30 },
  { key: 'quarter', days: 90 },
  { key: 'half', days: 180 },
  { key: 'year', days: 365 },
];

const FORECAST_PERIOD_LABEL_KEYS = {
  month: 'period.month',
  quarter: 'period.quarter',
  half: 'period.halfYear',
  year: 'period.year',
};

/**
 * A single mutually exclusive choice for "Pulse".
 *
 * The options stay visible, and on a narrow screen only this
 * strip scrolls. `aria-pressed` repeats the active wash for a screen reader; ordinary
 * buttons keep native keyboard activation with Enter/Space.
 */
export function PulseSegmentedControl({ options, value, onChange, ariaLabel, disabled = false, className = '' }) {
  useTranslation();
  return (
    <div className={`pulse-segmented-scroller ${className}`.trim()}>
      <div className="group-toggle pulse-segmented" role="group" aria-label={ariaLabel}>
        {options.map((option) => {
          const active = option.key === value;
          return (
            <button
              key={option.key}
              type="button"
              className={active ? 'active' : ''}
              aria-pressed={active}
              disabled={disabled}
              onClick={() => onChange(option.key)}
            >
              <span>{option.label}</span>
              {option.count !== undefined && (
                <span className="pulse-segmented-count">{option.count}</span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// Accepts both "YYYY-MM-DD" (contract dates) and a numeric ts from chartData()
// (already computed via parseDateOnly; it must not be run through that again —
// the native Date constructor does not shift a millisecond count).
//
// The year is appended when it is not the current one, and that is not decoration: the forecast
// horizon is 365 days, so "minimum 12 Aug" very often means 12
// August of the NEXT year, while it looks like today. That is exactly where this was
// tripped over: the line "already negative · minimum -59.78 $ 12 Aug" on an account where
// today is -0.38 $ was read as a calculation error, although it is the correct amount twelve
// months out. The "not the current year" condition is the same one
// formatRelativeDate already applies in money.js.
function shortDate(value) {
  const d = typeof value === 'string' ? parseDateOnly(value) : new Date(value);
  if (Number.isNaN(d.getTime())) return i18n.t('common.unavailablePlaceholder');
  const opts = { day: 'numeric', month: 'short' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString(intlLocale(i18n.resolvedLanguage || i18n.language), opts);
}

function ForecastTooltip({ active, payload, label, baseCurrency, seriesItems }) {
  const { t, i18n: i18nLang } = useTranslation();
  if (!active || !payload || !payload.length) return null;
  const dateLabel = new Date(label).toLocaleDateString(intlLocale(i18nLang.resolvedLanguage || i18nLang.language), { day: 'numeric', month: 'long', year: 'numeric' });
  const labels = {
    overall: t('pulse.forecast.legendTotal'),
    ...Object.fromEntries(seriesItems.map((item) => [item.key, item.label])),
  };
  const order = ['overall', ...seriesItems.map((item) => item.key)];
  const sorted = [...payload].sort((a, b) => order.indexOf(a.dataKey) - order.indexOf(b.dataKey));
  return (
    <div className="chart-tooltip">
      <div className="tooltip-date">{dateLabel}</div>
      {sorted.map((p) => (
        <div key={p.dataKey} className="tooltip-row">
          <span className="dot" style={{ background: p.color }} />
          <span className="tooltip-label">{labels[p.dataKey] ?? p.dataKey}</span>
          <span className="tooltip-value">{formatMajor(p.value, baseCurrency)}</span>
        </div>
      ))}
    </div>
  );
}

function ChartLegend({ seriesItems }) {
  const { t } = useTranslation();
  return (
    <div className="chart-legend">
      <span><i className="dot" style={{ background: 'var(--overall)' }} /> {t('pulse.forecast.legendTotal')}</span>
      {seriesItems.map((item) => (
        <span key={item.key}><i className="dot" style={{ background: item.color }} /> {item.label}</span>
      ))}
    </div>
  );
}

function ForecastChart({ data, baseCurrency, seriesItems }) {
  const { t } = useTranslation();
  const lowest = useMemo(
    () => (data.length ? data.reduce((m, d) => (d.overall < m.overall ? d : m), data[0]) : null),
    [data],
  );
  const extraKeys = useMemo(() => seriesItems.map((item) => item.key), [seriesItems]);
  const yDomain = useMemo(() => forecastYDomain(data, extraKeys), [data, extraKeys]);
  return (
    <div>
      <div className="chart-box">
        <ResponsiveContainer>
          {/* left: 0, not −20 as in v1: there the axis label is a narrow "$7,500"
              (en-US, symbol on the left); here it is "7 500 $" in ru-RU, symbol on the right and
              a non-breaking space in the groups. A negative offset together with
              width: 62 clipped its first character. The right margin is for the LAST
              X-axis label: on the "Year" period it contains the year ("12 Aug 2027")
              and at a margin of 8 it ran into the edge. */}
          <ComposedChart data={data} margin={{ top: 12, right: 48, left: 0, bottom: 0 }}>
            <defs>
              <linearGradient id="overallFillV2" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--overall)" stopOpacity={0.28} />
                <stop offset="100%" stopColor="var(--overall)" stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid stroke="var(--grid)" strokeDasharray="2 4" vertical={false} />
            <XAxis
              dataKey="ts" type="number" domain={['dataMin', 'dataMax']} scale="time"
              tickFormatter={(ts) => shortDate(ts)} stroke="var(--text-muted)" fontSize={11}
              tickLine={false} axisLine={false} minTickGap={32}
            />
            <YAxis
              stroke="var(--text-muted)" fontSize={11} tickLine={false} axisLine={false}
              tickFormatter={(v) => formatMajorCompact(v, baseCurrency)}
              width={78}
              domain={yDomain}
            />
            <Tooltip content={<ForecastTooltip baseCurrency={baseCurrency} seriesItems={seriesItems} />} />
            <ReferenceLine y={0} stroke="var(--text-muted)" strokeDasharray="3 3" />
            <Area type="monotone" dataKey="overall" stroke="var(--overall)" fill="url(#overallFillV2)" strokeWidth={2.25} dot={false} isAnimationActive={false} />
            {seriesItems.map((item) => (
              <Line key={item.key} type="monotone" dataKey={item.key} stroke={item.color} strokeWidth={1.75} dot={false} isAnimationActive={false} />
            ))}
            {lowest && (
              <ReferenceDot
                x={lowest.ts} y={lowest.overall} r={5} fill="var(--danger)" stroke="var(--bg-card)" strokeWidth={2}
                label={{ value: t('pulse.forecast.chartMin', { amount: formatMajorCompact(lowest.overall, baseCurrency), date: shortDate(lowest.date) }), position: 'top', fill: 'var(--danger)', fontSize: 11 }}
              />
            )}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      <ChartLegend seriesItems={seriesItems} />
    </div>
  );
}

function ForecastSection({
  fullSeries,
  rawSeries,
  baseCurrency,
  countries,
  accounts = [],
  owners = [],
  period = 'month',
  onPeriodChange = undefined,
  groupMode = 'country',
  onGroupModeChange = undefined,
}) {
  const { t } = useTranslation();
  const [internalPeriod, setInternalPeriod] = useState('month');
  const [internalGroup, setInternalGroup] = useState('country');
  const actualPeriod = onPeriodChange ? period : internalPeriod;
  const handlePeriodChange = onPeriodChange || setInternalPeriod;
  const actualGroup = onGroupModeChange ? groupMode : internalGroup;
  const handleGroupChange = onGroupModeChange || setInternalGroup;

  const periodDef = FORECAST_PERIODS.find((p) => p.key === actualPeriod) || FORECAST_PERIODS[0];
  const forecastPeriodOptions = FORECAST_PERIODS.map((p) => ({
    ...p,
    label: t(FORECAST_PERIOD_LABEL_KEYS[p.key]),
  }));
  const chartAccounts = useMemo(
    () => accountsWithForecastSeries(accounts, rawSeries),
    [accounts, rawSeries],
  );
  const showUserGroup = forecastHasMultiUserSeries(owners);
  const resolvedGroup = resolveForecastGroupMode(actualGroup, { owners, accounts: chartAccounts });
  const seriesItems = useMemo(
    () => forecastSeriesItems(resolvedGroup, { countries, accounts: chartAccounts, owners }),
    [resolvedGroup, countries, chartAccounts, owners],
  );
  const groupOptions = [
    { key: 'country', label: t('pulse.forecast.groupCountry') },
    { key: 'account', label: t('pulse.forecast.groupAccount') },
    ...(showUserGroup ? [{ key: 'user', label: t('pulse.forecast.groupUser') }] : []),
  ];
  // Switching the period slices the already loaded series on the client — the period does not
  // re-request the server (365 days are loaded once up front).
  const sliced = useMemo(() => fullSeries.slice(0, periodDef.days), [fullSeries, periodDef]);
  const truncated = fullSeries.length > 0 && sliced.length < periodDef.days && sliced.length === fullSeries.length;

  return (
    <section className="card">
      <div className="card-head">
        <div className="card-head-title-wrap">
          <h2 className="card-title">{t('pulse.forecast.title')}</h2>
          <span className="section-subtitle">{t('pulse.forecast.daysWithCurrency', { count: sliced.length, currency: baseCurrency })}</span>
        </div>
        <div className="card-head-actions">
          <PulseSegmentedControl
            options={forecastPeriodOptions}
            value={actualPeriod}
            onChange={handlePeriodChange}
            ariaLabel={t('pulse.forecast.periodAria')}
          />
          {actualPeriod !== 'month' && (
            <button
              type="button"
              className="filter-reset-icon-btn"
              onClick={() => handlePeriodChange('month')}
              title={t('pulse.forecast.resetPeriod')}
              aria-label={t('pulse.forecast.resetPeriod')}
            >
              <RotateCcw size={13} />
            </button>
          )}
        </div>
      </div>
      <div className="pulse-list-toolbar">
        <div className="pulse-list-control">
          <span className="pulse-list-control-label">{t('pulse.forecast.groupLabel')}</span>
          <div className="pulse-control-group">
            <PulseSegmentedControl
              options={groupOptions}
              value={resolvedGroup}
              onChange={handleGroupChange}
              ariaLabel={t('pulse.forecast.groupAria')}
            />
            {resolvedGroup !== 'country' && (
              <button
                type="button"
                className="filter-reset-icon-btn"
                onClick={() => handleGroupChange('country')}
                title={t('pulse.forecast.resetGroup')}
                aria-label={t('pulse.forecast.resetGroup')}
              >
                <RotateCcw size={13} />
              </button>
            )}
          </div>
        </div>
      </div>
      <ForecastChart data={sliced} baseCurrency={baseCurrency} seriesItems={seriesItems} />
      {truncated && (
        <div className="forecast-note">
          {t('pulse.forecast.truncated', { days: fullSeries.length })}
        </div>
      )}
    </section>
  );
}

function warningLabel(warning, accountsById, t) {
  switch (warning.dimension) {
    case 'overall':
      return t('dimension.overall');
    case 'country':
      return t('pulse.warnings.country', { name: warning.dimension_key });
    case 'currency':
      return t('pulse.warnings.currency', { code: warning.dimension_key });
    default:
      return accountsById.get(Number(warning.dimension_key))?.name ?? t('pulse.warnings.accountFallback', { id: warning.dimension_key });
  }
}

function warningText(warning, baseCurrency, t) {
  const currency = warning.currency_code || baseCurrency;
  const state = warningState(warning);
  const parts = [];

  if (state === 'negative') {
    parts.push(t('pulse.warnings.alreadyNegative'));
  } else if (state === 'zero') {
    parts.push(t('pulse.warnings.atZero'));
  } else if (state === 'below') {
    parts.push(t('pulse.warnings.alreadyBelow'));
    if (warning.earliest_non_positive_date) parts.push(t('pulse.warnings.zeroOn', { date: shortDate(warning.earliest_non_positive_date) }));
  } else if (warning.earliest_non_positive_date) {
    parts.push(t('pulse.warnings.willReachZero', { date: shortDate(warning.earliest_non_positive_date) }));
  } else if (warning.earliest_below_threshold_date) {
    parts.push(t('pulse.warnings.willFallBelow', { date: shortDate(warning.earliest_below_threshold_date) }));
  }

  const formattedMinimum = formatMinor(warning.minimum_projected_minor, currency);
  const minimumWithCode = formattedMinimum.includes(currency) ? formattedMinimum : `${formattedMinimum} ${currency}`;
  parts.push(t('pulse.warnings.minimumOn', { amount: minimumWithCode, date: shortDate(warning.minimum_projected_date) }));
  return parts.join(' · ');
}

function WarningRow({ warning, accountsById, baseCurrency }) {
  const { t } = useTranslation();
  const ratio = warningRatio(warning);
  const color = moneyScaleColor(ratio);
  const severity = warningSeverity(warning);
  return (
    <div
      className={`forecast-warning-row forecast-warning-row--${severity.key}`}
      role="listitem"
      style={{
        // The stripe on the left is the same scale as the figures; the background is diluted to a hint
        // so the text stays on ordinary tokens and holds contrast (see palette.js).
        borderLeftColor: color,
        background: `color-mix(in srgb, ${color} ${(8 - emphasis(ratio, 0) * 6).toFixed(1)}%, transparent)`,
      }}
    >
      <AlertTriangle size={15} className="forecast-warning-icon" style={{ color }} aria-hidden="true" />
      <div className="forecast-warning-body">
        <div className="forecast-warning-heading">
          <span className="forecast-warning-label">{warningLabel(warning, accountsById, t)}</span>
          <span className={`forecast-warning-severity forecast-warning-severity--${severity.key}`}>
            {severity.label}
          </span>
        </div>
        <span className="forecast-warning-text">{warningText(warning, baseCurrency, t)}</span>
        <AiContextButtons
          kind="pulse_warning"
          testId="ai-action-warning"
          prompt="Explain this Money Flow forecast warning and suggest practical next steps."
          fields={{
            dimension: warning.dimension,
            label: warningLabel(warning, accountsById, t),
            severity: severity.key,
            currency: warning.currency_code || baseCurrency,
            minimum_projected_minor: warning.minimum_projected_minor,
            minimum_projected_date: warning.minimum_projected_date,
            earliest_non_positive_date: warning.earliest_non_positive_date,
            earliest_below_threshold_date: warning.earliest_below_threshold_date,
          }}
        />
      </div>
    </div>
  );
}

function WarningsPanel({ warnings, accounts, baseCurrency, fullWidth = false, filter = 'all', onFilterChange = undefined }) {
  const { t } = useTranslation();
  const runtimeConfig = useRuntimeConfig();
  const accountsById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const [internalFilter, setInternalFilter] = useState('all');
  const actualFilter = onFilterChange ? filter : internalFilter;
  const handleFilterChange = onFilterChange || setInternalFilter;

  const baseLimit = fullWidth ? 6 : WARNING_LIMIT;
  const [visibleLimit, setVisibleLimit] = useState(baseLimit);
  const listId = useId();
  const listWrapRef = useRef(null);

  const selection = useMemo(
    () => warningSelection(warnings, actualFilter, visibleLimit),
    [warnings, actualFilter, visibleLimit, runtimeConfig.currencies],
  );

  useEffect(() => {
    if (selection.activeFilter !== actualFilter) handleFilterChange(selection.activeFilter);
  }, [selection.activeFilter, actualFilter, handleFilterChange]);

  useEffect(() => {
    setVisibleLimit(fullWidth ? 6 : WARNING_LIMIT);
    if (listWrapRef.current) listWrapRef.current.scrollTop = 0;
  }, [warnings, actualFilter, fullWidth]);

  const countLabel = selection.total > selection.visible.length
    ? t('common.countOfTotal', { visible: selection.visible.length, total: selection.total })
    : String(selection.total);
  const isScrollable = visibleLimit > baseLimit && selection.visible.length > baseLimit;

  return (
    <section className={`card forecast-warnings ${fullWidth ? 'forecast-warnings--full' : ''}`}>
      <div className="card-head">
        <div className="card-head-title-wrap">
          <h2 className="card-title">{t('pulse.warnings.title')}</h2>
          <span className="section-subtitle" aria-live="polite">{countLabel}</span>
        </div>
      </div>
      <div className="pulse-control-group warning-filters-row">
        <PulseSegmentedControl
          options={selection.availableFilters}
          value={selection.activeFilter}
          onChange={(nextFilter) => {
            handleFilterChange(nextFilter);
            setVisibleLimit(baseLimit);
            if (listWrapRef.current) listWrapRef.current.scrollTop = 0;
          }}
          ariaLabel={t('pulse.warnings.categoryAria')}
          disabled={!warnings.length}
          className="warning-filters"
        />
        {actualFilter !== 'all' && (
          <button
            type="button"
            className="filter-reset-icon-btn"
            onClick={() => {
              handleFilterChange('all');
              setVisibleLimit(baseLimit);
              if (listWrapRef.current) listWrapRef.current.scrollTop = 0;
            }}
            title={t('pulse.warnings.resetCategory')}
            aria-label={t('pulse.warnings.resetCategory')}
          >
            <RotateCcw size={13} />
          </button>
        )}
      </div>
      {selection.visible.length > 0 ? (
        <div
          ref={listWrapRef}
          id={listId}
          className={`bounded-list-body${isScrollable ? ' bounded-list-body--scrollable' : ''}`}
          role={isScrollable ? 'region' : undefined}
          tabIndex={isScrollable ? 0 : undefined}
          aria-label={isScrollable ? t('pulse.warnings.title') : undefined}
        >
          <div className="forecast-warnings-list" role="list" aria-label={t('pulse.warnings.listAria')}>
            {selection.visible.map((w) => (
              <WarningRow key={`${w.dimension}-${w.dimension_key}`} warning={w} accountsById={accountsById} baseCurrency={baseCurrency} />
            ))}
          </div>
        </div>
      ) : (
        <div className="empty-state">{t('pulse.warnings.empty')}</div>
      )}
      {(selection.hidden > 0 || visibleLimit > baseLimit) && (
        <div className="forecast-warnings-actions">
          {selection.hidden > 0 && (
            <button
              type="button"
              className="link-btn"
              aria-expanded={false}
              aria-controls={listId}
              onClick={() => setVisibleLimit((current) => current + baseLimit)}
            >
              {t('common.showMore', { count: selection.hidden })}
            </button>
          )}
          {visibleLimit > baseLimit && selection.total > baseLimit && (
            <button
              type="button"
              className="link-btn"
              aria-expanded={true}
              aria-controls={listId}
              onClick={() => {
                setVisibleLimit(baseLimit);
                if (listWrapRef.current) listWrapRef.current.scrollTop = 0;
              }}
            >
              {t('common.collapseTo', { limit: baseLimit })}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function formatUpcomingToggleError(err, t) {
  if (err?.error) return localizeApiError(err, err.status || 400);
  if (err?.code && err.code !== 'OPERATION_FAILED') {
    return localizeApiError(
      { error: { code: err.code, message: err.message || t('pulse.payments.toggleError'), ...(err.params ? { params: err.params } : {}) } },
      err.status || 400,
    );
  }
  return err?.message || t('pulse.payments.toggleError');
}

/**
 * @param {{
 *   items: any[],
 *   baseCurrency: string,
 *   asOf: string,
 *   colors?: Map<any, string>,
 *   onPauseToggle?: ((item: any, nextActive: boolean) => void) | undefined,
 *   paused?: boolean,
 *   busyKey?: string | null,
 *   emptyText?: string | undefined,
 * }} props
 */
export function UpcomingList({
  items,
  baseCurrency,
  asOf,
  colors = paymentColors(items),
  onPauseToggle = undefined,
  paused = false,
  busyKey = null,
  emptyText = undefined,
}) {
  const { t } = useTranslation();
  if (!items.length) return <div className="empty-state">{emptyText || t('pulse.payments.empty')}</div>;
  return (
    <div className="upcoming-list">
      {items.map((it, idx) => {
        const direction = it.amount_minor === 0 ? t('pulse.payments.zeroAmount') : it.amount_minor > 0 ? t('pulse.payments.income') : t('pulse.payments.expense');
        const overdue = !paused && it.date < asOf;
        const eq = it.currency !== baseCurrency && Number.isFinite(it.amount_base_minor)
          ? formatMinor(it.amount_base_minor, baseCurrency)
          : null;
        const isBusy = busyKey === `${it.kind}:${it.source_id}`;
        const rowClass = [
          'upcoming-row',
          overdue ? 'upcoming-row--overdue' : '',
          onPauseToggle ? 'upcoming-row--interactive' : '',
          paused ? 'upcoming-row--paused' : '',
        ].filter(Boolean).join(' ');
        const rowStyle = paused
          ? undefined
          : { '--payment-color': colors.get(it), '--payment-date-color': paymentDateColor(it.date, asOf) };
        return (
          <div key={`${it.kind}-${it.source_id}-${idx}`} className={rowClass} style={rowStyle}>
            <div className="upcoming-date">{paymentDateLabel(it, asOf)}</div>
            <div className="upcoming-desc">
              {it.title}
              {overdue && (
                <div className="upcoming-account">
                  {t('pulse.payments.overdue')}{it.occurrence_count > 1 && t('pulse.payments.overdueCount', { count: it.occurrence_count, unit: t('plural.payment', { count: it.occurrence_count }) })}
                </div>
              )}
              <div className="upcoming-account">{direction} · {it.account_name}</div>
            </div>
            <div className="upcoming-amount">
              {it.amount_minor > 0 ? '+' : ''}{formatMinor(it.amount_minor, it.currency)}
              {eq && <span className="upcoming-eq">≈ {eq}</span>}
              {it.currency !== baseCurrency && !Number.isFinite(it.amount_base_minor) && <span className="upcoming-eq">{t('pulse.payments.noRate', { from: it.currency, to: baseCurrency })}</span>}
            </div>
            {onPauseToggle && (
              <button
                type="button"
                className="icon-btn icon-btn--toggle"
                data-upcoming-toggle={`${it.kind}:${it.source_id}`}
                onClick={() => onPauseToggle(it, paused)}
                disabled={isBusy}
                aria-label={paused ? t('pulse.payments.resumeAria', { title: it.title }) : t('pulse.payments.pauseAria', { title: it.title })}
                title={paused ? t('pulse.payments.resume') : t('pulse.payments.pause')}
              >
                {paused ? <Play size={14} /> : <Pause size={14} />}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * @param {{
 *   items: any[],
 *   pausedItems?: any[],
 *   baseCurrency: string,
 *   asOf: string,
 *   range?: string,
 *   onRangeChange?: ((range: string) => void) | undefined,
 *   filter?: string,
 *   onFilterChange?: ((filter: string) => void) | undefined,
 *   open?: boolean,
 *   onToggle?: ((open: boolean) => void) | undefined,
 *   pausedOpen?: boolean,
 *   onTogglePausedOpen?: ((open: boolean) => void) | undefined,
 *   onPauseToggle?: ((item: any, nextActive: boolean) => void) | undefined,
 *   busyKey?: string | null,
 *   actionError?: string | null,
 * }} props
 */
export function UpcomingSection({
  items,
  pausedItems = [],
  baseCurrency,
  asOf,
  range = 'month',
  onRangeChange = undefined,
  filter = 'all',
  onFilterChange = undefined,
  open = true,
  onToggle = undefined,
  pausedOpen = false,
  onTogglePausedOpen = undefined,
  onPauseToggle = undefined,
  busyKey = null,
  actionError = null,
}) {
  const { t } = useTranslation();
  const colors = useMemo(() => paymentColors(items), [items]);
  const [internalFilter, setInternalFilter] = useState('all');
  const [internalRange, setInternalRange] = useState('month');
  const [internalPausedOpen, setInternalPausedOpen] = useState(Boolean(pausedOpen));
  const actualFilter = onFilterChange ? filter : internalFilter;
  const actualRange = onRangeChange ? range : internalRange;
  const actualPausedOpen = onTogglePausedOpen ? Boolean(pausedOpen) : internalPausedOpen;
  const handleFilterChange = onFilterChange || setInternalFilter;
  const handleRangeChange = onRangeChange || setInternalRange;
  const handlePausedOpenToggle = onTogglePausedOpen
    ? () => onTogglePausedOpen(!actualPausedOpen)
    : () => setInternalPausedOpen((v) => !v);

  const [pageSize, setPageSize] = useState('5');
  const [visibleCount, setVisibleCount] = useState(5);
  const listId = useId();
  const listWrapRef = useRef(null);
  const filtered = useMemo(
    () => selectPayments(items, asOf, actualRange, actualFilter),
    [items, asOf, actualFilter, actualRange],
  );
  const pausedFiltered = useMemo(
    () => selectPayments(pausedItems, asOf, actualRange, actualFilter),
    [pausedItems, asOf, actualFilter, actualRange],
  );
  const visible = pageSize === 'all' ? filtered : filtered.slice(0, visibleCount);
  const hidden = filtered.length - visible.length;
  const isScrollable = visible.length > 5;
  const canCollapse = visible.length > 5 && filtered.length > 5;
  const emptyText = pausedFiltered.length > 0 ? t('pulse.payments.emptyActive') : t('pulse.payments.empty');

  const changePageSize = (nextSize) => {
    setPageSize(nextSize);
    setVisibleCount(nextSize === 'all' ? Number.MAX_SAFE_INTEGER : Number(nextSize));
    if (nextSize === '5' && listWrapRef.current) listWrapRef.current.scrollTop = 0;
  };

  useEffect(() => {
    setVisibleCount(pageSize === 'all' ? Number.MAX_SAFE_INTEGER : Number(pageSize));
    if (listWrapRef.current) listWrapRef.current.scrollTop = 0;
  }, [actualFilter, actualRange, pageSize]);

  return (
    <CollapsibleSection
      title={t('pulse.payments.title')}
      subtitle={`${filtered.length}`}
      open={open}
      onToggle={onToggle}
      defaultOpen={true}
      actions={(
        <div className="pulse-control-group">
          <PulseSegmentedControl
            options={[{ key: 'week', label: t('period.week') }, { key: 'month', label: t('period.month') }]}
            value={actualRange}
            onChange={handleRangeChange}
            ariaLabel={t('pulse.payments.periodAria')}
          />
          {actualRange !== 'month' && (
            <button
              type="button"
              className="filter-reset-icon-btn"
              onClick={() => handleRangeChange('month')}
              title={t('pulse.payments.resetPeriod')}
              aria-label={t('pulse.payments.resetPeriod')}
            >
              <RotateCcw size={13} />
            </button>
          )}
        </div>
      )}
    >
      {actionError && <div className="data-error upcoming-action-error" role="alert">{actionError}</div>}
      <div className="pulse-list-toolbar">
        <div className="pulse-list-control">
          <span className="pulse-list-control-label">{t('filter.type')}</span>
          <div className="pulse-control-group">
            <PulseSegmentedControl
              options={[
                { key: 'all', label: t('filter.all') },
                { key: 'income', label: t('filter.income') },
                { key: 'expense', label: t('filter.expense') },
              ]}
              value={actualFilter}
              onChange={handleFilterChange}
              ariaLabel={t('pulse.payments.typeAria')}
            />
            {actualFilter !== 'all' && (
              <button
                type="button"
                className="filter-reset-icon-btn"
                onClick={() => handleFilterChange('all')}
                title={t('pulse.payments.resetType')}
                aria-label={t('pulse.payments.resetType')}
              >
                <RotateCcw size={13} />
              </button>
            )}
          </div>
        </div>
        <div className="pulse-list-control pulse-list-control--limit">
          <span className="pulse-list-control-label">{t('filter.batchSize')}</span>
          <PulseSegmentedControl
            options={[
              { key: '5', label: '5' },
              { key: '10', label: '10' },
              { key: '20', label: '20' },
              { key: 'all', label: t('filter.all') },
            ]}
            value={pageSize}
            onChange={changePageSize}
            ariaLabel={t('pulse.payments.countAria')}
          />
        </div>
      </div>
      <div
        ref={listWrapRef}
        id={listId}
        className={`bounded-list-body${isScrollable ? ' bounded-list-body--scrollable' : ''}`}
        role={isScrollable ? 'region' : undefined}
        tabIndex={isScrollable ? 0 : undefined}
        aria-label={isScrollable ? t('pulse.payments.title') : undefined}
      >
        <UpcomingList
          items={visible}
          baseCurrency={baseCurrency}
          asOf={asOf}
          colors={colors}
          onPauseToggle={onPauseToggle}
          busyKey={busyKey}
          emptyText={emptyText}
        />
      </div>
      {((hidden > 0 && pageSize !== 'all') || canCollapse) && (
        <div className="bounded-list-footer">
          {hidden > 0 && pageSize !== 'all' && (
            <button
              type="button"
              className="link-btn"
              aria-expanded={false}
              aria-controls={listId}
              onClick={() => setVisibleCount((current) => current + Number(pageSize))}
            >
              {t('common.showMore', { count: hidden })}
            </button>
          )}
          {canCollapse && (
            <button
              type="button"
              className="link-btn"
              aria-expanded={true}
              aria-controls={listId}
              onClick={() => changePageSize('5')}
            >
              {t('common.collapseTo', { limit: 5 })}
            </button>
          )}
        </div>
      )}
      {pausedFiltered.length > 0 && (
        <div className="data-archive upcoming-paused-archive">
          <button
            type="button"
            className="data-archive-toggle"
            aria-expanded={actualPausedOpen}
            onClick={handlePausedOpenToggle}
          >
            {actualPausedOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            {t('pulse.payments.pausedSection', { count: pausedFiltered.length })}
          </button>
          {actualPausedOpen && (
            <UpcomingList
              items={pausedFiltered}
              baseCurrency={baseCurrency}
              asOf={asOf}
              paused
              onPauseToggle={onPauseToggle}
              busyKey={busyKey}
            />
          )}
        </div>
      )}
    </CollapsibleSection>
  );
}

// Periods for the "Spent" block. Ranges are counted from
// local midnight, like upcomingDayLabel — so "today" does not depend on
// the server time zone. total_spent_minor from analytics_get arrives already in
// the base currency (see analytics.ts), so the client only divides minor→major.
const SPENT_PERIODS = [
  { key: 'today' },
  { key: 'yesterday' },
  { key: 'week' },
  { key: 'month' },
];

function ymdLocal(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// "Week" = the last 7 calendar days including today; "Month" = from the 1st
// of the current month through today. "Today"/"Yesterday" are a single day.
// Every range is in the past or today, so analytics_get is not empty for them
// (it is empty only for future dates that are not filled in yet — see the skill warning).
function spentDateRange(period) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (period === 'today') {
    return { start: ymdLocal(today), end: ymdLocal(today) };
  }
  if (period === 'yesterday') {
    const y = new Date(today);
    y.setDate(today.getDate() - 1);
    return { start: ymdLocal(y), end: ymdLocal(y) };
  }
  if (period === 'week') {
    const w = new Date(today);
    w.setDate(today.getDate() - 6);
    return { start: ymdLocal(w), end: ymdLocal(today) };
  }
  // month
  const first = new Date(today.getFullYear(), today.getMonth(), 1);
  return { start: ymdLocal(first), end: ymdLocal(today) };
}

// The "Spent" block: spending for the selected period
// (today/yesterday/week/month) in every currency, converted to the base one.
// The source is analytics_get (total_spent_minor is already in the base currency; conversion
// is done by the server through the shared BigInt converter, Law 3 — a single FX path).
// The period switch is the same button control as in the other "Pulse"
// blocks. On a narrow screen it scrolls inside the card, without inflating
// headline-grid and without hiding options in a menu.
function SpentCard({ baseCurrency, big = false, mobileWide: _mobileWide = false, period = 'today', onPeriodChange = undefined }) {
  const { t } = useTranslation();
  const [internalPeriod, setInternalPeriod] = useState('today');
  const actualPeriod = onPeriodChange ? period : internalPeriod;
  const handlePeriodChange = onPeriodChange || setInternalPeriod;
  const [spentMinor, setSpentMinor] = useState(null);
  const [status, setStatus] = useState('loading'); // loading | ready | error
  const [errorText, setErrorText] = useState(null);

  const load = useCallback(async (p) => {
    setStatus('loading');
    setErrorText(null);
    try {
      const { start, end } = spentDateRange(p);
      const res = await api.getAnalytics({ start_date: start, end_date: end });
      setSpentMinor(res?.stats?.total_spent_minor ?? 0);
      setStatus('ready');
    } catch (err) {
      setSpentMinor(null);
      setErrorText(err.message || t('pulse.metrics.loadSpendingFailed'));
      setStatus('error');
    }
  }, [t]);

  useEffect(() => { load(actualPeriod); }, [load, actualPeriod]);

  return (
    <MetricCard
      label={t('pulse.metrics.spent')}
      big={big}
      // The period switch lives on the same line as the label — so the card header
      // looks the same in every section (see MetricCard.control).
      control={(
        <div className="pulse-control-group">
          <PulseSegmentedControl
            options={SPENT_PERIODS.map((p) => ({ ...p, label: t(`period.${p.key}`) }))}
            value={actualPeriod}
            onChange={handlePeriodChange}
            ariaLabel={t('pulse.spent.periodAria')}
          />
          {actualPeriod !== 'today' && (
            <button
              type="button"
              className="filter-reset-icon-btn"
              onClick={() => handlePeriodChange('today')}
              title={t('pulse.spent.resetPeriod')}
              aria-label={t('pulse.spent.resetPeriod')}
            >
              <RotateCcw size={13} />
            </button>
          )}
        </div>
      )}
      value={status === 'loading' ? t('common.loadingPlaceholder') : status === 'error' ? t('common.unavailablePlaceholder') : formatMinor(spentMinor ?? 0, baseCurrency)}
      // Spending cannot be colored against the monthly scale of the same screen —
      // that scale is not here; so the color is fixed at the "uneasy" middle of the scale,
      // not invented out of thin air.
      color={status === 'ready' ? moneyScaleColor(0.5) : undefined}
      sub={status === 'error' ? errorText : undefined}
    />
  );
}

function GroupToggle({ mode, onChange }) {
  const { t } = useTranslation();
  return (
    <div className="pulse-control-group">
      <PulseSegmentedControl
        options={[{ key: 'owner', label: t('groupBy.owner') }, { key: 'country', label: t('groupBy.country') }]}
        value={mode}
        onChange={onChange}
        ariaLabel={t('pulse.accounts.groupingAria')}
      />
      {mode !== 'owner' && (
        <button
          type="button"
          className="filter-reset-icon-btn"
          onClick={() => onChange('owner')}
          title={t('pulse.accounts.resetGrouping')}
          aria-label={t('pulse.accounts.resetGrouping')}
        >
          <RotateCcw size={13} />
        </button>
      )}
    </div>
  );
}

/**
 * Dimming account cards by their share of the largest balance (in base_minor,
 * globally across all accounts — not per group).
 *
 * There used to be four steps (a port from v1); it became smooth — a requirement
 * of 2026-08-21. Steps on real data made a cliff: an account with a share of 0.49 and an account
 * with a share of 0.51 looked like different classes, although the money difference is tiny.
 *
 * Only the background and the border are dimmed — both sides of the mix are opaque and lie
 * between `--bg` and `--bg-card`, so the card color does not leave the two
 * backgrounds for which text contrast is already checked in test/palette.test.ts.
 * Text stays on ordinary tokens: fading it with transparency means
 * failing AA on small amounts — exactly what is forbidden for archived rows.
 */
function accountCardStyle(baseMinor, maxBaseMinor) {
  if (baseMinor === null || !maxBaseMinor) return undefined;
  const share = Math.abs(baseMinor) / maxBaseMinor;
  const dim = (1 - emphasis(share, 0)) * 70; // 0% on the largest account, up to 70% on a tiny one
  if (dim < 1) return undefined;
  return {
    background: `color-mix(in srgb, var(--bg) ${dim.toFixed(1)}%, var(--bg-card))`,
    borderColor: `color-mix(in srgb, var(--border) ${dim.toFixed(1)}%, var(--bg-card))`,
  };
}

function AccountsGrid({ accounts, groupMode, baseCurrency, fullWidth = false }) {
  const { t } = useTranslation();
  const otherLabel = t('groupBy.other');
  const groups = useMemo(() => {
    const map = new Map();
    for (const a of accounts) {
      const key = (groupMode === 'owner' ? a.owner : a.country) || otherLabel;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(a);
    }
    return Array.from(map.entries()).map(([key, list]) => ({
      key,
      list,
      total: list.reduce((s, a) => s + (a.balance_base_minor ?? 0), 0),
      hasUnrated: list.some((a) => a.balance_base_minor === null),
    }));
  }, [accounts, groupMode, otherLabel]);

  // Accounts with no rate are left out of both the maximum (the dim scale) and the group total —
  // their base amount is unknown, not equal to zero.
  const maxBaseMinor = useMemo(
    () => accounts.reduce((m, a) => (a.balance_base_minor === null ? m : Math.max(m, Math.abs(a.balance_base_minor))), 0),
    [accounts],
  );

  const orderedItems = useMemo(
    () => groups.flatMap((g) => g.list.map((acc) => ({
      groupKey: g.key,
      total: g.total,
      hasUnrated: g.hasUnrated,
      acc,
    }))),
    [groups],
  );

  return (
    <BoundedList
      items={orderedItems}
      previewCount={fullWidth ? 8 : 6}
      mode="scroll"
      resetKey={`${groupMode}|${fullWidth ? 'full' : 'col'}`}
      regionLabel={t('pulse.accounts.title')}
      renderList={(visibleItems) => {
        const visibleGroups = [];
        const byKey = new Map();
        for (const entry of visibleItems) {
          let group = byKey.get(entry.groupKey);
          if (!group) {
            group = {
              key: entry.groupKey,
              total: entry.total,
              hasUnrated: entry.hasUnrated,
              list: [],
            };
            byKey.set(entry.groupKey, group);
            visibleGroups.push(group);
          }
          group.list.push(entry.acc);
        }
        return (
          <div className="accounts-groups">
            {visibleGroups.map((g) => (
              <div key={g.key} className="account-group">
                <div className="account-group-header">
                  <span>{g.key}</span>
                  <span className="account-group-total">
                    {formatMinor(g.total, baseCurrency)}
                    {g.hasUnrated && <span title={t('pulse.accounts.unratedTooltip')}> *</span>}
                  </span>
                </div>
                <div className="account-cards">
                  {g.list.map((a) => (
                    <div
                      key={a.id}
                      className={`account-card ${a.balance_base_minor === null ? 'account-card--no-rate' : ''}`}
                      style={accountCardStyle(a.balance_base_minor, maxBaseMinor)}
                    >
                      <div className="account-name">{a.name}</div>
                      <div className="account-native">{formatMinor(a.balance_minor, a.currency)}</div>
                      {a.currency !== baseCurrency && (
                        a.balance_base_minor !== null
                          ? <div className="account-usd">≈ {formatMinor(a.balance_base_minor, baseCurrency)}</div>
                          : (
                            <div className="account-no-rate">
                              <AlertTriangle size={11} /> {t('pulse.accounts.noRate')}
                            </div>
                          )
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        );
      }}
    />
  );
}

function LowestBalanceCard({ lowest, baseCurrency, thresholdMinor, big = false, mobileWide: _mobileWide = false }) {
  const { t } = useTranslation();
  return (
    <MetricCard
      label={(
        <span>
          {t('pulse.metrics.lowestAhead')} <span className="metric-sub-inline">· {shortDate(lowest.date)}</span>
        </span>
      )}
      value={formatMinor(lowest.amount_minor, baseCurrency)}
      color={balanceColor(lowest.amount_minor, thresholdMinor)}
      big={big}
    />
  );
}

/**
 * @param {{
 *   isCustomizing?: boolean,
 *   onCustomizingChange?: ((next: boolean) => void) | undefined,
 * }} [props]
 */
export default function Pulse({ isCustomizing: externalCustomizing = false, onCustomizingChange = undefined } = {}) {
  const { t } = useTranslation();
  const refreshNonce = useRefreshNonce();
  const runtimeConfig = useRuntimeConfig();
  const [status, setStatus] = useState('loading'); // loading | ready | error
  const [loadError, setLoadError] = useState(null);
  const [forecast, setForecast] = useState(null);
  const [fxRates, setFxRates] = useState([]);
  const [pulseFilters, setPulseFilters] = useState(loadPulseFilters);
  const [internalCustomizing, setInternalCustomizing] = useState(false);
  const [dashboardConfig, setDashboardConfig] = useState(loadDashboardConfig);
  const [upcomingBusyKey, setUpcomingBusyKey] = useState(null);
  const [upcomingToggleError, setUpcomingToggleError] = useState(null);
  const lastDayRefresh = useRef(null);
  const upcomingChainRef = useRef(Promise.resolve());
  const upcomingPendingKeysRef = useRef(new Set());
  const forecastSeqRef = useRef(0);

  const isCustomizing = onCustomizingChange ? externalCustomizing : internalCustomizing;
  const setIsCustomizing = onCustomizingChange || setInternalCustomizing;

  const handleConfigChange = useCallback((nextConfig) => {
    setDashboardConfig(nextConfig);
    saveDashboardConfig(nextConfig);
  }, []);

  const handleResetConfig = useCallback(() => {
    const reset = resetDashboardConfig();
    setDashboardConfig(reset);
  }, []);

  const updatePulseFilter = useCallback((key, value) => {
    setPulseFilters((prev) => {
      const next = { ...prev, [key]: value };
      savePulseFilters(next);
      return next;
    });
  }, []);

  const serializeUpcoming = useCallback((fn) => {
    const next = upcomingChainRef.current.then(fn, fn);
    upcomingChainRef.current = next.catch(() => {});
    return next;
  }, []);

  const reloadForecastQuiet = useCallback(async () => {
    const seq = ++forecastSeqRef.current;
    const forecastRes = await api.getForecast();
    if (seq !== forecastSeqRef.current) return;
    setForecast(forecastRes);
  }, []);

  const handleUpcomingPauseToggle = useCallback((item, nextActive) => {
    const key = `${item.kind}:${item.source_id}`;
    if (upcomingPendingKeysRef.current.has(key)) return undefined;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const restoreFocus = activeEl instanceof HTMLElement && activeEl.dataset.upcomingToggle === key;
    upcomingPendingKeysRef.current.add(key);
    setUpcomingBusyKey(key);
    setUpcomingToggleError(null);
    return serializeUpcoming(async () => {
      setUpcomingBusyKey(key);
      try {
        if (item.kind === 'planned') {
          await api.updatePlannedItem(item.source_id, { active: nextActive });
        } else {
          await api.updateRecurringItem(item.source_id, { active: nextActive });
        }
        await reloadForecastQuiet();
        if (nextActive === false) {
          updatePulseFilter('pausedUpcomingOpen', true);
        }
        if (restoreFocus && typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            const movedToggle = document.querySelector(`[data-upcoming-toggle="${key}"]`);
            if (movedToggle instanceof HTMLElement) {
              movedToggle.focus({ preventScroll: true });
            }
          });
        }
      } catch (err) {
        setUpcomingToggleError(formatUpcomingToggleError(err, t));
      } finally {
        upcomingPendingKeysRef.current.delete(key);
        setUpcomingBusyKey((cur) => (cur === key ? null : cur));
      }
    });
  }, [serializeUpcoming, reloadForecastQuiet, updatePulseFilter, t]);

  const load = useCallback(async () => {
    const seq = ++forecastSeqRef.current;
    setStatus('loading');
    setLoadError(null);
    setUpcomingToggleError(null);
    try {
      const [forecastRes, fxRes] = await Promise.all([api.getForecast(), api.listFxRates()]);
      if (seq !== forecastSeqRef.current) return;
      setForecast(forecastRes);
      setFxRates(fxRes.rates || []);
      setStatus('ready');
    } catch (err) {
      if (seq !== forecastSeqRef.current) return;
      setLoadError(err.message || t('pulse.error.loadForecast'));
      setStatus('error');
    }
  }, [t]);

  useEffect(() => { load(); }, [load, refreshNonce]);

  useEffect(() => {
    if (!forecast) return undefined;
    const refreshDay = () => {
      if (paymentRefreshDue(forecast.as_of, lastDayRefresh.current)) {
        lastDayRefresh.current = Date.now();
        load();
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') refreshDay();
    };
    // A response requested before midnight may arrive after the day changed.
    refreshDay();
    const timer = setInterval(refreshDay, 60_000);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', refreshDay);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', refreshDay);
    };
  }, [forecast, load]);

  const baseCurrencyDigits = forecast ? tryFractionDigits(forecast.base_currency) : null;
  const points = useMemo(
    () => (forecast && baseCurrencyDigits !== null
      ? chartData(forecast.series, forecast.base_currency)
      : []),
    [forecast, baseCurrencyDigits],
  );

  if (status === 'loading' || (status !== 'error' && runtimeConfig.loading && (!runtimeConfig.loaded || (forecast && baseCurrencyDigits === null)))) {
    return (
      <div className="pulse-dashboard">
        <div className="pulse-main-col">
          <SectionSkeleton />
        </div>
      </div>
    );
  }

  if (status === 'error') {
    return (
      <div className="data-error-panel">
        <p>{loadError}</p>
        <button type="button" className="btn-secondary" onClick={load}>{t('common.retry')}</button>
      </div>
    );
  }

  // Emptiness is decided by the account list, NOT by the lowest field. This is not
  // a quibble: lowest also arrives null when accounts exist but the overall total
  // is incomplete (some currency has no rate) — and by lowest the screen would show
  // "create an account" to someone who already has accounts, instead of
  // asking for the missing rate.
  if (forecast.accounts.length === 0) {
    return (
      <div className="empty-panel">
        <DatabaseZap size={28} />
        <h2>{t('pulse.empty.title')}</h2>
        <p>{t('pulse.empty.description')}</p>
        <a className="btn-primary" href="#/data/accounts">{t('pulse.empty.goToData')}</a>
      </div>
    );
  }

  if (baseCurrencyDigits === null) {
    if (runtimeConfig.error || !runtimeConfig.loaded) {
      return (
        <div className="data-error-panel">
          <p>{runtimeConfig.error || t('common.loadFailed')}</p>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              loadRuntimeConfig();
              load();
            }}
          >
            {t('common.retry')}
          </button>
        </div>
      );
    }
    return (
      <div className="data-error-panel">
        <p>
          {forecast.base_currency
            ? t('missingConfigAction.currencyCode', { currency: forecast.base_currency })
            : t('onboarding.missingBaseCurrency')}
        </p>
        <a className="btn-secondary" href="#/data/rules">{t('onboarding.openSettings')}</a>
      </div>
    );
  }

  return (
    <>
      <PulseDashboard
        forecast={forecast}
        fxRates={fxRates}
        points={points}
        config={dashboardConfig}
        filters={pulseFilters}
        onUpdateFilter={updatePulseFilter}
        onOpenSettings={() => setIsCustomizing(true)}
        onResetConfig={handleResetConfig}
        onUpcomingPauseToggle={handleUpcomingPauseToggle}
        upcomingBusyKey={upcomingBusyKey}
        upcomingToggleError={upcomingToggleError}
      />
      <DashboardSettingsModal
        open={isCustomizing}
        onClose={() => setIsCustomizing(false)}
        config={dashboardConfig}
        onChange={handleConfigChange}
        onReset={handleResetConfig}
      />
    </>
  );
}

/**
 * @param {{
 *   forecast: any,
 *   fxRates: any[],
 *   points: any[],
 *   groupMode?: string,
 *   setGroupMode?: (mode: string) => void,
 *   config?: any[],
 *   filters?: any,
 *   onUpdateFilter?: (key: string, val: any) => void,
 *   onOpenSettings?: (() => void) | undefined,
 *   onResetConfig?: (() => void) | undefined,
 *   onUpcomingPauseToggle?: ((item: any, nextActive: boolean) => void) | undefined,
 *   upcomingBusyKey?: string | null,
 *   upcomingToggleError?: string | null,
 * }} props
 */
export function PulseDashboard({
  forecast,
  fxRates,
  points,
  groupMode: propGroupMode,
  setGroupMode: propSetGroupMode,
  config = loadDashboardConfig(),
  filters: propFilters,
  onUpdateFilter = undefined,
  onOpenSettings = undefined,
  onResetConfig = undefined,
  onUpcomingPauseToggle = undefined,
  upcomingBusyKey = null,
  upcomingToggleError = null,
}) {
  const { t } = useTranslation();
  const { base_currency: baseCurrency } = forecast;
  const visibleBlocks = config.filter((b) => b.visible);

  const [internalFilters, setInternalFilters] = useState(loadPulseFilters);
  const currentFilters = propFilters || internalFilters;

  const handleFilterChange = useCallback((key, val) => {
    if (onUpdateFilter) {
      onUpdateFilter(key, val);
    } else {
      setInternalFilters((prev) => {
        const next = { ...prev, [key]: val };
        savePulseFilters(next);
        return next;
      });
    }
  }, [onUpdateFilter]);

  const effectiveGroupMode = propGroupMode || currentFilters.accountsGroupMode || 'owner';
  const handleGroupModeChange = useCallback((mode) => {
    if (propSetGroupMode) propSetGroupMode(mode);
    handleFilterChange('accountsGroupMode', mode);
  }, [propSetGroupMode, handleFilterChange]);

  if (visibleBlocks.length === 0) {
    return (
      <div className="pulse-empty-dashboard">
        <p>{t('pulse.allBlocksHidden')}</p>
        <div className="pulse-empty-dashboard-actions">
          {onResetConfig && (
            <button type="button" className="btn-secondary" onClick={onResetConfig}>
              <RotateCcw size={14} />
              <span>{t('common.reset')}</span>
            </button>
          )}
          {onOpenSettings && (
            <button type="button" className="btn-primary" onClick={onOpenSettings}>
              <SlidersHorizontal size={14} />
              <span>{t('pulse.customize')}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  const leftBlocks = visibleBlocks.filter((b) => resolveBlockColumn(b) === 'left');
  const rightBlocks = visibleBlocks.filter((b) => resolveBlockColumn(b) === 'right');
  const fullBlocks = visibleBlocks.filter((b) => resolveBlockColumn(b) === 'full');

  let colModifier = '';
  if (leftBlocks.length > 0 && rightBlocks.length === 0) colModifier = ' pulse-dashboard--only-left';
  else if (leftBlocks.length === 0 && rightBlocks.length > 0) colModifier = ' pulse-dashboard--only-right';

  const renderBlock = (blockId, column) => {
    const orderIndex = visibleBlocks.findIndex((b) => b.id === blockId);
    const orderStyle = orderIndex >= 0 ? { order: orderIndex } : undefined;
    const isFullWidth = column === 'full';

    switch (blockId) {
      case 'metrics':
        return (
          <div key="metrics" className={`pulse-block pulse-block--metrics pulse-block--col-${column}`} style={orderStyle}>
            <CardGrid>
              <MetricCard
                label={t('pulse.metrics.netWorth')}
                value={formatMinor(forecast.net_worth_minor, baseCurrency)}
                color={balanceColor(forecast.net_worth_minor, forecast.low_balance_threshold_minor)}
              />
              <MetricCard
                label={(
                  <span>
                    {t('pulse.metrics.cashFlow')} <span className="metric-sub-inline">· {forecast.cash_flow_days} {t('plural.day', { count: forecast.cash_flow_days })}</span>
                  </span>
                )}
                value={formatMinor(forecast.cash_flow_minor, baseCurrency)}
                color={relativeColor(
                  forecast.cash_flow_minor,
                  forecast.low_balance_threshold_minor || Math.abs(forecast.cash_flow_minor),
                )}
              />
              <SpentCard
                baseCurrency={baseCurrency}
                mobileWide
                period={currentFilters.spentPeriod}
                onPeriodChange={(p) => handleFilterChange('spentPeriod', p)}
              />
              {forecast.lowest && (
                <LowestBalanceCard lowest={forecast.lowest} baseCurrency={baseCurrency} thresholdMinor={forecast.low_balance_threshold_minor} mobileWide />
              )}
            </CardGrid>
          </div>
        );

      case 'warnings': {
        const hasMissingRates = forecast.missing_rates.length > 0;
        const hasWarnings = forecast.warnings && forecast.warnings.length > 0;
        if (!hasMissingRates && !hasWarnings) return null;

        return (
          <div key="warnings" className={`pulse-block pulse-block--warnings pulse-block--col-${column}`} style={orderStyle}>
            {hasMissingRates && (
              <div className="data-warning" role="status">
                <AlertTriangle size={14} className="data-warning-icon" />
                <div className="data-warning-body">
                  <p>
                    {t('pulse.warnings.missingRate', { count: forecast.missing_rates.length })}
                    {': '}
                    {t('pulse.warnings.missingRateExcluded', { currencies: forecast.missing_rates.join(', ') })}
                  </p>
                  <div className="data-warning-actions">
                    <a className="link-btn" href="#/data/rates">{t('pulse.warnings.setRate')}</a>
                  </div>
                </div>
              </div>
            )}
            {hasWarnings && (
              <WarningsPanel
                warnings={forecast.warnings}
                accounts={forecast.accounts}
                baseCurrency={baseCurrency}
                fullWidth={isFullWidth}
                filter={currentFilters.warningsFilter}
                onFilterChange={(f) => handleFilterChange('warningsFilter', f)}
              />
            )}
          </div>
        );
      }

      case 'forecast':
        return (
          <div key="forecast" className={`pulse-block pulse-block--forecast pulse-block--col-${column}`} style={orderStyle}>
            <ForecastSection
              fullSeries={points}
              rawSeries={forecast.series}
              baseCurrency={baseCurrency}
              countries={forecast.countries}
              accounts={forecast.accounts}
              owners={forecast.owners}
              period={currentFilters.forecastPeriod}
              onPeriodChange={(p) => handleFilterChange('forecastPeriod', p)}
              groupMode={currentFilters.forecastGroupMode}
              onGroupModeChange={(mode) => handleFilterChange('forecastGroupMode', mode)}
            />
          </div>
        );

      case 'upcoming':
        return (
          <div key="upcoming" className={`pulse-block pulse-block--upcoming pulse-block--col-${column}`} style={orderStyle}>
            <UpcomingSection
              items={forecast.upcoming}
              pausedItems={forecast.paused_upcoming || []}
              baseCurrency={baseCurrency}
              asOf={forecast.as_of}
              range={currentFilters.upcomingRange}
              onRangeChange={(r) => handleFilterChange('upcomingRange', r)}
              filter={currentFilters.upcomingFilter}
              onFilterChange={(f) => handleFilterChange('upcomingFilter', f)}
              open={currentFilters.upcomingOpen ?? true}
              onToggle={(nextOpen) => handleFilterChange('upcomingOpen', nextOpen)}
              pausedOpen={currentFilters.pausedUpcomingOpen ?? false}
              onTogglePausedOpen={(next) => handleFilterChange('pausedUpcomingOpen', next)}
              onPauseToggle={onUpcomingPauseToggle}
              busyKey={upcomingBusyKey}
              actionError={upcomingToggleError}
            />
          </div>
        );

      case 'accounts':
        return (
          <div key="accounts" className={`pulse-block pulse-block--accounts pulse-block--col-${column}`} style={orderStyle}>
            <CollapsibleSection
              title={t('pulse.accounts.title')}
              subtitle={`${forecast.accounts.length}`}
              actions={<GroupToggle mode={effectiveGroupMode} onChange={handleGroupModeChange} />}
              open={currentFilters.accountsOpen ?? true}
              onToggle={(nextOpen) => handleFilterChange('accountsOpen', nextOpen)}
              defaultOpen={true}
            >
              <AccountsGrid accounts={forecast.accounts} groupMode={effectiveGroupMode} baseCurrency={baseCurrency} fullWidth={isFullWidth} />
            </CollapsibleSection>
          </div>
        );

      case 'fx_rates':
        return (
          <div key="fx_rates" className={`pulse-block pulse-block--fx pulse-block--col-${column}`} style={orderStyle}>
            <FxFooter rates={fxRates} baseCurrency={baseCurrency} />
          </div>
        );

      default:
        return null;
    }
  };

  return (
    <>
      <div className={`pulse-dashboard${colModifier}`}>
        {leftBlocks.length > 0 && (
          <div className="pulse-main-col">
            {leftBlocks.map((b) => renderBlock(b.id, resolveBlockColumn(b)))}
          </div>
        )}
        {rightBlocks.length > 0 && (
          <div className="pulse-side-col">
            {rightBlocks.map((b) => renderBlock(b.id, resolveBlockColumn(b)))}
          </div>
        )}
        {fullBlocks.map((b) => {
          const resolvedCol = resolveBlockColumn(b);
          return b.id === 'fx_rates' ? (
            <div key="fx_rates" className="pulse-footer-col" style={{ order: visibleBlocks.findIndex((it) => it.id === 'fx_rates') }}>
              {renderBlock(b.id, resolvedCol)}
            </div>
          ) : (
            <div key={b.id} className="pulse-block--col-full" style={{ order: visibleBlocks.findIndex((it) => it.id === b.id) }}>
              {renderBlock(b.id, resolvedCol)}
            </div>
          );
        })}
      </div>
      {onOpenSettings && (
        <div className="pulse-customize-footer">
          <button
            type="button"
            className="pulse-customize-link"
            onClick={onOpenSettings}
            title={t('pulse.customizeAria')}
          >
            <SlidersHorizontal size={14} />
            <span>{t('pulse.customize')}</span>
          </button>
        </div>
      )}
    </>
  );
}
