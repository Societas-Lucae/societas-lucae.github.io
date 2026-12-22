import { render, useCallback, useEffect, useRef, useState } from './vendor/preact.js';
import {
  api,
  ApiError,
  App,
  Changes,
  Dialog,
  enc,
  follow,
  go,
  html,
  human,
  Loaded,
  openPreview,
  plural,
  setSignedOut,
  thumb,
  useApp,
  useLoad,
  when,
} from './core.js';
import { defaults, Fields, Form } from './fields.js';

// ---------------------------------------------------------------------------
// Signing in
// ---------------------------------------------------------------------------

function Entrance({ title, children }) {
  return html`<main class="entrance">
    <img src="/admin/favicon.svg" alt="" width="48" height="48" />
    <h1>${title}</h1>
    ${children}
  </main>`;
}

function useSubmit(action) {
  const [state, setState] = useState({});
  const submit = async (e) => {
    e.preventDefault();
    const values = Object.fromEntries(new FormData(e.currentTarget));
    setState({ busy: true });
    try {
      setState({ done: true, value: await action(values) });
    } catch (error) {
      setState({ error: error.message });
    }
  };
  return [state, submit];
}

const Problem = ({ text }) => text && html`<p class="notice bad" role="alert">${text}</p>`;

function SignIn({ onUser }) {
  const [state, submit] = useSubmit(async (v) => onUser((await api('POST', '/login', v)).user));
  return html`<${Entrance} title="Societas Lucae website">
    <form onSubmit=${submit}>
      <label for="email">E-mail</label>
      <input id="email" name="email" type="email" autocomplete="username" required autofocus />
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required />
      <${Problem} text=${state.error} />
      <button class="primary" disabled=${state.busy}>${state.busy ? 'Signing in…' : 'Sign in'}</button>
      <a href="#/forgot">Forgot your password?</a>
    </form>
  </${Entrance}>`;
}

function Forgot() {
  const [state, submit] = useSubmit((v) => api('POST', '/forgot', v));
  return html`<${Entrance} title="Forgot your password?">
    ${
      state.done
        ? html`<p>
              If there is an account with this address, an e-mail with a link is on its way. Check your spam
              folder too.
            </p>
            <a href="#/">Back to sign in</a>`
        : html`<form onSubmit=${submit}>
            <label for="email">E-mail</label>
            <input id="email" name="email" type="email" autocomplete="username" required autofocus />
            <${Problem} text=${state.error} />
            <button class="primary" disabled=${state.busy}>Send me a link</button>
            <a href="#/">Back to sign in</a>
          </form>`
    }
  </${Entrance}>`;
}

function ChoosePassword({ token, onUser }) {
  const info = useLoad(() => api('POST', '/token', { token }), [token]);
  const [state, submit] = useSubmit(async ({ password, again }) => {
    if (password !== again) throw new Error('The two passwords are different.');
    const { user } = await api('POST', '/set-password', { token, password });
    go('/');
    onUser(user);
  });
  return html`<${Entrance} title="Choose your password">
    ${
      info.error
        ? html`<${Problem} text=${info.error.message} /><a href="#/forgot">Ask for a new link</a>`
        : html`<${Loaded} state=${info}>
          ${(account) =>
            html`<form onSubmit=${submit}>
              <p>Hello ${account.name}. You will sign in with <b>${account.email}</b>.</p>
              <input type="hidden" autocomplete="username" value=${account.email} />
              <label for="password">New password</label>
              <input
                id="password"
                name="password"
                type="password"
                autocomplete="new-password"
                minlength="12"
                required
                autofocus
              />
              <p class="hint">At least 12 characters. Three or four unrelated words work well.</p>
              <label for="again">The same password again</label>
              <input id="again" name="again" type="password" autocomplete="new-password" required />
              <${Problem} text=${state.error} />
              <button class="primary" disabled=${state.busy}>Save and sign in</button>
            </form>`}
        </${Loaded}>`
    }
  </${Entrance}>`;
}

// ---------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------

