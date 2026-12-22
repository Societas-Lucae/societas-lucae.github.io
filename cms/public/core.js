import { createContext, html, useContext, useEffect, useRef, useState } from './vendor/preact.js';

export { html };
export const App = createContext(null);
export const useApp = () => useContext(App);

export class ApiError extends Error {
  constructor(message, status, details) {
    super(message);
    this.status = status;
    this.details = details ?? {};
  }
}

let onSignedOut = () => {};
export const setSignedOut = (fn) => (onSignedOut = fn);

export async function api(method, route, body) {
  const raw = body instanceof Blob;
  let res;
  try {
    res = await fetch(`/admin/api${route}`, {
      method,
      headers:
        body === undefined ? {} : { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('No connection to the server. Check your internet connection.', 0);
  }
  const value = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !['/login', '/me'].includes(route)) onSignedOut();
    throw new ApiError(
      value.error ?? 'The server did not answer. Try again in a moment.',
      res.status,
      value.details
    );
  }
  return value;
}

export const enc = encodeURIComponent;
export const go = (hash) => (location.hash = hash);
export const thumb = (path, w = 480) => `/admin/api/thumb?w=${w}&path=${enc(path)}`;
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const dateTime = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
const day = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});
export const when = (value) => dateTime.format(new Date(value));
export const human = (value) => (/^\d{4}-\d\d-\d\d$/.test(value) ? day.format(new Date(value)) : value);

/** Waits for a server operation (preview, publication). */
export async function follow(job, onStep = () => {}) {
  for (let failures = 0; ;) {
    if (job.state === 'done') return job.result;
    if (job.state === 'failed') throw new ApiError(job.error, 422, job.details);
    onStep(job.step);
    await new Promise((r) => setTimeout(r, 900));
    try {
      job = await api('GET', `/job?id=${job.id}`);
      failures = 0;
    } catch (error) {
      if (error.status || ++failures > 20) throw error;
    }
  }
}

export function useLoad(load, deps) {
  const [state, setState] = useState({ loading: true });
  const reload = () => {
    let current = true;
    load().then(
      (value) => current && setState({ value }),
      (error) => current && setState({ error })
    );
    return () => (current = false);
  };
  useEffect(() => {
    setState({ loading: true });
    return reload();
  }, deps);
  return { ...state, reload };
}

export function Loaded({ state, children }) {
  if (state.error) return html`<p class="notice bad" role="alert">${state.error.message}</p>`;
  if (state.loading) return html`<p class="muted" role="status">Loading…</p>`;
  return children(state.value);
}

export function Dialog({ title, onClose, children, wide }) {
  const ref = useRef();
  useEffect(() => {
    ref.current.showModal();
    return () => ref.current?.close();
  }, []);
  return html`<dialog
    ref=${ref}
    class=${wide ? 'wide' : ''}
    aria-label=${title}
    onCancel=${(e) => {
      e.preventDefault();
      onClose?.();
    }}
  >
    <header>
      <h2>${title}</h2>
      ${onClose && html`<button class="plain" onClick=${onClose} aria-label="Close">Close</button>`}
    </header>
    ${children}
  </dialog>`;
}

export function Changes({ changes }) {
  const picture = (c) => ['image', 'images'].includes(c.type);
  const side = (c, text) =>
    !text
      ? html`<span class="muted">empty</span>`
      : picture(c)
        ? text
            .split('\n')
            .map((p) => html`<img src=${thumb(p, 160)} alt=${p.split('/').pop()} loading="lazy" />`)
        : human(text);
  return html`<dl class="changes">
    ${changes.map(
      (c) =>
        html`<div>
          <dt>${c.label}</dt>
          <dd class="before"><span class="sr">Before: </span>${side(c, c.before)}</dd>
          <dd class="after"><span class="sr">After: </span>${side(c, c.after)}</dd>
        </div>`
    )}
  </dl>`;
}

/** Preview: the tab opens at once (otherwise browsers block it) and waits for the result. */
export async function openPreview(prepare) {
  const tab = window.open('/admin#/preview/wait', '_blank');
  try {
    const keys = await prepare();
    const job = await api('POST', '/preview', { keys });
    if (tab) tab.location.replace(`/admin#/preview/${job.id}`);
    else go(`/preview/${job.id}`);
  } catch (error) {
    tab?.close();
    throw error;
  }
}
