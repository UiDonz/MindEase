// common.js - small helpers shared by every page.

// Wrapper around fetch for our JSON API. Throws an Error with the server's message on failure.
async function api(path, { method = 'GET', body } = {}) {
  // Every non-GET request is sent as JSON (the server rejects anything else as a CSRF guard).
  if (method !== 'GET' && body === undefined) body = {};
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
  } catch {
    throw new Error('Network error — check your connection and try again.');
  }

  let data = {};
  try { data = await res.json(); } catch { /* non-JSON response */ }

  if (res.status === 401 && !path.startsWith('/api/auth/sign')) {
    window.location.href = '/signin'; // session expired
    throw new Error('Session expired.');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
  return data;
}

// Escape user/AI text before putting it into HTML (prevents XSS).
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Turns AI text into safe paragraphs, supporting **bold** only.
function formatText(text) {
  return escapeHtml(text)
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\n/g, '<br>')}</p>`)
    .join('');
}

let toastTimer;
function toast(message, type = 'info') {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.className = `toast show ${type === 'error' ? 'error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
}

// Show/hide password buttons.
document.querySelectorAll('.pw-toggle').forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = document.getElementById(btn.dataset.target);
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.textContent = show ? 'Hide' : 'Show';
  });
});
