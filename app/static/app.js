import {
  formatSize, checkBasics, hasPdfHeader, fileKey, checkRanges, plural, requestError, filenameFrom,
} from './rules.js?v=__V__';

// Each tool: endpoint, whether it takes several files, and its form fields. Adding a tool on the
// frontend = adding an entry here (plus an icon in index.html and a route in app/main.py).
// Field types: select, segmented (radio buttons), text. `ranges` fields are checked against the page count.
const TOOLS = [
  {
    id: 'merge', title: 'Merge', icon: 'merge', endpoint: '/api/merge', multiple: true, min: 2, max: 20,
    desc: 'Combine several PDFs into one document.',
    needs: 'Needs 2 to 20 PDFs. They are merged in the order listed; use the arrows to reorder.',
    action: 'Merge & download', fields: [],
  },
  {
    id: 'extract', title: 'Pages', icon: 'pages', endpoint: '/api/extract', multiple: false,
    desc: 'Keep, reorder or repeat pages to build a new PDF.',
    needs: 'Needs 1 PDF. "1-3,5,8-" keeps those pages; "3,1,2" puts page 3 first.',
    action: 'Build PDF & download',
    fields: [{ name: 'ranges', label: 'Pages to keep', type: 'text', placeholder: '1-3,5,8-', required: true, ranges: true, missing: 'Enter the pages to keep, for example 1-3,5.' }],
  },
  {
    id: 'rotate', title: 'Rotate', icon: 'rotate', endpoint: '/api/rotate', multiple: false,
    desc: 'Turn all pages, or only the pages you list, clockwise.',
    needs: 'Needs 1 PDF.',
    action: 'Rotate & download',
    fields: [
      { name: 'degrees', label: 'Rotate clockwise', type: 'segmented', value: '90',
        options: [['90', '90°'], ['180', '180°'], ['270', '270°']] },
      { name: 'ranges', label: 'Pages (blank = all)', type: 'text', placeholder: '1-3,5', ranges: true, allowBlank: true },
    ],
  },
  {
    id: 'watermark', title: 'Watermark', icon: 'stamp', endpoint: '/api/watermark', multiple: false,
    desc: 'Stamp diagonal text across every page.',
    needs: 'Needs 1 PDF. Text supports Latin characters only.',
    action: 'Add watermark & download',
    fields: [
      { name: 'text', label: 'Watermark text', type: 'text', placeholder: 'CONFIDENTIAL', required: true, maxLength: 60, counter: true, missing: 'Enter the watermark text.' },
      { name: 'opacity', label: 'Opacity', type: 'segmented', value: '0.2',
        options: [['0.1', '10%'], ['0.2', '20%'], ['0.35', '35%'], ['0.5', '50%']] },
    ],
  },
  {
    id: 'compress', title: 'Compress', icon: 'compress', endpoint: '/api/compress', multiple: false, gs: true,
    desc: 'Shrink a PDF by re-encoding its images. The result is never larger than the original.',
    needs: 'Needs 1 PDF. The result is not password protected.',
    action: 'Compress & download',
    fields: [
      { name: 'level', label: 'Quality', type: 'select', value: 'balanced', options: [
        ['screen', 'Smallest file (72 dpi images)'],
        ['balanced', 'Balanced (150 dpi images)'],
        ['high', 'High quality (300 dpi images)']] },
    ],
  },
  {
    id: 'images', title: 'To images', icon: 'image', endpoint: '/api/to-images', multiple: false, gs: true,
    desc: 'Turn pages into PNG or JPG images, delivered as one zip file.',
    needs: 'Needs 1 PDF, up to 100 pages. Each page becomes its own image.',
    action: 'Convert & download',
    fields: [
      { name: 'fmt', label: 'Format', type: 'segmented', value: 'png', options: [['png', 'PNG'], ['jpg', 'JPG']] },
      { name: 'dpi', label: 'Resolution', type: 'select', value: '150', options: [
        ['72', '72 dpi (small)'], ['100', '100 dpi'], ['150', '150 dpi'], ['200', '200 dpi'], ['300', '300 dpi (print)']] },
      { name: 'ranges', label: 'Pages (blank = all)', type: 'text', placeholder: '1-3,5', ranges: true, allowBlank: true },
    ],
  },
  {
    id: 'unlock', title: 'Unlock', icon: 'unlock', endpoint: '/api/remove-password', multiple: false,
    desc: 'Remove the password from a protected PDF.',
    needs: 'Needs 1 password-protected PDF and its password. This cannot recover a forgotten password.',
    action: 'Remove password & download', fields: [], password: 'required',
  },
];

