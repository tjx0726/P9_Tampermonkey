// These are fictional orders. No customer or shipping records belong here.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { shippingMethodInfo, sortShippingOrders, orderShippingTableProps } = require('../p9-tcgpowertools.user.js');

const methodNames = [
  'Special Delivery 1PM insured for 750 GBP',
  'Tracked 24 (Real Tracked Service)',
  'Tracked 48 Small Parcel (Real Tracked Service)',
  'UK Standard Letter (1st Class)',
  'UK Standard Large Letter (2nd Class)',
];
const order = (idOrder, name) => ({ idOrder, shippingMethod: { name } });
const jsx = (type, props, key) => ({ type, props, key });
function Column() {}
function table(rows = []) {
  return {
    className: 'picking-table ', rowCount: rows.length, rowGetter: ({ index }) => rows[index],
    sort() {}, sortBy: 'datePaid', sortDirection: 'ASC',
    children: [
      jsx(Column, { dataKey: 'datePaid', label: 'Paid date' }),
      jsx(Column, { dataKey: 'buyer', label: 'Buyer' }),
      false,
      jsx(Column, { dataKey: '', label: 'Status', disableSort: true }),
    ],
  };
}

test('shipping names use the requested abbreviations, including Signed For and spelling variants', () => {
  assert.deepEqual(methodNames.map(name => shippingMethodInfo({ name }).label), ['SD', '24', '48', '1st', '2nd']);
  for (const [name, expected] of [
    ['SPECIAL DELIVERY 1PM', 'SD'], ['Tracked24', '24'], ['Tracked 48 (Real Tracked Service)', '48'],
    ['UK Confirmed Large Letter (1st Class Signed For)', '1st'],
    ['UK Confirmed Large Letter (2nd Class Signed For)', '2nd'],
    ['Royal Mail First Class', '1st'], ['Royal Mail Second Class', '2nd'],
  ]) assert.equal(shippingMethodInfo(name).label, expected);
});

test('other shipping services retain their full name, while missing names have a neutral placeholder', () => {
  const name = 'International Standard Letter';
  assert.deepEqual(shippingMethodInfo({ name }), { name, label: name, priority: 5 });
  for (const value of [null, undefined, {}, { name: '' }]) assert.equal(shippingMethodInfo(value).label, '—');
});

test('shipping sorts by service group in both directions without mutating orders or losing stable ties', () => {
  const rows = [order(9900000005, methodNames[4]), order(9900000003, methodNames[2]), order(9900000001, methodNames[0]), order(9900000004, methodNames[3]), order(9900000002, methodNames[1]), order(9900000006, 'UK Confirmed Large Letter (2nd Class Signed For)')];
  const before = [...rows];
  assert.deepEqual(sortShippingOrders(rows).map(r => r.idOrder), [9900000001, 9900000002, 9900000003, 9900000004, 9900000005, 9900000006]);
  assert.deepEqual(sortShippingOrders(rows, 'DESC').map(r => r.idOrder), [9900000005, 9900000006, 9900000004, 9900000003, 9900000002, 9900000001]);
  assert.deepEqual(rows, before);
  assert.equal(sortShippingOrders(rows)[0], rows[2]);
});

test('the column is added after Buyer and preserves all native callbacks and unsorted row identity', () => {
  const props = table([order(9900000001, methodNames[0])]);
  const next = orderShippingTableProps(props, jsx);
  assert.deepEqual(next.children.map(c => c.props.label), ['Paid date', 'Buyer', 'Shipping', 'Status']);
  assert.equal(next.sort, props.sort);
  assert.equal(next.rowGetter, props.rowGetter);
  assert.equal(props.children.length, 4);
  const column = next.children[2];
  assert.equal(column.type, Column);
  assert.equal(column.props.disableSort, false);
  assert.equal(column.props.dataKey, 'p9ShippingMethod');
  const cell = column.props.cellRenderer({ rowData: props.rowGetter({ index: 0 }) });
  assert.equal(cell.props.children, 'SD');
  assert.equal(cell.props.title, methodNames[0]);
});

test('an existing native shipping column is compacted rather than duplicated on rerenders', () => {
  const props = table();
  props.children.push(jsx(Column, { dataKey: 'shippingMethod', label: 'Shipping method', width: 600 }));
  const once = orderShippingTableProps(props, jsx);
  const twice = orderShippingTableProps(once, jsx);
  assert.equal(twice.children.filter(c => c.props.dataKey === 'p9ShippingMethod').length, 1);
  assert.equal(twice.children.find(c => c.props.dataKey === 'p9ShippingMethod').props.width, 110);
  assert.equal(props.children.at(-1).props.width, 600);
});

test('the virtualized row getter sorts every filtered order, including rows outside the visible viewport', () => {
  const rows = Array.from({ length: 1200 }, (_, i) => order(9900000000 + i, methodNames[(i * 3) % 5]));
  const props = { ...table(rows), sortBy: 'p9ShippingMethod', sortDirection: 'ASC' };
  const next = orderShippingTableProps(props, jsx);
  const all = Array.from({ length: next.rowCount }, (_, index) => next.rowGetter({ index }));
  assert.equal(next.rowCount, 1200);
  assert.deepEqual(all.map(r => shippingMethodInfo(r.shippingMethod).priority), all.map(r => shippingMethodInfo(r.shippingMethod).priority).sort((a, b) => a - b));
  assert.deepEqual(new Set(all), new Set(rows));
  assert.equal(props.rowGetter({ index: 1 }), rows[1]);
  assert.equal(next.sort, props.sort);
});

test('legacy shipping sorting adopts the compact header, and native date sorting remains available', () => {
  const props = { ...table([order(9900000001, methodNames[0]), order(9900000002, methodNames[4])]), sortBy: 'shippingMethod', sortDirection: 'DESC' };
  const shipping = orderShippingTableProps(props, jsx);
  assert.equal(shipping.sortBy, 'p9ShippingMethod');
  assert.equal(shipping.rowGetter({ index: 0 }).idOrder, 9900000002);
  const date = orderShippingTableProps({ ...props, sortBy: 'dateSent' }, jsx);
  assert.equal(date.sortBy, 'dateSent');
  assert.equal(date.rowGetter, props.rowGetter);
});

test('article grids and incompatible tables are untouched, while an empty order table supports the column', () => {
  const empty = table();
  assert.equal(orderShippingTableProps(empty, jsx).children.length, 4);
  for (const props of [
    { ...table(), className: 'inventory-table' },
    { ...table(), children: [jsx(Column, { dataKey: 'product' })] },
    { ...table(), rowCount: 1, rowGetter: () => ({ product: {} }) },
    { ...table(), sort: undefined },
  ]) assert.equal(orderShippingTableProps(props, jsx), props);
});
