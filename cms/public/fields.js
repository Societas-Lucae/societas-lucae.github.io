import Cropper from './vendor/cropper.js';
import { useContext, useEffect, useRef, useState, createContext } from './vendor/preact.js';
import { api, Dialog, enc, html, Loaded, plural, thumb, useLoad } from './core.js';

export const Form = createContext({ errors: {}, references: {}, disabled: false });

export function defaults(fields) {
  const out = {};
  for (const f of fields) {
    if (f.default !== undefined) out[f.name] = f.default;
    else if (f.type === 'object') out[f.name] = defaults(f.fields);
    else if (['list', 'images', 'strings'].includes(f.type)) out[f.name] = [];
  }
  return out;
}

export function Fields({ fields, value, onChange, path = '' }) {
  const set = (name) => (next) =>
    onChange((old) => ({ ...old, [name]: typeof next === 'function' ? next(old?.[name]) : next }));
  return html`<div class="fields">
    ${fields.map(
      (f) =>
        html`<${Field}
          key=${f.name}
          field=${f}
          path=${path + f.name}
          value=${value?.[f.name]}
          onChange=${set(f.name)}
        />`
    )}
  </div>`;
}

const INPUTS = {
  string: Line,
  email: Line,
  url: Line,
  link: LinkInput,
  date: Line,
  number: Line,
  text: Area,
  markdown: Markdown,
  select: Select,
  reference: Select,
  image: ImageInput,
  images: Gallery,
  file: FileInput,
  list: List,
  strings: Strings,
};

function Field({ field, path, value, onChange }) {
  const { errors, disabled } = useContext(Form);
  const id = `f-${path}`;
  const error = errors[path];
  if (field.type === 'boolean')
    return html`<div class="field" id=${`${id}-box`}>
      <label class="check"
        ><input
          type="checkbox"
          disabled=${disabled}
          checked=${value ?? field.default}
          onChange=${(e) => onChange(e.target.checked)}
        />
        ${field.label}</label
      >
    </div>`;
  if (field.type === 'object')
    return html`<fieldset class="group">
      <legend>${field.label}</legend>
      <${Fields} fields=${field.fields} value=${value} onChange=${onChange} path=${`${path}.`} />
    </fieldset>`;
  const Input = INPUTS[field.type] ?? Line;
  const group = ['list', 'images', 'strings', 'image', 'file'].includes(field.type);
  const optional = !field.required && !group;
  const label = html`${field.label}${optional && html` <span class="optional">optional</span>`}`;
  return html`<div class=${`field ${field.half ? 'half' : ''} ${error ? 'wrong' : ''}`} id=${`${id}-box`}>
    ${group ? html`<div class="label" id=${`${id}-label`}>${label}</div>` : html`<label for=${id}>${label}</label>`}
    <${Input}
      field=${field}
      id=${id}
      path=${path}
      value=${value}
      onChange=${onChange}
      describedby=${error || field.hint ? `${id}-help` : undefined}
    />
    ${
      (error || field.hint) &&
      html`<p id=${`${id}-help`} class=${error ? 'error' : 'hint'}>${error ?? field.hint}</p>`
    }
  </div>`;
}

function Line({ field, id, value, onChange, describedby }) {
  const { disabled, errors } = useContext(Form);
  const type = { date: 'date', number: 'number', email: 'email', url: 'url' }[field.type] ?? 'text';
  return html`<input
    id=${id}
    type=${type}
    class=${['date', 'number'].includes(type) ? 'short' : ''}
    disabled=${disabled}
    value=${value ?? ''}
    aria-describedby=${describedby}
    aria-invalid=${Boolean(errors[id.slice(2)])}
    onInput=${(e) => onChange(type === 'number' && e.target.value !== '' ? Number(e.target.value) : e.target.value)}
  />`;
}

function LinkInput(props) {
  const { disabled } = useContext(Form);
  return html`<div class="with-button">
    <${Line} ...${props} />
    ${props.field.upload && !disabled && html`<${UploadPdf} label="Upload a PDF" onDone=${props.onChange} />`}
  </div>`;
}