const $ = (id) => document.getElementById(id);
const el = {
  tabs: $('tabs'), panel: $('panel'), title: $('toolTitle'), desc: $('toolDesc'), needs: $('toolNeeds'),
  unavailable: $('unavailable'), form: $('form'), dropzone: $('dropzone'), file: $('file'),
  dzTitle: $('dzTitle'), dzHint: $('dzHint'), rejections: $('rejections'), list: $('fileList'),
  fields: $('fields'), submit: $('submitBtn'), label: $('btnLabel'), cancel: $('cancelBtn'),
  hint: $('actionHint'), progress: $('progress'), bar: $('bar'), fill: $('barFill'),
  progressText: $('progressText'), alert: $('alert'), status: $('status'), result: $('result'),
  resultName: $('resultName'), resultMeta: $('resultMeta'), resultNote: $('resultNote'),
  download: $('downloadBtn'), reset: $('resetBtn'), version: $('versionTag'),
};

const config = { maxMb: 50, ghostscript: true };
const state = {
  tool: TOOLS[0],
  files: [],          // { id, file, status: checking | ready | locked | invalid, pages, encrypted, error }
  rejections: [],     // { name, message }
  values: {},         // values[toolId][fieldName], kept so options never leak between tools
  touched: new Set(), // field names the user has interacted with (inline errors show only then)
  password: '',
  phase: 'idle',      // idle | running
  request: null,
  result: null,       // { url, name }
};
// Files above this size skip the pre-check upload (it would send the file twice); the server validates them
// when the tool runs, and a password prompt appears if the run reports the file is protected.
const PRECHECK_MAX_BYTES = 15 * 1024 * 1024;
let nextId = 1;
let inspectChain = Promise.resolve();

// ---------- small DOM helpers ----------

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false || value == null) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

function announce(message) {
  // Same text twice in a row would not be re-announced, so clear first.
  el.status.textContent = '';
  requestAnimationFrame(() => { el.status.textContent = message; });
}

function showAlert(message) {
  el.alert.textContent = message;
  el.alert.hidden = !message;
}

const maxBytes = () => config.maxMb * 1024 * 1024;
const valuesFor = (tool) => (state.values[tool.id] ??= {});
const unavailable = (tool) => !!tool.gs && !config.ghostscript;

// ---------- tabs ----------

function buildTabs() {
  el.tabs.replaceChildren(...TOOLS.map((t) => h('button', {
    type: 'button', class: 'tab', role: 'tab', id: 'tab-' + t.id, 'data-id': t.id,
    'aria-controls': 'panel', 'aria-selected': 'false', tabindex: '-1',
    onclick: () => selectTool(t),
  }, icon(t.icon), h('span', { text: t.title }))));
}

el.tabs.addEventListener('keydown', (e) => {
  const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
  const index = TOOLS.indexOf(state.tool);
  let next;
  if (e.key in keys) next = (index + keys[e.key] + TOOLS.length) % TOOLS.length;
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = TOOLS.length - 1;
  else return;
  e.preventDefault();
  selectTool(TOOLS[next]);
  $('tab-' + TOOLS[next].id).focus();
});

function selectTool(next) {
  if (state.phase === 'running') return;
  const changed = next !== state.tool;
  state.tool = next;
  const tool = state.tool;
  if (changed) {
    clearResult();
    showAlert('');
    state.rejections = [];
    state.touched.clear();
    if (!tool.multiple && state.files.length > 1) {
      state.files.length = 1;
      announce(tool.title + ' uses one PDF, so only the first file was kept.');
    }
  }
  el.tabs.querySelectorAll('.tab').forEach((b) => {
    const on = b.dataset.id === tool.id;
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
  });
  el.panel.setAttribute('aria-labelledby', 'tab-' + tool.id);
  el.title.textContent = tool.title;
  el.desc.textContent = tool.desc;
  el.needs.textContent = tool.needs;
  el.file.multiple = tool.multiple;
  el.label.textContent = tool.action;
  buildFields();
  renderFiles();
  update();
}

