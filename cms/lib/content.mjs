import { createHash } from 'node:crypto';
import { Document, isMap, isScalar, isSeq, parse as parseYaml, visit } from 'yaml';

export function loadDefinitions(text) {
  const { collections } = parseYaml(text, { merge: true });
  return collections;
}

/** Same value as `git hash-object`. */
export const blobHash = (text) => {
  const body = Buffer.from(text);
  return createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
};

export function slugify(text, max = 60) {
  const slug = String(text)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f’']/g, '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length <= max
    ? slug
    : slug
        .slice(0, max + 1)
        .replace(/-[^-]*$/, '')
        .slice(0, max);
}

/** File names come from this function only: an entry can never point outside its folder. */
export function entryFile(def, slug) {
  if (def.file) return def.file;
  if (!/^[a-z0-9][a-z0-9-]{0,120}$/.test(slug)) return null;
  return `${def.folder}/${slug}.${def.ext}`;
}

export function entrySlug(def, data) {
  if (def.name === 'testimonials') return slugify(data.name || data.quote || '', 40);
  return slugify(def.slug.map((name) => data[name] ?? '').join(' '), 80);
}

export function parseEntry(def, text) {
  if (def.file || def.ext === 'json') return JSON.parse(text);
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) return { body: text.trim() };
  return { ...parseYaml(match[1]), body: match[2].trim() };
}

const isEmpty = (v) => v === undefined || v === null || v === '';

/**
 * Applies the form values on top of the published values: keys unknown to the
 * form are kept, optional empty values and untouched defaults are not written.
 */
export function mergeFields(fields, values, original = {}) {
  const out = {};
  const known = new Map(fields.map((f) => [f.name, f]));
  const keys = [...Object.keys(original), ...fields.map((f) => f.name)];
  for (const key of new Set(keys)) {
    const field = known.get(key);
    if (!field) {
      out[key] = original[key];
      continue;
    }
    const value = cleanValue(field, values?.[key], original[key]);
    if (value === undefined) continue;
    if (!(key in original)) {
      if (Array.isArray(value) && !value.length && !field.required) continue;
      if (field.type === 'boolean' && value === field.default) continue;
    }
    out[key] = value;
  }
  return out;
}

function cleanValue(field, value, original) {
  switch (field.type) {
    case 'object': {
      const merged = mergeFields(field.fields, value ?? {}, original ?? {});
      const filled = Object.values(merged).some((v) => !isEmpty(v));
      return filled || !field.optional ? merged : undefined;
    }
    case 'list':
      return (value ?? []).map((item) => mergeFields(field.fields, item));
    case 'strings':
    case 'images':
      return (value ?? []).map((s) => String(s).trim()).filter(Boolean);
    case 'boolean':
      return isEmpty(value) ? field.default : Boolean(value);
    case 'number':
      return isEmpty(value) ? field.default : Number(value);
    case 'date':
      return isEmpty(value) ? undefined : String(value);
    case 'markdown':
    case 'text': {
      const text = String(value ?? '')
        .replace(/\r\n?/g, '\n')
        .trim();
      return text || original === '' || field.required ? text : undefined;
    }
    default: {
      const text = String(value ?? '').trim();
      if (text) return text;
      if (field.default !== undefined) return field.default;
      return original === '' || field.required ? '' : undefined;
    }
  }
}

export function serializeEntry(def, data) {
  if (def.file || def.ext === 'json') return `${JSON.stringify(data, null, 2)}\n`;
  const { body = '', ...front } = data;
  const doc = new Document(front);
  const plain = new Set(def.fields.filter((f) => ['date', 'reference'].includes(f.type)).map((f) => f.name));
  visit(doc, {
    Pair(_, pair) {
      if (isScalar(pair.key)) pair.key.type = 'PLAIN';
      if (isScalar(pair.value) && typeof pair.value.value === 'string')
        pair.value.type = plain.has(pair.key.value) ? 'PLAIN' : 'QUOTE_DOUBLE';
    },
    Seq(_, seq) {
      if (isSeq(seq) && !seq.items.length) seq.flow = true;
    },
  });
  if (!isMap(doc.contents)) throw new Error('Unexpected document');
  return `---\n${doc.toString({ lineWidth: 0 })}---\n${body ? `\n${body}\n` : ''}`;
}

// ---------------------------------------------------------------------------
// Validation (the build of the site then checks everything again with zod)
// ---------------------------------------------------------------------------