function useGrow(value) {
  const ref = useRef();
  useEffect(() => {
    const el = ref.current;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [value]);
  return ref;
}

function Area({ id, value, onChange, describedby }) {
  const { disabled } = useContext(Form);
  const ref = useGrow(value);
  return html`<textarea
    id=${id}
    ref=${ref}
    rows="3"
    disabled=${disabled}
    value=${value ?? ''}
    aria-describedby=${describedby}
    onInput=${(e) => onChange(e.target.value)}
  />`;
}

function Markdown({ id, value, onChange, describedby }) {
  const { disabled } = useContext(Form);
  const ref = useGrow(value);
  const wrap = (before, after, sample) => {
    const el = ref.current;
    const [a, b] = [el.selectionStart, el.selectionEnd];
    const text = el.value;
    const picked = text.slice(a, b) || sample;
    onChange(text.slice(0, a) + before + picked + after + text.slice(b));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(a + before.length, a + before.length + picked.length);
    });
  };
  const list = () => {
    const el = ref.current;
    const start = el.value.lastIndexOf('\n', el.selectionStart - 1) + 1;
    const end = Math.max(el.selectionEnd, start);
    const lines = el.value
      .slice(start, end)
      .split('\n')
      .map((l) => (l.startsWith('- ') ? l : `- ${l}`));
    onChange(el.value.slice(0, start) + lines.join('\n') + el.value.slice(end));
  };
  const addLink = () => {
    const url = prompt('Address of the link (https://…)');
    if (url) wrap('[', `](${url.trim()})`, 'text of the link');
  };
  return html`<div class="markdown">
    ${
      !disabled &&
      html`<div class="toolbar" role="toolbar" aria-label="Text formatting">
        <button type="button" onClick=${() => wrap('**', '**', 'bold text')}><b>Bold</b></button>
        <button type="button" onClick=${() => wrap('*', '*', 'italic text')}><i>Italic</i></button>
        <button type="button" onClick=${addLink}>Link</button>
        <button type="button" onClick=${list}>List</button>
        <span>Leave an empty line between two paragraphs.</span>
      </div>`
    }
    <textarea
      id=${id}
      ref=${ref}
      rows="6"
      disabled=${disabled}
      value=${value ?? ''}
      aria-describedby=${describedby}
      onInput=${(e) => onChange(e.target.value)}
    />
  </div>`;
}

function Select({ field, id, value, onChange, describedby }) {
  const { references, disabled } = useContext(Form);
  const options =
    field.type === 'reference'
      ? (references[field.collection] ?? []).map((e) => ({ value: e.slug, label: e.title }))
      : field.options;
  return html`<select
    id=${id}
    disabled=${disabled}
    aria-describedby=${describedby}
    onChange=${(e) => onChange(e.target.value)}
  >
    ${!options.some((o) => o.value === value) && html`<option value="" selected>Choose…</option>`}
    ${options.map((o) => html`<option value=${o.value} selected=${o.value === value}>${o.label}</option>`)}
  </select>`;
}

function Strings({ field, value = [], onChange }) {
  const { disabled } = useContext(Form);
  return html`<div class="strings">
    ${value.map(
      (text, i) =>
        html`<div class="with-button">
          <input
            aria-label=${`${field.singular ?? 'Item'} ${i + 1}`}
            value=${text}
            disabled=${disabled}
            onInput=${(e) => onChange(value.map((v, j) => (j === i ? e.target.value : v)))}
          />
          ${
            !disabled &&
            html`<button
              type="button"
              class="plain"
              onClick=${() => onChange(value.filter((_, j) => j !== i))}
            >
              Remove
            </button>`
          }
        </div>`
    )}
    ${
      !disabled &&
      html`<button type="button" class="small" onClick=${() => onChange([...value, ''])}>
        Add a ${field.singular ?? 'line'}
      </button>`
    }
  </div>`;
}

const move = (list, from, to) => {
  const next = [...list];
  next.splice(to, 0, next.splice(from, 1)[0]);
  return next;
};