// ---------- fields ----------

const passwordField = buildPasswordField();

function buildPasswordField() {
  const input = h('input', {
    class: 'control', id: 'f_password', type: 'password', name: 'password',
    autocomplete: 'new-password', 'data-lpignore': 'true', 'data-1p-ignore': '',
    spellcheck: 'false', autocapitalize: 'off', 'aria-describedby': 'f_password_help f_password_error',
  });
  const toggle = h('button', {
    type: 'button', class: 'toggle', 'aria-label': 'Show password', 'aria-pressed': 'false',
  }, icon('eye'));
  const help = h('p', { class: 'field-help', id: 'f_password_help' });
  const error = h('p', { class: 'field-error', id: 'f_password_error', role: 'alert', hidden: true });
  const wrap = h('div', { class: 'field', hidden: true },
    h('label', { for: 'f_password', text: 'PDF password' }),
    h('div', { class: 'control-wrap' }, input, toggle), help, error);

  toggle.addEventListener('click', () => {
    const reveal = input.type === 'password';
    input.type = reveal ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', String(reveal));
    toggle.setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
    toggle.replaceChildren(icon(reveal ? 'eye-off' : 'eye'));
  });
  input.addEventListener('input', () => {
    state.password = input.value;
    setPasswordError('');
    clearResult();
    update();
  });
  return { wrap, input, toggle, help, error };
}

function setPasswordError(message) {
  passwordField.error.replaceChildren();
  passwordField.error.hidden = !message;
  if (message) passwordField.error.append(icon('alert'), h('span', { text: message }));
  passwordField.input.setAttribute('aria-invalid', message ? 'true' : 'false');
}

function clearPassword() {
  state.password = '';
  passwordField.input.value = '';
  passwordField.input.type = 'password';
  passwordField.toggle.setAttribute('aria-pressed', 'false');
  passwordField.toggle.setAttribute('aria-label', 'Show password');
  passwordField.toggle.replaceChildren(icon('eye'));
  setPasswordError('');
}

function buildFields() {
  const tool = state.tool;
  const saved = valuesFor(tool);
  const nodes = tool.fields.map((f) => buildField(f, saved));
  el.fields.replaceChildren(passwordField.wrap, ...nodes);
}

function buildField(f, saved) {
  const id = 'f_' + f.name;
  const current = saved[f.name] ?? f.value ?? '';
  const onChange = (value) => {
    saved[f.name] = value;
    clearResult();
    update();
  };
  const help = h('p', { class: 'field-help', id: id + '_help', 'data-help-for': f.name });
  const error = h('p', { class: 'field-error', id: id + '_error', 'data-error-for': f.name, hidden: true });
  const described = id + '_help ' + id + '_error';

  if (f.type === 'segmented') {
    const group = h('fieldset', { class: 'field segmented', 'aria-describedby': described },
      h('legend', { class: 'legend', text: f.label }),
      ...f.options.map(([value, text]) => {
        const input = h('input', { type: 'radio', name: f.name, value, checked: value === current });
        input.addEventListener('change', () => onChange(value));
        return h('label', {}, input, h('span', { text }));
      }));
    saved[f.name] = current;
    return group;
  }

  let input;
  if (f.type === 'select') {
    input = h('select', { class: 'control', id, name: f.name, 'aria-describedby': described });
    f.options.forEach(([value, text]) => input.add(new Option(text, value)));
    input.value = current;
    saved[f.name] = current;
    input.addEventListener('change', () => onChange(input.value));
  } else {
    input = h('input', {
      class: 'control', id, name: f.name, type: 'text', placeholder: f.placeholder || '',
      maxlength: f.maxLength, autocomplete: 'off', spellcheck: 'false', 'aria-describedby': described,
      'aria-required': f.required ? 'true' : null,
    });
    input.value = current;
    input.addEventListener('input', () => { state.touched.add(f.name); onChange(input.value); });
    input.addEventListener('blur', () => { state.touched.add(f.name); update(); });
  }
  const label = h('label', { for: id }, f.label, f.required ? h('span', { class: 'req', 'aria-hidden': 'true', text: ' *' }) : null);
  const kids = [label, input, help, error];
  if (f.counter) kids.splice(2, 0, h('span', { class: 'counter', 'data-counter-for': f.name, 'aria-hidden': 'true' }));
  return h('div', { class: 'field' }, ...kids);
}