/** One dialog for the whole publication: progress, problems, then the site going online. */
function Publish({ keys, page, onClose, onProblems }) {
  const { refresh, siteUrl } = useApp();
  const [state, setState] = useState({ step: 'Preparing' });
  const start = async (force) => {
    setState({ step: 'Preparing' });
    try {
      const { sha } = await follow(await api('POST', '/publish', { keys, force }), (step) =>
        setState({ step })
      );
      refresh();
      if (!sha) return setState({ done: true, live: true, same: true });
      setState({ done: true });
      for (let i = 0; i < 200; i++) {
        await new Promise((r) => setTimeout(r, 5000));
        const status = await api('GET', '/status').catch(() => ({}));
        if (status.live) return setState({ done: true, live: true });
        if (status.late) return setState({ done: true, late: true });
      }
    } catch (error) {
      if (error.details?.problems && onProblems) return onProblems(error);
      setState({ error });
    }
  };
  useEffect(() => void start(false), []);
  const busy = !state.done && !state.error;
  const close = () => onClose(Boolean(state.done));
  return html`<${Dialog} title=${state.done ? 'Published' : 'Publishing'} onClose=${busy ? undefined : close}>
    ${busy && html`<p role="status" class="progress">${state.step}…</p>`}
    ${
      state.error &&
      html`<${Problem} text=${state.error.message} /> ${state.error.details?.problems?.map(
          (p) =>
            html`<p>
              <a href=${`#/e/${p.key}`} onClick=${close}>${p.title}</a>:
              ${p.errors.map((e) => `${e.label} (${e.message})`).join(' ')}
            </p>`
        )}
        ${
          state.error.details?.conflict &&
          html`<p>
              You can publish your version, which replaces the one on the site, or close this window and
              discard your draft.
            </p>
            <footer><button class="primary" onClick=${() => start(true)}>Publish my version</button></footer>`
        }`
    }
    ${
      state.done &&
      html`<p role="status" class=${state.live ? 'notice good' : 'progress'}>
          ${
            state.same
              ? 'The site already had exactly this content.'
              : state.live
                ? 'Your changes are online.'
                : state.late
                  ? 'Your changes are saved, but the site is taking longer than usual to update. If nothing has changed in an hour, contact Orqeo.'
                  : 'Your changes are saved. The site is being updated, which takes about two minutes. You can close this window.'
          }
        </p>
        <footer>
          ${state.live && html`<a class="button" href=${siteUrl + page} target="_blank" rel="noopener">See the page</a>`}
          <button class="primary" onClick=${close}>Close</button>
        </footer>`
    }
  </${Dialog}>`;
}

function PreviewTab({ id }) {
  const [state, setState] = useState({ step: 'Preparing' });
  useEffect(() => {
    if (id === 'wait') return;
    api('GET', `/job?id=${id}`)
      .then((job) => follow(job, (step) => setState({ step })))
      .then(({ url }) => location.replace(url))
      .catch((error) => setState({ error }));
  }, [id]);
  return html`<${Entrance} title="Preview">
    ${
      state.error
        ? html`<${Problem} text=${state.error.message} />
            ${state.error.details?.problems?.map((p) => html`<p>${p.title}: ${p.errors.map((e) => `${e.label}: ${e.message}`).join(' ')}</p>`)}
            <p>Close this tab to go back to your draft.</p>`
        : html`<p role="status" class="progress">${state.step}…</p>
            <p class="muted">The whole site is generated with your changes. It takes about ten seconds.</p>`
    }
  </${Entrance}>`;
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

const STATES = { new: 'Not published yet', changed: 'Unpublished changes', deleted: 'To be deleted' };

function Collection({ def }) {
  const state = useLoad(() => api('GET', `/list?collection=${def.name}`), [def.name]);
  const groupDef = def.filter && def.fields.find((f) => f.name === def.filter);
  const groups = useLoad(
    () => (groupDef ? api('GET', `/list?collection=${groupDef.collection}`) : Promise.resolve([])),
    [def.name]
  );
  const [search, setSearch] = useState('');
  const [group, setGroup] = useState('');
  const groupName = (slug) => groups.value?.find((g) => g.slug === slug)?.title;
  const matches = (item) =>
    (!group || item.group === group) &&
    `${item.title} ${item.subtitle.join(' ')}`.toLowerCase().includes(search.trim().toLowerCase());
  return html`<div class="page-head">
      <h1>${def.label}</h1>
      ${!def.fixed && html`<a class="button primary" href=${`#/new/${def.name}`}>Add ${/^[aeiou]/.test(def.singular) ? 'an' : 'a'} ${def.singular}</a>`}
    </div>
    <${Loaded} state=${state}>
      ${(items) =>
        html`${
            items.length > 5 &&
            html`<div class="filters">
              <input
                type="search"
                placeholder="Search"
                aria-label="Search"
                value=${search}
                onInput=${(e) => setSearch(e.target.value)}
              />
              ${
                groups.value?.length > 0 &&
                html`<select aria-label=${groupDef.label} onChange=${(e) => setGroup(e.target.value)}>
                  <option value="">All categories</option>
                  ${groups.value.map((g) => html`<option value=${g.slug}>${g.title}</option>`)}
                </select>`
              }
            </div>`
          }
          <ul class="rows">
            ${items.filter(matches).map(
              (item) =>
                html`<li key=${item.key}>
                  <a href=${`#/e/${item.key}`}>
                    ${def.thumbnail && html`<span class="pic">${item.thumbnail && html`<img src=${thumb(item.thumbnail, 160)} alt="" loading="lazy" />`}</span>`}
                    <span class="main">
                      <b>${item.title}</b>
                      <span class="muted"
                        >${[...item.subtitle.map(human), groupName(item.group)].filter(Boolean).join(', ')}</span
                      >
                    </span>
                    <span class="state">
                      ${item.state !== 'published' && html`<span class="draft">${STATES[item.state]}</span>`}
                      ${item.hidden && html`<span class="muted">Hidden on the site</span>`}
                    </span>
                  </a>
                </li>`
            )}
          </ul>
          ${!items.some(matches) && html`<p class="muted">Nothing found.</p>`}`}
    </${Loaded}>`;
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

function references(def) {
  const names = def.fields.filter((f) => f.type === 'reference').map((f) => f.collection);
  return Promise.all(names.map((n) => api('GET', `/list?collection=${n}`))).then((lists) =>
    Object.fromEntries(names.map((n, i) => [n, lists[i].filter((e) => e.state !== 'deleted')]))
  );
}

function EditorLoader({ def, entryKey, copyOf }) {
  const state = useLoad(async () => {
    const refs = await references(def);
    if (entryKey) return { refs, entry: await api('GET', `/entry?key=${enc(entryKey)}`) };
    const base = defaults(def.fields);
    if (!copyOf) return { refs, entry: { key: null, data: base, published: null } };
    const { data } = await api('GET', `/entry?key=${enc(copyOf)}`);
    return {
      refs,
      entry: { key: null, data: { ...data, title: `${data.title} (copy)` }, published: null },
      dirty: true,
    };
  }, [def.name, entryKey, copyOf]);
  return html`<${Loaded} state=${state}>
    ${({ refs, entry, dirty }) => html`<${Editor} def=${def} refs=${refs} initial=${entry} dirty=${dirty} reload=${state.reload} />`}
  </${Loaded}>`;
}

function Editor({ def, refs, initial, dirty, reload }) {
  const { refresh, siteUrl } = useApp();
  const [entry, setEntry] = useState(initial);
  const [data, setData] = useState(initial.data);
  const [save, setSave] = useState({});
  const [errors, setErrors] = useState({});
  const [dialog, setDialog] = useState(null);
  const [problem, setProblem] = useState('');
  const [remount, setRemount] = useState(0);
  // The latest values, readable from timers and from the save queue.
  const now = useRef({
    data: initial.data,
    saved: dirty ? null : initial.data,
    entry: initial,
    queue: Promise.resolve(),
  });

  const flush = useCallback(() => {
    const s = now.current;
    s.queue = s.queue
      .catch(() => {})
      .then(async () => {
        if (s.data === s.saved) return s.entry;
        const sending = s.data;
        setSave({ text: 'Saving…' });
        try {
          const next = s.entry.key
            ? await api('PUT', `/entry?key=${enc(s.entry.key)}`, {
                data: sending,
                version: s.entry.draft?.version ?? 0,
              })
            : await api('POST', '/entry', { collection: def.name, data: sending });
          s.saved = sending;
          if (next.key !== s.entry.key && !s.gone) history.replaceState(null, '', `#/e/${next.key}`);
          s.entry = next;
          setEntry(next);
          setSave({ text: next.draft ? `Draft saved at ${new Date().toTimeString().slice(0, 5)}` : '' });
          refresh();
          return next;
        } catch (error) {
          setSave({ text: `Not saved: ${error.message}`, bad: true });
          throw error;
        }
      });
    return s.queue;
  }, []);

  useEffect(() => {
    now.current.data = data;
    if (data === now.current.saved) return;
    setSave({ text: 'Unsaved changes' });
    const timer = setTimeout(() => flush().catch(() => {}), 2000);
    return () => clearTimeout(timer);
  }, [data]);

  useEffect(() => {
    const warn = (e) => {
      if (now.current.data !== now.current.saved) e.preventDefault();
    };
    addEventListener('beforeunload', warn);
    return () => {
      removeEventListener('beforeunload', warn);
      now.current.gone = true;
      if (now.current.data !== now.current.saved) flush().catch(() => {});
    };
  }, []);

  const change = (next) => {
    setErrors({});
    setProblem('');
    setData(next);
  };
  const showProblems = (error) => {
    const mine = error.details?.problems?.find((p) => p.key === now.current.entry.key);
    const map = Object.fromEntries((mine?.errors ?? []).map((e) => [e.path, e.message]));
    setErrors(map);
    setProblem(
      mine ? `Please check: ${[...new Set(mine.errors.map((e) => e.label))].join(', ')}.` : error.message
    );
    setDialog(null);
    const first = mine?.errors[0]?.path;
    setTimeout(() => {
      const el = first && document.getElementById(`f-${first}-box`);
      el?.closest('details')?.setAttribute('open', '');
      el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 80);
  };
  const attempt = (action) => async () => {
    setProblem('');
    try {
      await action();
    } catch (error) {
      setProblem(error.message);
    }
  };
  const publish = attempt(async () => {
    const saved = await flush();
    if (!saved.draft) return setProblem('There is nothing new to publish.');
    setDialog('publish');
  });
  const preview = attempt(() =>
    openPreview(async () => {
      const saved = await flush();
      if (!saved.draft) {
        throw new ApiError('There is no unpublished change to preview. Use “See the page” instead.');
      }
      return [saved.key];
    })
  );
  const again = async () => {
    const next = await api('GET', `/entry?key=${enc(now.current.entry.key)}`);
    Object.assign(now.current, { data: next.data, saved: next.data, entry: next });
    setEntry(next);
    setData(next.data);
    setSave({});
    setErrors({});
    setRemount((n) => n + 1);
    refresh();
  };
  const discard = attempt(async () => {
    if (!confirm('Discard this draft? The version on the site stays as it is.')) return;
    await now.current.queue.catch(() => {});
    now.current.saved = now.current.data;
    if (now.current.entry.key) await api('DELETE', `/draft?key=${enc(now.current.entry.key)}`);
    refresh();
    if (!now.current.entry.published) return go(`/c/${def.name}`);
    await again();
  });
  const remove = attempt(async () => {
    if (
      !confirm(
        `Delete “${entry.title}” from the site? You will still be able to restore it from the history.`
      )
    )
      return;
    await flush();
    const { discarded } = await api('DELETE', `/entry?key=${enc(now.current.entry.key)}`);
    refresh();
    if (discarded) return go(`/c/${def.name}`);
    await again();
    setDialog('publish');
  });

  const { draft } = entry;
  const deleted = draft?.deleted;
  const sections = def.single && def.fields.every((f) => f.type === 'object');
  const title = def.single ? def.label : data[def.title] || (entry.key ? entry.title : `New ${def.singular}`);
  return html`<div class="editor-head">
      <div>
        ${!def.single && html`<a class="back" href=${`#/c/${def.name}`}>${def.label}</a>`}
        <h1>${title}</h1>
        <p class=${save.bad ? 'error' : 'muted'} role="status">
          ${
            save.text ||
            (draft
              ? `${draft.isNew ? 'Not published yet' : 'Unpublished changes'}, last saved by ${draft.by} on ${when(draft.at)}`
              : entry.key
                ? 'This is the version on the site.'
                : 'Your draft is saved as you type.')
          }
        </p>
      </div>
      <div class="actions">
        ${!deleted && html`<button onClick=${preview}>Preview</button>`}
        <button class="primary" onClick=${publish}>${deleted ? 'Delete from the site' : 'Publish'}</button>
      </div>
    </div>
    ${problem && html`<p class="notice bad" role="alert">${problem}</p>`}
    ${save.bad && html`<p><button onClick=${reload}>Reload this page</button></p>`}
    ${
      draft?.conflict &&
      html`<p class="notice warn">
        The version on the site was changed after this draft was started. Compare them in
        <a href="#/changes">Unpublished changes</a> before you publish.
      </p>`
    }
    ${deleted && html`<p class="notice warn">This ${def.singular} will be removed from the site when you publish. Discard the draft to keep it.</p>`}
    ${!deleted && data.draft && html`<p class="notice warn">This event is hidden: it will not appear on the site or in the preview.</p>`}
    <${Form.Provider} value=${{ errors, references: refs, disabled: deleted }}>
      <div class="editor" key=${remount}>
        ${
          sections
            ? def.fields.map(
                (f) =>
                  html`<details
                    key=${f.name}
                    open=${Object.keys(errors).some((p) => p.startsWith(`${f.name}.`)) || undefined}
                  >
                    <summary>${f.label}</summary>
                    <${Fields}
                      fields=${f.fields}
                      value=${data[f.name]}
                      path=${`${f.name}.`}
                      onChange=${(next) => change((old) => ({ ...old, [f.name]: typeof next === 'function' ? next(old[f.name]) : next }))}
                    />
                  </details>`
              )
            : html`<${Fields} fields=${def.fields} value=${data} onChange=${change} />`
        }
      </div>
    </${Form.Provider}>
    <div class="editor-foot">
      ${entry.published && !data.draft && html`<a href=${siteUrl + entry.url} target="_blank" rel="noopener">See the page on the site</a>`}
      ${entry.published && html`<a href=${`#/history/${entry.key}`}>History</a>`}
      ${entry.key && !def.single && !def.fixed && !deleted && html`<a href=${`#/copy/${entry.key}`}>Duplicate</a>`}
      ${draft && html`<button class="plain" onClick=${discard}>Discard the draft</button>`}
      ${entry.published && !def.single && !def.fixed && !deleted && html`<button class="plain danger" onClick=${remove}>Delete</button>`}
    </div>
    ${
      dialog === 'publish' &&
      html`<${Publish}
        keys=${[entry.key]}
        page=${deleted ? '/' : entry.url}
        onProblems=${showProblems}
        onClose=${(done) => {
          setDialog(null);
          if (!done) return;
          if (deleted) go(`/c/${def.name}`);
          else again().catch(() => {});
        }}
      />`
    }`;
}