function List({ field, value, onChange, path }) {
  const { disabled, errors } = useContext(Form);
  const items = value ?? [];
  const [open, setOpen] = useState(null);
  const title = (item, i) => {
    const text = field.fields
      .map((f) => item?.[f.name])
      .find((v) => typeof v === 'string' && v && !v.startsWith('/src/'));
    return text || `New ${field.singular}`;
  };
  const change = (i) => (next) =>
    onChange((old) =>
      (old ?? []).map((v, j) => (j === i ? (typeof next === 'function' ? next(v) : next) : v))
    );
  const wrong = (i) => Object.keys(errors).some((p) => p.startsWith(`${path}.${i}.`));
  return html`<div class="list">
    ${items.map((item, i) => {
      const shown = open === i || wrong(i);
      return html`<section class=${shown ? 'item open' : 'item'}>
        <header>
          <button
            type="button"
            class="item-title"
            aria-expanded=${shown}
            onClick=${() => setOpen(shown ? null : i)}
          >
            ${title(item, i)}
          </button>
          ${
            !disabled &&
            html`<span class="item-tools">
              <button
                type="button"
                class="plain"
                disabled=${i === 0}
                aria-label="Move up"
                title="Move up"
                onClick=${() => {
                  onChange(move(items, i, i - 1));
                  setOpen(null);
                }}
              >
                ↑
              </button>
              <button
                type="button"
                class="plain"
                disabled=${i === items.length - 1}
                aria-label="Move down"
                title="Move down"
                onClick=${() => {
                  onChange(move(items, i, i + 1));
                  setOpen(null);
                }}
              >
                ↓
              </button>
              <button
                type="button"
                class="plain danger"
                onClick=${() => {
                  onChange(items.filter((_, j) => j !== i));
                  setOpen(null);
                }}
              >
                Remove
              </button>
            </span>`
          }
        </header>
        ${
          shown &&
          html`<${Fields}
            fields=${field.fields}
            value=${item}
            onChange=${change(i)}
            path=${`${path}.${i}.`}
          />`
        }
      </section>`;
    })}
    ${
      !disabled &&
      html`<button
        type="button"
        class="small"
        onClick=${() => {
          onChange([...items, defaults(field.fields)]);
          setOpen(items.length);
        }}
      >
        Add a ${field.singular}
      </button>`
    }
  </div>`;
}

// ---------------------------------------------------------------------------
// Photos and files
// ---------------------------------------------------------------------------

const PHOTO_TYPES = 'image/jpeg,image/png,image/webp,image/avif';

/** Phones produce very large photos: they are reduced in the browser before being sent. */
async function reduce(file) {
  if (file.size < 1_500_000) return file;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/webp', 0.92));
    return blob && blob.size < file.size ? blob : file;
  } catch {
    return file;
  }
}

async function send(blob, name, folder) {
  const { path } = await api('POST', `/media?folder=${folder}&name=${enc(name)}`, blob.slice(0, blob.size));
  return path;
}

const photosOf = (list) => [...list].filter((f) => f.type.startsWith('image/') && f.type !== 'image/svg+xml');

function Drop({ onFiles, children, className = '' }) {
  const [over, setOver] = useState(false);
  const { disabled } = useContext(Form);
  if (disabled) return html`<div class=${className}>${children}</div>`;
  const isFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  return html`<div
    class=${`drop ${className} ${over ? 'over' : ''}`}
    onDragOver=${(e) => {
      if (!isFiles(e)) return;
      e.preventDefault();
      setOver(true);
    }}
    onDragLeave=${(e) => !e.currentTarget.contains(e.relatedTarget) && setOver(false)}
    onDrop=${(e) => {
      if (!isFiles(e)) return;
      e.preventDefault();
      setOver(false);
      onFiles(photosOf(e.dataTransfer.files));
    }}
  >
    ${children}
  </div>`;
}

function PickPhotos({ multiple, label, onFiles, className = 'button' }) {
  return html`<label class=${className}
    >${label}<input
      type="file"
      class="sr"
      accept=${PHOTO_TYPES}
      multiple=${multiple}
      onChange=${(e) => {
        const files = photosOf(e.target.files);
        e.target.value = '';
        if (files.length) onFiles(files);
      }}
  /></label>`;
}

const RATIOS = [
  ['Free', NaN],
  ['Portrait', 3 / 4],
  ['Square', 1],
  ['Landscape', 4 / 3],
  ['Wide', 16 / 9],
];