// ---------- validation ----------

function singleFile() { return state.files[0] || null; }

function fieldProblems() {
  const tool = state.tool;
  const saved = valuesFor(tool);
  const problems = {};   // name -> { message, silent }
  for (const f of tool.fields) {
    const value = (saved[f.name] ?? '').trim();
    if (f.ranges) {
      const pages = singleFile()?.pages ?? null;
      if (!value && f.required) problems[f.name] = { message: f.missing, silent: true };
      else if (value) {
        const check = checkRanges(value, pages, { allowBlank: f.allowBlank });
        if (!check.ok) problems[f.name] = { message: check.message };
      }
    } else if (f.required && !value) {
      problems[f.name] = { message: f.missing || 'Fill in "' + f.label + '" to continue.', silent: true };
    } else if (f.name === 'text' && value && !/^[\u0000-ÿ]+$/.test(value)) {
      problems[f.name] = { message: 'Watermark text supports Latin characters only.' };
    }
  }
  return problems;
}

function passwordNeeded() {
  const f = singleFile();
  if (state.tool.multiple || !f) return false;
  return state.tool.password === 'required' || f.status === 'locked';
}

// Why the action can't run yet, or '' when it can. Shown as the hint under the button.
function blocker() {
  const tool = state.tool;
  const files = state.files;
  if (unavailable(tool)) return 'This tool is not available on this server.';
  if (!files.length) return tool.multiple ? 'Add at least 2 PDFs to continue.' : 'Add a PDF to continue.';
  if (files.some((f) => f.status === 'checking')) return plural(files.length, 'file is', 'files are') + ' being checked...';
  if (files.some((f) => f.status === 'invalid')) return tool.multiple ? 'Remove the files marked with a problem to continue.' : 'This file cannot be used. Replace it to continue.';
  if (tool.multiple) {
    if (files.some((f) => f.status === 'locked')) return 'Remove password-protected files (unlock them first) to continue.';
    if (files.length < tool.min) return 'Add ' + plural(tool.min - files.length, 'more PDF', 'more PDFs') + ' to merge.';
    return '';
  }
  if (tool.id === 'unlock' && singleFile().status === 'ready') return 'This PDF is not password protected, so there is nothing to remove.';
  if (passwordNeeded() && !state.password) return 'Enter the PDF password to continue.';
  const problems = fieldProblems();
  const first = Object.values(problems)[0];
  if (first) return first.message;
  return '';
}

// ---------- files ----------

async function addFiles(fileList) {
  if (state.phase === 'running' || unavailable(state.tool)) return;
  const tool = state.tool;
  clearResult();
  showAlert('');
  state.rejections = [];
  let incoming = [...fileList];
  if (!incoming.length) return;
  if (!tool.multiple && incoming.length > 1) {
    state.rejections.push({ name: plural(incoming.length - 1, 'other file', 'other files'),
      message: tool.title + ' uses one PDF, so only the first file was added.' });
    incoming = incoming.slice(0, 1);
  }

  const added = [];
  for (const file of incoming) {
    let problem = checkBasics(file, maxBytes());
    if (!problem) {
      try {
        const head = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
        if (!hasPdfHeader(head)) problem = 'Not a valid PDF (the content does not look like one).';
      } catch {
        problem = 'This file could not be read.';
      }
    }
    if (!problem && state.files.some((f) => fileKey(f.file) === fileKey(file))) problem = 'Already added.';
    if (!problem && tool.multiple && state.files.length + added.length >= tool.max) {
      problem = 'Limit reached: at most ' + tool.max + ' files.';
    }
    if (problem) { state.rejections.push({ name: file.name, message: problem }); continue; }
    added.push({ id: nextId++, file, status: 'checking', pages: null, encrypted: false, error: '' });
  }

  if (added.length) {
    if (!tool.multiple) { state.files = []; clearPassword(); }
    state.files.push(...added);
    added.forEach(queueInspect);
  }
  const rejected = state.rejections.length;
  announce((added.length ? plural(added.length, 'file', 'files') + ' added. ' : '')
    + (rejected ? plural(rejected, 'problem', 'problems') + ' found, see the list.' : ''));
  renderFiles();
  update();
}