/** The site renders Markdown without filtering: raw HTML and script links are refused here. */
function unsafe(text) {
  const withoutAutolinks = text.replace(/<https?:\/\/[^\s<>"]*>/gi, '');
  if (/<[a-z/!?]/i.test(withoutAutolinks)) return 'HTML code is not allowed here.';
  if (/(java|vb)script\s*:/i.test(text) || /\]\(?:?\s*<?\s*data:/i.test(text))
    return 'This link is not allowed.';
  if (/&(#|colon|tab|newline)/i.test(text)) return 'HTML codes such as &#…; are not allowed here.';
  return null;
}

const LINK = /^(https?:\/\/[^\s]+|mailto:[^\s@]+@[^\s@]+|tel:[+\d\s().-]+|\/(?![/\\])[^\s]*|#[^\s]*)$/i;

export function validate(def, data, context) {
  const errors = [];
  walk(def.fields, data, '', errors, context);
  return errors;
}

function walk(fields, values, prefix, errors, context) {
  for (const field of fields) {
    const path = prefix + field.name;
    const value = values?.[field.name];
    const fail = (message) => errors.push({ path, label: field.label, message });

    if (field.type === 'object') {
      const filled = value && Object.values(value).some((v) => !isEmpty(v));
      if (filled || !field.optional) walk(field.fields, value ?? {}, `${path}.`, errors, context);
      continue;
    }
    if (['list', 'strings', 'images'].includes(field.type)) {
      if (value !== undefined && !Array.isArray(value)) {
        fail('This list is not readable.');
        continue;
      }
      (value ?? []).forEach((item, i) => {
        if (field.type === 'list') walk(field.fields, item, `${path}.${i}.`, errors, context);
        else if (typeof item !== 'string') fail('This list is not readable.');
        else if (field.type === 'images' && !context.imageExists(item))
          fail(`Photo ${i + 1} no longer exists.`);
        else if (unsafe(item)) fail(unsafe(item));
      });
      continue;
    }
    if (isEmpty(value) || (typeof value === 'string' && !value.trim())) {
      if (field.required) fail('Please fill in this field.');
      continue;
    }
    if (field.type === 'boolean') {
      if (typeof value !== 'boolean') fail('Yes or no is expected.');
      continue;
    }
    if (field.type === 'number') {
      if (!Number.isInteger(Number(value))) fail('A whole number is expected.');
      continue;
    }
    if (typeof value !== 'string') {
      fail('Text is expected.');
      continue;
    }
    const problem = unsafe(value);
    if (problem) {
      fail(problem);
      continue;
    }
    const text = value.trim();
    switch (field.type) {
      case 'date': {
        const date = new Date(`${text}T00:00:00Z`);
        if (
          !/^\d{4}-\d\d-\d\d$/.test(text) ||
          Number.isNaN(+date) ||
          date.toISOString().slice(0, 10) !== text
        )
          fail('This date is not valid.');
        else if (field.after && values[field.after] && text < values[field.after])
          fail('The last day is before the first day.');
        break;
      }
      case 'email':
        if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(text)) fail('This e-mail address is not valid.');
        break;
      case 'url':
        if (!/^https?:\/\/[^\s]+\.[^\s]+$/i.test(text)) fail('Enter a full address starting with https://');
        break;
      case 'link':
        if (!LINK.test(text))
          fail('Enter a full address starting with https://, or a section such as /#events.');
        break;
      case 'image':
        if (!context.imageExists(text)) fail('This photo no longer exists. Choose another one.');
        break;
      case 'file':
        if (!context.fileExists(text)) fail('This file no longer exists. Choose another one.');
        break;
      case 'select':
        if (!field.options.some((o) => o.value === text)) fail('Choose one of the options.');
        break;
      case 'reference':
        if (!context.entryExists(field.collection, text)) fail('Choose one of the options.');
        break;
    }
    if (field.pattern && !new RegExp(field.pattern).test(text)) fail('This is not the expected format.');
  }
}

/** Every image or PDF path used by a value, at any depth. */
export function mediaPaths(value, out = new Set()) {
  if (typeof value === 'string') {
    if (/^\/src\/assets\/uploads\/.+/.test(value)) out.add(value.slice(1));
    else if (/^\/files\/[^/]+$/.test(value)) out.add(`public${value}`);
  } else if (value && typeof value === 'object') Object.values(value).forEach((v) => mediaPaths(v, out));
  return out;
}

/** Field-by-field differences, in words an editor understands. */
export function diffEntries(def, before, after) {
  const changes = [];
  const compare = (fields, a, b, labels) => {
    for (const field of fields) {
      const x = a?.[field.name];
      const y = b?.[field.name];
      const label = [...labels, field.label];
      if (field.type === 'object') compare(field.fields, x, y, label);
      else if (field.type === 'list') {
        for (let i = 0; i < Math.max(x?.length ?? 0, y?.length ?? 0); i++)
          compare(field.fields, x?.[i], y?.[i], [...label, `${field.singular ?? 'item'} ${i + 1}`]);
      } else {
        const p = printable(field, x);
        const q = printable(field, y);
        if (p !== q) changes.push({ label: label.join(' › '), type: field.type, before: p, after: q });
      }
    }
  };
  compare(def.fields, before, after, []);
  return changes;
}

function printable(field, value) {
  if (Array.isArray(value)) return value.join('\n');
  if (field.type === 'boolean') return (value ?? field.default) ? 'Yes' : 'No';
  if (isEmpty(value)) return '';
  return String(value).trim();
}
