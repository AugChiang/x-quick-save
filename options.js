'use strict';

const MAX_FOLDERS = 8;
const DEFAULT_ROOT = 'X Saves';
const PALETTE = ['#1d9bf0', '#f91880', '#00ba7c', '#ffd400', '#7856ff', '#ff7a00', '#f4212e', '#71767b'];

const $ = (id) => document.getElementById(id);
let folders = [];

/** Same rules as background.js / content.js. */
function sanitizeSegment(input) {
  let s = String(input == null ? '' : input)
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  s = Array.from(s).slice(0, 100).join('').replace(/[\s.]+$/g, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = '_' + s;
  return s;
}

const nextColor = () => PALETTE.find((c) => !folders.some((f) => f.color === c)) || PALETTE[folders.length % PALETTE.length];

/** Returns { rootError, folderErrors[], listError, ok }. */
function validate() {
  const root = sanitizeSegment($('root').value || DEFAULT_ROOT);
  const res = { rootError: '', folderErrors: folders.map(() => ''), listError: '', ok: true };
  if (!root) res.rootError = 'Root folder name is empty after removing invalid characters.';
  const seen = new Map();
  folders.forEach((f, i) => {
    const clean = sanitizeSegment(f.name);
    if (!f.name.trim()) res.folderErrors[i] = 'Name is required.';
    else if (!clean) res.folderErrors[i] = 'Name has no valid characters.';
    else if (seen.has(clean.toLowerCase())) res.folderErrors[i] = `Duplicate of folder ${seen.get(clean.toLowerCase()) + 1}.`;
    else seen.set(clean.toLowerCase(), i);
  });
  if (folders.length < 1) res.listError = 'Add at least one folder.';
  if (folders.length > MAX_FOLDERS) res.listError = `At most ${MAX_FOLDERS} folders.`;
  res.ok = !res.rootError && !res.listError && res.folderErrors.every((e) => !e);
  return res;
}

function showErrors(v) {
  $('root-error').textContent = v.rootError;
  $('folders-error').textContent = v.listError;
  document.querySelectorAll('#folders .folder').forEach((li, i) => {
    li.querySelector('.error').textContent = v.folderErrors[i] || '';
    li.querySelector('.name').setAttribute('aria-invalid', v.folderErrors[i] ? 'true' : 'false');
  });
}

function updatePreviews() {
  const root = sanitizeSegment($('root').value || DEFAULT_ROOT) || DEFAULT_ROOT;
  document.querySelectorAll('#folders .folder').forEach((li, i) => {
    const name = sanitizeSegment(folders[i].name) || '…';
    li.querySelector('.preview').textContent = `Downloads/${root}/${name}/`;
  });
}

function render() {
  const list = $('folders');
  list.textContent = '';
  const tpl = $('folder-tpl');
  folders.forEach((f, i) => {
    const li = tpl.content.firstElementChild.cloneNode(true);
    li.querySelector('.idx').textContent = i + 1;
    const emoji = li.querySelector('.emoji');
    const name = li.querySelector('.name');
    emoji.value = f.emoji || '';
    name.value = f.name || '';
    emoji.addEventListener('input', () => { f.emoji = emoji.value.trim(); dirty(); });
    name.addEventListener('input', () => { f.name = name.value; updatePreviews(); showErrors(validate()); dirty(); });

    const sw = li.querySelector('.swatches');
    for (const c of PALETTE) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'swatch' + (f.color === c ? ' on' : '');
      b.style.background = c;
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(f.color === c));
      b.setAttribute('aria-label', c);
      b.addEventListener('click', () => { f.color = c; render(); dirty(); });
      sw.appendChild(b);
    }

    li.querySelector('.up').disabled = i === 0;
    li.querySelector('.down').disabled = i === folders.length - 1;
    li.querySelector('.up').addEventListener('click', () => move(i, -1));
    li.querySelector('.down').addEventListener('click', () => move(i, 1));
    li.querySelector('.remove').addEventListener('click', () => { folders.splice(i, 1); render(); dirty(); });
    list.appendChild(li);
  });
  $('add').disabled = folders.length >= MAX_FOLDERS;
  $('count').textContent = `(${folders.length}/${MAX_FOLDERS})`;
  updatePreviews();
  showErrors(validate());
}

function move(i, d) {
  const j = i + d;
  if (j < 0 || j >= folders.length) return;
  [folders[i], folders[j]] = [folders[j], folders[i]];
  render();
  dirty();
}

function dirty() { setStatus('Unsaved changes', 'warn'); }
function setStatus(text, cls = '') {
  const s = $('status');
  s.textContent = text;
  s.className = cls;
}

async function save() {
  const v = validate();
  showErrors(v);
  if (!v.ok) { setStatus('Fix the errors above', 'err'); return; }
  const data = {
    rootFolder: sanitizeSegment($('root').value || DEFAULT_ROOT),
    folders: folders.map((f, i) => ({
      name: sanitizeSegment(f.name),
      emoji: (f.emoji || '').trim(),
      color: f.color || PALETTE[i % PALETTE.length]
    }))
  };
  try {
    await chrome.storage.sync.set(data);
    $('root').value = data.rootFolder;
    folders = data.folders;
    render();
    setStatus('Saved ✓', 'ok');
  } catch (e) {
    setStatus('Could not save: ' + (e && e.message ? e.message : e), 'err');
  }
}

async function refreshHistory() {
  const { history = {} } = await chrome.storage.local.get('history');
  $('history-count').textContent = Object.keys(history).length.toLocaleString();
}

async function init() {
  const s = await chrome.storage.sync.get({ rootFolder: DEFAULT_ROOT, folders: [] });
  $('root').value = s.rootFolder;
  folders = Array.isArray(s.folders) ? s.folders.map((f) => ({ name: f.name || '', emoji: f.emoji || '', color: f.color || '' })) : [];
  render();
  if (!folders.length) setStatus('Add at least one folder, then Save.', 'warn');
  refreshHistory();

  $('root').addEventListener('input', () => { updatePreviews(); showErrors(validate()); dirty(); });
  $('add').addEventListener('click', () => {
    if (folders.length >= MAX_FOLDERS) return;
    folders.push({ name: '', emoji: '', color: nextColor() });
    render();
    dirty();
    const names = document.querySelectorAll('#folders .name');
    names[names.length - 1].focus();
  });
  $('save').addEventListener('click', save);
  $('clear-history').addEventListener('click', async () => {
    if (!confirm('Forget all saved files? Already-saved media could then be downloaded again.')) return;
    await chrome.storage.local.remove('history');
    refreshHistory();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.history) refreshHistory();
  });
}

init();