function queueInspect(entry) {
  inspectChain = inspectChain.then(() => inspectEntry(entry)).catch(() => {});
}

async function inspectEntry(entry) {
  if (!state.files.includes(entry)) return;   // removed while waiting
  if (entry.file.size > PRECHECK_MAX_BYTES) {
    entry.status = 'ready';
    entry.unchecked = true;
    renderFiles();
    update();
    return;
  }
  const body = new FormData();
  body.append('file', entry.file);
  try {
    const res = await fetch('/api/inspect', { method: 'POST', body });
    if (!state.files.includes(entry)) return;
    if (res.ok) {
      const info = await res.json();
      entry.pages = info.pages;
      entry.encrypted = info.encrypted;
      entry.status = info.needs_password ? 'locked' : 'ready';
    } else {
      entry.status = 'invalid';
      entry.error = requestError(res.status, (await res.json().catch(() => ({}))).detail);
    }
  } catch {
    if (!state.files.includes(entry)) return;
    entry.status = 'invalid';
    entry.error = 'Could not check this file. Check your connection and remove and re-add it.';
  }
  renderFiles();
  update();
}

function removeFile(entry) {
  if (state.phase === 'running') return;
  const index = state.files.indexOf(entry);
  state.files.splice(index, 1);
  if (!state.tool.multiple) clearPassword();
  clearResult();
  showAlert('');
  state.touched.clear();
  announce(entry.file.name + ' removed.');
  renderFiles();
  update();
  const remaining = el.list.querySelectorAll('[data-action="remove"]');
  (remaining[Math.min(index, remaining.length - 1)] || el.file).focus();
}

function moveFile(entry, delta) {
  const index = state.files.indexOf(entry);
  const target = index + delta;
  if (target < 0 || target >= state.files.length || state.phase === 'running') return;
  state.files.splice(index, 1);
  state.files.splice(target, 0, entry);
  clearResult();
  announce(entry.file.name + ' moved to position ' + (target + 1) + ' of ' + state.files.length + '.');
  renderFiles({ focus: entry.id + ':' + (delta < 0 ? 'up' : 'down') });
  update();
}

function statusLine(entry) {
  const size = formatSize(entry.file.size);
  const parts = [];
  if (entry.status === 'checking') parts.push(h('span', { class: 'status status-wait' }, icon('clock'), 'Checking...'));
  else if (entry.status === 'ready') parts.push(h('span', { class: 'status status-ready' }, icon('check'), 'Ready'));
  else if (entry.status === 'locked') parts.push(h('span', { class: 'status status-warn' }, icon('lock'), 'Password protected'));
  else parts.push(h('span', { class: 'status status-error' }, icon('alert'), 'Problem'));
  parts.push(h('span', { text: size }));
  if (entry.pages != null) parts.push(h('span', { text: plural(entry.pages, 'page', 'pages') }));
  if (entry.unchecked) parts.push(h('span', { text: 'large file, checked when you run the tool' }));
  if (entry.status === 'invalid') parts.push(h('span', { class: 'status-error', text: entry.error }));
  return parts;
}

