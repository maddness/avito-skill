import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { editFields, prepareEdit, applyEdit } from '../scripts/lib/lifecycle.mjs';
import { plainText } from '../scripts/lib/search.mjs';
import { hash } from '../scripts/lib/operations.mjs';

const d = {
  item: { id: 1, version: 2, title: 'Test', description: 'Old', price: 100, category: { id: 29 }, location: { id: 639300 }, images: [{ id: '1' }], email: 'test@example.com', sellerName: 'Seller' },
  params: [{ id: 168317, selected: [3273290] }, { id: 165436, selected: [3265830, 3265831] }, { id: 2880, selected: 'Реутов' }],
  coords: { lat: 1, lng: 2, zoom: 3 },
  slots: [{ value: { contactMethod: 'messenger', phone: '+7 900 000-00-00', stockMultiple: false, autoPublish: false } }],
  geoFieldsHash: 'TEST_HASH',
  esid: 'TEST_SESSION'
};
const layout = {
  fields: [
    { id: 168317, name: 'params[168317][][]' },
    { id: 165436, name: 'params[165436][][]' },
    { id: 2880, name: 'params[2880]' },
    { id: 100001, name: 'title' },
    { id: 100002, name: 'description' },
    { id: 100003, name: 'price' },
    { id: 100006, name: 'locationId' }
  ]
};

function makeClient(doc, quotes) {
  return {
    session: { profile_id: 'TEST_PROFILE' },
    editBootstrap: async () => structuredClone(doc),
    navigation: async () => ({ id: 'CAT', title: 'Одежда', navigation: { categoryId: 29, attributes: [] }, children: [] }),
    delivery: async () => ({ services: [{ type: 'delivery', enabled: true }] }),
    transport: {
      request: async (url, options) => {
        if (url === '/web/2/item-edit/layout') return layout;
        if (url.startsWith('/web/4/fees/')) { quotes.push(options.json); return { status: 'ok', applyFeesMode: 'nothing' }; }
        if (url === '/item-edit/submit/v2') { doc.item.description = String(options.form.get('description')); doc.item.version += 1; return { status: 'ok' }; }
        throw new Error('Unexpected route ' + url);
      }
    }
  };
}

test('multi-select params keep every value under the layout field name', () => {
  const form = editFields(d, layout, 'New');
  assert.deepEqual(form.filter(([k]) => k === 'params[165436][][]'), [['params[165436][][]', '3265830'], ['params[165436][][]', '3265831']]);
  assert.deepEqual(form.filter(([k]) => k === 'params[168317][][]'), [['params[168317][][]', '3273290']]);
  assert.deepEqual(form.filter(([k]) => k === 'description'), [['description', 'New']]);
});

test('nested selections stop the edit before serialization', () => {
  const nested = { ...d, params: [{ id: 168317, selected: [{ id: 12 }] }] };
  assert.throws(() => editFields(nested, layout, 'New'), { code: 'EDIT_FIELD_UNSUPPORTED' });
});

test('messenger contact mode round-trips through hidePhone', () => {
  assert.deepEqual(editFields(d, layout, 'New').filter(([k]) => k === 'hidePhone'), [['hidePhone', '1']]);
  const any = { ...d, slots: [{ value: { ...d.slots[0].value, contactMethod: 'any' } }] };
  assert.deepEqual(editFields(any, layout, 'New').filter(([k]) => k === 'hidePhone'), [['hidePhone', '']]);
});

test('plainText normalizes CRLF line endings', () => {
  assert.equal(plainText('a\r\nb\rc'), 'a\nb\nc');
});

test('fee quote keeps a flat form map and every id in params', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'avito-quote-'));
  try {
    const quotes = [];
    const client = makeClient(structuredClone(d), quotes);
    const prepared = await prepareEdit(client, dir, { id: '1', description: 'New', intent: 'QUOTE_ONE' });
    assert.equal(prepared.status, 'prepared');
    assert.equal(quotes.length, 1);
    const input = quotes[0];
    assert.equal(input.params['165436'], '3265830,3265831');
    assert.equal(input.params['168317'], '3273290');
    assert.equal(input.params['2880'], 'Реутов');
    assert.equal(input.itemFormParams['params[165436][][]'], '3265831');
    assert.equal(input.itemFormParams['params[168317][][]'], '3273290');
    assert.equal(input.itemFormParams.description, 'New');
    assert.ok(Object.values(input.itemFormParams).every(v => typeof v === 'string'));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('preflight tolerates snapshots stored with CRLF line endings', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'avito-crlf-'));
  try {
    const doc = structuredClone(d);
    doc.item.description = 'Старое описание\nвторая строка';
    const quotes = [];
    const client = makeClient(doc, quotes);
    const prepared = await prepareEdit(client, dir, { id: '1', description: 'Новое', intent: 'CRLF_ONE' });
    const file = path.join(dir, 'operations', prepared.operation_id + '.json');
    const op = JSON.parse(await fs.readFile(file, 'utf8'));
    op.payload.snapshot.description = op.payload.snapshot.description.replace(/\n/g, '\r\n');
    op.payload_hash = hash(op.payload);
    await fs.writeFile(file, JSON.stringify(op, null, 2));
    const applied = await applyEdit(client, dir, prepared.operation_id);
    assert.equal(applied.verified, true);
    assert.equal(doc.item.description, 'Новое');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
