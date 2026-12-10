const paths = {
  sliders: '<path d="M4 7h5m4 0h7M4 17h9m4 0h3"/><circle cx="11" cy="7" r="2"/><circle cx="15" cy="17" r="2"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5"/>',
  fit: '<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/>',
  files: '<path d="M8 7V3h8l4 4v10h-3M4 7h9l4 4v10H4zM12 7v5h5"/>',
  folder: '<path d="M3 6h6l2 3h10v11H3z"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  pulse: '<path d="M2 13h5l3-8 4 14 3-8 2 2h3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6l4 2"/>',
  tx: '<circle cx="12" cy="10" r="1.5"/><path d="M8 6a6 6 0 0 0 0 8m8-8a6 6 0 0 1 0 8M5 3a10 10 0 0 0 0 14M19 3a10 10 0 0 1 0 14m-7-6-4 10m4-10 4 10m-6-3h4"/>',
  rx: '<rect x="5" y="6" width="14" height="13" rx="3"/><rect x="9" y="10" width="6" height="5" rx="1"/><path d="M9 3v3m6-3v3m-6 13v2m6-2v2M2 10h3m-3 5h3m14-5h3m-3 5h3"/>',
  robot: '<rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 5v3M8 19v2m8-2v2M8 13h1m6 0h1"/><circle cx="12" cy="4" r="1"/>',
  upload: '<path d="M12 16V3m-5 5 5-5 5 5M4 15v5h16v-5"/>',
  download: '<path d="M12 3v13m-5-5 5 5 5-5M4 16v5h16v-5"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  play: '<path d="m7 4 13 8-13 8z"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  arrow: '<path d="M4 12h16m-7-7 7 7-7 7"/>',
  shield: '<path d="m12 3 8 3v6c0 5-5 8-8 10-3-2-8-5-8-10V6z"/><path d="m8 12 3 3 5-6"/>',
  file: '<path d="M5 3h9l5 5v13H5zM14 3v6h5M8 13h8m-8 4h6"/>',
  activity: '<path d="M3 20V8m5 12V4m5 16V11m5 9V6"/>',
  pin: '<path d="M19 10c0 5-7 11-7 11S5 15 5 10a7 7 0 0 1 14 0Z"/><circle cx="12" cy="10" r="2"/>'
};

export function icon(name) {
  return '<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + paths[name] + '</svg>';
}
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
export function download(name, data) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
export async function api(path, options) {
  const response = await fetch('/api/' + path, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || 'Request failed.');
  return body;
}

// WebViews may suppress native prompts. Keep focus, keyboard handling and cancellation in the page.
let promptQueue = Promise.resolve();
function requestModal(title, message, defaultValue, danger, type) {
  const show = () => new Promise(resolve => {
    let dialog = document.getElementById('modal-prompt');
    if (!dialog) {
      dialog = document.createElement('dialog'); dialog.id = 'modal-prompt'; document.body.append(dialog);
    }
    const previous = document.activeElement, inputMode = defaultValue !== undefined;
    dialog.setAttribute('aria-labelledby','modal-prompt-title');
    dialog.setAttribute('aria-describedby','modal-prompt-message');
    dialog.innerHTML = `<form method="dialog"><h2 id="modal-prompt-title">${esc(title)}</h2>
      <p id="modal-prompt-message">${esc(message)}</p>
      ${inputMode ? `<label class="field">${type === 'date' ? '实验日期' : '输入内容'}<input id="modal-prompt-input" type="${type}" value="${esc(defaultValue)}" required></label>` : ''}
      <div class="actions"><button value="cancel" formnovalidate>取消</button><button value="ok" class="${danger ? 'danger' : 'primary'}">确认</button></div></form>`;
    dialog.returnValue = '';
    dialog.addEventListener('close',() => {
      const result = dialog.returnValue === 'ok' ? (inputMode ? dialog.querySelector('input').value : true) : (inputMode ? null : false);
      if (previous?.isConnected) previous.focus();
      resolve(result);
    },{once:true});
    dialog.showModal();
    (dialog.querySelector('input') ?? dialog.querySelector('button[value="cancel"]')).focus();
  });
  const result = promptQueue.then(show);
  promptQueue = result.catch(() => {});
  return result;
}
export const confirmModal = (title,message,danger=false) => requestModal(title,message,undefined,danger,'text');
export const promptModal = (title,message,defaultValue='',type='text') => requestModal(title,message,defaultValue,false,type);
export const sample = index => index == null ? '—' : String(index).padStart(3, '0');
export const time = iso => new Date(iso).toLocaleTimeString('en-GB', { hour12: false });
export function duration(from, to = Date.now()) {
  const seconds = Math.max(0, Math.floor((new Date(to) - new Date(from)) / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
}