function CropDialog({ source, name, folder, onDone, onClose }) {
  const image = useRef();
  const cropper = useRef();
  const [ratio, setRatio] = useState('Free');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const url = typeof source === 'string' ? source : URL.createObjectURL(source);
    const el = image.current;
    el.onload = () => {
      cropper.current ??= new Cropper(el, {
        viewMode: 1,
        autoCropArea: 1,
        background: false,
        checkCrossOrigin: false,
        checkOrientation: false,
      });
    };
    el.onerror = () => setError('This photo cannot be read. Please use a JPEG, PNG or WebP file.');
    el.src = url;
    return () => {
      cropper.current?.destroy();
      if (typeof source !== 'string') URL.revokeObjectURL(url);
    };
  }, []);
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const canvas = cropper.current.getCroppedCanvas({
        maxWidth: 2400,
        maxHeight: 2400,
        imageSmoothingQuality: 'high',
      });
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/webp', 0.92));
      onDone(await send(blob, name, folder));
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return html`<${Dialog} title="Crop the photo" onClose=${busy ? undefined : onClose} wide>
    <div class="crop-tools">
      ${RATIOS.map(
        ([label, value]) =>
          html`<button
            type="button"
            class="small"
            aria-pressed=${ratio === label}
            onClick=${() => {
              setRatio(label);
              cropper.current?.setAspectRatio(value);
            }}
          >
            ${label}
          </button>`
      )}
      <button type="button" class="small" onClick=${() => cropper.current?.rotate(90)}>Rotate</button>
    </div>
    <div class="crop"><img ref=${image} alt="" /></div>
    ${error && html`<p class="notice bad" role="alert">${error}</p>`}
    <footer>
      <button type="button" class="plain" disabled=${busy} onClick=${onClose}>Cancel</button>
      <button type="button" class="primary" disabled=${busy} onClick=${save}>${busy ? 'Sending…' : 'Use this photo'}</button>
    </footer>
  </${Dialog}>`;
}

function LibraryDialog({ multiple, onDone, onClose }) {
  const state = useLoad(() => api('GET', '/media'), []);
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState([]);
  const toggle = (path) =>
    multiple
      ? setPicked((p) => (p.includes(path) ? p.filter((x) => x !== path) : [...p, path]))
      : onDone([path]);
  return html`<${Dialog} title="Photos of the site" onClose=${onClose} wide>
    <input type="search" placeholder="Search by file name" aria-label="Search" value=${search} onInput=${(e) => setSearch(e.target.value)} />
    <div class="library">
      <${Loaded} state=${state}>
        ${(items) =>
          items
            .filter((m) => m.image && m.path.toLowerCase().includes(search.toLowerCase()))
            .map(
              (m) =>
                html`<button
                  type="button"
                  class="photo"
                  aria-pressed=${picked.includes(m.path)}
                  onClick=${() => toggle(m.path)}
                >
                  <img src=${thumb(m.path, 160)} alt="" loading="lazy" /><span
                    >${m.path.split('/').pop()}</span
                  >
                </button>`
            )}
      </${Loaded}>
    </div>
    ${
      multiple &&
      html`<footer>
        <button type="button" class="primary" disabled=${!picked.length} onClick=${() => onDone(picked)}>
          Add ${plural(picked.length, 'photo')}
        </button>
      </footer>`
    }
  </${Dialog}>`;
}

function ImageInput({ field, value, onChange }) {
  const { disabled } = useContext(Form);
  const [crop, setCrop] = useState(null);
  const [library, setLibrary] = useState(false);
  const pick = ([file]) => file && setCrop({ source: file, name: file.name });
  return html`<${Drop} onFiles=${pick} className="image-input">
    ${
      value
        ? html`<img src=${thumb(value)} alt="Current photo" />`
        : html`<div class="no-photo">${disabled ? 'No photo' : 'Drop a photo here'}</div>`
    }
    ${
      !disabled &&
      html`<div class="image-tools">
        <${PickPhotos} label=${value ? 'Replace' : 'Choose a photo'} onFiles=${pick} />
        <button type="button" onClick=${() => setLibrary(true)}>Photos of the site</button>
        ${
          value &&
          html`<button
            type="button"
            onClick=${() => setCrop({ source: thumb(value, 1600), name: value.split('/').pop() })}
          >
            Crop
          </button>`
        }
        ${value && !field.required && html`<button type="button" class="plain danger" onClick=${() => onChange('')}>Remove</button>`}
      </div>`
    }
    ${
      crop &&
      html`<${CropDialog}
        ...${crop}
        folder=${field.folder}
        onClose=${() => setCrop(null)}
        onDone=${(path) => {
          setCrop(null);
          onChange(path);
        }}
      />`
    }
    ${
      library &&
      html`<${LibraryDialog}
        onClose=${() => setLibrary(false)}
        onDone=${([path]) => {
          setLibrary(false);
          onChange(path);
        }}
      />`
    }
  </${Drop}>`;
}

