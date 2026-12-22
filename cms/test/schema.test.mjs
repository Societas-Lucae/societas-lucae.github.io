// The forms (cms/fields.yml) must stay in step with the schemas of the site.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { z } from 'astro/zod';
import ts from 'typescript';
import { loadDefinitions } from '../lib/content.mjs';

// Compiled into node_modules, where `astro/zod` can be resolved.
const cache = new URL('../../node_modules/.cache/', import.meta.url);
const compiled = new URL('content.schemas.mjs', cache);
const source = readFileSync(new URL('../../src/content.schemas.ts', import.meta.url), 'utf8');
mkdirSync(cache, { recursive: true });
writeFileSync(
  compiled,
  ts.transpileModule(source, { compilerOptions: { module: 'esnext', target: 'es2022' } }).outputText
);
const schemas = await import(compiled);

const defs = loadDefinitions(readFileSync(new URL('../fields.yml', import.meta.url), 'utf8'));

function compare(fields, schema, where, locked = []) {
  const properties = Object.keys(schema.properties);
  const names = fields.map((f) => f.name).filter((n) => n !== 'body' || properties.includes(n));
  assert.deepEqual([...names, ...locked].sort(), properties.sort(), `fields of ${where}`);
  for (const field of fields) {
    if (field.name === 'body' && !schema.properties.body) continue;
    const target = schema.properties[field.name];
    const path = `${where}.${field.name}`;
    const mandatory = (schema.required ?? []).includes(field.name);
    if (mandatory && !['list', 'object', 'images', 'strings'].includes(field.type))
      assert.ok(field.required || field.default !== undefined, `${path} is mandatory on the site`);
    if (mandatory && field.type === 'object') assert.ok(!field.optional, `${path} is mandatory on the site`);
    if (field.type === 'object') compare(field.fields, target, path);
    if (field.type === 'list') compare(field.fields, target.items, path);
    if (field.type === 'select' && target.enum)
      assert.deepEqual(
        field.options.map((o) => o.value).sort(),
        [...target.enum].sort(),
        `options of ${path}`
      );
    if (field.type === 'boolean') assert.equal(target.type, 'boolean', path);
    if (field.type === 'number') assert.equal(target.type, 'number', path);
    if (field.default !== undefined && target.default !== undefined)
      assert.equal(field.default, target.default, `default of ${path}`);
  }
}

for (const def of defs)
  test(`the form “${def.label}” matches the site`, () => {
    assert.ok(schemas[def.name], `no schema named ${def.name}`);
    compare(
      def.fields,
      z.toJSONSchema(schemas[def.name], { io: 'input', unrepresentable: 'any' }),
      def.name,
      def.locked
    );
  });

test('every type of content has a form', () => {
  assert.deepEqual(defs.map((d) => d.name).sort(), Object.keys(schemas).sort());
});