function renderFiles(opts = {}) {
  const active = document.activeElement;
  const focusKey = opts.focus || (el.list.contains(active) ? active.dataset.key : null);
  const multiple = state.tool.multiple;

  el.list.replaceChildren(...state.files.map((entry, index) => {
    const name = entry.file.name;
    const actions = h('div', { class: 'file-actions' });
    if (multiple) {
      actions.append(
        h('button', { type: 'button', class: 'icon-btn', 'data-action': 'up', 'data-key': entry.id + ':up',
          'aria-label': 'Move ' + name + ' up', disabled: index === 0, onclick: () => moveFile(entry, -1) }, icon('up')),
        h('button', { type: 'button', class: 'icon-btn', 'data-action': 'down', 'data-key': entry.id + ':down',
          'aria-label': 'Move ' + name + ' down', disabled: index === state.files.length - 1, onclick: () => moveFile(entry, 1) }, icon('down')));
    }
    actions.append(h('button', { type: 'button', class: 'icon-btn danger', 'data-action': 'remove', 'data-key': entry.id + ':remove',
      'aria-label': 'Remove ' + name, onclick: () => removeFile(entry) }, icon('trash')));
    return h('li', { class: 'file' + (entry.status === 'invalid' ? ' is-error' : '') },
      multiple ? h('span', { class: 'file-order', 'aria-hidden': 'true', text: String(index + 1) }) : null,
      h('span', { class: 'file-icon' }, icon('file')),
      h('div', { class: 'file-main' },
        h('span', { class: 'file-name', title: name, text: name }),
        h('span', { class: 'file-meta' }, ...statusLine(entry))),
      actions);
  }));

  if (focusKey) {
    const target = el.list.querySelector('[data-key="' + focusKey + '"]:not(:disabled)');
    if (target && document.activeElement !== target) target.focus();
  }

  el.rejections.replaceChildren(...state.rejections.map((r, i) => h('li', {},
    icon('alert'), h('span', {}, h('strong', { text: r.name }), ' ' + r.message),
    i === 0 ? h('button', { type: 'button', class: 'btn btn-quiet btn-small', text: 'Dismiss', onclick: () => {
      state.rejections = [];
      renderFiles();
      el.file.focus();
    } }) : null)));
  el.rejections.hidden = !state.rejections.length;
}

// ---------- central UI update ----------

function update() {
  const tool = state.tool;
  const running = state.phase === 'running';
  const blocked = unavailable(tool);
  el.unavailable.hidden = !blocked;
  el.form.hidden = blocked;
  const hasFiles = state.files.length > 0;

  // Dropzone copy
  el.dropzone.classList.toggle('compact', hasFiles);
  el.dropzone.classList.toggle('locked', running);
  el.dzTitle.textContent = hasFiles
    ? (tool.multiple ? 'Add more PDFs' : 'Replace PDF')
    : (tool.multiple ? 'Drop your PDFs here' : 'Drop your PDF here');
  el.dzHint.textContent = (tool.multiple ? 'or click to browse. Select ' + tool.min + ' to ' + tool.max + ' PDFs' : 'or click to browse. PDF only')
    + ', up to ' + config.maxMb + ' MB' + (tool.multiple ? ' each.' : '.');
  el.file.disabled = running;

  // Password field
  const needsPassword = passwordNeeded();
  passwordField.wrap.hidden = !needsPassword;
  passwordField.help.textContent = tool.password === 'required'
    ? 'Enter the current password of this PDF. It is used for this one operation only.'
    : 'This PDF is password protected. Enter its password to continue. It is used for this one operation only.';

  // Tool fields: help text, counters, inline errors, lock while running
  const problems = fieldProblems();
  const file = singleFile();
  for (const f of tool.fields) {
    const helpEl = el.fields.querySelector('[data-help-for="' + f.name + '"]');
    const errEl = el.fields.querySelector('[data-error-for="' + f.name + '"]');
    const input = el.fields.querySelector('[name="' + f.name + '"]');
    if (helpEl && f.ranges) {
      helpEl.textContent = file?.pages ? 'This PDF has ' + plural(file.pages, 'page', 'pages') + '. Example: 1-3,5.' : 'Example: 1-3,5.';
    }
    const counter = el.fields.querySelector('[data-counter-for="' + f.name + '"]');
    if (counter) counter.textContent = (valuesFor(tool)[f.name] || '').length + '/' + f.maxLength;
    const problem = problems[f.name];
    const show = problem && !problem.silent && state.touched.has(f.name);
    if (errEl) {
      errEl.replaceChildren();
      errEl.hidden = !show;
      if (show) errEl.append(icon('alert'), h('span', { text: problem.message }));
    }
    if (input && input.type !== 'radio') input.setAttribute('aria-invalid', show ? 'true' : 'false');
  }
  el.fields.inert = running;
  el.list.inert = running;

  // Action button
  const why = blocker();
  el.submit.disabled = !running && !!why;
  el.submit.setAttribute('aria-disabled', String(running));
  el.label.textContent = running ? 'Working...' : tool.action;
  el.cancel.hidden = !running;
  el.hint.textContent = running ? '' : why;
}