function Gallery({ field, value, onChange }) {
  const { disabled } = useContext(Form);
  const photos = value ?? [];
  const [sending, setSending] = useState(null);
  const [errors, setErrors] = useState([]);
  const [library, setLibrary] = useState(false);
  const [crop, setCrop] = useState(null);
  const dragged = useRef(null);
  const add = async (files) => {
    setErrors([]);
    for (const [i, file] of files.entries()) {
      setSending(`Sending photo ${i + 1} of ${files.length}…`);
      try {
        const path = await send(await reduce(file), file.name, field.folder);
        onChange((old) => [...(old ?? []), path]);
      } catch (e) {
        setErrors((list) => [...list, `${file.name}: ${e.message}`]);
      }
    }
    setSending(null);
  };
  return html`<${Drop} onFiles=${add} className="gallery-input">
    <div class="gallery">
      ${photos.map(
        (path, i) =>
          html`<figure
            key=${path + i}
            draggable=${!disabled}
            onDragStart=${() => (dragged.current = i)}
            onDragOver=${(e) => dragged.current !== null && e.preventDefault()}
            onDrop=${() => {
              if (dragged.current !== null) onChange(move(photos, dragged.current, i));
              dragged.current = null;
            }}
            onDragEnd=${() => (dragged.current = null)}
          >
            <img src=${thumb(path)} alt=${`Photo ${i + 1}`} loading="lazy" />
            ${
              !disabled &&
              html`<figcaption>
                <button
                  type="button"
                  class="plain"
                  disabled=${i === 0}
                  aria-label="Move to the left"
                  title="Move to the left"
                  onClick=${() => onChange(move(photos, i, i - 1))}
                >
                  ←
                </button>
                <button
                  type="button"
                  class="plain"
                  disabled=${i === photos.length - 1}
                  aria-label="Move to the right"
                  title="Move to the right"
                  onClick=${() => onChange(move(photos, i, i + 1))}
                >
                  →
                </button>
                <button type="button" class="plain" onClick=${() => setCrop(i)}>Crop</button>
                <button
                  type="button"
                  class="plain danger"
                  onClick=${() => onChange(photos.filter((_, j) => j !== i))}
                >
                  Remove
                </button>
              </figcaption>`
            }
          </figure>`
      )}
    </div>
    ${errors.map((e) => html`<p class="error" role="alert">${e}</p>`)}
    ${
      !disabled &&
      html`<div class="image-tools">
        ${sending ? html`<span role="status">${sending}</span>` : html`<${PickPhotos} multiple label="Add photos" onFiles=${add} />`}
        <button type="button" onClick=${() => setLibrary(true)}>Photos of the site</button>
        <span class="muted desktop">or drop them here; drag a photo to change the order</span>
      </div>`
    }
    ${
      library &&
      html`<${LibraryDialog}
        multiple
        onClose=${() => setLibrary(false)}
        onDone=${(paths) => {
          setLibrary(false);
          onChange([...photos, ...paths]);
        }}
      />`
    }
    ${
      crop !== null &&
      html`<${CropDialog}
        source=${thumb(photos[crop], 1600)}
        name=${photos[crop].split('/').pop()}
        folder=${field.folder}
        onClose=${() => setCrop(null)}
        onDone=${(path) => {
          onChange(photos.map((p, i) => (i === crop ? path : p)));
          setCrop(null);
        }}
      />`
    }
  </${Drop}>`;
}

function UploadPdf({ label, onDone }) {
  const [state, setState] = useState({});
  return html`<label class=${`button ${state.busy ? 'busy' : ''}`}
      >${state.busy ? 'Sending…' : label}<input
        type="file"
        class="sr"
        accept="application/pdf"
        disabled=${state.busy}
        onChange=${async (e) => {
          const [file] = e.target.files;
          e.target.value = '';
          if (!file) return;
          setState({ busy: true });
          try {
            const { path } = await api(
              'POST',
              `/media?kind=file&name=${enc(file.name)}`,
              file.slice(0, file.size)
            );
            onDone(path);
            setState({});
          } catch (error) {
            setState({ error: error.message });
          }
        }}
    /></label>
    ${state.error && html`<p class="error" role="alert">${state.error}</p>`}`;
}

function FileInput({ value, onChange }) {
  const { disabled } = useContext(Form);
  return html`<div class="image-tools">
    <span>${value ? value.split('/').pop() : 'No file'}</span>
    ${!disabled && html`<${UploadPdf} label=${value ? 'Replace' : 'Choose a PDF'} onDone=${onChange} />`}
    ${!disabled && value && html`<button type="button" class="plain danger" onClick=${() => onChange('')}>Remove</button>`}
  </div>`;
}
