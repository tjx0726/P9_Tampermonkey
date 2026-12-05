// ==UserScript==
// @name         P9 Manabase
// @namespace    local.p9.manabase
// @version      1.0.4
// @description  Show Pickstream box codes, import Royal Mail tracking, and export Pick Group orders for Click & Drop.
// @homepageURL  https://github.com/tjx0726/P9_Tampermonkey/tree/main/p9-manabase
// @match        https://manabase.co.uk/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @sandbox      raw
// @noframes
// @updateURL    https://raw.githubusercontent.com/tjx0726/P9_Tampermonkey/main/p9-manabase/p9-manabase.user.js
// @downloadURL  https://raw.githubusercontent.com/tjx0726/P9_Tampermonkey/main/p9-manabase/p9-manabase.user.js
// ==/UserScript==

(() => {
  'use strict';

  const VERSION = '1.0.4';
  const ORIGIN = 'https://manabase.co.uk';
  const PDF_BASE = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@5.6.205/build/';
  const EXPORT_KEY = 'p9.manabase.showPickGroupExport';
  const BOX_CODES_KEY = 'p9.manabase.showPickstreamBoxCodes';
  const CSV_COLUMNS = [
    'idOrder', 'dateBought', 'shippingMethod', 'temporaryEmail',
    'shippingAddressName', 'shippingAddressExtra', 'shippingAddressStreet',
    'shippingAddressCity', 'shippingAddressZip', 'shippingAddressCountry', 'phone',
    'articleCategories', 'articles', 'articleValue', 'totalValue', 'currencyCode',
    'note', 'PID', 'issues',
  ];
  const cardmarketDateFormat = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  });
  const text = (node) => node?.textContent.trim().replace(/\s+/g, ' ') ?? '';
  const normalizeTracking = (value) => String(value ?? '').replace(/\s+/g, '').toUpperCase();
  const trackingFormat = /^[A-Z]{2}\d{9}[A-Z]{2}$/;

  function parseBoxCode(comment) {
    return /(?:^|\s)\.([A-Z][A-Z0-9]*(?:[.-][A-Z0-9]+)*)\.\s*$/i
      .exec(comment ?? '')?.[1].toUpperCase() ?? '';
  }

  function parseLabelText(source, page) {
    // Match the original combined reference and the separate reference/SKU layout
    // from P9 TCGPowerTools. Manabase matches by Cardmarket ID, so SKU is optional.
    const upper = source.toUpperCase();
    const compact = upper
      .replace(/\b\d+\s*[X×](?=\s*[\p{L}\p{N}_-]+(?:\s+[\p{L}\p{N}_-]+)*\s*\(\s*\d)/gu, 'SKU:')
      .replace(/\s+/g, '');
    const refs = [...compact.matchAll(/CUSTOMERREF:/g)];
    const order = compact.match(/CUSTOMERREF:(?:\d+\/)?(?:[A-Z]+\d+\(\d+\))?(\d{8,15})(?![\d/])/);
    const tracking = [...upper.matchAll(/\b[A-Z]\s*[A-Z]\s*(?:\d\s*){9}[A-Z]\s*[A-Z]\b/g)];
    const label = {
      page, orderId: order?.[1] ?? '', tracking: tracking.length === 1 ? normalizeTracking(tracking[0][0]) : '',
      error: '',
    };
    if (!source.trim()) label.error = 'No readable text layer. Scanned PDFs require OCR.';
    else if (refs.length > 1 || tracking.length > 1) label.error = 'Multiple labels or tracking numbers on this page.';
    else if (!order) label.error = 'No supported Cardmarket order number in Customer Ref.';
    return label;
  }

  async function extractPdf(data, pdfjs, onProgress) {
    const task = pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: true });
    try {
      const pdf = await task.promise;
      const labels = [];
      for (let pageNo = 1; pageNo <= pdf.numPages; pageNo += 1) {
        const page = await pdf.getPage(pageNo);
        const { items } = await page.getTextContent();
        labels.push(parseLabelText(items.map((item) => item.str ?? '').join('\n'), pageNo));
        page.cleanup();
        onProgress?.(pageNo, pdf.numPages);
      }
      return labels;
    } finally {
      await task.destroy();
    }
  }

  function planLabels(labels) {
    const orders = new Map();
    const trackingOwners = new Map();
    for (const label of labels) {
      if (label.error) continue;
      if (!orders.has(label.orderId)) orders.set(label.orderId, new Set());
      orders.get(label.orderId).add(label.tracking);
      if (!label.tracking) continue;
      if (!trackingOwners.has(label.tracking)) trackingOwners.set(label.tracking, new Set());
      trackingOwners.get(label.tracking).add(label.orderId);
    }
    const seen = new Set();
    return labels.map((label) => {
      let blocked = label.error;
      if (!blocked && orders.get(label.orderId).size > 1) blocked = 'Conflicting labels for this order.';
      if (!blocked && !label.tracking) blocked = 'No tracking number; skipped.';
      if (!blocked && trackingOwners.get(label.tracking).size > 1) blocked = 'Tracking is shared by multiple orders.';
      if (!blocked && seen.has(label.orderId)) blocked = 'Duplicate label; skipped.';
      if (!blocked) seen.add(label.orderId);
      return { ...label, blocked, current: null };
    });
  }

  function groupId(pathname) {
    return pathname.match(/^\/pickstream\/manager\/(\d+)\/?$/)?.[1];
  }

  function pickstreamLink(doc, id) {
    return [...doc.querySelectorAll('main a[href]')].find((link) => {
      const url = new URL(link.getAttribute('href'), ORIGIN);
      return url.origin === ORIGIN && url.pathname === '/pickstream' && url.searchParams.get('group') === id;
    });
  }

  function readPickGroup(doc, id) {
    const name = text(doc.querySelector('main h2.text-2xl'));
    if (!name) throw new Error('The Pick Group name could not be read.');
    const heading = [...doc.querySelectorAll('main h2, main h3')].find((node) => text(node) === 'Orders');
    const entries = heading?.parentElement.nextElementSibling?.children;
    if (!entries?.length) throw new Error('This Pick Group has no exportable orders.');
    const orders = Array.from(entries, (entry, index) => {
      const links = [...entry.querySelectorAll('a[href]')].map((link) => new URL(link.getAttribute('href'), ORIGIN));
      const link = links.find((url) => ['cardmarket.com', 'www.cardmarket.com'].includes(url.hostname)
        && /^\/[a-z]{2}\/[^/]+\/Orders\/\d+\/?$/i.test(url.pathname));
      if (!link) throw new Error(`Order ${index + 1} does not have a Cardmarket order link.`);
      const [, , game, , orderId] = link.pathname.split('/');
      return { orderId, game, pid: `${name}${String(index + 1).padStart(2, '0')}` };
    });
    if (new Set(orders.map((order) => order.orderId)).size !== orders.length) {
      throw new Error('The Pick Group contains duplicate Cardmarket order numbers.');
    }
    return { id, name, orders };
  }

  function formatOrderDate(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const parts = Object.fromEntries(cardmarketDateFormat.formatToParts(date).map(({ type, value }) => [type, value]));
    const offset = parts.timeZoneName.replace('GMT', '').replace(':', '');
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset || '+0000'}`;
  }

  function splitPostcode(line, country) {
    if (!line) return { city: '', zip: '' };
    const patterns = {
      GB: /\b(?:GIR\s?0AA|[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2})\b/i,
      NL: /^\d{4}\s?[A-Z]{2}\b/i,
      IE: /^(?:[A-Z]\d{2}|D6W)\s?[A-Z\d]{4}\b/i,
    };
    const standardPrefix = /^(?:[A-Z]{1,3}-)?\d{3,6}(?:-\d{2,4})?\b/i;
    const postcode = (patterns[country] ?? standardPrefix).exec(line);
    if (!postcode) return { city: line, zip: '' };
    const before = line.slice(0, postcode.index).trim();
    const after = line.slice(postcode.index + postcode[0].length).trim();
    if (before && after) return { city: line, zip: '' };
    return { city: (before || after).replace(/^,\s*|,\s*$/g, ''), zip: postcode[0] };
  }

  function extractAddress(root) {
    const address = root.querySelector('[data-address-panel] address');
    if (!address) return {};
    const lines = [''];
    for (const node of address.childNodes) {
      if (node.nodeName === 'BR') lines.push('');
      else lines[lines.length - 1] += node.textContent;
    }
    const [name, ...parts] = lines.map((line) => line.trim().replace(/\s+/g, ' ')).filter(Boolean);
    const country = /^[A-Z]{2}$/i.test(parts.at(-1) ?? '') ? parts.pop().toUpperCase() : '';
    const { city, zip } = splitPostcode(parts.pop(), country);
    return {
      shippingAddressName: name,
      shippingAddressStreet: parts.shift(),
      shippingAddressExtra: parts.join(', '),
      shippingAddressCity: city,
      shippingAddressZip: zip,
      shippingAddressCountry: country,
    };
  }

  function readAmount(value) {
    const match = /^(£|€|US\$|[A-Z]{3})\s*([\d,]+(?:\.\d{2})?)$/.exec(value);
    if (!match) return {};
    const currency = { '£': 'GBP', '€': 'EUR', 'US$': 'USD' }[match[1]] ?? match[1];
    return { currency, amount: match[2].replace(/,/g, '') };
  }

  function orderToCsvRow(root, order) {
    const facts = new Map([...root.querySelectorAll('dl dt')].map((node) => [text(node), text(node.nextElementSibling)]));
    const overview = [...root.querySelectorAll('h2')];
    const shipping = text(overview.find((node) => text(node) === 'Shipping')?.nextElementSibling);
    // Click & Drop already maps the equivalent first-class Signed For service.
    const shippingMethod = shipping === 'UK Signed Large Letter (1st Class Signed For) (Online)'
      ? 'UK Signed Large Letter (1st Class Signed For)' : shipping;
    const dateBought = formatOrderDate([...root.querySelectorAll('ol li')]
      .find((node) => text(node.querySelector('time')?.previousElementSibling) === 'Created')
      ?.querySelector('time')?.getAttribute('datetime'));
    const articleValue = readAmount(text(overview.find((node) => /^Items \(\d+\)$/.test(text(node)))?.nextElementSibling));
    const totalValue = readAmount(facts.get('Order total') ?? '');
    const quantity = (facts.get('Items') ?? '').replace(/,/g, '');
    const articles = /^\d+$/.test(quantity) ? quantity : '';
    const address = extractAddress(root);
    const itemRows = [...root.querySelectorAll('table tbody tr')];
    const conditionColumn = [...root.querySelectorAll('table thead th')].findIndex((node) => text(node).startsWith('Condition'));
    const isMagicSingles = order.game === 'Magic' && conditionColumn >= 0 && itemRows.length > 0
      && itemRows.every((row) => row.cells[conditionColumn]?.getAttribute('data-sort-value'));
    const issues = [];
    if (!address.shippingAddressName) issues.push('Shipping address unavailable');
    else if (!address.shippingAddressStreet || !address.shippingAddressCity
      || !address.shippingAddressZip || !address.shippingAddressCountry) issues.push('Check shipping address');
    if (!shippingMethod) issues.push('Shipping method unavailable');
    if (!dateBought) issues.push('Order date unavailable');
    if (!articles || Number(articles) === 0) issues.push('Item quantity unavailable');
    return {
      idOrder: order.orderId, temporaryEmail: `shipment-${order.orderId}@cardmarket.com`,
      PID: order.pid, ...address, shippingMethod, dateBought, articles,
      articleValue: articleValue.amount, totalValue: totalValue.amount, currencyCode: totalValue.currency,
      articleCategories: isMagicSingles ? 'Magic Single' : '', issues: issues.join(' / '),
    };
  }

  function serializeCsv(rows) {
    const escape = (value) => {
      const field = String(value ?? '');
      return /[",\r\n]/.test(field) ? `"${field.replace(/"/g, '""')}"` : field;
    };
    const records = rows.map((row) => CSV_COLUMNS.map((column) => escape(row[column])).join(','));
    return `\uFEFF${[CSV_COLUMNS.join(','), ...records].join('\r\n')}`;
  }

  function findTrackingForm(root, orderId) {
    if (!/^\d{8,15}$/.test(orderId)) return null;
    const path = `/orders/${orderId}/tracking`;
    const button = [...root.querySelectorAll('form[data-ship-form] button[formaction]')]
      .find((node) => new URL(node.getAttribute('formaction'), ORIGIN).href === ORIGIN + path);
    const form = button?.form;
    const input = form?.querySelector('input[name="tracking_number"]');
    if (form?.method !== 'post' || !input || input.disabled || button.disabled
      || !form.querySelector('input[name="csrf_token"]')?.value) return null;
    return { form, input, path, current: normalizeTracking(input.value) };
  }

  async function saveTracking(target, tracking, request = fetch) {
    if (!trackingFormat.test(tracking)) throw new Error('The tracking number is invalid.');
    const body = new FormData(target.form);
    body.set('tracking_number', tracking);
    const response = await request(target.path, {
      method: 'POST', body, headers: { Accept: 'application/json' }, credentials: 'same-origin',
      redirect: 'error', signal: AbortSignal.timeout(20000),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || normalizeTracking(result?.tracking) !== tracking) {
      throw new Error(result?.error || 'Manabase did not confirm this tracking number.');
    }
  }

  if (typeof document === 'undefined') {
    if (typeof module !== 'undefined') module.exports = {
      CSV_COLUMNS, parseBoxCode, parseLabelText, extractPdf, planLabels, readPickGroup, formatOrderDate,
      splitPostcode, extractAddress, orderToCsvRow, serializeCsv, findTrackingForm, saveTracking,
    };
    return;
  }

  async function readOrder(orderId) {
    if (!/^\d{8,15}$/.test(orderId)) throw new Error('Invalid Cardmarket order number.');
    const response = await fetch(`/orders/${orderId}`, {
      cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error(`Could not load order #${orderId} (HTTP ${response.status}).`);
    const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
    const root = doc.querySelector('main [data-order-detail]');
    if (text(root?.querySelector('h1')) !== `Order #${orderId}`) {
      throw new Error(`Manabase did not return the details for order #${orderId}.`);
    }
    return root;
  }

  async function readInBatches(items, read) {
    const results = [];
    for (let index = 0; index < items.length; index += 4) {
      results.push(...await Promise.allSettled(items.slice(index, index + 4).map(read)));
    }
    return results;
  }

  function installPickstreamBoxCodes(pickstream) {
    const style = document.createElement('style');
    style.textContent = `
      #pickstream .ps-item-badges > [data-p9-box-code] {
        flex: none;
        padding: 0.22em 0.55em;
        border-radius: var(--radius-selector, 0.375rem);
        background: var(--color-primary, #fdb514);
        color: var(--color-primary-content, #1a1a1a);
        font-size: calc(14px * var(--ps-text-scale, 1));
        font-weight: 800;
        font-variant-numeric: tabular-nums;
        line-height: 1.1;
      }`;
    document.head.append(style);

    const render = () => {
      for (const item of pickstream.querySelectorAll('.ps-item[data-article-id]')) {
        const badges = item.querySelector('.ps-item-badges');
        if (!badges) continue;
        const note = item.querySelector('.ps-item-info > .ps-item-note:not(.ps-item-locations)');
        const code = parseBoxCode(note?.textContent);
        const existing = badges.querySelector(':scope > [data-p9-box-code]');
        if (!code) {
          existing?.remove();
          continue;
        }
        const badge = existing ?? document.createElement('span');
        if (badge.textContent !== code) {
          badge.textContent = code;
          badge.title = `Box code ${code}`;
        }
        if (!existing) {
          badge.dataset.p9BoxCode = '';
          const flag = badges.querySelector(':scope > .ps-lang');
          if (flag) flag.after(badge);
          else badges.append(badge);
        }
      }
    };
    // Pickstream replaces the card strip when views and filters change.
    const observer = new MutationObserver(() => {
      render();
      observer.takeRecords();
    });
    return (enabled) => {
      if (enabled) {
        render();
        observer.observe(pickstream, { childList: true, subtree: true, characterData: true });
      } else {
        observer.disconnect();
        pickstream.querySelectorAll('.ps-item-badges > [data-p9-box-code]').forEach((badge) => badge.remove());
      }
    };
  }

  if (location.origin !== ORIGIN || document.getElementById('p9-manabase')) return;
  const pickstream = document.querySelector('main #pickstream');
  const showPickstreamBoxCodes = pickstream && installPickstreamBoxCodes(pickstream);
  const host = document.createElement('div');
  host.id = 'p9-manabase';
  host.lang = 'en';
  const ui = host.attachShadow({ mode: 'open' });
  ui.innerHTML = `
    <style>
      :host {
        all: initial;
        --p9-surface: var(--color-base-100, #fff);
        --p9-subtle-surface: var(--color-base-200, #fafafa);
        --p9-text: var(--color-base-content, #1a1a1a);
        --p9-border: var(--color-base-300, #eee);
        --p9-accent: var(--color-primary, #fdb514);
        --p9-accent-text: var(--color-primary-content, #1a1a1a);
        --p9-error: var(--color-error, #ae3d45);
        --p9-control-radius: var(--radius-field, 0.25rem);
        color: var(--p9-text);
        color-scheme: inherit;
        font-family: inherit;
        font-size: 14px;
        line-height: 1.5;
      }
      * { box-sizing: border-box; }
      button, input, input::file-selector-button { font: inherit; }
      button, input::file-selector-button {
        cursor: pointer;
        border: 1px solid color-mix(in oklab, var(--p9-subtle-surface), black 5%);
        border-radius: var(--p9-control-radius);
        background: var(--p9-subtle-surface);
        color: var(--p9-text);
        padding: 8px 13px;
      }
      input::file-selector-button { margin-inline-end: 8px; }
      button:hover:not(:disabled), input[type=file]:not(:disabled):hover::file-selector-button {
        background: color-mix(in oklab, var(--p9-subtle-surface), var(--p9-text) 7%);
      }
      button:disabled { opacity: 0.5; cursor: default; }
      button:focus-visible, input:focus-visible {
        outline: 2px solid var(--p9-text);
        outline-offset: 2px;
      }
      .primary, #launch {
        background: var(--p9-accent);
        color: var(--p9-accent-text);
        border-color: color-mix(in oklab, var(--p9-accent), black 5%);
      }
      .primary:hover:not(:disabled), #launch:hover {
        background: color-mix(in oklab, var(--p9-accent), var(--p9-accent-text) 7%);
      }
      #launch,#export-status{position:fixed;right:22px;z-index:2147483000;box-shadow:0 3px 12px #0003}
      #launch{bottom:22px;padding:11px 18px;font-weight:600}
      #export-status{bottom:72px;max-width:min(420px,calc(100vw - 44px));margin:0}
      dialog {
        color: var(--p9-text);
        background: var(--p9-surface);
        border: 1px solid var(--p9-border);
        border-radius: var(--radius-box, 0.5rem);
        padding: 22px;
        width: min(1040px, 94vw);
        max-height: 90vh;
        box-shadow: 0 16px 70px #0004;
      }
      dialog:not([data-view="tracking"]){width:min(500px,94vw)}
      dialog::backdrop {
        background: color-mix(in srgb, var(--color-neutral, #1a1a1a), transparent 40%);
      }
      h2{font-size:20px;margin:0}
      p{margin:8px 0 15px}
      .muted, small { color: color-mix(in oklab, var(--p9-text), var(--p9-surface) 24%); }
      .row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}.head,.footer{justify-content:space-between}
      .head{margin-bottom:8px}.footer{margin-top:16px}label{display:flex;gap:7px;align-items:center}
      input[type=checkbox]{accent-color:var(--p9-accent);width:16px;height:16px;flex:none}
      input[type=file]{max-width:100%}.options{margin:14px 0}
      .notice {
        padding: 10px 12px;
        border-radius: var(--p9-control-radius);
        background: color-mix(in oklab, var(--p9-surface), var(--color-info, var(--p9-accent)) 16%);
        overflow-wrap: anywhere;
      }
      .error {
        color: color-mix(in oklab, var(--p9-text), var(--p9-error) 45%);
        background: color-mix(in oklab, var(--p9-surface), var(--p9-error) 14%);
      }
      .table{overflow:auto;max-height:46vh;border:1px solid var(--p9-border);border-radius:var(--p9-control-radius)}
      table{border-collapse:collapse;width:100%;font-size:13px}
      th,td{text-align:left;white-space:nowrap;padding:10px 9px;border-bottom:1px solid var(--p9-border)}
      th{position:sticky;top:0;background:var(--p9-subtle-surface);font-weight:600}
      td:last-child{white-space:normal;min-width:180px}
      .blocked td:last-child {
        color: color-mix(in oklab, var(--p9-text), var(--color-warning, #b77516) 45%);
      }
      .saved td:last-child {
        color: color-mix(in oklab, var(--p9-text), var(--color-success, #27835a) 45%);
      }
      #close{padding:4px 10px;font-size:18px}small{display:block;margin-top:9px}[hidden]{display:none!important}
      #back{border:0;padding:0;margin:0 0 10px;background:transparent;font-size:13px}
      #back:hover:not(:disabled){text-decoration:underline}
      .menu{display:grid;gap:10px;margin:18px 0 4px}.menu button{padding:14px 16px;text-align:left;font-weight:600}
      .setting{padding:14px 0 4px}
      @media(max-width:550px){dialog{padding:15px}#launch,#export-status{right:14px}#launch{bottom:14px}}
    </style>
    <button id="launch" type="button">P9 Manabase</button>
    <p id="export-status" class="notice" role="status" hidden></p>
    <dialog aria-labelledby="title" data-view="menu">
      <div class="row head">
        <div><button id="back" type="button" hidden>← Back to Menu</button><h2 id="title">P9 Manabase</h2></div>
        <button id="close" type="button" aria-label="Close">×</button>
      </div>
      <section id="menu-view">
        <nav class="menu" aria-label="P9 Manabase menu">
          <button id="menu-tracking" class="primary" type="button">Add Tracking Number</button>
          <button id="menu-settings" type="button">Settings</button>
        </nav>
        <small>Version ${VERSION}</small>
      </section>
      <section id="tracking-view" hidden>
        <div class="row">
          <input id="file" type="file" accept=".pdf,application/pdf" aria-label="Choose shipping label PDF">
          <button id="recheck" type="button" disabled>Reload Orders and Recheck</button>
        </div>
        <label class="options"><input id="overwrite" type="checkbox">Allow overwriting different tracking numbers</label>
        <p id="tracking-status" class="notice" role="status">Choose a Royal Mail label PDF and review the matched orders.</p>
        <div class="table" hidden>
          <table aria-label="Tracking preview">
            <thead><tr><th>Select</th><th>Page</th><th>Cardmarket Order ID</th><th>PDF Tracking</th><th>Current Tracking</th><th>Result</th></tr></thead>
            <tbody></tbody>
          </table>
        </div>
        <div class="row footer">
          <span class="muted">PDFs are read locally.</span>
          <div class="row">
            <button id="stop" type="button" hidden>Stop After Current Order</button>
            <button id="apply" class="primary" type="button" disabled>Add tracking to 0 selected orders</button>
          </div>
        </div>
      </section>
      <section id="settings-view" hidden>
        <label class="setting"><input id="show-export" type="checkbox">Show Export CSV button on Pick Groups</label>
        <label class="setting"><input id="show-box-codes" type="checkbox">Show box codes in Pickstream</label>
      </section>
    </dialog>`;
  document.body.append(host);

  const get = (id) => ui.getElementById(id);
  const dialog = ui.querySelector('dialog');
  const views = { menu: 'P9 Manabase', tracking: 'Add Tracking Number', settings: 'Settings' };
  let pdfReader;
  let rows = [];
  let busy = false;
  let applying = false;
  let stop = false;
  let exporting = false;
  let exportNoticeTimeout;
  let exportButton;

  function showView(view) {
    for (const name of Object.keys(views)) get(`${name}-view`).hidden = name !== view;
    dialog.dataset.view = view;
    get('title').textContent = views[view];
    get('back').hidden = view === 'menu';
    if (dialog.open) get({ menu: 'menu-tracking', tracking: 'file', settings: 'show-export' }[view]).focus();
  }

  function trackingStatus(message, failed = false) {
    get('tracking-status').textContent = message;
    get('tracking-status').classList.toggle('error', failed);
  }

  function ready(row) {
    return !row.blocked && !row.problem && !row.outcome && row.current !== null
      && row.current !== row.tracking && (!row.current || get('overwrite').checked);
  }

  function resultText(row) {
    if (row.outcome || row.blocked || row.problem) return row.outcome || row.blocked || row.problem;
    if (row.current === null) return 'Checking Manabase…';
    if (row.current === row.tracking) return 'Already matches; skipped.';
    if (!row.current) return 'Ready to add tracking.';
    return ready(row) ? 'Ready to replace tracking.' : 'Different tracking exists. Enable overwrite to select this order.';
  }

  function updateApply() {
    const count = rows.filter((row) => ready(row) && row.selected !== false).length;
    get('apply').disabled = busy || count === 0;
    get('apply').textContent = `Add tracking to ${count} selected order${count === 1 ? '' : 's'}`;
  }

  function renderRows() {
    const tbody = ui.querySelector('tbody');
    tbody.replaceChildren();
    for (const row of rows) {
      const tr = tbody.insertRow();
      const select = document.createElement('input');
      select.type = 'checkbox';
      select.disabled = busy || !ready(row);
      select.checked = ready(row) && row.selected !== false;
      select.setAttribute('aria-label', `Select order ${row.orderId || 'on'} page ${row.page}`);
      select.addEventListener('change', () => { row.selected = select.checked; updateApply(); });
      tr.insertCell().append(select);
      for (const value of [row.page, row.orderId || '—', row.tracking || '—', row.current || '—', resultText(row)]) {
        tr.insertCell().textContent = value;
      }
      if (row.current === row.tracking || row.outcome === 'Saved and verified.') tr.className = 'saved';
      else if (row.problem || row.error || row.outcome?.startsWith('Unconfirmed')) tr.className = 'blocked';
    }
    ui.querySelector('.table').hidden = rows.length === 0;
    for (const id of ['file', 'overwrite', 'close', 'back']) get(id).disabled = busy;
    get('recheck').disabled = busy || !rows.some((row) => !row.blocked);
    get('stop').hidden = !applying;
    get('stop').disabled = stop;
    updateApply();
  }

  async function recheckOrders() {
    const candidates = rows.filter((row) => !row.blocked);
    trackingStatus(`Checking ${candidates.length} orders in Manabase…`);
    const results = await readInBatches(candidates, async (row) => {
      const root = await readOrder(row.orderId);
      return findTrackingForm(root, row.orderId)?.current;
    });
    for (const [index, result] of results.entries()) {
      const row = candidates[index];
      row.outcome = '';
      row.current = result.status === 'fulfilled' ? result.value ?? null : null;
      row.problem = result.status === 'rejected' ? result.reason.message
        : row.current === null ? 'Save tracking is unavailable for this order.' : '';
    }
    trackingStatus(`Read ${rows.length} PDF page${rows.length === 1 ? '' : 's'}. Review the matches before saving.`);
  }

  async function loadFile(file) {
    if (!file || busy) return;
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
      trackingStatus('Choose a PDF file.', true);
      return;
    }
    busy = true;
    rows = [];
    get('overwrite').checked = false;
    renderRows();
    trackingStatus('Opening the Royal Mail PDF…');
    try {
      pdfReader ??= import(`${PDF_BASE}pdf.min.mjs`).then((pdfjs) => {
        pdfjs.GlobalWorkerOptions.workerSrc = `${PDF_BASE}pdf.worker.min.mjs`;
        return pdfjs;
      }).catch((error) => {
        pdfReader = undefined;
        throw error;
      });
      const pdfjs = await pdfReader;
      const labels = await extractPdf(new Uint8Array(await file.arrayBuffer()), pdfjs,
        (page, total) => trackingStatus(`Reading PDF page ${page} of ${total}…`));
      rows = planLabels(labels);
      await recheckOrders();
    } catch (error) {
      trackingStatus(`Could not read the PDF. ${error.message}`, true);
    } finally {
      busy = false;
      renderRows();
    }
  }

  async function applyBatch(selected) {
    let saved = 0;
    let review = 0;
    for (const [index, row] of selected.entries()) {
      if (stop) break;
      trackingStatus(`Checking order ${index + 1} of ${selected.length} · #${row.orderId}`);
      let target;
      try {
        target = findTrackingForm(await readOrder(row.orderId), row.orderId);
      } catch (error) {
        row.outcome = error.message;
        review += 1;
        continue;
      }
      if (target?.current === row.tracking) {
        row.current = target.current;
        row.outcome = 'Already matches; skipped.';
        continue;
      }
      if (!target || target.current !== row.current) {
        row.outcome = 'Order details changed. Reload orders and recheck.';
        review += 1;
        continue;
      }
      trackingStatus(`Saving tracking for order #${row.orderId}…`);
      let error = '';
      try {
        await saveTracking(target, row.tracking);
      } catch (failure) {
        error = failure.message;
      }
      try {
        const persisted = findTrackingForm(await readOrder(row.orderId), row.orderId);
        row.current = persisted?.current ?? null;
        if (row.current !== row.tracking) error ||= 'The tracking number could not be verified on the order.';
      } catch (failure) {
        error ||= failure.message;
      }
      if (error) {
        row.outcome = `Unconfirmed: ${error} Reload orders and recheck.`;
        review += 1;
        stop = true;
        break;
      }
      const visible = findTrackingForm(document.querySelector('[data-order-detail]') ?? document, row.orderId);
      if (visible?.current === target.current) {
        visible.input.value = row.tracking;
        visible.input.defaultValue = row.tracking;
      }
      row.outcome = 'Saved and verified.';
      saved += 1;
      renderRows();
    }
    trackingStatus(`${saved} saved and verified · ${review} need review.${stop ? ' Batch stopped.' : ''}`, review > 0);
  }

  async function applySelected() {
    if (busy) return;
    const selected = rows.filter((row) => ready(row) && row.selected !== false);
    if (!selected.length) return;
    busy = applying = true;
    stop = false;
    renderRows();
    try {
      if (navigator.locks) {
        await navigator.locks.request('p9-manabase-tracking', { ifAvailable: true }, async (lock) => {
          if (lock) await applyBatch(selected);
          else trackingStatus('A tracking batch is already running in another Manabase tab.', true);
        });
      } else {
        await applyBatch(selected);
      }
    } catch (error) {
      trackingStatus(error.message, true);
    } finally {
      busy = applying = false;
      renderRows();
    }
  }

  function exportStatus(message, failed = false) {
    const notice = get('export-status');
    clearTimeout(exportNoticeTimeout);
    notice.hidden = false;
    notice.textContent = message;
    notice.classList.toggle('error', failed);
    exportNoticeTimeout = setTimeout(() => { notice.hidden = true; }, failed ? 20000 : 9000);
  }

  async function exportGroup() {
    if (exporting) return;
    const button = exportButton;
    exporting = button.disabled = true;
    button.textContent = 'Exporting…';
    try {
      const group = readPickGroup(document, groupId(location.pathname));
      const results = await readInBatches(group.orders, async (order) => orderToCsvRow(await readOrder(order.orderId), order));
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
      const data = results.map((result) => result.value);
      const url = URL.createObjectURL(new Blob([serializeCsv(data)], { type: 'text/csv;charset=utf-8' }));
      const link = document.createElement('a');
      const name = group.name.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '-').slice(0, 80);
      link.download = `manabase-pick-group-${name}-${group.id}.csv`;
      link.href = url;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      const flagged = data.filter((row) => row.issues).map((row) => row.PID);
      if (flagged.length) {
        exportStatus(`Exported ${data.length} orders. Review the issues column for ${flagged.join(', ')}.`, true);
      } else {
        exportStatus(`Exported ${data.length} orders.`);
      }
    } catch (error) {
      exportStatus(`Export failed. ${error.message}`, true);
    } finally {
      exporting = button.disabled = false;
      button.textContent = 'Export CSV';
    }
  }

  function syncExportButton() {
    const id = groupId(location.pathname);
    const anchor = id && get('show-export').checked && pickstreamLink(document, id);
    if (!anchor) {
      exportButton?.remove();
      return;
    }
    if (!exportButton) {
      exportButton = document.createElement('button');
      exportButton.type = 'button';
      exportButton.className = 'btn btn-sm';
      exportButton.textContent = 'Export CSV';
      exportButton.addEventListener('click', exportGroup);
    }
    if (anchor.nextElementSibling !== exportButton) anchor.after(exportButton);
  }

  function bindVisibilitySetting(id, key, apply) {
    const input = get(id);
    const useGmStorage = typeof GM_getValue === 'function' && typeof GM_setValue === 'function';
    const update = (enabled) => {
      input.checked = enabled;
      apply(enabled);
    };
    update(useGmStorage ? GM_getValue(key, true) !== false : localStorage.getItem(key) !== 'false');
    input.addEventListener('change', () => {
      const enabled = input.checked;
      if (useGmStorage) GM_setValue(key, enabled);
      else localStorage.setItem(key, String(enabled));
      apply(enabled);
    });
    if (useGmStorage && typeof GM_addValueChangeListener === 'function') {
      GM_addValueChangeListener(key, (_key, _old, value, remote) => {
        if (remote) update(value !== false);
      });
    } else {
      window.addEventListener('storage', (event) => {
        if (event.key === key) update(event.newValue !== 'false');
      });
    }
  }

  get('launch').addEventListener('click', () => {
    showView('menu');
    dialog.showModal();
    get('menu-tracking').focus();
  });
  get('menu-tracking').addEventListener('click', () => showView('tracking'));
  get('menu-settings').addEventListener('click', () => showView('settings'));
  get('back').addEventListener('click', () => showView('menu'));
  get('close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
  get('file').addEventListener('change', (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    void loadFile(file);
  });
  get('overwrite').addEventListener('change', renderRows);
  get('recheck').addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    renderRows();
    try {
      await recheckOrders();
    } finally {
      busy = false;
      renderRows();
    }
  });
  get('apply').addEventListener('click', applySelected);
  get('stop').addEventListener('click', () => {
    stop = true;
    get('stop').disabled = true;
  });
  bindVisibilitySetting('show-export', EXPORT_KEY, syncExportButton);
  bindVisibilitySetting('show-box-codes', BOX_CODES_KEY, (enabled) => showPickstreamBoxCodes?.(enabled));
  window.addEventListener('pageshow', syncExportButton);
})();