// ---------- running an operation ----------

function setProgress(percent, text) {
  el.progress.hidden = false;
  const determinate = percent != null;
  el.bar.classList.toggle('indeterminate', !determinate);
  if (determinate) {
    el.bar.setAttribute('role', 'progressbar');
    el.bar.setAttribute('aria-label', 'Upload progress');
    el.bar.setAttribute('aria-valuemin', '0');
    el.bar.setAttribute('aria-valuemax', '100');
    el.bar.setAttribute('aria-valuenow', String(percent));
    el.fill.style.setProperty('width', percent + '%');
  } else {
    ['role', 'aria-label', 'aria-valuemin', 'aria-valuemax', 'aria-valuenow'].forEach((a) => el.bar.removeAttribute(a));
    el.fill.style.removeProperty('width');
  }
  el.progressText.textContent = text;
}

function send(url, body) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    state.request = xhr;
    xhr.open('POST', url);
    xhr.responseType = 'blob';
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) setProgress(Math.min(99, Math.round((e.loaded / e.total) * 100)), 'Uploading... ' + Math.min(99, Math.round((e.loaded / e.total) * 100)) + '%');
    };
    xhr.upload.onload = () => setProgress(null, 'Upload complete. Processing on the server...');
    xhr.onload = () => resolve({
      status: xhr.status, blob: xhr.response,
      disposition: xhr.getResponseHeader('Content-Disposition'), note: xhr.getResponseHeader('X-Message'),
    });
    xhr.onerror = () => reject(new Error('network'));
    xhr.ontimeout = () => reject(new Error('network'));
    xhr.onabort = () => reject(new Error('aborted'));
    xhr.send(body);
  });
}