// ---------------------------------------------------------------------------
// Unpublished changes, history, photos, accounts
// ---------------------------------------------------------------------------

function Drafts() {
  const { refresh } = useApp();
  const state = useLoad(() => api('GET', '/drafts'), []);
  const [skipped, setSkipped] = useState([]);
  const [publishing, setPublishing] = useState(null);
  const [problem, setProblem] = useState('');
  const discard = async (item) => {
    if (!confirm(`Discard the draft of “${item.title}”?`)) return;
    await api('DELETE', `/draft?key=${enc(item.key)}`).catch((e) => setProblem(e.message));
    refresh();
    state.reload();
  };
  return html`<div class="page-head"><h1>Unpublished changes</h1></div>
    <${Loaded} state=${state}>
      ${(items) => {
        if (!items.length)
          return html`<p>Everything is published. <a href="#/history">See the latest publications</a></p>`;
        const keys = items.map((i) => i.key).filter((k) => !skipped.includes(k));
        return html`<p>Choose what goes online. Nothing here is visible on the site yet.</p>
          <${Problem} text=${problem} />
          <ul class="cards">
            ${items.map(
              (item) =>
                html`<li key=${item.key}>
                  <div class="card-head">
                    <label class="check"
                      ><input
                        type="checkbox"
                        checked=${!skipped.includes(item.key)}
                        onChange=${(e) => setSkipped((s) => (e.target.checked ? s.filter((k) => k !== item.key) : [...s, item.key]))}
                      />
                      <b>${item.title}</b></label
                    >
                    <span class="muted"
                      >${STATES[item.state]}, ${item.section}, ${item.by}, ${when(item.at)}</span
                    >
                  </div>
                  ${item.conflict && html`<p class="notice warn">The version on the site was changed after this draft was started.</p>`}
                  ${
                    item.changes.length > 0 &&
                    html`<details>
                      <summary>${plural(item.changes.length, 'change')}</summary>
                      <${Changes} changes=${item.changes} />
                    </details>`
                  }
                  <div class="card-tools">
                    <a href=${`#/e/${item.key}`}>Open</a>
                    <button class="plain danger" onClick=${() => discard(item)}>Discard</button>
                  </div>
                </li>`
            )}
          </ul>
          <div class="actions">
            <button
              disabled=${!keys.length}
              onClick=${() => openPreview(async () => keys).catch((e) => setProblem(e.message))}
            >
              Preview
            </button>
            <button class="primary" disabled=${!keys.length} onClick=${() => setPublishing(keys)}>
              Publish ${plural(keys.length, 'item')}
            </button>
          </div>
          ${
            publishing &&
            html`<${Publish}
              keys=${publishing}
              page="/"
              onClose=${() => {
                setPublishing(null);
                refresh();
                state.reload();
              }}
            />`
          }`;
      }}
    </${Loaded}>`;
}

function Version({ item, sha }) {
  const state = useLoad(() => api('GET', `/version?key=${enc(item.key)}&sha=${sha}`), [item.key, sha]);
  const { refresh } = useApp();
  const [problem, setProblem] = useState('');
  const restore = async () => {
    try {
      await api('POST', '/restore', { key: item.key, sha });
      refresh();
      go(`/e/${item.key}`);
    } catch (e) {
      setProblem(e.message);
    }
  };
  return html`<${Loaded} state=${state}>
    ${(v) =>
      html`${v.changes.length ? html`<${Changes} changes=${v.changes} />` : html`<p class="muted">${v.deleted ? 'Deleted from the site.' : 'No visible change in the fields.'}</p>`}
        <${Problem} text=${problem} />
        ${!v.deleted && v.sinceThen.length > 0 && html`<button class="small" onClick=${restore}>Restore this version as a draft</button>`}
        ${!v.deleted && !v.sinceThen.length && html`<p class="muted">This is the version on the site.</p>`}`}
  </${Loaded}>`;
}

function History({ entryKey }) {
  const { refresh } = useApp();
  const [items, setItems] = useState([]);
  const [more, setMore] = useState(false);
  const [problem, setProblem] = useState('');
  const [open, setOpen] = useState(null);
  const [loading, setLoading] = useState(true);
  const load = async (skip) => {
    setLoading(true);
    try {
      const page = await api('GET', `/history?skip=${skip}${entryKey ? `&key=${enc(entryKey)}` : ''}`);
      setItems((old) => (skip ? [...old, ...page.items] : page.items));
      setMore(page.more);
    } catch (e) {
      setProblem(e.message);
    }
    setLoading(false);
  };
  useEffect(() => void load(0), [entryKey]);
  const undo = async (commit) => {
    if (
      !confirm(
        'Put back the content as it was before this publication? You can check the result before publishing it.'
      )
    )
      return;
    try {
      await api('POST', '/undo', { sha: commit.sha });
      refresh();
      go('/changes');
    } catch (e) {
      setProblem(e.message);
    }
  };
  const shown = items.filter((c) => c.items.length || c.photos);
  // Undoing an old publication would also cancel the later changes of the same content.
  const changedSince = new Set();
  const undoable = new Set();
  for (const c of items) {
    if (c.items.length && !c.items.some((i) => changedSince.has(i.key))) undoable.add(c.sha);
    c.items.forEach((i) => changedSince.add(i.key));
  }
  return html`<div class="page-head">
      <h1>History</h1>
      ${entryKey && html`<a href=${`#/e/${entryKey}`}>Back to the content</a>`}
    </div>
    ${entryKey && shown[0]?.items[0] && html`<p>Versions of <b>${shown[0].items[0].title}</b></p>`}
    <${Problem} text=${problem} />
    <ul class="cards">
      ${shown.map(
        (c) =>
          html`<li key=${c.sha}>
            <div class="card-head">
              <b>${when(c.date)}</b
              ><span class="muted"
                >${c.author}${c.photos > 0 && `, ${plural(c.photos, 'photo or file', 'photos or files')}`}</span
              >
              ${!entryKey && undoable.has(c.sha) && html`<button class="plain" onClick=${() => undo(c)}>Undo</button>`}
            </div>
            ${
              c.items.length
                ? c.items.map((item) => {
                    const id = `${c.sha} ${item.key}`;
                    return html`<details
                      open=${open === id || undefined}
                      onToggle=${(e) => e.currentTarget.open && setOpen(id)}
                    >
                      <summary>
                        ${item.title} <span class="muted">${item.section}, ${item.action}</span>
                      </summary>
                      ${open === id && html`<${Version} item=${item} sha=${c.sha} />`}
                    </details>`;
                  })
                : html`<p class="muted">${c.subject}</p>`
            }
          </li>`
      )}
    </ul>
    ${loading && html`<p class="muted" role="status">Loading…</p>`}
    ${more && !loading && html`<button onClick=${() => load(items.length)}>Show older versions</button>`}`;
}

function Photos() {
  const state = useLoad(() => api('GET', '/media'), []);
  const [search, setSearch] = useState('');
  const [unused, setUnused] = useState(false);
  const [busy, setBusy] = useState('');
  const [problem, setProblem] = useState('');
  const remove = async (m) => {
    if (!confirm(`Delete “${m.path.split('/').pop()}”?`)) return;
    setBusy(m.path);
    setProblem('');
    try {
      await follow(await api('DELETE', `/media?path=${enc(m.path)}`));
      state.reload();
    } catch (e) {
      setProblem(e.message);
    }
    setBusy('');
  };
  return html`<div class="page-head"><h1>Photos and files</h1></div>
    <p>To add a photo, open the event or the page where it belongs.</p>
    <div class="filters">
      <input type="search" placeholder="Search by file name" aria-label="Search" value=${search} onInput=${(e) => setSearch(e.target.value)} />
      <label class="check"><input type="checkbox" checked=${unused} onChange=${(e) => setUnused(e.target.checked)} /> Not used on the site</label>
    </div>
    <${Problem} text=${problem} />
    <${Loaded} state=${state}>
      ${(items) => {
        const shown = items.filter(
          (m) => m.path.toLowerCase().includes(search.toLowerCase()) && (!unused || !m.usedIn.length)
        );
        return html`<div class="library page">
            ${shown.map(
              (m) =>
                html`<figure key=${m.path}>
                  ${m.image ? html`<img src=${thumb(m.path)} alt="" loading="lazy" />` : html`<div class="no-photo">${m.path.split('.').pop().toUpperCase()}</div>`}
                  <figcaption>
                    <b title=${m.path}>${m.path.split('/').pop()}</b>
                    <span class="muted">${m.usedIn.join(', ') || 'Not used'}</span>
                    ${
                      !m.usedIn.length &&
                      !m.path.includes('/brand/') &&
                      html`<button class="plain danger" disabled=${Boolean(busy)} onClick=${() => remove(m)}>
                        ${busy === m.path ? 'Deleting…' : 'Delete'}
                      </button>`
                    }
                  </figcaption>
                </figure>`
            )}
          </div>
          ${!shown.length && html`<p class="muted">Nothing found.</p>`}`;
      }}
    </${Loaded}>`;
}

function LinkSent({ result }) {
  const [copied, setCopied] = useState(false);
  return html`<div class="notice good" role="status">
    <p>
      ${result.sent ? `An e-mail with a link was sent to ${result.email}.` : `The e-mail to ${result.email} could not be sent. Send this link yourself:`}
    </p>
    <div class="with-button">
      <input readonly value=${result.link} aria-label="Link" onFocus=${(e) => e.target.select()} />
      <button onClick=${() => navigator.clipboard.writeText(result.link).then(() => setCopied(true))}>
        ${copied ? 'Copied' : 'Copy the link'}
      </button>
    </div>
    <p class="hint">Personal link: whoever opens it can choose the password of this account.</p>
  </div>`;
}

function Users() {
  const { user } = useApp();
  const state = useLoad(() => api('GET', '/users'), []);
  const [link, setLink] = useState(null);
  const [problem, setProblem] = useState('');
  const act = (action) => async () => {
    setProblem('');
    try {
      await action();
      state.reload();
    } catch (e) {
      setProblem(e.message);
    }
  };
  const invite = (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const values = Object.fromEntries(new FormData(form));
    act(async () => {
      setLink({ ...(await api('POST', '/users', values)), email: values.email });
      form.reset();
    })();
  };
  const update = (u, changes, question) =>
    act(async () => {
      if (question && !confirm(question)) return;
      await api('PATCH', '/users', { id: u.id, ...changes });
    });
  return html`<div class="page-head"><h1>Accounts</h1></div>
    <${Problem} text=${problem} />
    ${link && html`<${LinkSent} key=${link.link} result=${link} />`}
    <${Loaded} state=${state}>
      ${({ users }) =>
        html`<ul class="cards accounts">
          ${users.map(
            (u) =>
              html`<li key=${u.id}>
                <div class="card-head">
                  <b>${u.name}</b><span>${u.email}</span>
                  <span class="muted"
                    >${u.disabled ? 'Disabled' : u.pending ? 'Has not chosen a password yet' : u.lastLogin ? `Last visit ${when(u.lastLogin)}` : ''}</span
                  >
                </div>
                <div class="card-tools">
                  <select
                    aria-label=${`Role of ${u.name}`}
                    disabled=${u.id === user.id}
                    onChange=${(e) => update(u, { role: e.target.value })()}
                  >
                    <option value="editor" selected=${u.role === 'editor'}>Editor</option>
                    <option value="admin" selected=${u.role === 'admin'}>Administrator</option>
                  </select>
                  ${
                    !u.disabled &&
                    html`<button
                      class="plain"
                      onClick=${act(async () => setLink({ ...(await api('POST', '/users/link', { id: u.id })), email: u.email }))}
                    >
                      ${u.pending ? 'Send the invitation again' : 'Send a password link'}
                    </button>`
                  }
                  ${
                    u.id !== user.id &&
                    html`<button class="plain" onClick=${update(u, { disabled: !u.disabled })}>
                        ${u.disabled ? 'Enable' : 'Disable'}
                      </button>
                      <button
                        class="plain danger"
                        onClick=${update(u, { remove: true }, `Remove the account of ${u.name}?`)}
                      >
                        Remove
                      </button>`
                  }
                </div>
              </li>`
          )}
        </ul>`}
    </${Loaded}>
    <h2>Invite someone</h2>
    <form class="invite" onSubmit=${invite}>
      <div><label for="name">Name</label><input id="name" name="name" required /></div>
      <div><label for="mail">E-mail</label><input id="mail" name="email" type="email" required /></div>
      <div>
        <label for="role">Role</label>
        <select id="role" name="role"><option value="editor">Editor</option><option value="admin">Administrator</option></select>
      </div>
      <button class="primary">Send the invitation</button>
    </form>
    <p class="hint">Editors can change and publish all the content. Administrators also manage the accounts and the search engine settings. The name appears publicly in the history of the site’s source code.</p>`;
}

function Account() {
  const { user } = useApp();
  const [state, submit] = useSubmit(async ({ current, next, again }) => {
    if (next !== again) throw new Error('The two new passwords are different.');
    await api('POST', '/password', { current, next });
  });
  return html`<div class="page-head"><h1>Your account</h1></div>
    <p>${user.name}, ${user.email}, ${user.role === 'admin' ? 'administrator' : 'editor'}</p>
    <h2>Change your password</h2>
    <form class="narrow" onSubmit=${submit}>
      <label for="current">Current password</label>
      <input id="current" name="current" type="password" autocomplete="current-password" required />
      <label for="next">New password</label>
      <input id="next" name="next" type="password" autocomplete="new-password" minlength="12" required />
      <label for="again">The same new password again</label>
      <input id="again" name="again" type="password" autocomplete="new-password" required />
      <${Problem} text=${state.error} />
      ${state.done && html`<p class="notice good" role="status">Your password is changed. Other devices are signed out.</p>`}
      <button class="primary" disabled=${state.busy}>Change the password</button>
    </form>`;
}

function Overview() {
  const { user, drafts, siteUrl } = useApp();
  const state = useLoad(
    () => Promise.all([api('GET', '/list?collection=events'), api('GET', '/history')]),
    []
  );
  const today = new Date().toISOString().slice(0, 10);
  return html`<div class="page-head">
      <h1>Hello ${user.name.split(' ')[0]}</h1>
      <a href=${siteUrl} target="_blank" rel="noopener">See the site</a>
    </div>
    ${drafts > 0 && html`<p class="notice warn">${plural(drafts, 'change is', 'changes are')} waiting to be published. <a href="#/changes">Check and publish</a></p>`}
    <div class="shortcuts">
      <a class="button primary" href="#/new/events">Add an event</a>
      <a class="button" href="#/new/testimonials">Add a testimonial</a>
      <a class="button" href="#/e/home">Edit the home page</a>
    </div>
    <${Loaded} state=${state}>
      ${([events, history]) => {
        const next = events.filter((e) => (e.sort ?? '') >= today).reverse();
        const list = next.length ? next : events.slice(0, 4);
        return html`<div class="columns">
          <section>
            <h2>${next.length ? 'Coming events' : 'Latest events'}</h2>
            <ul class="rows">
              ${list.map(
                (e) =>
                  html`<li>
                    <a href=${`#/e/${e.key}`}>
                      <span class="pic"
                        >${e.thumbnail && html`<img src=${thumb(e.thumbnail, 160)} alt="" />`}</span
                      >
                      <span class="main"
                        ><b>${e.title}</b><span class="muted">${e.subtitle.map(human).join(', ')}</span></span
                      >
                    </a>
                  </li>`
              )}
            </ul>
          </section>
          <section>
            <h2>Latest publications</h2>
            <ul class="rows">
              ${history.items
                .filter((c) => c.items.length)
                .slice(0, 5)
                .map(
                  (c) =>
                    html`<li>
                      <a href=${c.items.length === 1 ? `#/history/${c.items[0].key}` : '#/history'}>
                        <span class="main"
                          ><b>${c.items.length === 1 ? c.items[0].title : plural(c.items.length, 'item')}</b
                          ><span class="muted">${c.author}, ${when(c.date)}</span></span
                        >
                      </a>
                    </li>`
                )}
            </ul>
          </section>
        </div>`;
      }}
    </${Loaded}>`;
}

// ---------------------------------------------------------------------------
// Frame
// ---------------------------------------------------------------------------

const useRoute = () => {
  const read = () => location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const update = () => {
      setRoute(read());
      scrollTo(0, 0);
    };
    addEventListener('hashchange', update);
    return () => removeEventListener('hashchange', update);
  }, []);
  return route;
};

function Main() {
  const [session, setSession] = useState(undefined);
  const [expired, setExpired] = useState(false);
  const [menu, setMenu] = useState(false);
  const route = useRoute();
  const [page, a, b] = route;

  const refresh = useCallback(async () => {
    try {
      setSession(await api('GET', '/me'));
      setExpired(false);
    } catch (error) {
      if (error.status === 401) setSession((old) => (old ? old : null));
      else setSession((old) => old ?? { error });
    }
  }, []);
  useEffect(() => {
    setSignedOut(() => setExpired(true));
    refresh();
  }, []);
  useEffect(() => setMenu(false), [route.join('/')]);

  if (page === 'welcome' || page === 'reset')
    return html`<${ChoosePassword} key=${a} token=${a} onUser=${refresh} />`;
  if (session === undefined) return null;
  if (session?.error)
    return html`<${Entrance} title="Societas Lucae website"><${Problem} text=${session.error.message} /></${Entrance}>`;
  if (!session) return page === 'forgot' ? html`<${Forgot} />` : html`<${SignIn} onUser=${refresh} />`;
  if (page === 'preview') return html`<${PreviewTab} id=${a} />`;

  const { user, collections } = session;
  const def = (name) => collections.find((c) => c.name === name);
  const key = b ? `${a}/${b}` : a;
  const content = () => {
    if (!page) return html`<${Overview} />`;
    if (page === 'c' && def(a) && !def(a).single) return html`<${Collection} key=${a} def=${def(a)} />`;
    if (page === 'e' && def(a)) return html`<${EditorLoader} key=${key} def=${def(a)} entryKey=${key} />`;
    if (page === 'new' && def(a)) return html`<${EditorLoader} key=${`new ${a}`} def=${def(a)} />`;
    if (page === 'copy' && def(a))
      return html`<${EditorLoader} key=${`copy ${key}`} def=${def(a)} copyOf=${key} />`;
    if (page === 'changes') return html`<${Drafts} />`;
    if (page === 'history') return html`<${History} key=${key ?? ''} entryKey=${key} />`;
    if (page === 'photos') return html`<${Photos} />`;
    if (page === 'users' && user.role === 'admin') return html`<${Users} />`;
    if (page === 'account') return html`<${Account} />`;
    return html`<p>This page does not exist. <a href="#/">Back to the start</a></p>`;
  };
  const link = (href, label, current, extra) =>
    html`<a href=${`#${href}`} aria-current=${current ? 'page' : undefined}>${label}${extra}</a>`;
  const content1 = ['home', 'events', 'testimonials', 'eventCategories', 'pages'].map(def).filter(Boolean);
  const settings = collections.filter((c) => !content1.includes(c));
  const item = (c) =>
    link(
      c.single ? `/e/${c.name}` : `/c/${c.name}`,
      c.label,
      ['c', 'e', 'new', 'copy'].includes(page) && a === c.name
    );
  const signOut = async () => {
    await api('POST', '/logout').catch(() => {});
    go('/');
    location.reload();
  };
  return html`<${App.Provider} value=${{ ...session, refresh }}>
    <div class="frame">
      <header class="top">
        <a class="brand" href="#/"><img src="/admin/favicon.svg" alt="" width="30" height="30" /> Societas Lucae</a>
        <button class="menu" aria-expanded=${menu} onClick=${() => setMenu(!menu)}>Menu</button>
      </header>
      <nav class=${menu ? 'open' : ''} aria-label="Sections">
        ${link('/changes', 'Unpublished changes', page === 'changes', session.drafts > 0 && html` <span class="count">${session.drafts}</span>`)}
        <h2>Content</h2>
        ${content1.map(item)}
        <h2>Site</h2>
        ${settings.map(item)}
        ${link('/photos', 'Photos and files', page === 'photos')}
        ${link('/history', 'History', page === 'history')}
        ${user.role === 'admin' && link('/users', 'Accounts', page === 'users')}
        <h2>${user.name}</h2>
        ${link('/account', 'Your account', page === 'account')}
        <button class="plain" onClick=${signOut}>Sign out</button>
      </nav>
      <main>${content()}</main>
    </div>
    ${
      expired &&
      html`<${Dialog} title="Please sign in again" onClose=${() => setExpired(false)}>
      <p>Your session has ended. Sign in here: what you typed stays on this page.</p>
      <${SignInAgain} email=${user.email} onUser=${refresh} />
    </${Dialog}>`
    }
  </${App.Provider}>`;
}

function SignInAgain({ email, onUser }) {
  const [state, submit] = useSubmit(async ({ password }) =>
    onUser((await api('POST', '/login', { email, password })).user)
  );
  return html`<form onSubmit=${submit}>
    <label for="again-password">Password for ${email}</label>
    <input id="again-password" name="password" type="password" autocomplete="current-password" required />
    <${Problem} text=${state.error} />
    <footer><button class="primary" disabled=${state.busy}>Sign in</button></footer>
  </form>`;
}

render(html`<${Main} />`, document.getElementById('app'));
