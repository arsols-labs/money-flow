import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach } from 'vitest';
import {
  buildCurrencyCatalog,
  EMPTY_CURRENCY_CATALOG,
  setRuntimeCurrencyCatalog,
} from '../../src/shared/currency';
import type { CurrencyStandardPayload } from '../../src/shared/rules/types';
import i18n from '../../src/ui/i18n.js';

const TEST_CURRENCIES: readonly CurrencyStandardPayload[] = [
  { code: 'USD', minor_digits: 2, symbol: '$', is_fx_anchor: true },
  { code: 'EUR', minor_digits: 2, symbol: '€', is_fx_anchor: false },
  { code: 'GBP', minor_digits: 2, symbol: '£', is_fx_anchor: false },
  { code: 'JPY', minor_digits: 0, symbol: '¥', is_fx_anchor: false },
  { code: 'RSD', minor_digits: 2, symbol: 'RSD', is_fx_anchor: false },
];

beforeEach(async () => {
  setRuntimeCurrencyCatalog(buildCurrencyCatalog(TEST_CURRENCIES));
  await i18n.changeLanguage('en');
});

afterEach(() => {
  cleanup();
  setRuntimeCurrencyCatalog(EMPTY_CURRENCY_CATALOG);
});