async function run() {
  if (state.phase === 'running') return;
  const why = blocker();
  if (why) { showAlert(why); return; }
  const tool = state.tool;
  const body = new FormData();
  if (tool.multiple) state.files.forEach((f) => body.append('files', f.file));
  else body.append('file', singleFile().file);
  const saved = valuesFor(tool);
  tool.fields.forEach((f) => body.append(f.name, (saved[f.name] ?? '').trim()));
  if (passwordNeeded()) body.append('password', state.password);

  clearResult();
  showAlert('');
  setPasswordError('');
  state.phase = 'running';
  setProgress(0, 'Uploading... 0%');
  announce('Working. Uploading your ' + (tool.multiple ? 'files' : 'file') + '.');
  update();

  try {
    const res = await send(tool.endpoint, body);
    if (res.status !== 200) {
      let detail = '';
      try { detail = JSON.parse(await res.blob.text()).detail || ''; } catch { /* not JSON */ }
      const message = requestError(res.status, detail);
      if (res.status === 401 && !passwordNeeded() && !tool.multiple && singleFile()) {
        // A large file skipped the pre-check; now we know it needs a password.
        singleFile().status = 'locked';
        renderFiles();
        update();
        announce(message);
        showAlert(message);
      } else if (res.status === 401 && passwordNeeded()) {
        setPasswordError(message);
        announce(message);
      } else {
        showAlert(message);
      }
      return;
    }
    const url = URL.createObjectURL(res.blob);
    const name = filenameFrom(res.disposition, 'output.pdf');
    state.result = { url, name };
    showResult(res, url, name);
    if (passwordNeeded()) clearPassword();
    announce('Done. Your file is ready and the download has started.');
    const a = h('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
  } catch (err) {
    if (err.message === 'aborted') {
      announce('Cancelled. No file was downloaded.');
      showAlert('Cancelled. No file was downloaded.');
    } else {
      showAlert('Could not reach the server. Check your connection and try again.');
    }
  } finally {
    state.phase = 'idle';
    state.request = null;
    el.progress.hidden = true;
    update();
  }
}

function showResult(res, url, name) {
  const isZip = /\.zip$/i.test(name);
  el.resultName.textContent = name;
  el.resultName.title = name;
  el.resultMeta.textContent = formatSize(res.blob.size) + (isZip ? ' · ZIP of images' : ' · PDF');
  el.resultNote.textContent = res.note || (isZip
    ? 'Unzip it to get one image per page.'
    : 'The download should have started. If it did not, use the Download button.');
  el.download.href = url;
  el.download.setAttribute('download', name);
  el.result.hidden = false;
}

function clearResult() {
  if (state.result) URL.revokeObjectURL(state.result.url);
  state.result = null;
  el.result.hidden = true;
  el.download.removeAttribute('href');
}

// ---------- events ----------

el.form.addEventListener('submit', (e) => { e.preventDefault(); run(); });
el.cancel.addEventListener('click', () => state.request?.abort());
el.reset.addEventListener('click', () => {
  clearResult();
  state.files = [];
  state.rejections = [];
  state.touched.clear();
  clearPassword();
  showAlert('');
  announce('Cleared. Ready for a new file.');
  renderFiles();
  update();
  el.file.focus();
});

el.file.addEventListener('change', () => {
  const picked = [...el.file.files];
  el.file.value = '';   // lets the same file be chosen again later
  addFiles(picked);
});

['dragenter', 'dragover'].forEach((type) => el.dropzone.addEventListener(type, (e) => {
  e.preventDefault();
  if (state.phase !== 'running') el.dropzone.classList.add('dragover');
}));
['dragleave', 'drop'].forEach((type) => el.dropzone.addEventListener(type, (e) => {
  e.preventDefault();
  el.dropzone.classList.remove('dragover');
}));
el.dropzone.addEventListener('drop', (e) => addFiles(e.dataTransfer.files));
// A file dropped beside the dropzone should not navigate the tab away to the PDF.
['dragover', 'drop'].forEach((type) => window.addEventListener(type, (e) => {
  if (!el.dropzone.contains(e.target)) e.preventDefault();
}));

window.addEventListener('pagehide', () => { clearResult(); clearPassword(); });

// ---------- theme ----------

const themeToggle = $('themeToggle');
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
const isDark = () => (document.documentElement.dataset.theme || (systemDark.matches ? 'dark' : 'light')) === 'dark';

function renderThemeToggle() {
  const dark = isDark();
  themeToggle.replaceChildren(icon(dark ? 'sun' : 'moon'));
  themeToggle.title = dark ? 'Light theme' : 'Dark theme';
  themeToggle.setAttribute('aria-label', dark ? 'Switch to the light theme' : 'Switch to the dark theme');
}
themeToggle.addEventListener('click', () => {
  const next = isDark() ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('theme', next); } catch { /* not saved; applies for this visit */ }
  renderThemeToggle();
});
systemDark.addEventListener('change', renderThemeToggle);
renderThemeToggle();

// ---------- start ----------

buildTabs();
selectTool(TOOLS[0]);

fetch('/healthz').then((r) => r.json()).then((info) => {
  config.maxMb = info.max_upload_mb || config.maxMb;
  config.ghostscript = info.ghostscript !== false;
  el.version.textContent = 'v' + info.version;
  el.tabs.querySelectorAll('.tab').forEach((b) => {
    const t = TOOLS.find((x) => x.id === b.dataset.id);
    if (unavailable(t)) {
      b.setAttribute('aria-disabled', 'true');
      b.append(h('span', { class: 'tab-note', text: 'unavailable' }));
    }
  });
  update();
}).catch(() => { /* defaults stay; the server still enforces limits */ });
