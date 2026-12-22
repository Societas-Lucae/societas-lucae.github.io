import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as c from '../lib/content.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const defs = c.loadDefinitions(readFileSync(path.join(root, 'cms/fields.yml'), 'utf8'));
const byName = (name) => defs.find((d) => d.name === name);
const context = {
  imageExists: (p) => existsSync(path.join(root, p)),
  fileExists: (p) => existsSync(path.join(root, 'public', p)),
  entryExists: (collection, slug) => existsSync(path.join(root, c.entryFile(byName(collection), slug))),
};

for (const def of defs) {
  const files = def.file
    ? [def.file]
    : readdirSync(path.join(root, def.folder))
        .filter((f) => f.endsWith(def.ext))
        .map((f) => `${def.folder}/${f}`);
  for (const file of files)
    test(`${file}: opened and saved without any loss`, () => {
      const data = c.parseEntry(def, readFileSync(path.join(root, file), 'utf8'));
      assert.deepEqual(c.validate(def, data, context), []);
      const text = c.serializeEntry(def, c.mergeFields(def.fields, data, data));
      assert.deepEqual(c.parseEntry(def, text), data);
      assert.deepEqual(c.diffEntries(def, data, c.parseEntry(def, text)), []);
    });
}

const event = {
  title: 'A “new” event: test',
  category: 'lucae-lab',
  startDate: '2027-03-01',
  summary: 'Two lines\nof text',
  body: 'Hello **you**',
};

test('a new event is written in the style of the existing files', () => {
  const def = byName('events');
  assert.equal(
    c.serializeEntry(
      def,
      c.mergeFields(def.fields, { ...event, endDate: '', draft: false, gallery: [], time: '' })
    ),
    '---\ntitle: "A “new” event: test"\ncategory: lucae-lab\nstartDate: 2027-03-01\nsummary: "Two lines\\nof text"\n---\n\nHello **you**\n'
  );
});

test('keys unknown to the form are kept', () => {
  const def = byName('site');
  assert.equal(
    c.mergeFields(def.fields, { name: 'x' }, { logo: '/src/assets/uploads/brand/a.svg' }).logo,
    '/src/assets/uploads/brand/a.svg'
  );
});

test('an emptied optional group is removed', () => {
  const def = byName('navigation');
  const out = c.mergeFields(
    def.fields,
    { headerCta: { label: '', href: '' } },
    { headerCta: { label: 'a', href: '/' } }
  );
  assert.equal(out.headerCta, undefined);
});

test('wrong values are explained', () => {
  const def = byName('events');
  const errors = c.validate(
    def,
    {
      ...event,
      title: ' ',
      startDate: '2027-02-30',
      category: 'nope',
      image: '/src/assets/uploads/none.jpg',
      links: [{ label: 'x', url: 'javascript:alert(1)' }],
    },
    context
  );
  assert.deepEqual(errors.map((e) => e.path).sort(), [
    'category',
    'image',
    'links.0.url',
    'startDate',
    'title',
  ]);
  assert.equal(c.validate(def, { ...event, endDate: '2027-02-01' }, context)[0].path, 'endDate');
});

test('code cannot be slipped into the texts', () => {
  const def = byName('events');
  const refused = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '</script>',
    '[a](javascript:alert(1))',
    '[a](java&#115;cript:alert(1))',
    '[a](javascript&colon;alert(1))',
    '[a]( data:text/html,x)',
    '<javascript:alert(1)>',
    '[a]: vbscript:x',
  ];
  for (const body of refused) assert.equal(c.validate(def, { ...event, body }, context).length, 1, body);
  const accepted = [
    '5 < 6 & 7 > 2',
    '<https://example.org>',
    '[a](https://example.org/?a=1&b=2)',
    'I <3 medicine',
  ];
  for (const body of accepted) assert.deepEqual(c.validate(def, { ...event, body }, context), [], body);
});

test('entries stay in their folder', () => {
  for (const slug of ['../x', 'a/b', '', '.', 'A', 'a.md'])
    assert.equal(c.entryFile(byName('events'), slug), null);
  assert.equal(c.slugify('L’été à Zürich: Straße & Co'), 'lete-a-zurich-strasse-co');
});
