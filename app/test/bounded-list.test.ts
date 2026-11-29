import '../src/ui/i18n.js';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BarRows, BoundedList, CollapsibleSection } from '../src/ui/components.jsx';

describe('BoundedList', () => {
  const items = Array.from({ length: 12 }, (_, idx) => ({ id: idx + 1, label: `Item ${idx + 1}` }));

  it('renders only previewCount items without scroll container in default preview state', () => {
    const html = renderToStaticMarkup(
      React.createElement(BoundedList as never, {
        items,
        previewCount: 5,
        regionLabel: 'Test list',
        renderList: (slice: typeof items) =>
          React.createElement(
            'ul',
            null,
            slice.map((it) => React.createElement('li', { key: it.id }, it.label)),
          ),
      } as never),
    );

    expect(html).toContain('Item 1');
    expect(html).toContain('Item 5');
    expect(html).not.toContain('Item 6');
    expect(html).not.toContain('bounded-list-body--scrollable');
    expect(html).not.toContain('role="region"');
    expect(html).toContain('Show more (7)');
    expect(html).toContain('aria-expanded="false"');
  });

  it('activates accessible scroll container when forceExpanded is true', () => {
    const html = renderToStaticMarkup(
      React.createElement(BoundedList as never, {
        items,
        previewCount: 5,
        forceExpanded: true,
        regionLabel: 'Top items',
        renderList: (slice: typeof items) =>
          React.createElement(
            'ul',
            null,
            slice.map((it) => React.createElement('li', { key: it.id }, it.label)),
          ),
      } as never),
    );

    expect(html).toContain('Item 12');
    expect(html).toContain('bounded-list-body--scrollable');
    expect(html).toContain('role="region"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-label="Top items"');
  });

  it('activates scroll container without expanding items when only forceScrollable is true', () => {
    const html = renderToStaticMarkup(
      React.createElement(BoundedList as never, {
        items,
        previewCount: 5,
        forceScrollable: true,
        regionLabel: 'Receipts',
        renderList: (slice: typeof items) =>
          React.createElement(
            'ul',
            null,
            slice.map((it) => React.createElement('li', { key: it.id }, it.label)),
          ),
      } as never),
    );

    expect(html).toContain('Item 5');
    expect(html).not.toContain('Item 6');
    expect(html).toContain('bounded-list-body--scrollable');
    expect(html).toContain('Show more (7)');
  });

  it('inline mode slices preview without scroll classes or region role', () => {
    const html = renderToStaticMarkup(
      React.createElement(BoundedList as never, {
        items,
        previewCount: 10,
        mode: 'inline',
        renderList: (slice: typeof items) =>
          React.createElement(
            'ul',
            null,
            slice.map((it) => React.createElement('li', { key: it.id }, it.label)),
          ),
      } as never),
    );

    expect(html).toContain('Item 10');
    expect(html).not.toContain('Item 11');
    expect(html).not.toContain('bounded-list-body--scrollable');
    expect(html).toContain('Show more (2)');
  });
});

describe('CollapsibleSection card--collapsed', () => {
  it('adds card--collapsed when closed and omits it when open', () => {
    const closedHtml = renderToStaticMarkup(
      React.createElement(
        CollapsibleSection as never,
        { title: 'Categories', defaultOpen: false } as never,
        React.createElement('div', null, 'Body'),
      ),
    );
    expect(closedHtml).toContain('class="card card--collapsed"');

    const openHtml = renderToStaticMarkup(
      React.createElement(
        CollapsibleSection as never,
        { title: 'Categories', defaultOpen: true } as never,
        React.createElement('div', null, 'Body'),
      ),
    );
    expect(openHtml).toContain('class="card"');
    expect(openHtml).not.toContain('card--collapsed');
  });
});

describe('BarRows full-set scale', () => {
  it('scales visible rows relative to fullItems max rather than slice max', () => {
    const fullItems = [
      { label: 'Big', value_minor: -10000 },
      { label: 'Small', value_minor: -2500 },
    ];
    const html = renderToStaticMarkup(
      React.createElement(BarRows as never, {
        items: [fullItems[1]],
        fullItems,
      } as never),
    );

    expect(html).toContain('width:25%');
  });
});
