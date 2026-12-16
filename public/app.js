import { renderQrSvg } from './qr.js?v=47';

const $ = (s, e = document) => e.querySelector(s);
const $$ = (s, e = document) => Array.from(e.querySelectorAll(s));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const api = async (path, opt = {}) => {
  const r = await fetch(path, opt);
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && !path.startsWith('/api/auth/')) {
    if (state.auth) state.auth.authenticated = false;
    updateHeaderUser(null);
    showAuthOverlay('Session expired. Please unlock Cliphunt again.');
    throw new Error(j.error || 'Authentication required');
  }
  if (r.status === 402) {
    openUsagePage().catch(() => {});
  }
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
};
const post = (path, body, method = 'POST') =>
  api(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });

const fmt = (t) => {
  t = Math.max(0, Number(t) || 0);
  const m = Math.floor(t / 60);
  const s = (t % 60).toFixed(1).padStart(4, '0');
  return `${m}:${s}`;
};
const parseTime = (v) => {
  const s = String(v).trim();
  if (s.includes(':')) {
    const p = s.split(':').map(Number);
    return p.reduce((a, x) => a * 60 + x, 0);
  }
  return Number(s);
};
const getPath = (o, p) => p.split('.').reduce((a, k) => a?.[k], o);
const setPath = (o, p, v) => {
  const ks = p.split('.');
  const last = ks.pop();
  ks.reduce((a, k) => (a[k] ??= {}), o)[last] = v;
};

const state = { config: {}, music: [], projects: [], pid: null, project: null, draft: null, origText: '', previewMode: 'original', saveTimer: null, recorder: null, tasks: [] };

function toast(msg, bad = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (bad ? ' bad' : '');
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), bad ? 6000 : 2600);
}

// ---------- background tasks UI ----------
async function fetchTasks() {
  try {
    const res = await api('/api/tasks');
    state.tasks = res.tasks || [];
    renderTasksBadge();
    if ($('#tasks-modal')?.open) {
      renderTasksModal();
    }
  } catch {}
}

function renderTasksBadge() {
  const btn = $('#tasks-btn');
  const label = $('#tasks-label');
  if (!btn || !label) return;
  const count = state.tasks?.length || 0;
  label.textContent = `Tasks (${count})`;
  if (count > 0) {
    btn.classList.add('has-active');
    btn.title = `${count} background task(s) active. Click to view or cancel.`;
  } else {
    btn.classList.remove('has-active');
    btn.title = 'No active background tasks';
  }
}

function renderTasksModal() {
  const cont = $('#tasks-list-container');
  const cancelAllBtn = $('#tasks-cancel-all-btn');
  const sub = $('#tasks-count-sub');
  if (!cont) return;

  const tasks = state.tasks || [];
  if (sub) {
    sub.textContent = tasks.length
      ? `${tasks.length} task(s) currently active or queued in background`
      : 'All background tasks idle';
  }
  if (cancelAllBtn) {
    cancelAllBtn.disabled = tasks.length === 0;
  }

  if (!tasks.length) {
    cont.innerHTML = `
      <div class="tasks-empty">
        <h4>No background tasks running</h4>
        <p class="note">When videos are being analyzed or clips are rendering, they will appear here with live progress and cancel buttons.</p>
      </div>`;
    return;
  }

  cont.innerHTML = `
    <div class="tasks-list">
      ${tasks
        .map((t) => {
          const isAnalysis = t.type === 'analysis';
          const badgeClass = isAnalysis ? 'analysis' : 'render';
          const badgeText = isAnalysis ? 'Analysis' : 'Render';
          const displayTitle = t.title || (isAnalysis ? 'Project Video' : 'Clip');
          return `
            <div class="task-card" data-task-id="${esc(t.id)}">
              <div class="task-card-info">
                <div class="task-card-head">
                  <span class="task-badge ${badgeClass}">${badgeText}</span>
                  <span class="task-card-title">${esc(displayTitle)}</span>
                </div>
                <div class="task-card-stage">
                  <span>${esc(t.stage)}</span>
                  <span>·</span>
                  <strong>${t.progress}%</strong>
                </div>
                <div class="bar"><i style="width:${Math.max(3, t.progress)}%"></i></div>
              </div>
              <div class="task-actions">
                <button type="button" class="ghost danger task-cancel-btn" data-cancel-task="${esc(t.id)}" title="Stop this background task">✕ Stop</button>
              </div>
            </div>`;
        })
        .join('')}
    </div>`;
}

function wireBackgroundTasks() {
  const btn = $('#tasks-btn');
  const modal = $('#tasks-modal');
  const cancelAllBtn = $('#tasks-cancel-all-btn');
  const cont = $('#tasks-list-container');

  btn?.addEventListener('click', () => {
    fetchTasks();
    modal?.showModal();
    renderTasksModal();
  });

  cancelAllBtn?.addEventListener('click', async () => {
    if (!confirm('Are you sure you want to stop and cancel ALL running and queued background tasks?')) return;
    cancelAllBtn.disabled = true;
    try {
      const res = await post('/api/tasks/cancel-all', {});
      toast(`Stopped ${res.cancelledCount || 0} background task(s)`);
      await fetchTasks();
      await loadProjects();
      if (state.pid) await selectProject(state.pid);
    } catch (err) {
      toast(err.message, true);
    } finally {
      cancelAllBtn.disabled = false;
    }
  });

  cont?.addEventListener('click', async (e) => {
    const cancelBtn = e.target.closest('[data-cancel-task]');
    if (!cancelBtn) return;
    const taskId = cancelBtn.dataset.cancelTask;
    cancelBtn.disabled = true;
    cancelBtn.textContent = 'Stopping…';
    try {
      await post(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, {});
      toast('Task cancelled successfully');
      await fetchTasks();
      await loadProjects();
      if (state.pid) await selectProject(state.pid);
    } catch (err) {
      toast(err.message, true);
    }
  });
}

// ---------- auth & init ----------
let appBooted = false;
let pollTimerStarted = false;
let authMode = 'login';

function setAuthMode(mode) {
  authMode = mode === 'register' ? 'register' : 'login';
  $$('#auth-mode-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.authMode === authMode));
  const isReg = authMode === 'register';
  if ($('#auth-name-wrap')) $('#auth-name-wrap').hidden = !isReg;
  if ($('#auth-name-input')) $('#auth-name-input').required = isReg;
  if ($('#auth-email-input')) $('#auth-email-input').required = isReg;
  if ($('#auth-email-hint')) $('#auth-email-hint').hidden = isReg;
  if ($('#auth-modal-title')) $('#auth-modal-title').textContent = isReg ? 'Create Creator Account' : 'Sign In to Cliphunt';
  if ($('#auth-modal-sub')) $('#auth-modal-sub').textContent = isReg ? 'Register to upload videos and generate clips in your own workspace.' : 'Access your projects, clips, and schedules.';
  if ($('#auth-login-submit')) $('#auth-login-submit').textContent = isReg ? 'Create Account & Start' : 'Sign In';
  if ($('#auth-ref-wrap')) $('#auth-ref-wrap').hidden = !isReg;
  if ($('#auth-password-input')) $('#auth-password-input').placeholder = isReg ? 'At least 6 characters...' : 'Enter password...';
  if ($('#auth-login-error')) $('#auth-login-error').hidden = true;
}

function resolveEffectiveTheme(pref) {
  if (pref === 'dark') return 'dark';
  if (pref === 'light') return 'light';
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function activeThemeStorageKey(user = state.auth?.user) {
  return user?.id ? `cliphunt_theme_${user.id}` : 'cliphunt_theme_guest';
}

function applyThemePref(pref = 'system', { persistServer = false } = {}) {
  const clean = ['light', 'dark', 'system'].includes(pref) ? pref : 'system';
  const eff = resolveEffectiveTheme(clean);
  document.documentElement.dataset.theme = eff;
  document.documentElement.dataset.themePref = clean;
  try {
    localStorage.setItem('cliphunt_theme', clean);
    localStorage.setItem(activeThemeStorageKey(), clean);
  } catch {}
  $$('#settings-theme-seg button').forEach((b) => b.classList.toggle('on', b.dataset.themeVal === clean));
  const fBtn = $('#footer-theme-toggle');
  if (fBtn) {
    const label = clean === 'dark' ? '🌙 Theme: Dark' : clean === 'light' ? '☀️ Theme: Light' : `🌓 Theme: Auto (${eff === 'dark' ? 'Dark' : 'Light'})`;
    fBtn.textContent = label;
  }
  if (persistServer && state.auth?.authenticated && state.auth?.user?.id) {
    state.auth.user.theme = clean;
    post('/api/auth/theme', { theme: clean }, 'PATCH').catch(() => {});
  }
}

let themeWired = false;
function wireThemeManager() {
  if (themeWired) return;
  themeWired = true;
  $('#settings-theme-seg')?.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-theme-val]');
    if (!b) return;
    applyThemePref(b.dataset.themeVal, { persistServer: true });
    toast(`Theme set to ${b.dataset.themeVal}`);
  });
  $('#footer-theme-toggle')?.addEventListener('click', () => {
    const cur = document.documentElement.dataset.themePref || 'system';
    const next = cur === 'system' ? 'dark' : cur === 'dark' ? 'light' : 'system';
    applyThemePref(next, { persistServer: true });
  });
  try {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener?.('change', () => {
      if ((document.documentElement.dataset.themePref || 'system') === 'system') {
        applyThemePref('system', { persistServer: false });
      }
    });
  } catch {}
}

function updateHeaderUser(user) {
  state.auth = { ...(state.auth || {}), user: user || null };
  if (user) state.auth.authenticated = true;
  try {
    const saved = user?.theme && ['light', 'dark', 'system'].includes(user.theme)
      ? user.theme
      : (localStorage.getItem(activeThemeStorageKey(user)) || (user ? 'system' : (localStorage.getItem('cliphunt_theme_guest') || 'system')));
    applyThemePref(saved, { persistServer: false });
  } catch {}
  const btn = $('#auth-logout-btn');
  const lbl = $('#auth-user-label');
  const setUser = $('#settings-user-info');
  const setMeta = $('#settings-user-meta');
  const setLogout = $('#settings-logout-btn');
  const pwToggle = $('#settings-pw-toggle-btn');
  const pwAdminNote = $('#pw-admin-note');
  const pwForm = $('#pw-update-form');
  const pwCurWrap = $('#pw-current-wrap');
  const pwCur = $('#pw-current');
  if (setUser) {
    setUser.textContent = user
      ? `${user.name || 'Creator'}${user.email && user.email !== 'local' ? ` (${user.email})` : ''}`
      : 'Not Signed In';
  }
  if (setMeta) {
    if (!user) setMeta.textContent = state.auth?.authEnabled ? 'Sign in to access your workspace' : 'Open local workspace';
    else if (user.id === 'admin') setMeta.textContent = 'Workspace Admin account';
    else setMeta.textContent = user.hasPassword === false ? 'Signed in with Google (no local password set yet)' : 'Email & Password enabled';
  }
  if (setLogout) {
    setLogout.hidden = !state.auth?.authEnabled;
    setLogout.textContent = user ? 'Sign Out' : 'Sign In';
  }
  if (pwToggle) pwToggle.hidden = !(state.auth?.authEnabled && user);
  if (pwAdminNote) pwAdminNote.hidden = user?.id !== 'admin';
  if (pwForm) pwForm.hidden = user?.id === 'admin';
  if (pwCurWrap) pwCurWrap.hidden = user?.hasPassword === false;
  if (pwCur) pwCur.required = user?.hasPassword !== false;
  const isAdmin = Boolean(user && (user.role === 'admin' || user.id === 'admin'));
  if ($('#admin-panel-btn')) $('#admin-panel-btn').hidden = !isAdmin;
  if ($('#storage-btn')) $('#storage-btn').hidden = !isAdmin;
  if ($('#autopilot-btn')) $('#autopilot-btn').hidden = !isAdmin;
  if (!btn || !lbl) return;
  if (user) {
    lbl.textContent = user.name || user.email || 'Account';
    btn.title = 'Profile & Settings';
  } else {
    lbl.textContent = state.auth?.authEnabled ? 'Sign In' : 'Account';
    btn.title = state.auth?.authEnabled ? 'Sign in to Cliphunt' : 'Profile & Settings';
  }
}

function showAuthOverlay(errMsg = '') {
  const ov = $('#auth-overlay');
  if (!ov) return;
  ov.hidden = false;
  ov.style.display = 'flex';
  const errEl = $('#auth-login-error');
  if (errEl) {
    errEl.hidden = !errMsg;
    errEl.textContent = errMsg || '';
  }
  setTimeout(() => {
    if (authMode === 'register') $('#auth-name-input')?.focus();
    else $('#auth-email-input')?.focus();
  }, 50);
}

function hideAuthOverlay() {
  const ov = $('#auth-overlay');
  if (!ov) return;
  ov.hidden = true;
  ov.style.display = 'none';
}

function wireAuth(allowReg = true, googleEnabled = false) {
  if (!allowReg && $('#auth-mode-tabs')) {
    $('#auth-mode-tabs').hidden = true;
  }
  if ($('#auth-google-wrap')) {
    $('#auth-google-wrap').hidden = !googleEnabled;
  }
  $('#auth-google-btn')?.addEventListener('click', async () => {
    const btn = $('#auth-google-btn');
    const errEl = $('#auth-login-error');
    if (errEl) errEl.hidden = true;
    btn.disabled = true;
    try {
      const redirectUri = `${window.location.origin}/api/auth/google/callback`;
      const { url } = await api(`/api/auth/google?redirectUri=${encodeURIComponent(redirectUri)}`);
      window.location.href = url;
    } catch (err) {
      btn.disabled = false;
      if (errEl) {
        errEl.hidden = false;
        errEl.textContent = err.message;
      } else {
        toast(err.message, true);
      }
    }
  });
  $('#auth-mode-tabs')?.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-auth-mode]');
    if (b) setAuthMode(b.dataset.authMode);
  });

  $('#auth-login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const nameInput = $('#auth-name-input');
    const emailInput = $('#auth-email-input');
    const passInput = $('#auth-password-input');
    const btn = $('#auth-login-submit');
    const errEl = $('#auth-login-error');
    const password = passInput?.value || '';
    const email = emailInput?.value?.trim() || '';
    const name = nameInput?.value?.trim() || '';
    if (!password) return;

    btn.disabled = true;
    btn.textContent = authMode === 'register' ? 'Creating Account…' : 'Signing In…';
    if (errEl) errEl.hidden = true;
    try {
      const endpoint = authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
      const referralCode = ($('#auth-ref-input')?.value || '').trim().toUpperCase();
      const payload = authMode === 'register' ? { name, email, password, referralCode } : { email, password };
      const res = await post(endpoint, payload);
      if (passInput) passInput.value = '';
      if (nameInput) nameInput.value = '';
      hideAuthOverlay();
      if ($('#auth-logout-btn')) $('#auth-logout-btn').hidden = false;
      updateHeaderUser(res.user);
      state.pid = null;
      state.project = null;
      state.projects = [];
      closeEditor();
      const postLoginPath = window.location.pathname;
      if (postLoginPath === '/usage' || postLoginPath === '/studio/usage') showUsagePageView();
      else if (postLoginPath === '/feedback') showFeedbackPageView();
      else if (postLoginPath === '/help') showHelpPageView();
      else hideLandingView();
      if (!appBooted) await bootApp();
      else {
        state.config = await api('/api/config').catch(() => state.config);
        syncSettingsBrandLogoUI();
        await loadBillingStatus();
        await loadProjects();
        if (state.projects.length) await selectProject(state.projects[0].id);
        else renderMain();
        if (postLoginPath === '/usage' || postLoginPath === '/studio/usage') await openUsagePage({ pushHistory: false });
        else if (postLoginPath === '/feedback') await openFeedbackPage({ pushHistory: false });
        else if (postLoginPath === '/help') openHelpPage({ pushHistory: false });
      }
      toast(authMode === 'register' ? `Welcome, ${res.user?.name || 'Creator'}!` : 'Signed in successfully');
    } catch (err) {
      if (errEl) {
        errEl.hidden = false;
        errEl.textContent = err.message;
      }
    } finally {
      btn.disabled = false;
      btn.textContent = authMode === 'register' ? 'Create Account & Start' : 'Sign In';
    }
  });

  $('#auth-close-btn')?.addEventListener('click', () => {
    hideAuthOverlay();
  });
  $('#auth-overlay')?.addEventListener('click', (e) => {
    if (e.target === $('#auth-overlay')) hideAuthOverlay();
  });

  $('#auth-logout-btn')?.addEventListener('click', () => {
    if (state.auth?.authEnabled && !state.auth?.authenticated) {
      setAuthMode('login');
      showAuthOverlay('');
      return;
    }
    $('#settings-btn')?.click();
  });
}

async function performLogout() {
  if (state.auth?.authEnabled && !state.auth?.authenticated) {
    setAuthMode('login');
    showAuthOverlay('');
    return;
  }
  await post('/api/auth/logout', {}).catch(() => {});
  if (state.auth) state.auth.authenticated = false;
  updateHeaderUser(null);
  state.pid = null;
  state.project = null;
  state.projects = [];
  closeEditor();
  for (const id of ['settings-modal', 'admin-login-modal', 'yt-modal', 'yt-upload-modal', 'batch-sched-modal']) {
    const dlg = $(`#${id}`);
    if (dlg?.open) dlg.close();
  }
  for (const vid of ['admin-page-view', 'usage-page-view', 'library-page-view', 'posts-page-view', 'feedback-page-view', 'help-page-view']) {
    if ($(`#${vid}`)) $(`#${vid}`).hidden = true;
  }
  hideAuthOverlay();
  renderList();
  renderMain();
  if (window.location.pathname !== '/' || window.location.hash) {
    window.history.replaceState({}, document.title, '/');
  }
  showLandingView();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function hideAllMainViews() {
  for (const id of ['landing-view', 'workspace-layout', 'admin-page-view', 'usage-page-view', 'library-page-view', 'posts-page-view', 'feedback-page-view', 'help-page-view']) {
    if ($(`#${id}`)) $(`#${id}`).hidden = true;
  }
}

function syncHeaderNavMode() {
  const authed = Boolean(state.auth?.authenticated || !state.auth?.authEnabled);
  if ($('#public-nav-actions')) $('#public-nav-actions').hidden = authed;
  if ($('#app-nav-actions')) $('#app-nav-actions').hidden = !authed;
}

function showLandingView() {
  hideAllMainViews();
  if ($('#landing-view')) $('#landing-view').hidden = false;
  if ($('#public-nav-actions')) $('#public-nav-actions').hidden = false;
  if ($('#app-nav-actions')) $('#app-nav-actions').hidden = true;
  loadPublicCatalog();
}

function hideLandingView() {
  hideAllMainViews();
  if ($('#workspace-layout')) $('#workspace-layout').hidden = false;
  if ($('#public-nav-actions')) $('#public-nav-actions').hidden = true;
  if ($('#app-nav-actions')) $('#app-nav-actions').hidden = false;
}

function showAdminPageView() {
  hideAllMainViews();
  if ($('#admin-page-view')) $('#admin-page-view').hidden = false;
  syncHeaderNavMode();
}

function showUsagePageView() {
  hideAllMainViews();
  if ($('#usage-page-view')) $('#usage-page-view').hidden = false;
  syncHeaderNavMode();
}

function showLibraryPageView() {
  hideAllMainViews();
  if ($('#library-page-view')) $('#library-page-view').hidden = false;
  syncHeaderNavMode();
}

function showPostsPageView() {
  hideAllMainViews();
  if ($('#posts-page-view')) $('#posts-page-view').hidden = false;
  syncHeaderNavMode();
}

function showFeedbackPageView() {
  hideAllMainViews();
  if ($('#feedback-page-view')) $('#feedback-page-view').hidden = false;
  const guestBox = $('#fb-guest-fields');
  const authed = Boolean(state.auth?.authenticated && state.auth?.user?.id);
  if (guestBox) guestBox.hidden = authed;
  syncHeaderNavMode();
}

function showHelpPageView() {
  hideAllMainViews();
  if ($('#help-page-view')) $('#help-page-view').hidden = false;
  syncHeaderNavMode();
}

function initPasswordToggles() {
  document.querySelectorAll('input[type="password"].has-toggle').forEach(input => {
    // Avoid double-initialization
    if (input.dataset.pwToggleInitialized === 'true') return;
    input.dataset.pwToggleInitialized = 'true';

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'pw-toggle';
    toggle.textContent = '👁';
    toggle.setAttribute('aria-label', 'Show password');
    toggle.style.cssText = 'position:absolute;right:8px;top:68%;transform:translateY(-50%);border:none;background:none;cursor:pointer;font-size:18px;line-height:1;padding:0;display:flex;align-items:center;justify-content:center';
    toggle.tabIndex = -1;

    toggle.addEventListener('click', (e) => {
      e.preventDefault();
      const isPwd = input.type === 'password';
      input.type = isPwd ? 'text' : 'password';
      toggle.textContent = isPwd ? '🙈' : '👁';
      toggle.setAttribute('aria-label', isPwd ? 'Hide password' : 'Show password');
    });

    // Ensure parent has relative positioning for absolute toggle
    const parent = input.parentElement;
    if (parent && getComputedStyle(parent).position === 'static') {
      parent.style.position = 'relative';
    }
    // Ensure input has right padding
    if (!input.style.paddingRight || input.style.paddingRight === '0px') {
      input.style.paddingRight = '40px';
    }

    input.insertAdjacentElement('afterend', toggle);
  });
}

async function init() {
  try {
    const sp = new URLSearchParams(window.location.search);
    const urlRef = (sp.get('ref') || '').trim().toUpperCase();
    if (urlRef) localStorage.setItem('cliphunt_ref', urlRef);
    const savedRef = localStorage.getItem('cliphunt_ref') || '';
    if (savedRef && $('#auth-ref-input') && !$('#auth-ref-input').value) {
      $('#auth-ref-input').value = savedRef;
    }
  } catch {}
  if (window.location.search.includes('google=connected')) {
    toast('Signed in with Google! Connect your YouTube channel anytime from the header.');
    window.history.replaceState({}, document.title, window.location.pathname);
  }
  const auth = await fetch('/api/auth/status').then((r) => r.json()).catch(() => ({ authEnabled: false, allowRegistration: true, googleEnabled: false, authenticated: true }));
  state.auth = auth;
  wireAuth(auth.allowRegistration !== false, Boolean(auth.googleEnabled));
  wirePublicLanding();
  initPasswordToggles();
  $('#brand-home-link')?.addEventListener('click', (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
    e.preventDefault();
    if (window.location.pathname !== '/' || window.location.hash) {
      window.history.pushState({}, document.title, '/');
    }
    if (state.auth?.authenticated || !state.auth?.authEnabled) hideLandingView();
    else showLandingView();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  $('#nav-more-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('#nav-more-menu');
    if (!menu) return;
    const open = menu.hidden;
    menu.hidden = !open;
    $('#nav-more-btn')?.setAttribute('aria-expanded', String(open));
  });
  $('#nav-more-menu')?.addEventListener('click', () => {
    $('#nav-more-menu').hidden = true;
    $('#nav-more-btn')?.setAttribute('aria-expanded', 'false');
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#nav-more-wrap') && $('#nav-more-menu') && !$('#nav-more-menu').hidden) {
      $('#nav-more-menu').hidden = true;
      $('#nav-more-btn')?.setAttribute('aria-expanded', 'false');
    }
  });
  wireAdminPortal();
  wireFeedbackAndHelpPages();
  wireThemeManager();

  const curPath = window.location.pathname;
  if (auth.authEnabled) {
    const lockBtn = $('#auth-logout-btn');
    if (lockBtn) lockBtn.hidden = false;
    updateHeaderUser(auth.user);
    if (!auth.authenticated) {
      if (curPath === '/feedback') {
        openFeedbackPage({ pushHistory: false });
        return;
      }
      if (curPath === '/help') {
        openHelpPage({ pushHistory: false });
        return;
      }
      showLandingView();
      if (curPath === '/admin') {
        $('#admin-login-modal')?.showModal();
      } else if (curPath === '/usage' || curPath === '/studio/usage' || curPath === '/library' || curPath === '/posts') {
        showAuthOverlay('Sign in to access your Cliphunt studio.');
      }
      return;
    }
  }
  if (curPath === '/admin' && auth.user?.role === 'admin') {
    showAdminPageView();
  } else if (curPath === '/usage' || curPath === '/studio/usage') {
    showUsagePageView();
  } else if (curPath === '/library') {
    showLibraryPageView();
  } else if (curPath === '/posts') {
    showPostsPageView();
  } else if (curPath === '/feedback') {
    showFeedbackPageView();
  } else if (curPath === '/help') {
    showHelpPageView();
  } else {
    hideLandingView();
  }
  await bootApp();
}

async function bootApp() {
  if (appBooted) return;
  appBooted = true;
  if (window.location.search.includes('youtube=connected')) {
    toast('YouTube account connected successfully!');
    window.history.replaceState({}, document.title, window.location.pathname);
  }

  wireBackgroundTasks();
  [state.config, state.music] = await Promise.all([api('/api/config'), api('/api/music')]);
  const c = state.config;
  renderYouTubeChip();
  syncSettingsBrandLogoUI();
  const capsEl = $('#caps');
  if (capsEl) {
    capsEl.innerHTML = [
      [c.transcribe !== 'none', `Speech: ${c.transcribe === 'none' ? 'off' : c.transcribe}`],
      [c.llm, c.llm ? `AI picks: ${c.llmProvider === 'openrouter' && c.llmModel ? c.llmModel.split('/').pop() : c.llmProvider}` : 'AI picks: basic'],
      [c.tts, c.tts ? 'Voice-over AI: on' : 'Voice-over AI: off'],
    ].map(([on, t]) => `<span class="chip ${on ? 'on' : ''}">${t}</span>`).join('');
  }

  $('#yt-status-chip')?.addEventListener('click', openYouTubeSettingsModal);
  wireSettingsModal();
  wireMusicLibraryModal();
  wireMobileExportModal();
  wireYouTubeModals();
  wireYouTubeCookies();
  fetchYouTubeCookiesInfo();
  wireAutopilot();
  wireStorageModal();
  wireUsagePage();
  wireLibraryAndPostsPages();
  loadStorageStats();
  await loadBillingStatus();
  if (window.location.pathname === '/usage' || window.location.pathname === '/studio/usage') {
    await openUsagePage({ pushHistory: false }).catch(() => {});
  } else if (window.location.pathname === '/library') {
    await openLibraryPage({ pushHistory: false }).catch(() => {});
  } else if (window.location.pathname === '/posts') {
    await openPostsPage({ pushHistory: false }).catch(() => {});
  } else if (window.location.pathname === '/feedback') {
    await openFeedbackPage({ pushHistory: false }).catch(() => {});
  } else if (window.location.pathname === '/help') {
    openHelpPage({ pushHistory: false });
  } else if (window.location.pathname === '/admin') {
    if (state.auth?.user?.role === 'admin') {
      await openAdminPanelPage({ pushHistory: false }).catch(() => {});
    } else {
      toast('Administrator access required', true);
      window.history.replaceState({}, document.title, '/');
    }
  }

  if (!c.youtube) $('[data-src=youtube]').hidden = true;
  const lim = c.tokenLimits || {};
  const note = $('#token-note');
  if (note) note.textContent = `Each project can spend ${Number(lim.project || 0).toLocaleString()} analysis tokens. One clip's post copy is capped at ${Number(lim.clip || 0).toLocaleString()}. The Clips field is how many moments are analyzed.`;
  $('#aspect').innerHTML = c.aspects.map((a) => `<option>${a}</option>`).join('');
  await loadProjects();
  if (!state.pid && state.projects.length) {
    const hash = window.location.hash.slice(1);
    const target = state.projects.find((p) => p.id === hash) || state.projects[0];
    if (target) await selectProject(target.id);
  } else {
    renderMain();
  }
  if (!pollTimerStarted) {
    pollTimerStarted = true;
    setInterval(tick, 1500);
  }
}

async function loadProjects() {
  state.projects = await api('/api/projects');
  renderList();
}

function renderList() {
  const ul = $('#plist');
  const countBadge = $('#project-count-badge');
  if (countBadge) countBadge.textContent = state.projects.length;

  const query = ($('#project-search')?.value || '').trim().toLowerCase();
  const filtered = query
    ? state.projects.filter((p) => (p.title || '').toLowerCase().includes(query) || (p.source?.url || '').toLowerCase().includes(query))
    : state.projects;

  if (!filtered.length) {
    ul.innerHTML = query
      ? '<li class="empty">No matching creator projects found.</li>'
      : '<li class="empty">No projects yet. Add a video above.</li>';
    return;
  }
  ul.innerHTML = filtered
    .map((p) => {
      const meta = p.status === 'ready' ? `${p.clipCount} clips` : p.status === 'cancelled' ? 'Cancelled' : p.status === 'error' ? 'Failed' : `${p.stage} ${p.progress}%`;
      return `<li data-id="${p.id}" tabindex="0" role="button" class="${p.id === state.pid ? 'on' : ''}"><span class="name">${esc(p.title || 'Untitled')}</span><span class="meta">${esc(meta)}</span></li>`;
    })
    .join('');
}
$('#project-search')?.addEventListener('input', () => renderList());
$('#plist').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-id]');
  if (li) selectProject(li.dataset.id);
});
$('#plist').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const li = e.target.closest('li[data-id]');
  if (li) {
    e.preventDefault();
    selectProject(li.dataset.id);
  }
});
window.addEventListener('hashchange', () => {
  const hash = window.location.hash.slice(1);
  if (hash && hash !== state.pid && state.projects?.some((p) => p.id === hash)) {
    selectProject(hash);
  }
});

async function selectProject(id) {
  state.pid = id;
  if (window.location.pathname === '/' && window.location.hash.slice(1) !== id) {
    window.location.hash = id;
  }
  closeEditor();
  state.project = await api(`/api/projects/${id}`);
  renderList();
  renderMain();
}

async function tick() {
  if (state.auth?.authEnabled && !state.auth?.authenticated) return;
  try {
    await fetchTasks();
    const busy = state.projects.some((p) => p.status === 'processing' || p.status === 'queued');
    if (busy) await loadProjects();
    if (!state.pid) return;
    const p = state.project;
    const active = !p || p.status === 'processing' || p.status === 'queued' || p.clips?.some((c) => c.status === 'rendering' || c.status === 'queued' || c.youtube?.status === 'uploading');
    if (!active) return;
    const fresh = await api(`/api/projects/${state.pid}`);
    state.project = fresh;
    if (p && p.status !== 'ready' && fresh.status === 'ready') renderMain();
    else if (fresh.status === 'ready') updateCards();
    else renderMain();
    if (state.draft) syncEditorStatus();
    if (ytActiveClipId && $('#yt-upload-modal')?.open) syncYouTubeUploadModal(ytActiveClipId);
  } catch {}
}

// ---------- new project form ----------
let uploaded = null;
document.querySelectorAll('#new .seg button').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('#new .seg button').forEach((x) => x.classList.toggle('on', x === b));
    $('#src-upload').hidden = b.dataset.src !== 'upload';
    $('#src-youtube').hidden = b.dataset.src !== 'youtube';
  })
);
const drop = $('#drop');
['dragover', 'dragenter'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, () => drop.classList.remove('over')));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  if (e.dataTransfer.files[0]) { $('#file').files = e.dataTransfer.files; onFile(); }
});
$('#file').addEventListener('change', onFile);

function uploadFile(file) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/uploads?name=${encodeURIComponent(file.name)}`);
    $('#upbar').hidden = false;
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) $('#upbar i').style.width = `${(e.loaded / e.total) * 100}%`; };
    xhr.onload = () => {
      let j = {};
      try { j = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status === 401) {
        showAuthOverlay('Session expired. Please sign in again.');
      }
      xhr.status === 200 ? resolve(j) : reject(new Error(j.error || 'Upload failed'));
    };
    xhr.onerror = () => reject(new Error('Upload failed. Check your connection.'));
    xhr.send(file);
  });
}
function onFile() {
  const f = $('#file').files[0];
  uploaded = null;
  $('#drop-text').textContent = f ? `${f.name} (${(f.size / 1048576).toFixed(0)} MB)` : 'Choose a video or drop it here';
}

$('#new').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#go');
  const yt = !$('#src-youtube').hidden;
  try {
    const count = Number($('#count').value);
    const minLen = Number($('#minLen').value);
    const maxLen = Number($('#maxLen').value);
    if (!Number.isFinite(count) || count < 1 || count > 20) throw new Error('Clips must be between 1 and 20');
    if (!Number.isFinite(minLen) || minLen < 8 || minLen > 120) throw new Error('Shortest length must be between 8s and 120s');
    if (!Number.isFinite(maxLen) || maxLen < 15 || maxLen > 180) throw new Error('Longest length must be between 15s and 180s');
    if (minLen >= maxLen) throw new Error('Shortest (s) must be less than Longest (s)');
    if (!$('#rights').checked) throw new Error('Confirm that you have the rights to use this video');
    btn.disabled = true;
    const body = {
      title: $('#ptitle').value,
      rightsConfirmed: true,
      options: {
        count,
        minLen,
        maxLen,
        aspect: $('#aspect').value,
        prompt: $('#prompt').value,
        skipIntroChapter: $('#skip-intro-chapter')?.checked !== false,
      },
    };
    if (yt) {
      if (!$('#yt').value.trim()) throw new Error('Paste a YouTube link');
      body.youtubeUrl = $('#yt').value.trim();
    } else {
      const f = $('#file').files[0];
      if (!f) throw new Error('Choose a video file first');
      btn.textContent = 'Uploading…';
      body.uploadId = (uploaded ||= await uploadFile(f)).uploadId;
    }
    const p = await post('/api/projects', body);
    toast('Started. Clips appear as soon as they are ready.');
    uploaded = null;
    $('#file').value = '';
    $('#drop-text').textContent = 'Choose a video or drop it here';
    $('#ptitle').value = '';
    $('#yt').value = '';
    $('#upbar').hidden = true;
    $('#upbar i').style.width = '0';
    await loadProjects();
    await selectProject(p.id);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Find clips';
  }
});

// ---------- project view ----------
function renderMain() {
  const m = $('#main');
  const p = state.project;
  if (!p) {
    m.innerHTML = `<div class="card"><h2>Start with a video</h2><p class="sub">Upload a podcast, stream or interview, or paste a YouTube link you have rights to. Cliphunt finds the strongest moments and turns each into a vertical clip with captions, a title and music.</p></div>`;
    return;
  }
  const tokens = p.usage?.total ? ` · ${(p.usage.total).toLocaleString()} analysis tokens${state.config.tokenLimits?.project ? ` / ${Number(state.config.tokenLimits.project).toLocaleString()}` : ''}` : '';
  const head = `<div class="head">
    <div style="flex:1;min-width:0">
      <div class="project-title-row" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <h2 id="p-title-text" style="margin:0;cursor:pointer" title="Click to rename project">${esc(p.title || 'Untitled')}</h2>
        <button type="button" class="ghost p-rename-btn" id="p-rename-btn" style="padding:2px 8px;font-size:12px;border-radius:6px;display:inline-flex;align-items:center;gap:4px;color:var(--soft)" title="Rename project">
          ✏️ <span style="font-size:11.5px;font-weight:600">Rename</span>
        </button>
        <div id="p-rename-box" style="display:none;align-items:center;gap:6px">
          <input type="text" id="p-rename-input" value="${esc(p.title || '')}" placeholder="Enter project name..." maxlength="120" style="font-size:17px;font-weight:700;padding:4px 10px;width:min(340px,60vw);border-radius:6px;border:1.5px solid var(--signal)">
          <button type="button" class="primary" id="p-rename-save" style="padding:5px 12px;font-size:12px;font-weight:600">Save</button>
          <button type="button" class="ghost" id="p-rename-cancel" style="padding:5px 8px;font-size:12px">Cancel</button>
        </div>
      </div>
      <p class="sub">${p.duration ? `${fmt(p.duration)} long` : ''}${p.language ? ` · ${esc(p.language)}` : ''}${p.method ? ` · picked by ${p.method === 'llm' ? 'AI' : p.method}` : ''}${tokens}</p>
    </div>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      ${p.hasTranscript && state.config.llm && p.clips?.length ? `<button class="ghost" id="fix-all-captions" title="Automatically fix speech-to-text typos across all clips">✨ AI Fix All Captions</button>` : ''}
      ${p.clips?.some((c) => c.status !== 'done' && c.status !== 'rendering') ? `<button class="primary" id="render-all-btn" style="margin:0;padding:7px 14px;font-size:13px" title="Queue all unrendered clips to render sequentially in background">⚡ Render All Clips</button>` : ''}
      ${p.clips?.some((c) => c.outputFile && c.youtube?.status !== 'uploaded' && c.youtube?.status !== 'uploading') ? `<button class="ghost" id="batch-schedule-btn" title="Schedule unscheduled rendered clips across India/US Prime-Time slots">🚀 One-Go / Schedule All</button>` : ''}
      ${p.clips?.some((c) => c.outputFile) && !p.rawPruned ? `<button class="ghost danger" id="prune-raw-btn" title="Delete raw 4GB source files to free up local disk space while keeping all rendered clips">🧹 Free Space (Delete Raw)</button>` : ''}
      <button class="ghost danger" id="del">Delete project</button>
    </div>
  </div>`;
  let body = '';
  if (p.status === 'error') {
    const isYtAuthError = /bot verification|cookies|LOGIN_REQUIRED|Sign in to confirm|Age Restriction|verification required/i.test(p.error || '');
    body = `<div class="err" style="border-radius:10px;padding:16px;line-height:1.5">
      <div style="display:flex;align-items:center;gap:8px;font-size:15px;font-weight:700;color:var(--danger,#c6283e);margin-bottom:8px">
        <span>⚠️ Video Acquisition Error</span>
      </div>
      <div style="white-space:pre-wrap;margin-bottom:14px;color:var(--ink);font-size:13.5px">${esc(p.error)}</div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;padding-top:10px;border-top:1px solid rgba(198,40,62,0.2)">
        <button type="button" class="primary" id="retry-analysis-btn" style="margin:0;padding:6px 14px;font-size:13px">🔄 Retry Video Analysis</button>
        ${isYtAuthError ? `<button type="button" class="ghost" id="err-cookies-setup-btn" style="padding:6px 14px;font-size:13px">⚙️ Cookies Setup</button><button type="button" class="ghost" id="err-switch-upload-btn" style="padding:6px 14px;font-size:13px">📁 Switch to File Upload</button>` : ''}
      </div>
    </div>`;
  }
  else if (p.status === 'cancelled') body = `<div class="progress" style="border-color:#fca5a5;background:#fff5f5"><strong style="color:var(--danger)">Analysis was cancelled.</strong><p class="note">You can delete this project or start a new video above.</p></div>`;
  else if (p.status !== 'ready') body = `<div class="progress"><div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:6px"><strong>${esc(p.stage)}</strong><button type="button" class="ghost danger" id="cancel-analysis" style="padding:4px 10px;font-size:12px;font-weight:600" title="Stop video analysis">✕ Cancel Analysis</button></div><div class="bar"><i style="width:${p.progress}%"></i></div><p class="note">This runs in the background. You can leave this page or cancel anytime.</p></div>`;
  else {
    const hot = Math.max(...p.clips.map((c) => c.score));
    body = `<div class="ruler" aria-label="Where the clips sit in the original video">${p.clips
      .map((c) => c.segments.map((g) => `<button data-edit="${c.id}" class="${c.score >= hot - 5 ? 'hot' : ''}" style="left:${(g.start / p.duration) * 100}%;width:${Math.max(0.6, ((g.end - g.start) / p.duration) * 100)}%" title="${esc(c.title)} (${c.score})"></button>`).join(''))
      .join('')}</div><div class="ticks"><span>0:00</span><span>${fmt(p.duration)}</span></div><div class="grid" id="grid">${p.clips.map(cardHTML).join('')}</div>`;
  }
  m.innerHTML = head + body;

  const retryBtn = $('#retry-analysis-btn');
  if (retryBtn) {
    retryBtn.onclick = async () => {
      retryBtn.disabled = true;
      retryBtn.textContent = 'Retrying…';
      try {
        await post(`/api/projects/${p.id}/retry`, {});
        toast('Retrying video analysis…');
        await loadProjects();
        await selectProject(p.id);
      } catch (err) {
        toast(err.message, true);
        retryBtn.disabled = false;
        retryBtn.textContent = '🔄 Retry Video Analysis';
      }
    };
  }
  const errCookiesBtn = $('#err-cookies-setup-btn');
  if (errCookiesBtn) {
    errCookiesBtn.onclick = () => openYouTubeCookiesModal();
  }
  const errUploadBtn = $('#err-switch-upload-btn');
  if (errUploadBtn) {
    errUploadBtn.onclick = () => {
      const uploadTab = document.querySelector('[data-src="upload"]');
      if (uploadTab) uploadTab.click();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    };
  }
  const cancelAnalysisBtn = $('#cancel-analysis');
  if (cancelAnalysisBtn) {
    cancelAnalysisBtn.onclick = async () => {
      if (!confirm('Cancel video analysis for this project?')) return;
      cancelAnalysisBtn.disabled = true;
      cancelAnalysisBtn.textContent = 'Cancelling…';
      try {
        await post(`/api/projects/${p.id}/cancel`, {});
        toast('Analysis cancelled');
        await fetchTasks();
        await selectProject(p.id);
      } catch (err) {
        toast(err.message, true);
      }
    };
  }
  const fixAllBtn = $('#fix-all-captions');
  if (fixAllBtn) {
    fixAllBtn.onclick = async () => {
      fixAllBtn.disabled = true;
      const old = fixAllBtn.textContent;
      fixAllBtn.textContent = 'Fixing captions with AI…';
      try {
        const r = await post(`/api/projects/${p.id}/proofread-captions`, {});
        await selectProject(p.id);
        toast(`Fixed captions for ${r.fixedCount} clip(s) with AI!`);
      } catch (err) {
        toast(err.message, true);
      } finally {
        fixAllBtn.disabled = false;
        fixAllBtn.textContent = old;
      }
    };
  }

  const batchSchedBtn = $('#batch-schedule-btn');
  if (batchSchedBtn) {
    batchSchedBtn.onclick = () => openBatchScheduleModal();
  }

  const renderAllBtn = $('#render-all-btn');
  if (renderAllBtn) {
    renderAllBtn.onclick = async () => {
      renderAllBtn.disabled = true;
      renderAllBtn.textContent = 'Queueing renders…';
      try {
        const res = await post(`/api/projects/${p.id}/render-all`, {});
        toast(`⚡ Queued ${res.queuedCount} clip(s) for rendering in background!`);
        await selectProject(p.id);
        fetchTasks();
      } catch (err) {
        toast(err.message, true);
        renderAllBtn.disabled = false;
        renderAllBtn.textContent = '⚡ Render All Clips';
      }
    };
  }

  const pruneRawBtn = $('#prune-raw-btn');
  if (pruneRawBtn) {
    pruneRawBtn.onclick = async () => {
      if (!confirm('Free local disk space? This will delete the raw 4GB source video file while permanently keeping all your rendered Shorts, transcripts, and thumbnails.')) return;
      pruneRawBtn.disabled = true;
      pruneRawBtn.textContent = 'Cleaning…';
      try {
        const res = await post(`/api/projects/${p.id}/prune-raw`, {});
        toast(`🧹 Freed ${res.freedGb} GB of local disk space!`);
        await selectProject(p.id);
        loadStorageStats();
      } catch (err) {
        toast(err.message, true);
        pruneRawBtn.disabled = false;
        pruneRawBtn.textContent = '🧹 Free Space (Delete Raw)';
      }
    };
  }

  // Project rename handlers
  const titleText = $('#p-title-text');
  const renameBtn = $('#p-rename-btn');
  const renameBox = $('#p-rename-box');
  const renameInput = $('#p-rename-input');
  const renameSave = $('#p-rename-save');
  const renameCancel = $('#p-rename-cancel');

  function startRename() {
    if (!renameBox || !titleText || !renameBtn || !renameInput) return;
    titleText.style.display = 'none';
    renameBtn.style.display = 'none';
    renameBox.style.display = 'inline-flex';
    renameInput.value = p.title || '';
    renameInput.focus();
    renameInput.select();
  }

  function stopRename() {
    if (!renameBox || !titleText || !renameBtn) return;
    renameBox.style.display = 'none';
    titleText.style.display = '';
    renameBtn.style.display = '';
  }

  async function saveRename() {
    if (!renameInput || !renameSave) return;
    const newTitle = renameInput.value.trim() || 'Untitled';
    if (newTitle === (p.title || 'Untitled')) {
      stopRename();
      return;
    }
    renameSave.disabled = true;
    renameSave.textContent = 'Saving…';
    try {
      const res = await api(`/api/projects/${p.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: newTitle }),
      });
      p.title = res.title || newTitle;
      titleText.textContent = p.title;
      const found = state.projects?.find((proj) => proj.id === p.id);
      if (found) found.title = p.title;
      renderList();
      toast(`Project renamed to "${p.title}"`);
    } catch (err) {
      toast(`Failed to rename: ${err.message}`, true);
    } finally {
      stopRename();
      renameSave.disabled = false;
      renameSave.textContent = 'Save';
    }
  }

  if (titleText) titleText.onclick = startRename;
  if (renameBtn) renameBtn.onclick = startRename;
  if (renameCancel) renameCancel.onclick = stopRename;
  if (renameSave) renameSave.onclick = saveRename;
  if (renameInput) {
    renameInput.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveRename();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        stopRename();
      }
    };
  }

  $('#del').onclick = async () => {
    if (!confirm('Delete this project and all its clips?')) return;
    await api(`/api/projects/${p.id}`, { method: 'DELETE' });
    state.pid = state.project = null;
    closeEditor();
    await loadProjects();
    renderMain();
  };
}

function thumbOf(p, c) {
  return c.renderedThumb ? `/media/${p.id}/${c.renderedThumb}?v=${c.renderedAt}` : `/media/${p.id}/${c.thumb}`;
}
function cardHTML(c) {
  const p = state.project;
  let st = c.status === 'done' ? '<span class="state ok">Rendered</span>' : c.status === 'rendering' ? `<span class="state">Rendering ${c.progress}%</span>` : c.status === 'queued' ? '<span class="state">Queued</span>' : c.status === 'error' ? '<span class="state">Failed</span>' : '';
  if (c.youtube?.status === 'uploaded') {
    if (c.youtube.publishAt) {
      const d = new Date(c.youtube.publishAt);
      st = `<span class="state yt scheduled" title="Scheduled: ${esc(d.toLocaleString())}">Scheduled</span>`;
    } else {
      st = '<span class="state yt">Short on YouTube</span>';
    }
  } else if (c.youtube?.status === 'uploading') {
    st = `<span class="state yt">Uploading ${c.youtube.progress || 0}%</span>`;
  }
  const dur = c.segments.reduce((a, g) => a + g.end - g.start, 0);
  const parts = c.segments.length > 1 ? ` · ${c.segments.length} parts` : '';
  const tok = c.usage?.total ? ` · ${c.usage.total.toLocaleString()} tokens` : '';
  const ytAction = c.outputFile
    ? (c.youtube?.videoUrl
        ? `<a class="ghost yt-red" target="_blank" rel="noreferrer" href="${c.youtube.videoUrl}" title="Open Short on YouTube">Short ↗</a>`
        : `<button type="button" class="ghost yt-red" data-yt="${c.id}" title="${c.youtube?.status === 'uploading' ? 'Uploading Short…' : 'Upload & Schedule YouTube Short'}">${c.youtube?.status === 'uploading' ? 'Uploading…' : (c.youtube?.status === 'uploaded' ? 'YouTube' : 'Post Short')}</button>`)
    : '';
  const cancelClipBtn = (c.status === 'rendering' || c.status === 'queued')
    ? `<button type="button" class="ghost danger" data-cancel-clip="${c.id}" title="Stop rendering this clip">✕ Stop</button>`
    : '';
  const mobileBtn = c.outputFile
    ? `<button type="button" class="ghost" data-mobile="${c.id}" title="Send rendered clip to phone via QR to add YouTube App trending songs">📱 Phone QR</button>`
    : '';

  return `<article class="clip" data-clip="${c.id}">
    <button class="th" data-edit="${c.id}" aria-label="Edit ${esc(c.title)}"><img src="${thumbOf(p, c)}" alt="" loading="lazy"><span class="score">${c.score}</span>${st}</button>
    <div class="body"><h3>${esc(c.title)}</h3><div class="range">${fmt(c.segments[0].start)} to ${fmt(c.segments[0].end ? c.segments[c.segments.length - 1].end : c.segments[0].end)} · ${Math.round(dur)}s · ${c.aspect}${parts}${tok}</div>
    <div class="why">${esc(c.reason)}</div>
    <div class="acts"><button class="ghost" data-edit="${c.id}" title="Edit clip">Edit</button><button class="ghost" data-react="${c.id}" title="Record reaction">React</button>${c.outputFile ? `<a class="ghost" download href="/media/${p.id}/${c.outputFile}?v=${c.renderedAt}" title="Download rendered clip">Download</a>` : ''}${mobileBtn}${ytAction}${cancelClipBtn}</div></div></article>`;
}
function updateCards() {
  const g = $('#grid');
  if (!g) return;
  g.innerHTML = state.project.clips.map(cardHTML).join('');
}
$('#main').addEventListener('click', async (e) => {
  const mob = e.target.closest('[data-mobile]');
  if (mob) { openMobileExportModal(mob.dataset.mobile); return; }
  const cc = e.target.closest('[data-cancel-clip]');
  if (cc) {
    const clipId = cc.dataset.cancelClip;
    cc.disabled = true;
    cc.textContent = 'Stopping…';
    try {
      await post(`/api/clips/${clipId}/cancel`, {});
      toast('Render cancelled');
      await fetchTasks();
      if (state.pid) await selectProject(state.pid);
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }
  const yt = e.target.closest('[data-yt]');
  if (yt) { openYouTubeUploadModal(yt.dataset.yt); return; }
  const r = e.target.closest('[data-react]');
  if (r) { openEditor(r.dataset.react, true); return; }
  const b = e.target.closest('[data-edit]');
  if (b) openEditor(b.dataset.edit);
});

// ---------- editor ----------
const clipOf = (id) => state.project.clips.find((c) => c.id === id);

function openReact() {
  const pop = $('#react-pop');
  if (!pop) return;
  if (!pop.open) pop.showModal();
  setPreview();
}
function openEditor(id, react) {
  const c = clipOf(id);
  state.draft = JSON.parse(JSON.stringify(c));
  state.previewMode = c.outputFile ? 'rendered' : 'original';
  api(`/api/clips/${id}/words`).then((w) => {
    state.origText = w.text;
    const ta = $('#f-text');
    if (ta) ta.value = state.draft.settings.captions.textOverride || w.text;
  }).catch(() => {});
  renderEditor();
  $('#editor').hidden = false;
  if (react) openReact();
}
function closeEditor() {
  stopMusicPreview();
  stopCameraCheck();
  const pop = $('#react-pop');
  if (pop?.open) pop.close();
  stopRecording();
  state.draft = null;
  $('#editor').hidden = true;
  $('#editor').innerHTML = '';
}

const MUSIC_CATS = ['All', 'Podcast', 'Cinematic', 'Upbeat', 'Dark', 'Ambient', 'Uploads'];
const DISCOVER_MOODS = ['Trending', 'Bright', 'Dark', 'Grooving', 'Calming', 'Indian', 'All'];
let musicPreviewAudio = null;
let musicPreviewTrackId = null;
let studioMusicTab = 'library'; // 'library' | 'discover'
let studioMusicCat = 'All';
let studioMusicQuery = '';
let studioDiscoverMood = 'Trending';
let studioDiscoverQuery = '';
let discoverCatalogCache = [];

function stopMusicPreview() {
  if (musicPreviewAudio) {
    try { musicPreviewAudio.pause(); } catch {}
    musicPreviewAudio = null;
  }
  musicPreviewTrackId = null;
  document.querySelectorAll('.music-play-btn.playing').forEach((b) => {
    b.classList.remove('playing');
    b.textContent = '▶';
  });
}

function toggleMusicPreview(previewKey, audioUrl, vol = 0.25, startSec = 0) {
  if (!previewKey || !audioUrl) return;
  if (musicPreviewTrackId === previewKey && musicPreviewAudio && !musicPreviewAudio.paused) {
    stopMusicPreview();
    return;
  }
  stopMusicPreview();
  const audio = new Audio(audioUrl);
  audio.volume = Math.min(1, Math.max(0.08, Number(vol || 0.22) * 2));
  audio.loop = true;
  const off = Math.max(0, Number(startSec) || 0);
  if (off > 0) {
    audio.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(audio.duration) && audio.duration > 1) {
        audio.currentTime = Math.min(off, Math.max(0, audio.duration - 1));
      }
    }, { once: true });
  }
  musicPreviewAudio = audio;
  musicPreviewTrackId = previewKey;
  document.querySelectorAll(`[data-mplay="${CSS.escape(previewKey)}"]`).forEach((b) => {
    b.classList.add('playing');
    b.textContent = '■';
  });
  audio.play().catch((err) => {
    stopMusicPreview();
    toast('Could not preview track: ' + err.message, true);
  });
}

async function fetchDiscoverCatalog(q = '', mood = 'Trending') {
  const res = await api(`/api/music/catalog?q=${encodeURIComponent(q)}&mood=${encodeURIComponent(mood)}`);
  discoverCatalogCache = res.items || [];
  return discoverCatalogCache;
}

async function importCatalogTrackToLibrary(catalogFile) {
  const data = await post('/api/music/import', { catalogFile });
  state.music = data.music || (await api('/api/music'));
  return data.track;
}

async function importMusicUrlToLibrary(url, title = '') {
  const data = await post('/api/music/import', { url, title });
  state.music = data.music || (await api('/api/music'));
  return data.track;
}

function renderDiscoverCardsHTML(items) {
  if (!items || !items.length) {
    return '<p class="note" style="padding:10px 2px">No matching royalty-free tracks found. Try another search or mood.</p>';
  }
  return items.map((item) => {
    const key = `cat:${item.filename}`;
    const isPlaying = musicPreviewTrackId === key;
    const addedId = item.importedId;
    return `
      <div class="music-card" data-cat-item="${esc(item.filename)}">
        <button type="button" class="music-play-btn ${isPlaying ? 'playing' : ''}" data-mplay="${esc(key)}" data-murl="/api/music/catalog/preview?file=${encodeURIComponent(item.filename)}" title="${isPlaying ? 'Stop preview' : 'Preview track'}">${isPlaying ? '■' : '▶'}</button>
        <div class="music-meta">
          <div class="music-title">${item.trending ? '🔥 ' : ''}${esc(item.title)}</div>
          <div class="music-sub">
            <span>${esc(item.length || 'Loop')}</span>
            ${item.bpm ? `<span>· ${esc(item.bpm)} BPM</span>` : ''}
            ${item.feel ? `<span>· ${esc(item.feel.split(',').slice(0, 2).join(', '))}</span>` : ''}
          </div>
        </div>
        ${addedId
          ? `<button type="button" class="music-add-btn" data-muse="${esc(addedId)}">✓ Use</button>`
          : `<button type="button" class="music-add-btn" data-mimport="${esc(item.filename)}">⬇ Add</button>`}
      </div>`;
  }).join('');
}

async function uploadMusicFile(file) {
  if (!file) return null;
  const res = await fetch(`/api/music/upload?name=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Music upload failed');
  state.music = data.music || (await api('/api/music'));
  return data.track;
}

function renderMusicCardsHTML(tracks, { selectedId = '', showNone = false, cat = 'All', query = '' } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const filtered = (tracks || []).filter((m) => {
    if (cat !== 'All' && (m.category || 'Ambient') !== cat) return false;
    if (q && !`${m.name} ${m.mood || ''} ${m.category || ''}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const noneCard = showNone ? `
    <div class="music-card ${!selectedId ? 'on' : ''}" data-mselect="">
      <div class="music-play-btn" style="cursor:default;opacity:.55">🔇</div>
      <div class="music-meta">
        <div class="music-title">No Background Music</div>
        <div class="music-sub">Original audio only</div>
      </div>
    </div>` : '';
  const rows = filtered.map((m) => {
    const isPlaying = musicPreviewTrackId === m.id;
    const isSel = selectedId === m.id;
    return `
      <div class="music-card ${isSel ? 'on' : ''}" data-mselect="${esc(m.id)}">
        <button type="button" class="music-play-btn ${isPlaying ? 'playing' : ''}" data-mplay="${esc(m.id)}" title="${isPlaying ? 'Stop preview' : 'Preview track'}">${isPlaying ? '■' : '▶'}</button>
        <div class="music-meta">
          <div class="music-title">${esc(m.name)}</div>
          <div class="music-sub"><span>${esc(m.category || 'Track')}</span><span>·</span><span>${esc(m.mood || (m.builtin ? 'Studio' : 'Custom Upload'))}</span></div>
        </div>
        ${!m.builtin ? `<button type="button" class="music-del-btn" data-mdel="${esc(m.id)}" title="Delete uploaded track">🗑</button>` : ''}
      </div>`;
  }).join('');
  return (noneCard + rows) || '<p class="note" style="padding:10px 2px">No matching tracks. Try another filter or upload a custom MP3/M4A/WAV.</p>';
}

let activeStudioTool = 'colors';

function renderEditor() {
  const d = state.draft;
  const s = d.settings;
  const p = state.project;
  const dur = d.segments.reduce((a, g) => a + g.end - g.start, 0);

  $('#editor').innerHTML = `
  <header class="studio-topbar">
    <div class="studio-top-left">
      <button type="button" class="studio-back-btn" id="ed-close">✕ Back to clips</button>
      <span class="studio-pill">🌐 ${esc(p.language || 'English')}</span>
      <span class="studio-title-badge" title="${esc(d.title)}">${esc(d.title || 'Untitled Clip')}</span>
    </div>

    <div class="studio-tabs">
      <button type="button" class="studio-pill on" data-cat="Key insights">Key insights</button>
      <button type="button" class="studio-pill" data-cat="Hot take">Hot take</button>
      <button type="button" class="studio-pill" data-cat="Quotable">Quotable</button>
      <button type="button" class="studio-pill" data-cat="Viral hook">Viral hook</button>
    </div>

    <div style="display:flex;align-items:center;gap:8px">
      <span class="studio-pill" style="color:var(--tape,#ffd23f);font-weight:700">★ ${d.score || 85}/100</span>
      <select id="ed-aspect-sel" class="studio-pill" style="background:#141a26;color:#fff;border-color:rgba(255,255,255,0.15);cursor:pointer">
        ${state.config.aspects.map(a => `<option value="${a}" ${d.aspect === a ? 'selected' : ''}>${a}</option>`).join('')}
      </select>
    </div>
  </header>

  <main class="studio-stage">
    <!-- Left Toolbar -->
    <aside class="studio-toolbar left">
      <button type="button" class="tool-btn ${activeStudioTool === 'style' ? 'active' : ''}" data-tool="style" title="Presets & Look"><span class="ico">🎨</span><span>Style</span></button>
      <button type="button" class="tool-btn ${activeStudioTool === 'colors' ? 'active' : ''}" data-tool="colors" title="Colors & Accents"><span class="ico">🟢</span><span>Colors</span></button>
      <button type="button" class="tool-btn ${activeStudioTool === 'captions' ? 'active' : ''}" data-tool="captions" title="Subtitles & Font"><span class="ico">💬</span><span>Caption</span></button>
      <button type="button" class="tool-btn ${activeStudioTool === 'hook' ? 'active' : ''}" data-tool="hook" title="Top Opener & Hook Title"><span class="ico">🪝</span><span>Hook</span></button>
      <button type="button" class="tool-btn ${activeStudioTool === 'title' ? 'active' : ''}" data-tool="title" title="Title & Post Copy"><span class="ico">🔤</span><span>Title</span></button>
      <button type="button" class="tool-btn ${activeStudioTool === 'subtitle' ? 'active' : ''}" data-tool="subtitle" title="Transcript & AI Auto-Fix"><span class="ico">📝</span><span>Subtitle</span></button>
      <button type="button" class="tool-btn ${activeStudioTool === 'logo' ? 'active' : ''}" data-tool="logo" title="Channel Logo Watermark"><span class="ico">🏷️</span><span>Logo</span></button>
      <button type="button" class="tool-btn" id="tool-safe-zones" title="Toggle Social Safe Zones Guide"><span class="ico">#️⃣</span><span>Safe zones</span></button>
    </aside>

    <!-- Left Flyout Drawer -->
    <div class="studio-flyout left-dock" id="studio-flyout-left" hidden></div>

    <!-- Center Canvas -->
    <section class="studio-canvas">
      <div class="phone-mockup" id="phone-mockup">
        <video id="pv" playsinline preload="auto"></video>
        <video id="pv-voice-overlay" class="pv-cam-bubble" playsinline hidden></video>
        <video id="pv-cam-live" class="pv-cam-bubble live-mirror" muted playsinline hidden></video>
        <div id="pv-rec-badge" class="pv-rec-badge" hidden>🔴 REC 0:00</div>
        <div id="pv-rec-countdown" class="pv-rec-countdown" hidden>3</div>

        <!-- Real-time on-screen title/opener overlay -->
        <div class="pv-top-title" id="pv-top-title">${esc(s.title.text || d.hook || '')}</div>

        <!-- Real-time Channel Logo Watermark overlay -->
        <img id="pv-logo-overlay" class="pv-logo-overlay" alt="" hidden>

        <!-- Real-time on-screen caption overlay -->
        <div class="pv-bottom-caption" id="pv-bottom-caption">${esc(d.title || '')}</div>

        <!-- Social Media Safe Zones overlay -->
        <div class="pv-safe-zones" id="pv-safe-zones" hidden>
          <div style="font-size:10px;opacity:0.6;letter-spacing:1px">SHORT TITLE / TOP SAFE AREA</div>
          <div class="sz-right-rail">
            <span>❤️ 98K</span>
            <span>💬 1.2K</span>
            <span>↗️ Share</span>
            <span>💿 Audio</span>
          </div>
          <div class="sz-bot-rail">CAPTION & MUSIC SAFE BOUNDARY</div>
        </div>

        <!-- Live Rendering Progress Overlay -->
        <div class="pv-render-overlay" id="pv-render-overlay" hidden>
          <div class="pv-spinner"></div>
          <div class="pv-render-text" id="pv-render-label">Almost ready to share... 0%</div>
          <div class="pv-render-bar"><i id="pv-render-bar-fill" style="width:0%"></i></div>
        </div>
      </div>

      <!-- Player Controls -->
      <div class="studio-player-controls">
        <button type="button" class="sp-btn" id="sp-play" title="Play / Pause">▶</button>
        <span class="sp-time" id="sp-cur-time">0:00</span>
        <input type="range" class="sp-seek" id="sp-seek" min="0" max="100" value="0" step="0.1">
        <span class="sp-time" id="sp-dur-time">${Math.round(dur)}s</span>
        <button type="button" class="sp-btn" id="sp-vol" title="Mute / Unmute">🔊</button>
      </div>
    </section>

    <!-- Right Flyout Drawer -->
    <div class="studio-flyout right-dock" id="studio-flyout-right" hidden></div>

    <!-- Right Toolbar -->
    <aside class="studio-toolbar right">
      <button type="button" class="tool-btn ${activeStudioTool === 'bg' ? 'active' : ''}" data-tool="bg" title="Background & Fill"><span class="ico">⬛</span><span>${s.bg === 'fit' ? 'Black' : s.bg === 'blur' ? 'Blur' : 'Fill'}</span></button>
      <button type="button" class="tool-btn ${activeStudioTool === 'crop' ? 'active' : ''}" data-tool="crop" title="Crop & Face Centering"><span class="ico">✂️</span><span>${s.bg === 'smart' ? 'Auto' : 'Crop'}</span></button>
      <button type="button" class="tool-btn ${activeStudioTool === 'speed' ? 'active' : ''}" data-tool="speed" title="Playback Speed"><span class="ico">⚡</span><span>1x</span></button>
      <button type="button" class="tool-btn ${activeStudioTool === 'music' ? 'active' : ''}" data-tool="music" title="Background Music"><span class="ico">🎵</span><span>Music</span></button>
      <button type="button" class="tool-btn ${activeStudioTool === 'cut' ? 'active' : ''}" data-tool="cut" title="Segments & Supercut"><span class="ico">🎞️</span><span>Cut</span></button>
      <button type="button" class="tool-btn ${activeStudioTool === 'react' ? 'active' : ''}" data-tool="react" title="Reaction Webcam & Voiceover"><span class="ico">🔴</span><span>React</span></button>
    </aside>
  </main>

  <footer class="studio-footbar">
    <div class="studio-foot-left">
      <button type="button" class="studio-btn ghost" id="apply-all-btn" title="Copy this exact look and settings to all clips in this project">Apply to all clips</button>
      <button type="button" class="studio-btn ghost" id="reset-look-btn" title="Reset look back to defaults">Reset look</button>
      <div class="inline" style="margin:0;gap:4px">
        <button type="button" class="studio-pill ${state.previewMode === 'original' ? 'on' : ''}" data-pm="original">Original</button>
        <button type="button" class="studio-pill ${state.previewMode === 'rendered' ? 'on' : ''}" data-pm="rendered" ${d.outputFile ? '' : 'disabled'}>Rendered</button>
      </div>
    </div>

    <div class="studio-foot-right">
      <span id="rtext" style="font-size:12px;color:#94a3b8;margin-right:8px"></span>
      <button type="button" class="studio-btn ghost danger" id="ed-stop-render" hidden>Stop Render</button>
      <a class="studio-btn ghost" id="dl" download hidden>⬇ Download MP4</a>
      <button type="button" class="studio-btn ghost" id="ed-mobile-btn" ${d.outputFile ? '' : 'hidden'} title="Scan QR on phone to upload with trending YouTube App songs">📱 Phone QR</button>
      ${d.outputFile ? '<button type="button" class="studio-btn yt" id="ed-yt-btn">Post Short ↗</button>' : ''}
      <button type="button" class="studio-btn primary" id="render">🎬 Render clip</button>
    </div>
  </footer>`;

  wireEditor();
  setPreview();
  syncLiveOverlays();
  syncEditorStatus();
  openFlyout(activeStudioTool);
}

function syncLiveOverlays() {
  const d = state.draft;
  if (!d) return;
  const s = d.settings;

  // Top Opener Title ("सच या झूठ?")
  const topTitle = $('#pv-top-title');
  if (topTitle) {
    topTitle.textContent = s.title?.text || d.hook || '';
    topTitle.style.display = s.title?.enabled === false ? 'none' : 'block';
    const accent = s.captions?.accent || '#00e5a3';
    topTitle.style.color = accent;
    topTitle.style.textShadow = `0 0 16px ${accent}bb, 0 2px 4px rgba(0,0,0,0.95)`;
    if (s.captions?.font) topTitle.style.fontFamily = `"${s.captions.font}", "Nirmala UI", sans-serif`;
    topTitle.style.textTransform = s.title?.upper ? 'uppercase' : 'none';
  }

  // Bottom Subtitle Preview ("मास्टरबेशन")
  const botCaption = $('#pv-bottom-caption');
  if (botCaption) {
    const raw = (s.captions?.textOverride || state.origText || d.title || '').trim();
    const words = raw.split(/\s+/).slice(0, s.captions?.maxWords || 3);
    const accent = s.captions?.accent || '#00e5a3';
    if (words.length > 0) {
      botCaption.innerHTML = words.map((w, idx) => idx === 0 ? `<span class="pv-hl" style="color:${accent};text-shadow:0 0 14px ${accent}bb">${esc(w)}</span>` : esc(w)).join(' ');
    } else {
      botCaption.textContent = '';
    }
    botCaption.style.display = s.captions?.enabled === false ? 'none' : 'block';
    botCaption.style.color = s.captions?.color || '#ffffff';
    if (s.captions?.font) botCaption.style.fontFamily = `"${s.captions.font}", "Nirmala UI", sans-serif`;
    botCaption.style.textTransform = s.captions?.upper ? 'uppercase' : 'none';
    if (s.captions?.position === 'top') {
      botCaption.style.bottom = 'auto';
      botCaption.style.top = '22%';
    } else if (s.captions?.position === 'middle') {
      botCaption.style.bottom = '46%';
      botCaption.style.top = 'auto';
    } else {
      botCaption.style.bottom = '14%';
      botCaption.style.top = 'auto';
    }
  }

  // Channel Logo watermark preview
  const logoEl = $('#pv-logo-overlay');
  if (logoEl) {
    const showLogo = Boolean(s.logo?.enabled && state.config.logo && state.config.logoUrl);
    logoEl.hidden = !showLogo;
    if (showLogo) {
      if (!logoEl.dataset.srcLoaded || logoEl.dataset.srcLoaded !== state.config.logoUrl) {
        logoEl.src = state.config.logoUrl;
        logoEl.dataset.srcLoaded = state.config.logoUrl;
      }
      const pos = s.logo?.pos || 'tr';
      const wPct = Math.round(Number(s.logo?.size || 0.14) * 100);
      logoEl.style.width = `${wPct}%`;
      logoEl.style.top = pos.startsWith('t') ? '4%' : 'auto';
      logoEl.style.bottom = pos.startsWith('b') ? '4%' : 'auto';
      logoEl.style.left = pos.endsWith('l') ? '4%' : 'auto';
      logoEl.style.right = pos.endsWith('r') ? '4%' : 'auto';
    }
  }

  // Phone Mockup Aspect & Background
  const mockup = $('#phone-mockup');
  if (mockup) {
    if (d.aspect === '1:1') mockup.style.aspectRatio = '1/1';
    else if (d.aspect === '16:9') mockup.style.aspectRatio = '16/9';
    else mockup.style.aspectRatio = '9/16';

    if (s.bg === 'fit') mockup.style.background = s.fitColor || '#000000';
    else mockup.style.background = '#000000';
  }

  // Live Camera & Pre-Render Reaction Bubble geometry matching FFmpeg (W-d)*x:(H-d)*y
  const bSize = Number(s.bubble?.size ?? 0.28);
  const bx = Number(s.bubble?.x ?? 0.88);
  const by = Number(s.bubble?.y ?? 0.12);
  const wPct = Math.round(bSize * 1000) / 10;
  const aspectRatioNum = d.aspect === '1:1' ? 1 : d.aspect === '16:9' ? (16 / 9) : (9 / 16);
  const hPct = Math.min(95, bSize * aspectRatioNum * 100);
  const leftCss = `${((100 - wPct) * bx).toFixed(2)}%`;
  const topCss = `${(Math.max(0, 100 - hPct) * by).toFixed(2)}%`;

  for (const el of [$('#pv-cam-live'), $('#pv-voice-overlay')]) {
    if (!el) continue;
    el.style.width = `${wPct}%`;
    el.style.height = `${hPct.toFixed(2)}%`;
    el.style.left = leftCss;
    el.style.top = topCss;
  }
}

function openFlyout(tool) {
  activeStudioTool = tool;
  const leftFlyout = $('#studio-flyout-left');
  const rightFlyout = $('#studio-flyout-right');
  if (!leftFlyout || !rightFlyout) return;

  // Update active state on tool buttons
  document.querySelectorAll('.tool-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tool === tool);
  });

  if (!tool) {
    stopMusicPreview();
    leftFlyout.hidden = true;
    rightFlyout.hidden = true;
    return;
  }

  if (tool !== 'music') stopMusicPreview();
  if (tool !== 'react') stopCameraCheck();

  const isLeft = ['style', 'colors', 'captions', 'hook', 'title', 'subtitle', 'logo'].includes(tool);
  const targetFlyout = isLeft ? leftFlyout : rightFlyout;
  const otherFlyout = isLeft ? rightFlyout : leftFlyout;
  otherFlyout.hidden = true;
  otherFlyout.classList.remove('wide-music');
  targetFlyout.classList.toggle('wide-music', tool === 'music');

  targetFlyout.innerHTML = buildFlyoutHTML(tool);
  targetFlyout.hidden = false;
  wireFlyoutControls(targetFlyout, tool);
}

function buildFlyoutHTML(tool) {
  const d = state.draft;
  const s = d.settings;
  const p = state.project;

  if (tool === 'style') {
    return `
      <div class="flyout-head"><h4>🎨 Style Presets</h4><button type="button" class="flyout-close" data-close-flyout>✕</button></div>
      <p class="note" style="margin:0 0 10px">1-Click Viral Visual Styles:</p>
      <div style="display:flex;flex-direction:column;gap:8px">
        <div class="preset-card ${s.captions.accent === '#00e5a3' ? 'on' : ''}" data-preset="teal-glow">
          <div><strong style="color:#00e5a3">Teal Glow (Podcast Viral)</strong><div style="font-size:11px;color:#94a3b8">Nirmala UI, Neon Cyan glow, Black fit bars</div></div>
          <span style="font-size:18px">🔥</span>
        </div>
        <div class="preset-card ${s.captions.accent === '#00f3ff' ? 'on' : ''}" data-preset="cyber-neon">
          <div><strong style="color:#00f3ff">Cyberpunk Neon</strong><div style="font-size:11px;color:#94a3b8">Impact font, Cyan pop, Blur background</div></div>
          <span style="font-size:18px">⚡</span>
        </div>
        <div class="preset-card ${s.captions.accent === '#ffd23f' ? 'on' : ''}" data-preset="gold-hormozi">
          <div><strong style="color:#ffd23f">Gold VIP (Hormozi style)</strong><div style="font-size:11px;color:#94a3b8">Impact font, Gold highlight, Face crop</div></div>
          <span style="font-size:18px">👑</span>
        </div>
        <div class="preset-card ${s.captions.accent === '#ffffff' ? 'on' : ''}" data-preset="clean-minimal">
          <div><strong style="color:#ffffff">Clean Minimal</strong><div style="font-size:11px;color:#94a3b8">Arial font, Pure white, Solid background</div></div>
          <span style="font-size:18px">🤍</span>
        </div>
      </div>`;
  }

  if (tool === 'colors') {
    const swatches = ['#00e5a3', '#00d2ff', '#ffd23f', '#ff2d78', '#ff6b35', '#ffffff'];
    return `
      <div class="flyout-head"><h4>🟢 Colors & Glow</h4><button type="button" class="flyout-close" data-close-flyout>✕</button></div>
      <label>Highlight & Glow Accent</label>
      <div class="swatches">
        ${swatches.map((c) => `<div class="swatch ${s.captions.accent?.toLowerCase() === c.toLowerCase() ? 'on' : ''}" style="background:${c}" data-swatch="${c}"></div>`).join('')}
      </div>
      <label style="margin-top:12px">Custom Accent Color <input type="color" data-k="settings.captions.accent" value="${s.captions.accent || '#00e5a3'}"></label>
      <label style="margin-top:12px">Caption Text Color <input type="color" data-k="settings.captions.color" value="${s.captions.color || '#ffffff'}"></label>`;
  }

  if (tool === 'captions') {
    return `
      <div class="flyout-head"><h4>💬 Subtitles & Captions</h4><button type="button" class="flyout-close" data-close-flyout>✕</button></div>
      <label class="check" style="color:#fff"><input type="checkbox" data-k="settings.captions.enabled" ${s.captions.enabled ? 'checked' : ''}> Burn captions into video</label>
      <label>Caption Style
        <select data-k="settings.captions.style">
          <option value="highlight" ${s.captions.style === 'highlight' ? 'selected' : ''}>Highlight word</option>
          <option value="pop" ${s.captions.style === 'pop' ? 'selected' : ''}>Word pop</option>
          <option value="karaoke" ${s.captions.style === 'karaoke' ? 'selected' : ''}>Karaoke sweep</option>
          <option value="plain" ${s.captions.style === 'plain' ? 'selected' : ''}>Plain</option>
        </select>
      </label>
      <label>Font (Nirmala UI recommended for Hindi)
        <select data-k="settings.captions.font">
          ${['Nirmala UI', 'Mangal', 'Arial', 'Impact', 'Verdana', 'Georgia', 'Courier New'].map(f => `<option value="${f}" ${s.captions.font === f ? 'selected' : ''}>${f}</option>`).join('')}
        </select>
      </label>
      <div class="two">
        <label>Words per line <input type="number" min="1" max="6" data-k="settings.captions.maxWords" value="${s.captions.maxWords || 3}"></label>
        <label>Position
          <select data-k="settings.captions.position">
            <option value="bottom" ${s.captions.position === 'bottom' ? 'selected' : ''}>Bottom</option>
            <option value="middle" ${s.captions.position === 'middle' ? 'selected' : ''}>Middle</option>
            <option value="top" ${s.captions.position === 'top' ? 'selected' : ''}>Top</option>
          </select>
        </label>
      </div>
      <label>Font Size <input type="range" min="0.025" max="0.08" step="0.002" data-k="settings.captions.size" value="${s.captions.size || 0.045}"></label>
      <label class="check" style="color:#fff"><input type="checkbox" data-k="settings.captions.upper" ${s.captions.upper ? 'checked' : ''}> Capital letters</label>`;
  }

  if (tool === 'hook') {
    return `
      <div class="flyout-head"><h4>🪝 Top Opener & Hook</h4><button type="button" class="flyout-close" data-close-flyout>✕</button></div>
      <label class="check" style="color:#fff"><input type="checkbox" data-k="settings.title.enabled" ${s.title.enabled ? 'checked' : ''}> Show on-screen opener</label>
      <label>Opener Text (shown on top like "सच या झूठ?")
        <input data-k="settings.title.text" value="${esc(s.title.text || d.hook || '')}" placeholder="e.g. सच या झूठ?">
      </label>
      <div class="two">
        <label>Duration (s) <input type="number" min="1" max="10" step="0.5" data-k="settings.title.seconds" value="${s.title.seconds || 3}"></label>
        <label class="check" style="margin-top:22px;color:#fff"><input type="checkbox" data-k="settings.title.upper" ${s.title.upper ? 'checked' : ''}> Capital text</label>
      </div>
      <label class="check" style="color:#fff;margin-top:8px"><input type="checkbox" data-k="settings.title.persistent" ${s.title.persistent ? 'checked' : ''}> Persistent banner (full Short)</label>`;
  }

  if (tool === 'title') {
    return `
      <div class="flyout-head"><h4>🔤 Title & Social Copy</h4><button type="button" class="flyout-close" data-close-flyout>✕</button></div>
      <label>Clip Title <input data-k="title" value="${esc(d.title || '')}"></label>
      <label>Post Description <textarea data-k="description" rows="3">${esc(d.description || '')}</textarea></label>
      <label>Hashtags <input data-k="hashtags" value="${esc((d.hashtags || []).map((h) => '#' + h).join(' '))}"></label>
      <div class="inline" style="margin-top:10px">
        <button type="button" class="studio-btn ghost" id="desc-go">✨ AI Write Copy</button>
        <button type="button" class="studio-btn ghost" id="desc-copy">📋 Copy Text</button>
      </div>`;
  }

  if (tool === 'subtitle') {
    return `
      <div class="flyout-head"><h4>📝 Transcript & Subtitles</h4><button type="button" class="flyout-close" data-close-flyout>✕</button></div>
      <label>Edit Transcript Words:
        <textarea id="f-text" rows="5" ${p.hasTranscript ? '' : 'disabled placeholder="No transcript found."'}>${esc(s.captions.textOverride || state.origText || '')}</textarea>
      </label>
      <div class="inline" style="margin-top:10px">
        <button type="button" class="studio-btn primary" id="fix-text" ${p.hasTranscript && state.config.llm ? '' : 'disabled'}>✨ AI Auto-Fix Captions</button>
        <button type="button" class="studio-btn ghost" id="revert-text" ${p.hasTranscript ? '' : 'disabled'}>↺ Reset Audio</button>
      </div>
      <p class="note" style="margin-top:8px">AI Auto-Fix cleans typos and sets Hindi font to Nirmala UI automatically.</p>`;
  }

  if (tool === 'bg') {
    return `
      <div class="flyout-head"><h4>⬛ Background & Fit</h4><button type="button" class="flyout-close" data-close-flyout>✕</button></div>
      <label>Fill Mode
        <select data-k="settings.bg">
          <option value="fit" ${s.bg === 'fit' ? 'selected' : ''}>Solid colour bars (Black)</option>
          <option value="blur" ${s.bg === 'blur' ? 'selected' : ''}>Blurred video background</option>
          <option value="crop" ${s.bg === 'crop' ? 'selected' : ''}>Crop to fill</option>
          <option value="smart" ${s.bg === 'smart' ? 'selected' : ''}>Crop to face (Smart)</option>
        </select>
      </label>
      <label>Bars Color <input type="color" data-k="settings.fitColor" value="${s.fitColor || '#000000'}"></label>
      <label>Color Filter
        <select data-k="settings.filter">
          ${state.config.filters.map(f => `<option value="${f}" ${s.filter === f ? 'selected' : ''}>${f}</option>`).join('')}
        </select>
      </label>
      <label style="margin-top:8px">Dynamic Framing (Anti-Reuse)
        <select data-k="settings.dynamicZoom">
          <option value="none" ${(!s.dynamicZoom || s.dynamicZoom === 'none') ? 'selected' : ''}>Static (Default)</option>
          <option value="slow" ${s.dynamicZoom === 'slow' ? 'selected' : ''}>Slow Zoom In (100% → 115%)</option>
          <option value="punch" ${s.dynamicZoom === 'punch' ? 'selected' : ''}>Punch-In Cuts (Every 3.5s)</option>
        </select>
      </label>`;
  }

  if (tool === 'crop') {
    return `
      <div class="flyout-head"><h4>✂️ Crop & Framing</h4><button type="button" class="flyout-close" data-close-flyout>✕</button></div>
      <label>Manual Crop Position <input type="range" min="0" max="1" step="0.01" data-k="settings.cropX" value="${s.cropX ?? 0.5}"></label>
      <label style="margin-top:8px">Dynamic Framing (Anti-Reuse)
        <select data-k="settings.dynamicZoom">
          <option value="none" ${(!s.dynamicZoom || s.dynamicZoom === 'none') ? 'selected' : ''}>Static (Default)</option>
          <option value="slow" ${s.dynamicZoom === 'slow' ? 'selected' : ''}>Slow Zoom In (100% → 115%)</option>
          <option value="punch" ${s.dynamicZoom === 'punch' ? 'selected' : ''}>Punch-In Cuts (Every 3.5s)</option>
        </select>
      </label>
      <p class="note" style="margin-top:8px">Use 0.5 for centered framing. 'Smart' tracks faces; Dynamic Framing prevents static-shot Reuse flags.</p>`;
  }

  if (tool === 'speed') {
    return `
      <div class="flyout-head"><h4>⚡ Playback Speed</h4><button type="button" class="flyout-close" data-close-flyout>✕</button></div>
      <div class="inline" style="gap:8px">
        ${[0.75, 1, 1.25, 1.5, 2].map(sp => `<button type="button" class="studio-pill ${sp === 1 ? 'on' : ''}" data-speed="${sp}">${sp}x</button>`).join('')}
      </div>`;
  }

  if (tool === 'music') {
    const volPct = Math.round((s.music.volume ?? 0.18) * 100);
    const isDiscover = studioMusicTab === 'discover';
    const cats = isDiscover ? DISCOVER_MOODS : MUSIC_CATS;
    const activeCat = isDiscover ? studioDiscoverMood : studioMusicCat;
    const qVal = isDiscover ? studioDiscoverQuery : studioMusicQuery;
    return `
      <div class="flyout-head">
        <h4>🎵 Music Library</h4>
        <div style="display:flex;align-items:center;gap:6px">
          <button type="button" class="studio-btn ghost" id="ed-music-expand" style="padding:4px 9px;font-size:11px" title="Open large Music Library popup">⛶ Popup</button>
          <label class="studio-btn ghost" style="padding:4px 9px;font-size:11px;cursor:pointer;margin:0">
            + Upload
            <input type="file" id="ed-music-upload" accept=".mp3,.m4a,.wav,.aac,.ogg,audio/*" hidden>
          </label>
          <button type="button" class="flyout-close" data-close-flyout>✕</button>
        </div>
      </div>
      <div class="music-tab-bar">
        <button type="button" class="music-tab-btn ${!isDiscover ? 'on' : ''}" data-mtab="library">📚 My Library</button>
        <button type="button" class="music-tab-btn ${isDiscover ? 'on' : ''}" data-mtab="discover">🔥 Free Songs</button>
      </div>
      <input type="text" id="ed-music-search" placeholder="${isDiscover ? '🔍 Search 1,440+ copyright-free songs...' : '🔍 Filter library...'}" value="${esc(qVal)}" style="margin-top:4px;padding:6px 9px;font-size:12px">
      <div class="music-cats" id="ed-music-cats">
        ${cats.map((c) => `<button type="button" class="music-cat-btn ${activeCat === c ? 'on' : ''}" data-mcat="${c}">${c}</button>`).join('')}
      </div>
      <div class="music-list" id="ed-music-list">
        ${isDiscover
          ? (discoverCatalogCache.length ? renderDiscoverCardsHTML(discoverCatalogCache) : '<p class="note" style="padding:10px 2px">Loading trending copyright-free YouTube tracks…</p>')
          : renderMusicCardsHTML(state.music, { selectedId: s.music.track || '', showNone: true, cat: studioMusicCat, query: studioMusicQuery })}
      </div>
      <label style="margin-top:10px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <span>Music Volume</span>
          <div style="display:flex;align-items:center;gap:6px">
            <button type="button" class="studio-btn ghost" id="ed-music-subtle" style="padding:2px 7px;font-size:10.5px" title="Set recommended -25 dB background level">−25 dB Bed</button>
            <span id="ed-music-vol-lbl" style="font-size:11.5px;color:#00e5a3;font-weight:700">${volPct}%</span>
          </div>
        </div>
        <input type="range" id="ed-music-vol" min="0" max="0.6" step="0.01" data-k="settings.music.volume" value="${s.music.volume ?? 0.18}">
      </label>
      <label style="margin-top:8px">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <span>Start Track From (Drop)</span>
          <span id="ed-music-start-lbl" style="font-size:11.5px;color:#00e5a3;font-weight:700">${Math.round(s.music.startSec || 0)}s</span>
        </div>
        <input type="range" id="ed-music-start" min="0" max="60" step="1" data-k="settings.music.startSec" value="${Math.round(s.music.startSec || 0)}">
      </label>
      <div style="margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.12)">
        <div style="font-size:11.5px;font-weight:700;color:#cbd5e1;margin-bottom:6px">🔊 Subtle Retention SFX</div>
        <div style="display:flex;gap:12px;flex-wrap:wrap">
          <label class="check" style="color:#fff;margin:0;font-size:12px"><input type="checkbox" data-k="settings.sfx.drop" ${s.sfx?.drop ? 'checked' : ''}> Bass Drop (Opener)</label>
          <label class="check" style="color:#fff;margin:0;font-size:12px"><input type="checkbox" data-k="settings.sfx.whoosh" ${s.sfx?.whoosh ? 'checked' : ''}> Whoosh Cuts (4s)</label>
        </div>
      </div>
      <button type="button" class="studio-btn ghost" id="ed-shorts-app-mode" style="margin-top:8px;width:100%;justify-content:center;font-size:11.5px">📱 Shorts App Mode (No Music + Safe Zones)</button>
      <p class="note" style="margin-top:6px">${isDiscover ? 'YouTube-safe CC-BY 4.0 tracks (Incompetech). Click ▶ to preview or ⬇ Add to apply.' : 'Click ▶ to preview, click a track to apply. Use Shorts App Mode to add Bollywood songs in the YouTube mobile app.'}</p>`;
  }

  if (tool === 'cut') {
    return `
      <div class="flyout-head"><h4>🎞️ Cut & Segments</h4><button type="button" class="flyout-close" data-close-flyout>✕</button></div>
      <div id="segs">${d.segments.map(segRow).join('')}</div>
      <button type="button" class="studio-btn ghost" id="add-seg" style="margin-top:10px;width:100%">+ Add Segment</button>`;
  }

  if (tool === 'logo') {
    const lg = s.logo || { enabled: false, pos: 'tr', size: 0.14 };
    const hasLogo = Boolean(state.config.logo && state.config.logoUrl);
    return `
      <div class="flyout-head"><h4>🏷️ Brand Logo</h4><button type="button" class="flyout-close" data-close-flyout>✕</button></div>
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;padding:8px;border:1px solid rgba(255,255,255,0.12);border-radius:8px">
        ${hasLogo
          ? `<img src="${esc(state.config.logoUrl)}" alt="Logo" style="width:42px;height:42px;object-fit:contain;border-radius:6px;background:rgba(255,255,255,0.06);padding:3px">`
          : `<div style="width:42px;height:42px;border-radius:6px;border:1px dashed rgba(255,255,255,0.25);display:flex;align-items:center;justify-content:center">🏷️</div>`}
        <div style="flex:1;min-width:0">
          <div style="font-size:12px;font-weight:700;color:#fff">${hasLogo ? 'Channel Logo Ready' : 'No Logo Uploaded'}</div>
          <label class="studio-btn ghost" style="margin-top:4px;padding:4px 9px;font-size:11px;cursor:pointer;display:inline-flex">
            ${hasLogo ? 'Change Logo' : '+ Upload PNG/JPG'}
            <input type="file" id="ed-logo-upload" accept="image/png,image/jpeg,image/webp" hidden>
          </label>
        </div>
      </div>
      <label class="check" style="color:#fff"><input type="checkbox" data-k="settings.logo.enabled" ${lg.enabled ? 'checked' : ''} ${hasLogo ? '' : 'disabled'}> Show logo on this Short</label>
      <label style="margin-top:8px">Position Corner
        <select data-k="settings.logo.pos">
          <option value="tr" ${(lg.pos || 'tr') === 'tr' ? 'selected' : ''}>Top Right</option>
          <option value="tl" ${lg.pos === 'tl' ? 'selected' : ''}>Top Left</option>
          <option value="br" ${lg.pos === 'br' ? 'selected' : ''}>Bottom Right</option>
          <option value="bl" ${lg.pos === 'bl' ? 'selected' : ''}>Bottom Left</option>
        </select>
      </label>
      <label style="margin-top:8px">Logo Size (${Math.round((lg.size || 0.14) * 100)}%)
        <input type="range" min="0.06" max="0.35" step="0.01" data-k="settings.logo.size" value="${lg.size ?? 0.14}">
      </label>
      <button type="button" class="studio-btn ghost" id="ed-logo-apply-all" style="margin-top:10px;width:100%;justify-content:center;font-size:12px" ${hasLogo ? '' : 'disabled'}>Apply Logo to All Clips</button>`;
  }

  if (tool === 'react') {
    const camChecking = Boolean(camPreviewStream);
    return `
      <div class="flyout-head"><h4>🔴 Live Reaction Studio</h4><button type="button" class="flyout-close" data-close-flyout>✕</button></div>
      <div id="voice-status" style="margin-bottom:6px">${voiceStatus()}</div>
      <label style="margin-top:4px">Camera Device
        <select id="rec-cam-sel">
          <option value="">Auto (Physical Webcam First)</option>
        </select>
      </label>
      <div class="inline" style="gap:8px;margin-top:8px">
        <button type="button" class="studio-btn ghost" id="rec-voice">🎙️ Record Voice</button>
        <button type="button" class="studio-btn ghost" id="rec-face">📹 Record Camera</button>
        <button type="button" class="studio-btn ghost ${camChecking ? 'primary' : ''}" id="rec-cam-check" style="padding:6px 12px;font-size:12px">${camChecking ? '⏹ Hide Camera' : '📷 Preview Camera'}</button>
      </div>
      <label class="check" style="margin-top:8px;color:#e2e8f0;font-size:12.5px">
        <input type="checkbox" data-k="settings.voice.cleanVoice" ${s.voice?.cleanVoice !== false ? 'checked' : ''}>
        <span>✨ Clean Voice (Remove fan/room background noise)</span>
      </label>
      <label class="check" style="margin-top:4px;color:#e2e8f0;font-size:12.5px">
        <input type="checkbox" id="rec-auto-dip" ${recAutoDip ? 'checked' : ''}>
        <span>🔉 Dip clip volume while recording (prevents speaker echo)</span>
      </label>
      <label style="margin-top:8px">Reaction Position</label>
      <div class="inline" id="bubble-pos">${bubbleButtons(s.bubble)}</div>
      <label style="margin-top:8px">Reaction Size <input type="range" min="0.16" max="0.46" step="0.02" data-k="settings.bubble.size" value="${s.bubble?.size ?? 0.28}"></label>
      <p class="note" style="margin-top:6px">Auto-picks your laptop Integrated Camera over disconnected Phone Link / virtual cameras.</p>`;
  }

  return '';
}

function wireFlyoutControls(flyout, tool) {
  flyout.querySelector('[data-close-flyout]')?.addEventListener('click', () => openFlyout(null));

  // Style Presets
  flyout.querySelectorAll('[data-preset]').forEach((card) => {
    card.onclick = () => {
      const pName = card.dataset.preset;
      const s = state.draft.settings;
      if (pName === 'teal-glow') {
        s.captions.accent = '#00e5a3';
        s.captions.font = 'Nirmala UI';
        s.captions.style = 'highlight';
        s.bg = 'fit';
        s.fitColor = '#000000';
        s.title.enabled = true;
        s.title.text = s.title.text || state.draft.hook || 'सच या झूठ?';
      } else if (pName === 'cyber-neon') {
        s.captions.accent = '#00f3ff';
        s.captions.font = 'Impact';
        s.captions.style = 'pop';
        s.bg = 'blur';
      } else if (pName === 'gold-hormozi') {
        s.captions.accent = '#ffd23f';
        s.captions.font = 'Impact';
        s.captions.style = 'highlight';
        s.bg = 'smart';
      } else if (pName === 'clean-minimal') {
        s.captions.accent = '#ffffff';
        s.captions.font = 'Arial';
        s.captions.style = 'plain';
        s.bg = 'fit';
        s.fitColor = '#000000';
      }
      scheduleSave();
      syncLiveOverlays();
      openFlyout('style');
      toast('Style preset applied!');
    };
  });

  // Color Swatches
  flyout.querySelectorAll('[data-swatch]').forEach((sw) => {
    sw.onclick = () => {
      state.draft.settings.captions.accent = sw.dataset.swatch;
      scheduleSave();
      syncLiveOverlays();
      openFlyout('colors');
    };
  });

  // Generic data-k bindings
  flyout.querySelectorAll('[data-k]').forEach((el) => {
    const h = () => {
      const k = el.dataset.k;
      let v = el.type === 'checkbox' ? el.checked : el.type === 'number' || el.type === 'range' ? Number(el.value) : el.value;
      if (k === 'hashtags') v = el.value.split(/[\s,]+/).map((x) => x.replace(/^#/, '')).filter(Boolean);
      setPath(state.draft, k, v);
      if (k === 'settings.title.text') state.draft.hook = v;
      scheduleSave();
      syncLiveOverlays();
    };
    el.addEventListener(el.tagName === 'SELECT' || el.type === 'checkbox' || el.type === 'color' ? 'change' : 'input', h);
  });

  // Speed selector
  flyout.querySelectorAll('[data-speed]').forEach((btn) => {
    btn.onclick = () => {
      const sp = Number(btn.dataset.speed);
      const v = $('#pv');
      if (v) v.playbackRate = sp;
      flyout.querySelectorAll('[data-speed]').forEach((b) => b.classList.toggle('on', b === btn));
    };
  });

  // Background Music Library (inside Clip Studio flyout)
  if (tool === 'music') {
    let discoverTimer = null;
    const loadAndRenderDiscover = async () => {
      const box = flyout.querySelector('#ed-music-list');
      if (box) box.innerHTML = '<p class="note" style="padding:10px 2px">Searching royalty-free YouTube tracks…</p>';
      try {
        const items = await fetchDiscoverCatalog(studioDiscoverQuery, studioDiscoverMood);
        const curBox = flyout.querySelector('#ed-music-list');
        if (curBox && studioMusicTab === 'discover') curBox.innerHTML = renderDiscoverCardsHTML(items);
      } catch (err) {
        const curBox = flyout.querySelector('#ed-music-list');
        if (curBox) curBox.innerHTML = `<p class="err" style="font-size:12px">${esc(err.message)}</p>`;
      }
    };

    const refreshMusicFlyoutList = () => {
      const box = flyout.querySelector('#ed-music-list');
      if (studioMusicTab === 'discover') {
        loadAndRenderDiscover();
        return;
      }
      if (box) {
        box.innerHTML = renderMusicCardsHTML(state.music, {
          selectedId: state.draft.settings.music.track || '',
          showNone: true,
          cat: studioMusicCat,
          query: studioMusicQuery,
        });
      }
      flyout.querySelectorAll('[data-mcat]').forEach((b) => b.classList.toggle('on', b.dataset.mcat === studioMusicCat));
    };

    if (studioMusicTab === 'discover') loadAndRenderDiscover();

    flyout.querySelector('#ed-music-expand')?.addEventListener('click', () => {
      modalMusicTab = studioMusicTab;
      openMusicLibraryModal();
    });

    flyout.querySelector('#ed-music-search')?.addEventListener('input', (e) => {
      if (studioMusicTab === 'discover') {
        studioDiscoverQuery = e.target.value;
        clearTimeout(discoverTimer);
        discoverTimer = setTimeout(loadAndRenderDiscover, 260);
      } else {
        studioMusicQuery = e.target.value;
        refreshMusicFlyoutList();
      }
    });

    flyout.querySelector('#ed-music-vol')?.addEventListener('input', (e) => {
      const v = Number(e.target.value);
      const lbl = flyout.querySelector('#ed-music-vol-lbl');
      if (lbl) lbl.textContent = `${Math.round(v * 100)}%`;
      if (musicPreviewAudio) musicPreviewAudio.volume = Math.min(1, Math.max(0.05, v * 2));
    });

    flyout.querySelector('#ed-music-subtle')?.addEventListener('click', () => {
      state.draft.settings.music.volume = 0.06;
      const sl = flyout.querySelector('#ed-music-vol');
      const lbl = flyout.querySelector('#ed-music-vol-lbl');
      if (sl) sl.value = '0.06';
      if (lbl) lbl.textContent = '6% (-25 dB)';
      if (musicPreviewAudio) musicPreviewAudio.volume = 0.12;
      scheduleSave();
      toast('🎵 Music set to subtle -25 dB bed level');
    });

    flyout.querySelector('#ed-music-start')?.addEventListener('input', (e) => {
      const sec = Math.round(Number(e.target.value) || 0);
      const lbl = flyout.querySelector('#ed-music-start-lbl');
      if (lbl) lbl.textContent = `${sec}s`;
      if (musicPreviewAudio && Number.isFinite(musicPreviewAudio.duration) && musicPreviewAudio.duration > 1) {
        musicPreviewAudio.currentTime = Math.min(sec, Math.max(0, musicPreviewAudio.duration - 1));
      }
    });

    flyout.querySelector('#ed-shorts-app-mode')?.addEventListener('click', () => {
      stopMusicPreview();
      state.draft.settings.music.track = '';
      state.draft.settings.music.startSec = 0;
      const sz = $('#pv-safe-zones');
      if (sz) {
        sz.hidden = false;
        $('#tool-safe-zones')?.classList.add('active');
      }
      scheduleSave();
      syncLiveOverlays();
      refreshMusicFlyoutList();
      toast('📱 Shorts App Mode ready! Render cleanly and add any trending song inside the YouTube mobile app.');
    });

    flyout.querySelector('#ed-music-upload')?.addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      try {
        toast(`Uploading "${f.name}"…`);
        const created = await uploadMusicFile(f);
        if (created?.id) {
          state.draft.settings.music.track = created.id;
          scheduleSave();
          studioMusicTab = 'library';
          studioMusicCat = 'All';
          studioMusicQuery = '';
          openFlyout('music');
          toast(`✓ Added & selected "${created.name}"`);
        }
      } catch (err) {
        toast(err.message, true);
      } finally {
        e.target.value = '';
      }
    });

    flyout.addEventListener('click', async (e) => {
      const tabBtn = e.target.closest('[data-mtab]');
      if (tabBtn) {
        studioMusicTab = tabBtn.dataset.mtab;
        openFlyout('music');
        return;
      }
      const catBtn = e.target.closest('[data-mcat]');
      if (catBtn) {
        if (studioMusicTab === 'discover') {
          studioDiscoverMood = catBtn.dataset.mcat;
          flyout.querySelectorAll('[data-mcat]').forEach((b) => b.classList.toggle('on', b.dataset.mcat === studioDiscoverMood));
          loadAndRenderDiscover();
        } else {
          studioMusicCat = catBtn.dataset.mcat;
          refreshMusicFlyoutList();
        }
        return;
      }
      const playBtn = e.target.closest('[data-mplay]');
      if (playBtn) {
        e.stopPropagation();
        const key = playBtn.dataset.mplay;
        const url = playBtn.dataset.murl || `/api/music/${encodeURIComponent(key)}`;
        toggleMusicPreview(key, url, state.draft.settings.music.volume ?? 0.18, state.draft.settings.music.startSec || 0);
        return;
      }
      const impBtn = e.target.closest('[data-mimport]');
      if (impBtn) {
        e.stopPropagation();
        const file = impBtn.dataset.mimport;
        impBtn.disabled = true;
        impBtn.textContent = 'Adding…';
        try {
          const added = await importCatalogTrackToLibrary(file);
          if (added?.id) {
            state.draft.settings.music.track = added.id;
            scheduleSave();
            toast(`✓ Downloaded & applied "${added.name}"`);
            await loadAndRenderDiscover();
          }
        } catch (err) {
          toast(err.message, true);
          impBtn.disabled = false;
          impBtn.textContent = '⬇ Add';
        }
        return;
      }
      const useBtn = e.target.closest('[data-muse]');
      if (useBtn) {
        e.stopPropagation();
        const id = useBtn.dataset.muse;
        state.draft.settings.music.track = id;
        scheduleSave();
        const item = state.music.find((m) => m.id === id);
        toast(`Applied: ${item?.name || id}`);
        return;
      }
      const delBtn = e.target.closest('[data-mdel]');
      if (delBtn) {
        e.stopPropagation();
        const id = delBtn.dataset.mdel;
        if (!confirm('Remove this uploaded track from library?')) return;
        try {
          if (musicPreviewTrackId === id) stopMusicPreview();
          const r = await api(`/api/music/${encodeURIComponent(id)}`, { method: 'DELETE' });
          state.music = r.music || [];
          if (state.draft.settings.music.track === id) {
            state.draft.settings.music.track = '';
            scheduleSave();
          }
          refreshMusicFlyoutList();
          toast('Track removed from music library');
        } catch (err) {
          toast(err.message, true);
        }
        return;
      }
      const card = e.target.closest('[data-mselect]');
      if (card) {
        const trackId = card.dataset.mselect || '';
        state.draft.settings.music.track = trackId;
        scheduleSave();
        refreshMusicFlyoutList();
        const item = state.music.find((m) => m.id === trackId);
        toast(trackId ? `Selected: ${item?.name || trackId}` : 'Background music turned off');
      }
    });
  }

  // Transcript controls in Subtitle flyout
  flyout.querySelector('#f-text')?.addEventListener('input', (e) => {
    state.draft.settings.captions.textOverride = e.target.value.trim() === (state.origText || '').trim() ? '' : e.target.value;
    scheduleSave();
    syncLiveOverlays();
  });
  flyout.querySelector('#revert-text')?.addEventListener('click', () => {
    const ta = $('#f-text');
    if (!ta) return;
    ta.value = state.origText || '';
    state.draft.settings.captions.textOverride = '';
    scheduleSave();
    syncLiveOverlays();
    toast('Captions reset to original spoken audio words');
  });
  flyout.querySelector('#fix-text')?.addEventListener('click', async () => {
    const btn = $('#fix-text');
    const ta = $('#f-text');
    if (!ta?.value.trim()) return toast('There is no caption text to fix', true);
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = 'Fixing with AI…';
    try {
      const r = await post(`/api/clips/${state.draft.id}/proofread`, { text: ta.value });
      ta.value = r.text;
      state.draft.settings.captions.textOverride = r.text.trim() === (state.origText || '').trim() ? '' : r.text;
      if (/[\u0900-\u097F]/.test(r.text)) {
        state.draft.settings.captions.font = 'Nirmala UI';
      }
      if (r.projectUsage) state.project.usage = r.projectUsage;
      scheduleSave();
      syncLiveOverlays();
      toast('Captions fixed with AI! Render again to burn them in.');
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });

  // AI Copy Writer
  flyout.querySelector('#desc-go')?.addEventListener('click', async () => {
    const btn = $('#desc-go');
    btn.disabled = true;
    try {
      const c = await post(`/api/clips/${state.draft.id}/describe`);
      state.draft.description = c.description;
      state.draft.hashtags = c.hashtags;
      openFlyout('title');
      toast('Post copy generated!');
    } catch (err) { toast(err.message, true); }
    finally { btn.disabled = false; }
  });

  flyout.querySelector('#desc-copy')?.addEventListener('click', async () => {
    const d = state.draft;
    await navigator.clipboard.writeText(`${d.description}\n\n${(d.hashtags || []).map((h) => '#' + h).join(' ')}`.trim());
    toast('Copied to clipboard!');
  });

  // Cut segments
  const readSegs = () => {
    state.draft.segments = [...flyout.querySelectorAll('[data-seg]')].map((r) => ({ start: parseTime($('[data-seg-s]', r).value), end: parseTime($('[data-seg-e]', r).value) }));
  };
  flyout.addEventListener('change', (e) => {
    if (e.target.matches('[data-seg-s],[data-seg-e]')) { readSegs(); scheduleSave(); if (state.previewMode === 'original') setPreview(); }
  });
  flyout.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-seg-rm]');
    if (rm) { readSegs(); state.draft.segments.splice(Number(rm.dataset.segRm), 1); flyout.querySelector('#segs').innerHTML = state.draft.segments.map(segRow).join(''); scheduleSave(); }
  });
  flyout.querySelector('#add-seg')?.addEventListener('click', () => {
    readSegs();
    const last = state.draft.segments.at(-1);
    state.draft.segments.push({ start: Math.min(last.end + 5, state.project.duration - 6), end: Math.min(last.end + 11, state.project.duration) });
    flyout.querySelector('#segs').innerHTML = state.draft.segments.map(segRow).join('');
    scheduleSave();
  });

  flyout.querySelector('#ed-logo-upload')?.addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      await uploadBrandLogoFile(f);
      state.draft.settings.logo = { ...(state.draft.settings.logo || { pos: 'tr', size: 0.14 }), enabled: true };
      scheduleSave();
      syncLiveOverlays();
      openFlyout('logo');
    } catch (err) {
      toast(err.message, true);
    }
  });
  flyout.querySelector('#ed-logo-apply-all')?.addEventListener('click', async () => {
    if (!state.pid || !state.draft) return;
    try {
      await post(`/api/projects/${state.pid}/apply-settings`, { settings: state.draft.settings, aspect: state.draft.aspect });
      await selectProject(state.pid);
      toast('✓ Logo settings applied to all clips in this project!');
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Voiceover / React
  refreshCameraList();
  flyout.querySelector('#rec-cam-sel')?.addEventListener('change', async (e) => {
    selectedCamId = e.target.value;
    try { localStorage.setItem('cliphunt_cam_id', selectedCamId); } catch {}
    if (camPreviewStream) {
      stopCameraCheck();
      await toggleCameraCheck();
    }
  });
  flyout.querySelector('#bubble-pos')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-bubble]');
    if (!b) return;
    const [x, y] = b.dataset.bubble.split(',').map(Number);
    state.draft.settings.bubble ??= { x: 0.88, y: 0.12, size: 0.28 };
    state.draft.settings.bubble.x = x;
    state.draft.settings.bubble.y = y;
    flyout.querySelectorAll('[data-bubble]').forEach((n) => n.classList.toggle('on', n === b));
    scheduleSave();
    syncLiveOverlays();
  });
  flyout.querySelector('#rec-cam-check')?.addEventListener('click', () => toggleCameraCheck());
  flyout.querySelector('#rec-auto-dip')?.addEventListener('change', (e) => {
    recAutoDip = Boolean(e.target.checked);
  });
  flyout.querySelector('#rec-voice')?.addEventListener('click', () => toggleRecording('voice'));
  flyout.querySelector('#rec-face')?.addEventListener('click', () => toggleRecording('face'));
  syncRecorderButtons();
  wireVoiceRemove();
}

function segRow(g, i) {
  return `<div class="segrow" data-seg="${i}"><label style="margin:0">Start <input data-seg-s value="${fmt(g.start)}" style="margin-top:2px;padding:6px 8px"></label><label style="margin:0">End <input data-seg-e value="${fmt(g.end)}" style="margin-top:2px;padding:6px 8px"></label>${state.draft.segments.length > 1 ? `<button type="button" class="studio-btn ghost danger" data-seg-rm="${i}" style="padding:4px 8px;font-size:11px">✕</button>` : '<span></span>'}</div>`;
}

const BUBBLES = [
  ['tl', 'Top left', 0.04, 0.04],
  ['tr', 'Top right', 0.96, 0.04],
  ['bl', 'Bottom left', 0.04, 0.96],
  ['br', 'Bottom right', 0.96, 0.96],
];
function bubbleKey(b) {
  let best = 'tr';
  let dist = 99;
  for (const [k, , x, y] of BUBBLES) {
    const d = Math.abs((b?.x ?? 0.88) - x) + Math.abs((b?.y ?? 0.12) - y);
    if (d < dist) { dist = d; best = k; }
  }
  return best;
}
function bubbleButtons(b) {
  const on = bubbleKey(b);
  return BUBBLES.map(([k, label, x, y]) => `<button type="button" class="studio-pill ${k === on ? 'on' : ''}" data-bubble="${x},${y}" style="font-size:11px">${label}</button>`).join('');
}
function voiceStatus() {
  const v = state.draft.voice;
  return v ? `<p class="note" style="margin:0"><strong>${v.tts ? 'AI voice' : v.kind === 'face' ? 'Camera take' : 'Voice take'} attached.</strong> <button type="button" class="studio-btn ghost danger" id="voice-rm" style="padding:2px 8px;font-size:11px">Remove</button></p>` : '<p class="note" style="margin:0">No voice-over attached.</p>';
}

function setPreview() {
  const d = state.draft;
  const p = state.project;
  const v = $('#pv');
  const vo = $('#pv-voice-overlay');
  if (!v) return;

  document.querySelectorAll('[data-pm]').forEach((b) => b.classList.toggle('on', b.dataset.pm === state.previewMode));
  v.ontimeupdate = null;

  if (state.previewMode === 'rendered' && d.outputFile) {
    if (vo) {
      try { vo.pause(); } catch {}
      vo.hidden = true;
      vo.removeAttribute('src');
    }
    v.volume = 1;
    v.src = `/media/${p.id}/${d.outputFile}?v=${d.renderedAt}`;
    return;
  }

  // Sync pre-render reaction video/audio take cleanly with Original preview
  const hasVoice = Boolean(d.voice?.file);
  if (vo) {
    if (hasVoice && !state.recorder) {
      const targetSrc = `/media/${p.id}/${d.voice.file}?t=${d.voice.updatedAt || d.renderedAt || '1'}`;
      if (!vo.src.endsWith(targetSrc)) vo.src = targetSrc;
      vo.hidden = !(d.voice.kind === 'face' && d.voice.hasVideo) || Boolean(camPreviewStream);
      vo.muted = v.muted;
      vo.volume = Math.min(1, Number(d.settings?.voice?.volume ?? 1.3) / 1.3);
    } else {
      try { vo.pause(); } catch {}
      vo.hidden = true;
      if (!hasVoice) vo.removeAttribute('src');
    }
  }
  v.volume = hasVoice && !state.recorder ? (d.settings?.voice?.mode === 'mute' ? 0 : 0.45) : (state.recorder && recAutoDip ? 0.15 : 1);

  const hasChunk = Boolean(d.chunk?.file);
  const vidOffset = hasChunk ? Number(d.chunk.start || 0) : 0;
  const mediaSrc = hasChunk
    ? `/media/${p.id}/${d.chunk.file}`
    : (p.proxy ? `/media/${p.id}/${p.proxy}` : `/media/${p.id}/${p.source?.file}`);

  const list = () => d.segments.filter((g) => Number(g.end) > Number(g.start) + 0.2);
  let idx = 0;
  const arm = () => {
    const g = list()[0];
    if (!g) return;
    idx = 0;
    const t0 = Math.max(0, g.start - vidOffset);
    if (Math.abs(v.currentTime - t0) > 0.25) v.currentTime = t0;
    if (vo && hasVoice && !state.recorder) vo.currentTime = 0;
  };

  v.onloadeddata = arm;
  if (!v.src.endsWith(mediaSrc)) v.src = mediaSrc;
  else arm();

  v.onplay = () => {
    if (vo && hasVoice && state.previewMode === 'original' && !state.recorder) {
      const segs = list();
      let offset = 0;
      for (let k = 0; k < idx; k++) offset += segs[k].end - segs[k].start;
      if (segs[idx]) offset += Math.max(0, (v.currentTime + vidOffset) - segs[idx].start);
      if (Number.isFinite(vo.duration) && offset < vo.duration - 0.1) {
        vo.currentTime = offset;
        vo.play().catch(() => {});
      }
    }
  };
  v.onpause = () => {
    if (vo && !vo.paused) try { vo.pause(); } catch {}
  };

  v.ontimeupdate = () => {
    const segs = list();
    const g = segs[idx];
    if (!g) return;
    const absCur = v.currentTime + vidOffset;

    // Timeline bar & counter sync
    const curTime = $('#sp-cur-time');
    const durTime = $('#sp-dur-time');
    const seek = $('#sp-seek');
    const dur = d.segments.reduce((a, seg) => a + seg.end - seg.start, 0);

    if (curTime) curTime.textContent = fmt(Math.max(0, absCur - g.start));
    if (durTime) durTime.textContent = fmt(dur);
    if (seek && dur > 0) seek.value = Math.min(100, Math.max(0, ((absCur - g.start) / dur) * 100));

    // Opener title duration visibility
    const topTitle = $('#pv-top-title');
    if (topTitle && d.settings.title.enabled !== false) {
      const showSec = d.settings.title.seconds || 3;
      topTitle.style.display = (d.settings.title.persistent || (absCur - g.start <= showSec)) ? 'block' : 'none';
    }

    if (state.previewMode !== 'original') return;
    if (absCur >= g.end - 0.08) {
      if (idx >= segs.length - 1) {
        v.pause();
        if (vo && !vo.paused) try { vo.pause(); } catch {}
        const playBtn = $('#sp-play');
        if (playBtn) playBtn.textContent = '▶';
        if (state.recorder) stopRecording();
        return;
      }
      idx += 1;
      v.currentTime = Math.max(0, segs[idx].start - vidOffset);
    }
  };
}

function syncEditorStatus() {
  if (!state.draft) return;
  const c = clipOf(state.draft.id);
  if (!c) return;

  const busy = c.status === 'rendering' || c.status === 'queued';
  const rb = $('#render');
  if (rb) {
    rb.disabled = busy;
    rb.textContent = busy ? '⏳ Rendering…' : c.outputFile ? '🎬 Render again' : '🎬 Render clip';
  }

  const stopBtn = $('#ed-stop-render');
  if (stopBtn) stopBtn.hidden = !busy;

  const overlay = $('#pv-render-overlay');
  const overlayLabel = $('#pv-render-label');
  const overlayBar = $('#pv-render-bar-fill');
  if (overlay) {
    overlay.hidden = !busy;
    if (busy) {
      const pText = c.status === 'queued' ? 'Queued in rendering queue…' : `Almost ready to share... ${c.progress || 0}%`;
      if (overlayLabel) overlayLabel.textContent = pText;
      if (overlayBar) overlayBar.style.width = `${c.progress || 0}%`;
    }
  }

  const rtext = $('#rtext');
  if (rtext) {
    rtext.textContent = busy ? (c.status === 'queued' ? 'Queued' : `${c.progress}%`) : c.status === 'error' ? 'Render failed.' : '';
  }

  const dl = $('#dl');
  if (dl && c.outputFile) {
    dl.hidden = false;
    dl.href = `/media/${state.project.id}/${c.outputFile}?v=${c.renderedAt}`;
  }
  const mobBtn = $('#ed-mobile-btn');
  if (mobBtn) mobBtn.hidden = !c.outputFile;

  if (c.status === 'done' && (c.renderedAt !== state.draft.renderedAt)) {
    state.draft.outputFile = c.outputFile;
    state.draft.renderedAt = c.renderedAt;
    state.previewMode = 'rendered';
    setPreview();
    $('[data-pm=rendered]').disabled = false;
  }
}

function scheduleSave() {
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(saveDraft, 600);
}
async function saveDraft() {
  clearTimeout(state.saveTimer);
  const d = state.draft;
  if (!d) return;
  try {
    const c = await post(`/api/clips/${d.id}`, { title: d.title, hook: d.hook, description: d.description, hashtags: d.hashtags, segments: d.segments, aspect: d.aspect, settings: d.settings }, 'PATCH');
    const i = state.project.clips.findIndex((x) => x.id === c.id);
    state.project.clips[i] = { ...state.project.clips[i], ...c };
  } catch (e) {
    toast(e.message, true);
  }
}

function wireEditor() {
  const ed = $('#editor');

  $('#ed-close').onclick = () => { saveDraft(); closeEditor(); renderMain(); };

  // Tool buttons toggle
  ed.querySelectorAll('.tool-btn[data-tool]').forEach((btn) => {
    btn.onclick = () => {
      const tool = btn.dataset.tool;
      openFlyout(activeStudioTool === tool ? null : tool);
    };
  });

  // Safe zones toggle
  $('#tool-safe-zones')?.addEventListener('click', () => {
    const sz = $('#pv-safe-zones');
    if (sz) {
      sz.hidden = !sz.hidden;
      $('#tool-safe-zones').classList.toggle('active', !sz.hidden);
    }
  });

  // Aspect selector in topbar
  $('#ed-aspect-sel')?.addEventListener('change', (e) => {
    state.draft.aspect = e.target.value;
    scheduleSave();
    syncLiveOverlays();
  });

  // Category pill tabs
  ed.querySelectorAll('.studio-tabs .studio-pill').forEach((pill) => {
    pill.onclick = () => {
      ed.querySelectorAll('.studio-tabs .studio-pill').forEach((p) => p.classList.remove('on'));
      pill.classList.add('on');
    };
  });

  // Player controls
  const playBtn = $('#sp-play');
  const v = $('#pv');
  if (playBtn && v) {
    playBtn.onclick = () => {
      if (v.paused) {
        v.play();
        playBtn.textContent = '⏸';
      } else {
        v.pause();
        playBtn.textContent = '▶';
      }
    };
  }

  const seek = $('#sp-seek');
  if (seek && v) {
    seek.oninput = () => {
      const g = state.draft.segments[0];
      if (!g) return;
      const vidOffset = state.draft.chunk?.file ? Number(state.draft.chunk.start || 0) : 0;
      const dur = state.draft.segments.reduce((a, seg) => a + seg.end - seg.start, 0);
      const rel = (Number(seek.value) / 100) * dur;
      v.currentTime = Math.max(0, (g.start - vidOffset) + rel);
      const vo = $('#pv-voice-overlay');
      if (vo && state.draft.voice?.file && state.previewMode === 'original') {
        vo.currentTime = Math.min(rel, Number.isFinite(vo.duration) ? vo.duration : rel);
      }
    };
  }

  const volBtn = $('#sp-vol');
  if (volBtn && v) {
    volBtn.onclick = () => {
      v.muted = !v.muted;
      const vo = $('#pv-voice-overlay');
      if (vo) vo.muted = v.muted;
      volBtn.textContent = v.muted ? '🔇' : '🔊';
    };
  }

  // Preview Mode
  document.querySelectorAll('[data-pm]').forEach((b) => (b.onclick = () => {
    state.previewMode = b.dataset.pm;
    setPreview();
  }));

  // Apply to all clips
  $('#apply-all-btn')?.addEventListener('click', async () => {
    const btn = $('#apply-all-btn');
    btn.disabled = true;
    try {
      await saveDraft();
      const res = await post(`/api/projects/${state.project.id}/apply-settings`, {
        settings: state.draft.settings,
        aspect: state.draft.aspect,
      });
      toast(`Look applied to all ${res.updatedCount || ''} clips in this project!`);
      if (state.pid) await selectProject(state.pid);
    } catch (err) {
      toast('Failed to apply settings: ' + err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  // Reset Look
  $('#reset-look-btn')?.addEventListener('click', () => {
    if (!confirm('Reset current look to defaults?')) return;
    state.draft.settings.captions.accent = '#00e5a3';
    state.draft.settings.captions.font = 'Nirmala UI';
    state.draft.settings.captions.style = 'highlight';
    state.draft.settings.bg = 'fit';
    state.draft.settings.fitColor = '#000000';
    state.draft.settings.filter = 'none';
    scheduleSave();
    syncLiveOverlays();
    openFlyout(activeStudioTool);
    toast('Look reset to defaults');
  });

  // Send rendered Short to phone via QR
  $('#ed-mobile-btn')?.addEventListener('click', () => {
    saveDraft();
    openMobileExportModal(state.draft.id);
  });

  // Post to YouTube Short
  $('#ed-yt-btn')?.addEventListener('click', () => {
    saveDraft();
    openYouTubeUploadModal(state.draft.id);
  });

  // Render button
  $('#render').onclick = async () => {
    await saveDraft();
    try {
      const c = await post(`/api/clips/${state.draft.id}/render`);
      const i = state.project.clips.findIndex((x) => x.id === c.id);
      state.project.clips[i] = c;
      syncEditorStatus();
      await fetchTasks();
    } catch (err) { toast(err.message, true); }
  };

  const edStop = $('#ed-stop-render');
  if (edStop) {
    edStop.onclick = async () => {
      edStop.disabled = true;
      edStop.textContent = 'Stopping…';
      try {
        await post(`/api/clips/${state.draft.id}/cancel`, {});
        toast('Render cancelled');
        await fetchTasks();
        if (state.pid) await selectProject(state.pid);
        syncEditorStatus();
      } catch (err) {
        toast(err.message, true);
      } finally {
        edStop.disabled = false;
        edStop.textContent = 'Stop Render';
      }
    };
  }
}

function wireVoiceRemove() {
  const b = $('#voice-rm');
  if (!b) return;
  b.onclick = async () => {
    await api(`/api/clips/${state.draft.id}/voice`, { method: 'DELETE' });
    state.draft.voice = null;
    $('#voice-status').innerHTML = voiceStatus();
    setPreview();
    toast('Reaction removed');
  };
}

async function uploadVoice(blob, kind, ext) {
  try {
    const c = await api(`/api/clips/${state.draft.id}/voice?kind=${kind}&ext=${ext}`, { method: 'PUT', body: blob });
    state.draft.voice = { ...c.voice, updatedAt: Date.now() };
    const vs = $('#voice-status');
    if (vs) vs.innerHTML = voiceStatus();
    wireVoiceRemove();
    syncLiveOverlays();
    setPreview();
    toast('✓ Reaction attached! Press ▶ Play to preview in sync before rendering.');
  } catch (err) { toast(err.message, true); }
}

// ---------- live preview reaction & recording ----------
let camPreviewStream = null;
let recAutoDip = true;
let recTimerInt = null;
let recCancelCountdown = false;
let selectedCamId = '';
try { selectedCamId = localStorage.getItem('cliphunt_cam_id') || ''; } catch {}

const VIRTUAL_CAM_RE = /virtual|phone link|windows virtual|droidcam|iriun|camo|obs|snap|manycam|splitcam|epoccam/i;

async function listVideoCameras() {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const devs = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  return devs.filter((d) => d.kind === 'videoinput');
}

async function resolvePreferredCameraId() {
  const cams = await listVideoCameras();
  if (!cams.length) return '';
  if (selectedCamId && cams.some((c) => c.deviceId === selectedCamId)) {
    return selectedCamId;
  }
  const physical = cams.find((c) => c.label && !VIRTUAL_CAM_RE.test(c.label));
  return (physical || cams[0])?.deviceId || '';
}

async function refreshCameraList() {
  const sel = $('#rec-cam-sel');
  if (!sel) return;
  const cams = await listVideoCameras();
  const preferred = await resolvePreferredCameraId();
  sel.innerHTML = `<option value="">Auto (Physical Webcam First)</option>` + cams.map((c, idx) => {
    const label = c.label || `Camera ${idx + 1}`;
    const tag = VIRTUAL_CAM_RE.test(label) ? ' [Virtual/Phone]' : '';
    return `<option value="${esc(c.deviceId)}">${esc(label + tag)}</option>`;
  }).join('');
  if (selectedCamId && cams.some((c) => c.deviceId === selectedCamId)) {
    sel.value = selectedCamId;
  } else if (preferred && cams.some((c) => c.deviceId === preferred && c.label)) {
    sel.value = preferred;
  }
}

function buildVideoConstraint(camId) {
  const base = { width: { ideal: 640 }, height: { ideal: 640 }, facingMode: 'user' };
  if (camId) return { deviceId: { exact: camId }, width: { ideal: 640 }, height: { ideal: 640 } };
  return base;
}

function syncRecorderButtons() {
  const rv = $('#rec-voice');
  const rf = $('#rec-face');
  const rc = $('#rec-cam-check');
  const activeKind = state.recorder?.kind || null;
  if (rv) {
    rv.disabled = Boolean(activeKind && activeKind !== 'voice');
    rv.textContent = activeKind === 'voice' ? '⏹ Stop Voice' : '🎙️ Record Voice';
  }
  if (rf) {
    rf.disabled = Boolean(activeKind && activeKind !== 'face');
    rf.textContent = activeKind === 'face' ? '⏹ Stop Camera' : '📹 Record Camera';
  }
  if (rc) {
    rc.disabled = Boolean(activeKind);
    rc.textContent = camPreviewStream ? '⏹ Hide Camera' : '📷 Preview Camera';
    rc.classList.toggle('primary', Boolean(camPreviewStream && !activeKind));
  }
}

function stopCameraCheck() {
  if (camPreviewStream) {
    camPreviewStream.getTracks().forEach((t) => t.stop());
    camPreviewStream = null;
  }
  const liveCam = $('#pv-cam-live');
  if (liveCam && !state.recorder) {
    liveCam.srcObject = null;
    liveCam.hidden = true;
  }
  syncRecorderButtons();
  if (state.draft?.voice?.kind === 'face' && state.draft?.voice?.hasVideo && state.previewMode === 'original' && !state.recorder) {
    const vo = $('#pv-voice-overlay');
    if (vo) vo.hidden = false;
  }
}

async function toggleCameraCheck() {
  if (state.recorder) return;
  if (camPreviewStream) {
    stopCameraCheck();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) return toast('Camera preview needs HTTPS or localhost', true);
  try {
    let camId = await resolvePreferredCameraId();
    camPreviewStream = await navigator.mediaDevices.getUserMedia({ video: buildVideoConstraint(camId), audio: false });
    await refreshCameraList();

    // If first run had blank labels and Chrome defaulted to a virtual/Phone Link camera, auto-switch to physical webcam
    const track = camPreviewStream.getVideoTracks()[0];
    if (!selectedCamId && track?.label && VIRTUAL_CAM_RE.test(track.label)) {
      const betterId = await resolvePreferredCameraId();
      if (betterId && betterId !== track.getSettings?.().deviceId) {
        camPreviewStream.getTracks().forEach((t) => t.stop());
        camPreviewStream = await navigator.mediaDevices.getUserMedia({ video: buildVideoConstraint(betterId), audio: false });
        await refreshCameraList();
      }
    }

    const liveCam = $('#pv-cam-live');
    const vo = $('#pv-voice-overlay');
    if (vo) vo.hidden = true;
    if (liveCam) {
      liveCam.srcObject = camPreviewStream;
      liveCam.hidden = false;
      syncLiveOverlays();
      await liveCam.play().catch(() => {});
    }
    syncRecorderButtons();
    const activeLabel = camPreviewStream.getVideoTracks()[0]?.label;
    if (activeLabel && VIRTUAL_CAM_RE.test(activeLabel)) {
      toast(`Using virtual camera "${activeLabel}". Switch Camera Device above to Integrated Camera if your face is hidden.`, true);
    }
  } catch (err) {
    stopCameraCheck();
    toast(err.name === 'NotAllowedError' ? 'Allow camera permission to preview bubble' : err.message, true);
  }
}

function stopRecording() {
  recCancelCountdown = true;
  clearInterval(recTimerInt);
  recTimerInt = null;
  const cd = $('#pv-rec-countdown');
  if (cd) cd.hidden = true;
  const badge = $('#pv-rec-badge');
  if (badge) badge.hidden = true;

  const r = state.recorder;
  if (!r) {
    syncRecorderButtons();
    return;
  }
  state.recorder = null;
  try { r.mr && r.mr.state !== 'inactive' && r.mr.stop(); } catch {}
  r.stream?.getTracks().forEach((t) => t.stop());
  const liveCam = $('#pv-cam-live');
  if (liveCam && !camPreviewStream) {
    liveCam.srcObject = null;
    liveCam.hidden = true;
  }
  syncRecorderButtons();
}

async function toggleRecording(kind) {
  if (state.recorder) return stopRecording();
  if (!navigator.mediaDevices?.getUserMedia) return toast('Recording needs a secure page (https or localhost)', true);
  stopCameraCheck();
  try {
    let camId = kind === 'face' ? await resolvePreferredCameraId() : '';
    let stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: kind === 'face' ? buildVideoConstraint(camId) : false,
    });
    await refreshCameraList();

    if (kind === 'face' && !selectedCamId) {
      const vTrack = stream.getVideoTracks()[0];
      if (vTrack?.label && VIRTUAL_CAM_RE.test(vTrack.label)) {
        const betterId = await resolvePreferredCameraId();
        if (betterId && betterId !== vTrack.getSettings?.().deviceId) {
          stream.getTracks().forEach((t) => t.stop());
          stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            video: buildVideoConstraint(betterId),
          });
          await refreshCameraList();
        }
      }
    }

    const mr = new MediaRecorder(stream);
    const chunks = [];
    const v = $('#pv');
    const prevVol = v ? v.volume : 1;

    mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    mr.onstop = async () => {
      clearInterval(recTimerInt);
      recTimerInt = null;
      if ($('#pv-rec-badge')) $('#pv-rec-badge').hidden = true;
      const playBtn = $('#sp-play');
      if (playBtn) playBtn.textContent = '▶';
      if (v) {
        v.pause();
        v.volume = prevVol;
      }
      syncRecorderButtons();
      if (chunks.length) await uploadVoice(new Blob(chunks, { type: mr.mimeType }), kind, 'webm');
    };

    state.recorder = { mr, stream, kind };
    recCancelCountdown = false;
    syncRecorderButtons();

    // Show live mirrored camera bubble immediately inside phone preview
    const liveCam = $('#pv-cam-live');
    const vo = $('#pv-voice-overlay');
    if (kind === 'face' && liveCam) {
      if (vo) vo.hidden = true;
      liveCam.srcObject = stream;
      liveCam.hidden = false;
      syncLiveOverlays();
      await liveCam.play().catch(() => {});
    }

    state.previewMode = 'original';
    setPreview();

    // Crisp 3..2..1 countdown so creator can prepare expression before rolling
    const cd = $('#pv-rec-countdown');
    for (const num of [3, 2, 1]) {
      if (recCancelCountdown || !state.recorder) {
        stream.getTracks().forEach((t) => t.stop());
        state.recorder = null;
        return;
      }
      if (cd) {
        cd.textContent = String(num);
        cd.hidden = false;
      }
      await new Promise((r) => setTimeout(r, 650));
    }
    if (cd) cd.hidden = true;
    if (recCancelCountdown || !state.recorder) {
      stream.getTracks().forEach((t) => t.stop());
      state.recorder = null;
      return;
    }

    if (v) v.volume = recAutoDip ? 0.15 : 1;
    const g0 = state.draft?.segments?.[0];
    if (v && g0) v.currentTime = g0.start;

    mr.start();
    const recStartMs = Date.now();
    const badge = $('#pv-rec-badge');
    if (badge) {
      badge.textContent = '🔴 REC 0:00';
      badge.hidden = false;
      recTimerInt = setInterval(() => {
        const sec = Math.floor((Date.now() - recStartMs) / 1000);
        const m = Math.floor(sec / 60);
        const s = String(sec % 60).padStart(2, '0');
        badge.textContent = `🔴 REC ${m}:${s}`;
      }, 250);
    }
    if (v) {
      await v.play().catch(() => {});
      const playBtn = $('#sp-play');
      if (playBtn) playBtn.textContent = '⏸';
    }
  } catch (err) {
    stopRecording();
    toast(err.name === 'NotAllowedError' ? 'Allow microphone or camera access to record' : err.message, true);
  }
}

// ---------- Mobile QR Phone Download ----------
let mobileShareUrl = '';
async function openMobileExportModal(clipId) {
  const pop = $('#mobile-export-modal');
  if (!pop || !clipId) return;
  const qrEl = $('#mobile-export-qr');
  const dlEl = $('#mobile-export-dl');
  if (qrEl) qrEl.textContent = 'Generating QR code…';
  if (!pop.open) pop.showModal();
  try {
    const res = await post(`/api/clips/${clipId}/share-token`, {});
    mobileShareUrl = `${window.location.origin}${res.sharePath}`;
    if (dlEl) dlEl.href = mobileShareUrl;
    if (qrEl) qrEl.innerHTML = renderQrSvg(mobileShareUrl, 210);
  } catch (err) {
    if (qrEl) qrEl.innerHTML = `<span class="err">${esc(err.message)}</span>`;
  }
}

function wireMobileExportModal() {
  $('#mobile-export-copy')?.addEventListener('click', async () => {
    if (!mobileShareUrl) return;
    try {
      await navigator.clipboard.writeText(mobileShareUrl);
      toast('1-hour mobile download link copied!');
    } catch {
      toast('Link ready: ' + mobileShareUrl);
    }
  });
}

// ---------- YouTube Integration ----------
let ytActiveClipId = null;

function toLocalISOString(d) {
  const pad = (n) => String(n).padStart(2, '0');
  const Y = d.getFullYear();
  const M = pad(d.getMonth() + 1);
  const D = pad(d.getDate());
  const h = pad(d.getHours());
  const m = pad(d.getMinutes());
  return `${Y}-${M}-${D}T${h}:${m}`;
}

// ---------- YouTube cookies UI ----------
let ytCookiesState = null;

async function fetchYouTubeCookiesInfo() {
  try {
    ytCookiesState = await api('/api/youtube/cookies');
    renderYouTubeCookiesBadge();
  } catch {}
}

function renderYouTubeCookiesBadge() {
  const badge = $('#yt-cookies-badge');
  const bar = document.querySelector('.yt-cookies-bar');
  const note = $('#yt-cookie-note');
  if (!badge) return;
  const st = ytCookiesState || {};
  const isAdmin = Boolean(st.isAdmin);
  // Hide raw cookie bar for regular end users once server proxy or shared admin cookies are active
  if (bar && note) {
    const hideForEndUser = !isAdmin && (st.sharedActive || st.proxyActive);
    bar.hidden = hideForEndUser;
    note.hidden = hideForEndUser;
  }
  if (st.proxyActive) {
    badge.className = 'chip yt-cookie-chip on';
    badge.textContent = '🌐 Proxy: Active';
    badge.title = 'Server residential proxy is configured for all users.';
  } else if (st.active) {
    badge.className = 'chip yt-cookie-chip on';
    const kb = Math.max(1, Math.round((st.size || 0) / 1024));
    const scopeLbl = st.scope === 'shared' ? 'Shared' : 'Personal';
    badge.textContent = `🍪 Cookies: ${scopeLbl} (${kb} KB)`;
    badge.title = 'Cookies loaded and used for YouTube downloads.';
  } else {
    badge.className = 'chip yt-cookie-chip off';
    badge.textContent = isAdmin ? '🍪 Shared Cookies: None' : '🍪 Cookies: None';
    badge.title = 'No cookies loaded. Some YouTube videos might trigger bot checks.';
  }
}

async function openYouTubeCookiesModal() {
  const pop = $('#yt-cookies-modal');
  if (!pop) return;
  try {
    ytCookiesState = await api('/api/youtube/cookies');
    renderYouTubeCookiesBadge();
    const stEl = $('#yt-cookies-current-status');
    const delBtn = $('#yt-cookie-delete-btn');
    const testBtn = $('#yt-cookie-test-btn');
    const scopeWrap = $('#yt-cookie-scope-wrap');
    const scopeSel = $('#yt-cookie-scope');
    if (scopeWrap) scopeWrap.hidden = !ytCookiesState?.isAdmin;
    if (scopeSel && ytCookiesState?.isAdmin) {
      scopeSel.value = ytCookiesState.personalActive ? 'personal' : 'shared';
    }
    if (stEl) {
      if (ytCookiesState?.active) {
        const timeStr = ytCookiesState.mtime ? new Date(ytCookiesState.mtime).toLocaleString() : '';
        const scopeDesc = ytCookiesState.scope === 'shared' ? 'Shared for ALL live users' : 'Personal account only';
        stEl.innerHTML = `<span style="color:var(--ok);font-weight:600">✓ Cookies active (${esc(scopeDesc)}, ${Math.max(1, Math.round((ytCookiesState.size || 0) / 1024))} KB).</span><div style="font-size:11px;color:var(--soft);margin-top:4px">Last updated: ${esc(timeStr)}</div>`;
        if (delBtn) delBtn.hidden = false;
        if (testBtn) testBtn.hidden = false;
      } else {
        stEl.innerHTML = `<span style="color:#b45309;font-weight:600">⚠️ No YouTube cookies configured yet.</span><div style="font-size:11px;color:var(--soft);margin-top:4px">${ytCookiesState?.isAdmin ? 'As Admin, upload cookies once here with "Shared Server-Wide" selected so all live users can process YouTube links.' : 'Without cookies, YouTube might ask to verify you are not a bot.'}</div>`;
        if (delBtn) delBtn.hidden = true;
        if (testBtn) testBtn.hidden = true;
      }
    }
    const fileInp = $('#yt-cookie-file-input');
    if (fileInp) fileInp.value = '';
    const textInp = $('#yt-cookie-text');
    if (textInp) textInp.value = '';
    if (!pop.open) pop.showModal();
  } catch (err) {
    toast(err.message, true);
  }
}

function wireYouTubeCookies() {
  $('#yt-cookies-open-btn')?.addEventListener('click', openYouTubeCookiesModal);
  $('#yt-cookies-badge')?.addEventListener('click', openYouTubeCookiesModal);

  $('#yt-cookie-file-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      $('#yt-cookie-text').value = text;
    } catch (err) {
      toast('Failed to read file: ' + err.message, true);
    }
  });

  $('#yt-cookie-save-btn')?.addEventListener('click', async () => {
    const saveBtn = $('#yt-cookie-save-btn');
    const stEl = $('#yt-cookies-current-status');
    let content = $('#yt-cookie-text')?.value?.trim();
    const file = $('#yt-cookie-file-input')?.files?.[0];
    if (!content && file) {
      try {
        content = await file.text();
      } catch (err) {
        return toast('Failed to read file: ' + err.message, true);
      }
    }
    if (!content) {
      return toast('Please select a cookies.txt/.json file or paste cookie data', true);
    }
    const scope = $('#yt-cookie-scope')?.value || 'shared';
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving & Verifying…';
    try {
      const res = await post('/api/youtube/cookies', { cookies: content, scope });
      ytCookiesState = res;
      renderYouTubeCookiesBadge();
      const testRes = await post('/api/youtube/cookies/test', {});
      if (stEl) {
        stEl.innerHTML = `<span style="color:var(--ok);font-weight:600">✓ ${esc(testRes.message || 'Cookies saved & verified!')}</span>`;
      }
      toast('Cookies saved & verified with YouTube!');
      $('#yt-cookies-modal')?.close();
      // If current open project failed due to missing cookies, offer/trigger immediate retry
      if ($('#retry-analysis-btn') && state.pid) {
        $('#retry-analysis-btn').click();
      }
    } catch (err) {
      if (stEl) {
        stEl.innerHTML = `<span style="color:var(--danger);font-weight:600">⚠️ ${esc(err.message)}</span>`;
      }
      toast(err.message, true);
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save & Verify Cookies';
    }
  });

  $('#yt-cookie-delete-btn')?.addEventListener('click', async () => {
    if (!confirm('Delete current YouTube cookies?')) return;
    try {
      const scope = ytCookiesState?.scope || 'auto';
      const res = await api(`/api/youtube/cookies?scope=${encodeURIComponent(scope)}`, { method: 'DELETE' });
      ytCookiesState = res;
      renderYouTubeCookiesBadge();
      toast('Cookies deleted');
      $('#yt-cookies-modal')?.close();
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('#yt-cookie-test-btn')?.addEventListener('click', async () => {
    const testBtn = $('#yt-cookie-test-btn');
    const stEl = $('#yt-cookies-current-status');
    testBtn.disabled = true;
    testBtn.textContent = 'Verifying…';
    try {
      const res = await post('/api/youtube/cookies/test', {});
      if (stEl) {
        stEl.innerHTML = `<span style="color:var(--ok);font-weight:600">✓ ${esc(res.message || 'Verified successfully with YouTube!')}</span>`;
      }
      toast('Cookies verified with YouTube successfully!');
    } catch (err) {
      if (stEl) {
        stEl.innerHTML = `<span style="color:var(--danger);font-weight:600">⚠️ Verification issue:</span> <span style="font-size:12px">${esc(err.message)}</span>`;
      }
      toast('Cookie verification failed: ' + err.message, true);
    } finally {
      testBtn.disabled = false;
      testBtn.textContent = '🔍 Verify Again';
    }
  });
}

function renderYouTubeChip() {
  const chip = $('#yt-status-chip');
  if (!chip) return;
  const st = state.config.youtubeStatus;
  if (st?.connected && st?.channel) {
    chip.className = 'chip on yt-connected';
    chip.textContent = `YouTube: ${st.channel.customUrl || st.channel.title}`;
  } else {
    chip.className = 'chip yt-disconnected';
    chip.textContent = 'YouTube: Connect';
  }
}

async function openYouTubeSettingsModal() {
  const pop = $('#yt-modal');
  if (!pop) return;
  try {
    const st = await api('/api/youtube/status');
    state.config.youtubeStatus = st;
    renderYouTubeSettings(st);
    if (!pop.open) pop.showModal();
    pop.scrollTop = 0;
  } catch (err) {
    toast(err.message, true);
  }
}

function renderYouTubeSettings(status) {
  const quotaBox = $('#yt-quota-box');
  const info = $('#yt-account-info');
  const listEl = $('#yt-channels-list');
  const disBtn = $('#yt-disconnect-btn');
  const connBtn = $('#yt-connect-btn');

  if (quotaBox && status.quota) {
    const q = status.quota;
    const pct = Math.min(100, Math.round((q.unitsUsed / q.limit) * 100));
    const color = q.remainingUploads <= 1 ? '#dc2626' : q.remainingUploads <= 2 ? '#d97706' : '#16a34a';
    quotaBox.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:12.5px;margin-bottom:6px">
        <strong>📊 Daily YouTube API Quota (${esc(q.date)} PT)</strong>
        <span style="font-weight:700;color:${color}">${q.uploadsToday} / ${q.maxUploads} uploads today (${q.remainingUploads} left)</span>
      </div>
      <div class="bar" style="height:7px;margin-bottom:4px"><i style="width:${pct}%;background:${color}"></i></div>
      <div class="note" style="margin:0;font-size:11px">${q.unitsUsed.toLocaleString()} / ${q.limit.toLocaleString()} units used (1 Short upload = ${q.costPerUpload.toLocaleString()} units · Resets midnight Pacific Time).</div>
    `;
  }

  if (status.connected && status.channel) {
    info.innerHTML = `
      <div class="yt-channel-card">
        ${status.channel.thumbnail ? `<img src="${esc(status.channel.thumbnail)}" alt="">` : ''}
        <div class="yt-channel-meta">
          <h4>${esc(status.channel.title)} <span class="chip on" style="font-size:10px;margin-left:6px">Active Default</span></h4>
          <p>${esc(status.channel.customUrl || 'Channel Connected')}</p>
        </div>
      </div>
      <p class="note" style="margin-top:8px;color:var(--ok)">✓ Active channel ready for Shorts upload and cloud scheduling.</p>
    `;
    disBtn.hidden = false;
    connBtn.textContent = '+ Connect / Add Another Channel';
  } else {
    info.innerHTML = `
      <p style="margin:0"><strong>YouTube Not Connected.</strong> Connect one or more creator channels to enable 1-click Shorts uploading and scheduling.</p>
    `;
    disBtn.hidden = true;
    connBtn.textContent = 'Connect YouTube Channel';
  }

  if (listEl) {
    const chs = status.channels || [];
    if (chs.length > 0) {
      listEl.innerHTML = `
        <div style="font-size:12px;font-weight:700;margin-bottom:6px;color:var(--ink)">Connected Creator Channels (${chs.length})</div>
        <div style="display:flex;flex-direction:column;gap:6px">
          ${chs.map((ch) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border:1px solid ${ch.isActive ? 'var(--signal)' : 'var(--rule)'};border-radius:8px;background:${ch.isActive ? 'rgba(13,148,136,0.06)' : '#fff'}">
              <div style="display:flex;align-items:center;gap:8px;min-width:0">
                ${ch.thumbnail ? `<img src="${esc(ch.thumbnail)}" alt="" style="width:28px;height:28px;border-radius:50%">` : ''}
                <div style="min-width:0">
                  <div style="font-size:13px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(ch.title)}</div>
                  <div style="font-size:11px;color:var(--soft)">${esc(ch.customUrl || ch.id)}</div>
                </div>
              </div>
              <div style="display:flex;gap:6px;flex-shrink:0">
                ${ch.isActive
                  ? '<span class="chip on" style="font-size:11px">Active</span>'
                  : `<button type="button" class="ghost" data-yt-switch="${esc(ch.id)}" style="padding:3px 9px;font-size:11px">Set Active</button>`}
                <button type="button" class="ghost danger" data-yt-remove="${esc(ch.id)}" style="padding:3px 9px;font-size:11px" title="Disconnect this channel">Remove</button>
              </div>
            </div>
          `).join('')}
        </div>
      `;
    } else {
      listEl.innerHTML = '';
    }
  }

  const redirectUri = `${window.location.origin}/api/youtube/callback`;
  const redirectInput = $('#yt-redirect-uri');
  if (redirectInput) redirectInput.value = redirectUri;
  const guideRedirect = $('#yt-guide-redirect');
  if (guideRedirect) guideRedirect.textContent = redirectUri;

  const advDetails = $('#yt-advanced-creds');
  const credBadge = $('#yt-cred-badge');
  const credNote = $('#yt-cred-note');
  const idInput = $('#yt-client-id');
  const secretInput = $('#yt-client-secret');
  const saveCredsBtn = $('#yt-save-creds');

  if (advDetails) {
    advDetails.open = !status.configured;
  }
  if (credBadge) {
    if (status.configured) {
      credBadge.className = 'chip on';
      credBadge.textContent = status.envManaged ? '✓ Server OAuth Ready' : '✓ Custom OAuth Ready';
    } else {
      credBadge.className = 'chip';
      credBadge.textContent = 'Not Configured';
    }
  }
  if (credNote) {
    if (status.envManaged) {
      credNote.textContent = `OAuth client is configured on the server (${status.clientId || 'active'}). Just click Connect YouTube Channel above — no manual setup required.`;
    } else if (status.configured) {
      credNote.textContent = `OAuth client saved (${status.clientId || 'active'}). Click Connect YouTube Channel above or update custom credentials below.`;
    } else {
      credNote.textContent = 'To upload and schedule to your channel, enter your OAuth Client credentials from Google Cloud Console (YouTube Data API v3 enabled).';
    }
  }
  if (idInput) {
    idInput.placeholder = status.clientId ? `Active: ${status.clientId}` : 'xxxx.apps.googleusercontent.com';
    if (status.envManaged) idInput.readOnly = true;
    else idInput.readOnly = false;
  }
  if (secretInput) {
    secretInput.placeholder = status.configured ? 'Configured on server (hidden)' : 'GOCSPX-xxxx';
    if (status.envManaged) secretInput.readOnly = true;
    else secretInput.readOnly = false;
  }
  if (saveCredsBtn) {
    saveCredsBtn.hidden = Boolean(status.envManaged);
  }
}

// Timezone preview update helper for India IST and US EST/PST
function updateTimezonePreview(date) {
  if (!date || isNaN(date.getTime())) return;
  const istEl = $('#ytu-ist-val');
  const estEl = $('#ytu-est-val');
  const noteEl = $('#ytu-tz-note');
  const targetChip = $('#ytu-preview-target');

  const istStr = date.toLocaleString('en-US', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true
  });
  const estStr = date.toLocaleString('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true
  });

  if (istEl) istEl.textContent = istStr;
  if (estEl) estEl.textContent = estStr;

  const estHour = parseInt(date.toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }), 10);
  const istHour = parseInt(date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }), 10);

  if (currentSchedRegion === 'in') {
    if (istHour >= 19 && istHour <= 22) {
      if (targetChip) {
        targetChip.textContent = '🌟 India Prime-Time Peak';
        targetChip.style.background = '#dcfce7';
        targetChip.style.color = '#15803d';
      }
      if (noteEl) noteEl.textContent = '🚀 Peak evening viewership in India (8:30 PM IST) + Morning start in the US (10:00 AM EST).';
    } else if (istHour >= 17 && istHour <= 18) {
      if (targetChip) {
        targetChip.textContent = '🌇 India Evening Rush';
        targetChip.style.background = '#e0e7ff';
        targetChip.style.color = '#3730a3';
      }
      if (noteEl) noteEl.textContent = '🌇 Office exit & evening transit peak across India (6:00 PM IST).';
    } else if (istHour >= 8 && istHour <= 11) {
      if (targetChip) {
        targetChip.textContent = '☕ India Morning Motivation';
        targetChip.style.background = '#fef3c7';
        targetChip.style.color = '#92400e';
      }
      if (noteEl) noteEl.textContent = '☕ Morning commute & mindset shift window across Indian cities (9:00 AM IST).';
    } else {
      if (targetChip) {
        targetChip.textContent = '⏱️ Scheduled Slot (India)';
        targetChip.style.background = '#f1f5f9';
        targetChip.style.color = '#475569';
      }
      if (noteEl) noteEl.textContent = '💡 Predefined schedule: YouTube holds the Short private and publishes automatically at this exact second.';
    }
    return;
  }

  if (estHour >= 19 && estHour <= 22) {
    if (targetChip) {
      targetChip.textContent = '🔥 US Prime Peak (Highest RPM)';
      targetChip.style.background = '#fef3c7';
      targetChip.style.color = '#92400e';
    }
    if (noteEl) noteEl.textContent = '🌟 Peak evening sofa-scrolling in the US (8:30 PM EST). Maximum audience retention & RPM revenue.';
  } else if (estHour >= 11 && estHour <= 14) {
    if (targetChip) {
      targetChip.textContent = '🥪 US Lunch / IN Night Dual Peak';
      targetChip.style.background = '#e0e7ff';
      targetChip.style.color = '#3730a3';
    }
    if (noteEl) noteEl.textContent = '⚡ Dual-market sweet spot: Active US lunchtime audience (12 PM EST) + Indian late-night scrolling (10:30 PM IST).';
  } else if (estHour >= 16 && estHour <= 18) {
    if (targetChip) {
      targetChip.textContent = '🌆 US Commute & Evening Rush';
      targetChip.style.background = '#f1f5f9';
      targetChip.style.color = '#475569';
    }
    if (noteEl) noteEl.textContent = '🌆 US after-work relaxation and transit peak across Eastern and Central timezones.';
  } else {
    if (targetChip) {
      targetChip.textContent = '🕒 Scheduled Slot (US)';
      targetChip.style.background = '#f1f5f9';
      targetChip.style.color = '#475569';
    }
    if (noteEl) noteEl.textContent = '💡 Predefined schedule: YouTube holds the Short private on their servers and publishes it at this exact second.';
  }
}

let currentSchedRegion = 'in'; // 'in' (India Default) | 'us' (US EST)
let currentSchedDayOffset = 0; // 0: Today (+1h), 1: Tomorrow, 2: Day 2, 3: Day 3, 'custom': Custom Date
let currentSchedCustomDate = null;
let currentSelectedSlotIdx = 2;
let currentRenderedSlots = [];

const SCHED_REGIONS = {
  in: {
    tz: 'Asia/Kolkata',
    heading: '⚡ Step 2: India Prime-Time Slots (Switch to US above anytime)',
    slots: [
      { badge: '☕ Morning', shortLabel: 'Morning', hour: 9, min: 0, tag: 'Morning Commute & Mindset', badgeCls: '' },
      { badge: '🌇 Evening', shortLabel: 'Evening', hour: 18, min: 0, tag: 'After-Work & Commute Rush', badgeCls: 'dual' },
      { badge: '🏆 India Prime', shortLabel: 'Prime', hour: 20, min: 30, tag: 'Highest India Retention 🌟', badgeCls: 'high-rpm' },
    ],
  },
  us: {
    tz: 'America/New_York',
    heading: '⚡ Step 2: US Prime-Time Slots (Highest RPM)',
    slots: [
      { badge: '🥪 US Lunch', shortLabel: 'Lunch', hour: 12, min: 0, tag: 'Dual-Market Sweet Spot (US Lunch + IN Night)', badgeCls: 'dual' },
      { badge: '🌆 US Evening', shortLabel: 'Evening', hour: 17, min: 30, tag: 'After-Work Commute & Dinner Window', badgeCls: '' },
      { badge: '🏆 US Prime', shortLabel: 'Prime', hour: 20, min: 30, tag: 'Highest US Retention & RPM 💰', badgeCls: 'high-rpm' },
    ],
  },
};

function nextHourRoundedDate(minMinutes = 60) {
  const base = Date.now() + minMinutes * 60 * 1000;
  const stepMs = 15 * 60 * 1000;
  return new Date(Math.ceil(base / stepMs) * stepMs);
}

function getTargetSlotForDay(targetTz, dayOffsetOrDate, targetHour, targetMinute = 0) {
  let baseDate;
  if (typeof dayOffsetOrDate === 'number') {
    baseDate = new Date(Date.now() + dayOffsetOrDate * 86400000);
  } else if (dayOffsetOrDate instanceof Date) {
    baseDate = dayOffsetOrDate;
  } else if (typeof dayOffsetOrDate === 'string') {
    const parts = dayOffsetOrDate.split('-');
    if (parts.length === 3) {
      baseDate = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10), 12, 0, 0);
    } else {
      baseDate = new Date(dayOffsetOrDate);
    }
  } else {
    baseDate = new Date(Date.now());
  }

  const dateStr = new Intl.DateTimeFormat('en-CA', { timeZone: targetTz }).format(baseDate);
  const iso = `${dateStr}T${String(targetHour).padStart(2, '0')}:${String(targetMinute).padStart(2, '0')}:00.000Z`;
  const utcEpoch = new Date(iso).getTime();
  const testDate = new Date(utcEpoch);
  const tzHourStr = new Intl.DateTimeFormat('en-US', { timeZone: targetTz, hour: 'numeric', hour12: false }).format(testDate);
  const tzMinStr = new Intl.DateTimeFormat('en-US', { timeZone: targetTz, minute: 'numeric' }).format(testDate);
  const tzHour = parseInt(tzHourStr, 10) % 24;
  const tzMin = parseInt(tzMinStr, 10);
  const diffMinutes = (targetHour * 60 + targetMinute) - (tzHour * 60 + tzMin);
  return new Date(utcEpoch + diffMinutes * 60 * 1000);
}

function updateDaySlotsUI(dayOffsetOrDate, autoSelect = false) {
  const cfg = SCHED_REGIONS[currentSchedRegion] || SCHED_REGIONS.in;
  const isToday = dayOffsetOrDate === 0;
  const minCutoff = Date.now() + 55 * 60 * 1000;

  const headingEl = $('#ytu-slots-heading');
  if (headingEl) headingEl.textContent = cfg.heading;

  const fmtPrimary = (d) => currentSchedRegion === 'in'
    ? d.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true }) + ' IST'
    : d.toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', hour12: true }) + ' EST';

  const fmtSecondary = (d) => {
    if (currentSchedRegion === 'in') {
      const t = d.toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', hour12: true });
      const prevDay = d.toLocaleDateString('en-US', { timeZone: 'America/New_York' }) !== d.toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata' });
      return `🇺🇸 ${t} EST${prevDay ? ' (US date diff)' : ''}`;
    }
    const t = d.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
    const nextDay = d.toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata' }) !== d.toLocaleDateString('en-US', { timeZone: 'America/New_York' });
    return `🇮🇳 ${t} IST${nextDay ? ' (+1d AM)' : ''}`;
  };

  let firstValidTodayIdx = -1;
  currentRenderedSlots = cfg.slots.map((s, idx) => {
    let d = getTargetSlotForDay(cfg.tz, dayOffsetOrDate, s.hour, s.min);
    let shiftedToTomorrow = false;
    if (isToday && d.getTime() < minCutoff) {
      d = getTargetSlotForDay(cfg.tz, 1, s.hour, s.min);
      shiftedToTomorrow = true;
    } else if (isToday && firstValidTodayIdx === -1) {
      firstValidTodayIdx = idx;
    }

    const badgeEl = $(`#slot-badge-${idx}`);
    const mainEl = $(`#slot-main-${idx}`);
    const subEl = $(`#slot-sub-${idx}`);
    const tagEl = $(`#slot-tag-${idx}`);
    if (badgeEl) {
      badgeEl.className = `slot-badge ${s.badgeCls || ''}`.trim();
      badgeEl.textContent = shiftedToTomorrow ? `${s.badge} (Next: Tom.)` : s.badge;
    }
    if (mainEl) mainEl.textContent = fmtPrimary(d);
    if (subEl) subEl.textContent = fmtSecondary(d);
    if (tagEl) tagEl.textContent = shiftedToTomorrow ? `Today passed (<1h left) · Next valid tomorrow` : s.tag;
    return { date: d, shiftedToTomorrow, spec: s };
  });

  const dayLabelEl = $('#ytu-day-label');
  if (dayLabelEl) {
    const refDate = getTargetSlotForDay(cfg.tz, dayOffsetOrDate, 12, 0);
    const dayStr = refDate.toLocaleDateString('en-US', { timeZone: cfg.tz, weekday: 'short', month: 'short', day: 'numeric' });
    if (dayOffsetOrDate === 0) dayLabelEl.textContent = `Today (After +1h) · ${dayStr}`;
    else if (dayOffsetOrDate === 1) dayLabelEl.textContent = `Tomorrow · ${dayStr}`;
    else if (dayOffsetOrDate === 2) dayLabelEl.textContent = `Day 2 (+2d) · ${dayStr}`;
    else if (dayOffsetOrDate === 3) dayLabelEl.textContent = `Day 3 (+3d) · ${dayStr}`;
    else dayLabelEl.textContent = `Custom Date · ${dayStr}`;
  }

  if (autoSelect) {
    let target;
    let activeIdx = -1;
    if (isToday) {
      if (firstValidTodayIdx >= 0) {
        activeIdx = firstValidTodayIdx;
        target = currentRenderedSlots[firstValidTodayIdx].date;
      } else {
        target = nextHourRoundedDate(60);
      }
    } else {
      activeIdx = Math.min(2, Math.max(0, currentSelectedSlotIdx));
      target = currentRenderedSlots[activeIdx]?.date || nextHourRoundedDate(60);
    }
    currentSelectedSlotIdx = activeIdx;
    $('#ytu-time').value = toLocalISOString(target);
    updateTimezonePreview(target);
    $$('#ytu-three-slots .ytu-slot-btn').forEach((b, i) => b.classList.toggle('active', i === activeIdx));
  }
}

function renderMatrixView() {
  const container = $('#ytu-matrix-container');
  if (!container) return;

  const cfg = SCHED_REGIONS[currentSchedRegion] || SCHED_REGIONS.in;
  const minCutoff = Date.now() + 55 * 60 * 1000;
  const days = [
    { offset: 0, label: 'Today (After +1h)', badge: 'Recommended' },
    { offset: 1, label: 'Tomorrow (Day 1)', badge: '' },
    { offset: 2, label: 'Day 2 (+2 Days)', badge: '' },
  ];

  let html = '';
  for (const day of days) {
    const slotDates = cfg.slots.map((s) => ({
      ...s,
      d: getTargetSlotForDay(cfg.tz, day.offset, s.hour, s.min),
    }));
    const validSlots = day.offset === 0 ? slotDates.filter((x) => x.d.getTime() >= minCutoff) : slotDates;
    const dateStr = slotDates[0].d.toLocaleDateString('en-US', { timeZone: cfg.tz, weekday: 'short', month: 'short', day: 'numeric' });
    const oneHr = day.offset === 0 ? nextHourRoundedDate(60) : null;

    html += `
      <div style="border:1px solid var(--rule);border-radius:8px;padding:10px 12px;background:#fff;margin-bottom:8px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
          <strong style="font-size:13px;color:var(--ink)">📅 ${day.label} <span style="font-weight:400;color:var(--soft)">(${dateStr})</span></strong>
          ${day.badge ? `<span class="chip on" style="font-size:10.5px">${day.badge}</span>` : ''}
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:6px">
          ${oneHr ? `
            <button type="button" class="ghost ytu-matrix-btn" data-iso="${oneHr.toISOString()}" style="text-align:left;padding:8px 10px;font-size:11.5px;border-color:var(--signal)">
              <div><strong style="color:var(--signal)">⏱️ In 1 Hour: ${oneHr.toLocaleTimeString('en-US', { timeZone: cfg.tz, hour: 'numeric', minute: '2-digit', hour12: true })}</strong></div>
              <div style="color:var(--soft);font-size:11px">Next available (+60m)</div>
            </button>` : ''}
          ${validSlots.map((sl) => {
            const pri = sl.d.toLocaleTimeString('en-US', { timeZone: cfg.tz, hour: 'numeric', minute: '2-digit', hour12: true }) + (currentSchedRegion === 'in' ? ' IST' : ' EST');
            const otherTz = currentSchedRegion === 'in' ? 'America/New_York' : 'Asia/Kolkata';
            const secPrefix = currentSchedRegion === 'in' ? '🇺🇸' : '🇮🇳';
            const sec = `${secPrefix} ${sl.d.toLocaleTimeString('en-US', { timeZone: otherTz, hour: 'numeric', minute: '2-digit', hour12: true })} ${currentSchedRegion === 'in' ? 'EST' : 'IST'}`;
            return `
              <button type="button" class="ghost ytu-matrix-btn" data-iso="${sl.d.toISOString()}" style="text-align:left;padding:8px 10px;font-size:11.5px">
                <div><strong>${sl.badge}: ${pri}</strong></div>
                <div style="color:var(--soft);font-size:11px">${sec}</div>
              </button>`;
          }).join('')}
        </div>
      </div>
    `;
  }
  container.innerHTML = html;

  $$('.ytu-matrix-btn', container).forEach((btn) => {
    btn.addEventListener('click', () => {
      const iso = btn.dataset.iso;
      if (!iso) return;
      const d = new Date(iso);
      $('#ytu-time').value = toLocalISOString(d);
      updateTimezonePreview(d);
      $$('.ytu-matrix-btn', container).forEach((b) => b.classList.toggle('active', b === btn));
      $$('#ytu-three-slots .ytu-slot-btn').forEach((b) => b.classList.remove('active'));
      toast(`Selected: ${d.toLocaleString('en-US', { timeZone: cfg.tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`);
    });
  });
}

async function openBatchScheduleModal() {
  const p = state.project;
  if (!p) return;
  const modal = $('#batch-sched-modal');
  if (!modal) return;

  const renderedClips = (p.clips || []).filter((c) => c.outputFile && c.youtube?.status !== 'uploaded' && c.youtube?.status !== 'uploading');
  if (!renderedClips.length) {
    return toast('No unscheduled rendered clips found. All rendered clips are already scheduled or uploaded.', true);
  }

  const startSelect = $('#batch-start-day');
  const regionSelect = $('#batch-region');
  const previewBox = $('#batch-slots-preview');
  const chanSelect = $('#batch-channel-select');
  const bar = $('#batch-sched-bar');
  const msg = $('#batch-sched-msg');
  const confirmBtn = $('#batch-sched-confirm');

  const ytStatus = state.config.youtubeStatus || (await api('/api/youtube/status').catch(() => ({})));
  state.config.youtubeStatus = ytStatus;
  if (chanSelect) {
    const chs = ytStatus.channels || [];
    if (chs.length) {
      chanSelect.innerHTML = chs.map((ch) => `<option value="${esc(ch.id)}" ${ch.id === ytStatus.activeChannelId ? 'selected' : ''}>${esc(ch.title)} (${esc(ch.customUrl || ch.id)})</option>`).join('');
      chanSelect.disabled = false;
    } else {
      chanSelect.innerHTML = '<option value="">No YouTube channel connected</option>';
      chanSelect.disabled = true;
    }
  }

  if (bar) bar.hidden = true;
  if (msg) msg.textContent = '';
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.textContent = '🚀 Confirm & Schedule All Shorts';
  }

  async function loadPreview() {
    const startDay = startSelect ? Number(startSelect.value) : 0;
    const region = regionSelect ? regionSelect.value : 'in';
    const channelId = chanSelect ? chanSelect.value : '';
    if (previewBox) {
      previewBox.innerHTML = '<div style="padding:14px;text-align:center;color:var(--soft)">Calculating free prime-time slots...</div>';
    }
    try {
      const res = await api(`/api/projects/${p.id}/batch-slots?startDay=${startDay}&region=${region}&channelId=${encodeURIComponent(channelId)}`);
      if (!res.items || !res.items.length) {
        previewBox.innerHTML = '<div style="padding:14px;color:var(--soft);text-align:center">All rendered clips are already scheduled or uploaded.</div>';
        if (confirmBtn) confirmBtn.disabled = true;
        return;
      }
      if (confirmBtn) confirmBtn.disabled = false;

      const modeBadge = region === 'in' ? 'India Prime Slots' : 'US Prime Slots';
      const skippedText = res.skippedCount ? ` · ${res.skippedCount} scheduled skipped` : '';
      previewBox.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;font-size:12px;font-weight:700;color:var(--ink)">
          <span>Allocating ${res.items.length} Unscheduled Short(s) · ${region === 'in' ? 'India (IST)' : 'US (EST)'}${skippedText}</span>
          <span class="chip on" style="font-size:11px">${modeBadge}</span>
        </div>
        <table style="width:100%;border-collapse:collapse;font-size:12px">
          <thead>
            <tr style="text-align:left;border-bottom:1px solid var(--rule);color:var(--soft)">
              <th style="padding:4px 6px">#</th>
              <th style="padding:4px 6px">Short Title</th>
              <th style="padding:4px 6px">${region === 'in' ? 'India Time (IST) / EST' : 'US Time (EST) / IST'}</th>
              <th style="padding:4px 6px">Slot</th>
            </tr>
          </thead>
          <tbody>
            ${res.items.map((it, idx) => {
              const cl = it.clip;
              const sl = it.slot;
              const primaryLabel = sl ? (region === 'in' ? sl.istLabel : sl.usLabel) : 'Pending';
              const secLabel = sl ? (region === 'in' ? `US: ${sl.usLabel}` : `IST: ${sl.istLabel}`) : '';
              const slotName = sl?.tag || sl?.slotName || 'Prime';
              return `
                <tr style="border-bottom:1px solid var(--rule-light,#f1f5f9)">
                  <td style="padding:6px;font-weight:700;color:var(--soft)">${idx + 1}</td>
                  <td style="padding:6px;max-width:180px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${esc(cl.title)}">
                    <strong>${esc(cl.title)}</strong>
                  </td>
                  <td style="padding:6px;color:var(--ink)">
                    <div><strong>${esc(primaryLabel)}</strong></div>
                    <div style="font-size:11px;color:var(--soft)">${esc(secLabel)}</div>
                  </td>
                  <td style="padding:6px">
                    <span class="chip on" style="font-size:10.5px">${esc(slotName)}</span>
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      `;
    } catch (err) {
      if (previewBox) previewBox.innerHTML = `<div class="err">${esc(err.message)}</div>`;
    }
  }

  if (startSelect) startSelect.onchange = loadPreview;
  if (regionSelect) regionSelect.onchange = loadPreview;
  if (chanSelect) chanSelect.onchange = loadPreview;
  await loadPreview();

  if (!modal.open) modal.showModal();
}

function getNextTargetSlotDate(targetTz, targetHour, targetMinute = 0) {
  const now = new Date();
  for (let dayOffset = 0; dayOffset <= 3; dayOffset++) {
    const probe = new Date(now.getTime() + dayOffset * 86400000);
    const dateStr = new Intl.DateTimeFormat('en-CA', { timeZone: targetTz }).format(probe);
    const iso = `${dateStr}T${String(targetHour).padStart(2, '0')}:${String(targetMinute).padStart(2, '0')}:00.000Z`;
    const utcEpoch = new Date(iso).getTime();
    const testDate = new Date(utcEpoch);
    const tzHourStr = new Intl.DateTimeFormat('en-US', { timeZone: targetTz, hour: 'numeric', hour12: false }).format(testDate);
    const tzMinStr = new Intl.DateTimeFormat('en-US', { timeZone: targetTz, minute: 'numeric' }).format(testDate);
    const tzHour = parseInt(tzHourStr, 10) % 24;
    const tzMin = parseInt(tzMinStr, 10);
    const diffMinutes = (targetHour * 60 + targetMinute) - (tzHour * 60 + tzMin);
    const finalDate = new Date(utcEpoch + diffMinutes * 60 * 1000);
    if (finalDate.getTime() - now.getTime() > 15 * 60 * 1000) {
      return finalDate;
    }
  }
  return new Date(now.getTime() + 2 * 3600000);
}

function buildShortDescAndTags({ description, title, hashtags, channel }) {
  const chTitle = String(channel?.title || '').trim();
  const chHandle = String(channel?.customUrl || '').trim();
  const chSlug = (chHandle || chTitle).replace(/^@+/, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  let base = String(description || title || '').trim();
  const hasCta = /subscribe/i.test(base) && /share/i.test(base);
  const chLine = chTitle && !base.toLowerCase().includes(chTitle.toLowerCase())
    ? `📺 Watch more on ${chTitle}${chHandle ? ` (${chHandle})` : ''}`
    : '';
  const ctaLine = hasCta ? '' : '👍 Like, 💬 Comment, 🔔 Subscribe & 📲 Share this Short!';
  const body = [base, chLine, ctaLine].filter(Boolean).join('\n\n').trim();

  const tagsList = (hashtags || []).map((h) => (h.startsWith('#') ? h : `#${h}`));
  if (chSlug && !tagsList.some((t) => t.toLowerCase() === `#${chSlug}`)) tagsList.unshift(`#${chSlug}`);
  if (!tagsList.some((t) => t.toLowerCase() === '#shorts')) tagsList.push('#Shorts');
  const cleanTags = Array.from(new Set(tagsList));
  return {
    fullText: `${body}\n\n${cleanTags.join(' ')}`.trim(),
    tagsCsv: cleanTags.map((t) => t.replace(/^#/, '')).join(', '),
  };
}

async function openYouTubeUploadModal(id) {
  const c = clipOf(id);
  if (!c) return;
  ytActiveClipId = id;
  const pop = $('#yt-upload-modal');
  if (!pop) return;

  const ytStatus = state.config.youtubeStatus || (await api('/api/youtube/status').catch(() => ({})));
  state.config.youtubeStatus = ytStatus;

  const badge = $('#yt-channel-badge');
  const chanWrap = $('#ytu-channel-wrap');
  const chanSelect = $('#ytu-channel-select');
  const quotaWarn = $('#ytu-quota-warn');

  if (ytStatus.connected && ytStatus.channel) {
    badge.innerHTML = `<span class="chip on">Connected: <strong>${esc(ytStatus.channel.title)}</strong> ${esc(ytStatus.channel.customUrl || '')}</span>`;
    const chs = ytStatus.channels || [];
    if (chanWrap && chanSelect && chs.length > 0) {
      chanSelect.innerHTML = chs.map((ch) => `<option value="${esc(ch.id)}" ${ch.id === ytStatus.activeChannelId ? 'selected' : ''}>${esc(ch.title)} ${esc(ch.customUrl || '')}</option>`).join('');
      chanWrap.hidden = false;
    }
  } else {
    if (chanWrap) chanWrap.hidden = true;
    badge.innerHTML = `<span class="chip" style="background:#fee2e2;color:#b91c1c">YouTube channel not connected. <button type="button" class="ghost" id="yt-open-settings-inline" style="padding:2px 8px;font-size:11px;margin-left:6px">Connect now</button></span>`;
    $('#yt-open-settings-inline')?.addEventListener('click', () => {
      pop.close();
      openYouTubeSettingsModal();
    });
  }

  if (quotaWarn && ytStatus.quota) {
    const q = ytStatus.quota;
    if (q.remainingUploads <= 0) {
      quotaWarn.style.display = 'block';
      quotaWarn.innerHTML = `<span style="color:#dc2626;font-weight:700">⚠️ Daily YouTube Quota Full (${q.uploadsToday}/${q.maxUploads} uploads used today). Wait until midnight PT reset.</span>`;
    } else if (q.remainingUploads <= 2) {
      quotaWarn.style.display = 'block';
      quotaWarn.innerHTML = `<span style="color:#b45309">⚠️ Quota low: ${q.remainingUploads} upload(s) left today (${q.uploadsToday}/${q.maxUploads}).</span>`;
    } else {
      quotaWarn.style.display = 'none';
    }
  }

  // Auto-fill Title with #Shorts
  let title = c.title || 'Short Clip';
  if (!title.toLowerCase().includes('#shorts')) {
    title = title.slice(0, 91).trim() + ' #Shorts';
  }
  $('#ytu-title').value = title;

  // Auto-fill Description & Hashtags with Channel Name + Like/Subscribe/Share CTA
  const activeChannel = (ytStatus.channels || []).find((ch) => ch.id === (chanSelect?.value || ytStatus.activeChannelId)) || ytStatus.channel || null;
  const formatted = buildShortDescAndTags({
    description: c.description || c.title || '',
    title: c.title,
    hashtags: c.hashtags || [],
    channel: activeChannel,
  });
  $('#ytu-desc').value = formatted.fullText;
  $('#ytu-tags').value = formatted.tagsCsv;

  // Reset date selection state to Today (After +1h) and India Default
  currentSchedRegion = 'in';
  currentSchedDayOffset = 0;
  currentSchedCustomDate = null;
  currentSelectedSlotIdx = 2;

  $$('#ytu-region-switch button').forEach((b) => b.classList.toggle('on', b.dataset.region === 'in'));
  $$('#ytu-day-pills button').forEach((b) => b.classList.toggle('on', b.dataset.dayOffset === '0'));
  if ($('#ytu-custom-date-box')) $('#ytu-custom-date-box').style.display = 'none';
  if ($('#ytu-custom-date-input')) {
    const tom = new Date(Date.now() + 86400000);
    $('#ytu-custom-date-input').value = tom.toISOString().slice(0, 10);
  }

  // Reset subtabs to standard view
  $$('#ytu-tz-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tzTab === 'none'));
  if ($('#ytu-tab-matrix')) $('#ytu-tab-matrix').hidden = true;

  // Update dynamic 3 slots UI and auto-select recommended slot Today after +1h
  updateDaySlotsUI(0, true);
  renderMatrixView();

  // Status message
  const statusEl = $('#yt-upload-status');
  if (c.youtube?.status === 'uploaded') {
    const pub = c.youtube.publishAt ? `Scheduled for ${new Date(c.youtube.publishAt).toLocaleString()}` : 'Uploaded as Public Short';
    statusEl.innerHTML = `<div class="yt-box" style="margin:0"><strong>Current Status:</strong> ${pub}. <a href="${esc(c.youtube.videoUrl)}" target="_blank" rel="noreferrer">Open Short on YouTube ↗</a></div>`;
  } else if (c.youtube?.status === 'uploading') {
    statusEl.innerHTML = `<div class="yt-box" style="margin:0"><strong>Uploading…</strong> ${c.youtube.progress || 0}%</div>`;
  } else if (c.youtube?.status === 'error') {
    statusEl.innerHTML = `<div class="err">${esc(c.youtube.error)}</div>`;
  } else {
    statusEl.innerHTML = '';
  }

  $('#ytu-bar').hidden = true;
  $('#ytu-msg').textContent = '';
  $('#ytu-submit').disabled = false;
  $('#ytu-submit').textContent = c.youtube?.status === 'uploaded' ? 'Upload Again' : 'Upload & Schedule Short';

  if (!pop.open) pop.showModal();
}

function syncYouTubeUploadModal(id) {
  const c = clipOf(id);
  if (!c || !c.youtube) return;
  const pop = $('#yt-upload-modal');
  if (!pop || !pop.open) return;
  const y = c.youtube;
  const btn = $('#ytu-submit');
  const bar = $('#ytu-bar');
  const msg = $('#ytu-msg');
  const statusEl = $('#yt-upload-status');

  if (y.status === 'uploading') {
    btn.disabled = true;
    btn.textContent = `Uploading… ${y.progress || 0}%`;
    bar.hidden = false;
    bar.querySelector('i').style.width = `${y.progress || 0}%`;
    msg.textContent = `Uploading bytes to YouTube (${y.progress || 0}%)…`;
  } else if (y.status === 'uploaded') {
    btn.disabled = false;
    btn.textContent = 'Upload Again';
    bar.hidden = false;
    bar.querySelector('i').style.width = '100%';
    const dt = y.publishAt ? new Date(y.publishAt).toLocaleString() : 'Public Short';
    const label = y.publishAt ? `Scheduled to publish on YouTube: <strong>${dt}</strong>` : 'Published successfully!';
    msg.innerHTML = `✓ ${label} <br><a href="${esc(y.videoUrl)}" target="_blank" rel="noreferrer" class="ghost yt-red" style="margin-top:8px;display:inline-block">Open Short on YouTube ↗</a>`;
    statusEl.innerHTML = `<div class="yt-box" style="margin:0">✓ Short uploaded. <a href="${esc(y.videoUrl)}" target="_blank" rel="noreferrer">Open on YouTube ↗</a></div>`;
  } else if (y.status === 'error') {
    btn.disabled = false;
    btn.textContent = 'Upload & Schedule Short';
    bar.hidden = true;
    msg.textContent = '';
    statusEl.innerHTML = `<div class="err">${esc(y.error || 'Upload failed')}</div>`;
  }
}

function wireYouTubeModals() {
  $('#yt-save-creds')?.addEventListener('click', async () => {
    const clientId = $('#yt-client-id').value.trim();
    const clientSecret = $('#yt-client-secret').value.trim();
    // Compute redirectUri directly since #yt-redirect-uri element doesn't exist in DOM
    const redirectUri = `${window.location.origin}/api/youtube/callback`;
    if (!clientId || !clientSecret) return toast('Please enter both Client ID and Client Secret', true);
    try {
      const st = await post('/api/youtube/credentials', { clientId, clientSecret, redirectUri });
      state.config.youtubeStatus = st;
      toast('Credentials saved');
      renderYouTubeSettings(st);
      renderYouTubeChip();
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('#yt-connect-btn')?.addEventListener('click', async () => {
    try {
      // Compute redirectUri directly since #yt-redirect-uri element doesn't exist in DOM
      const redirectUri = `${window.location.origin}/api/youtube/callback`;
      const { url } = await api(`/api/youtube/auth-url?redirectUri=${encodeURIComponent(redirectUri)}`);
      const w = window.open(url, 'yt_auth', 'width=560,height=700');
      if (!w) {
        window.location.href = url;
      }
    } catch (err) {
      console.log(err);
      toast(err.error || err.message, true);
    }
  });

  $('#yt-disconnect-btn')?.addEventListener('click', async () => {
    if (!confirm('Disconnect the active YouTube channel?')) return;
    try {
      const st = await post('/api/youtube/disconnect', {});
      state.config.youtubeStatus = st;
      toast('YouTube channel disconnected');
      renderYouTubeSettings(st);
      renderYouTubeChip();
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('#yt-channels-list')?.addEventListener('click', async (e) => {
    const sw = e.target.closest('[data-yt-switch]');
    if (sw) {
      try {
        const st = await post('/api/youtube/switch', { channelId: sw.dataset.ytSwitch });
        state.config.youtubeStatus = st;
        renderYouTubeSettings(st);
        renderYouTubeChip();
        toast(`Switched active channel to ${st.channel?.title || 'selected channel'}`);
      } catch (err) {
        toast(err.message, true);
      }
      return;
    }
    const rm = e.target.closest('[data-yt-remove]');
    if (rm) {
      if (!confirm('Remove this YouTube channel connection?')) return;
      try {
        const st = await post('/api/youtube/disconnect', { channelId: rm.dataset.ytRemove });
        state.config.youtubeStatus = st;
        renderYouTubeSettings(st);
        renderYouTubeChip();
        toast('Channel removed');
      } catch (err) {
        toast(err.message, true);
      }
    }
  });

  // Time input change listener
  $('#ytu-time')?.addEventListener('input', () => {
    const v = $('#ytu-time').value;
    if (v) {
      const d = new Date(v);
      updateTimezonePreview(d);
      $$('.ytu-slot-btn').forEach((b) => b.classList.remove('active'));
    }
  });

  // Mode change
  $('#ytu-mode')?.addEventListener('change', () => {
    const isSchedule = $('#ytu-mode').value === 'schedule';
    $('#ytu-time-box').hidden = !isSchedule;
    $('#ytu-schedule-panels').hidden = !isSchedule;
  });

  // Step 1: Day pills click handler (Tomorrow / Day 2 / Day 3 / Today / Custom)
  $('#ytu-day-pills')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-day-offset]');
    if (!btn) return;
    const offset = btn.dataset.dayOffset;
    $$('#ytu-day-pills button').forEach((b) => b.classList.toggle('on', b === btn));
    if (offset === 'custom') {
      const customBox = $('#ytu-custom-date-box');
      if (customBox) customBox.style.display = 'block';
      const customInput = $('#ytu-custom-date-input');
      if (customInput && !customInput.value) {
        const tom = new Date(Date.now() + 86400000);
        customInput.value = tom.toISOString().slice(0, 10);
      }
      currentSchedDayOffset = 'custom';
      currentSchedCustomDate = customInput ? customInput.value : null;
      updateDaySlotsUI(currentSchedCustomDate || 1, true);
    } else {
      const customBox = $('#ytu-custom-date-box');
      if (customBox) customBox.style.display = 'none';
      currentSchedDayOffset = Number(offset);
      updateDaySlotsUI(currentSchedDayOffset, true);
    }
  });

  // Custom date input change
  $('#ytu-custom-date-input')?.addEventListener('input', () => {
    const val = $('#ytu-custom-date-input').value;
    if (val && currentSchedDayOffset === 'custom') {
      currentSchedCustomDate = val;
      updateDaySlotsUI(val, true);
    }
  });

  // Audience region switch (India Default <-> US EST)
  $('#ytu-region-switch')?.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-region]');
    if (!b) return;
    currentSchedRegion = b.dataset.region === 'us' ? 'us' : 'in';
    $$('#ytu-region-switch button').forEach((btn) => btn.classList.toggle('on', btn === b));
    const targetDay = currentSchedDayOffset === 'custom' ? (currentSchedCustomDate || 0) : currentSchedDayOffset;
    updateDaySlotsUI(targetDay, true);
    renderMatrixView();
  });

  // Quick "In 1 Hour" button
  $('#ytu-quick-1h')?.addEventListener('click', () => {
    const d = nextHourRoundedDate(60);
    $('#ytu-time').value = toLocalISOString(d);
    updateTimezonePreview(d);
    $$('.ytu-slot-btn').forEach((btn) => btn.classList.remove('active'));
    toast(`⏱️ Set for 1 hour from now (${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })})`);
  });

  // Tab switching (Standard View vs Next 3 Days Full Matrix)
  $('#ytu-tz-tabs')?.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tz-tab]');
    if (!b) return;
    const tab = b.dataset.tzTab;
    $$('#ytu-tz-tabs button').forEach((btn) => btn.classList.toggle('on', btn === b));
    if ($('#ytu-tab-matrix')) $('#ytu-tab-matrix').hidden = tab !== 'matrix';
    if (tab === 'matrix') {
      renderMatrixView();
    }
  });

  // Step 2: Slot buttons click
  $$('.ytu-slot-btn')?.forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.slotIdx);
      const slot = currentRenderedSlots[idx];
      if (!slot?.date) return;
      currentSelectedSlotIdx = idx;
      $('#ytu-time').value = toLocalISOString(slot.date);
      updateTimezonePreview(slot.date);
      $$('.ytu-slot-btn').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  // Batch Multi-Day / One-Go Scheduling Dialog buttons
  $('#batch-sched-confirm')?.addEventListener('click', async () => {
    const p = state.project;
    if (!p) return;
    const btn = $('#batch-sched-confirm');
    const bar = $('#batch-sched-bar');
    const msg = $('#batch-sched-msg');
    const startSelect = $('#batch-start-day');
    const startDay = startSelect ? Number(startSelect.value) : 0;
    const region = $('#batch-region')?.value || 'in';
    const autoThumbnail = $('#batch-auto-thumb')?.checked !== false;
    const channelId = $('#batch-channel-select')?.value || null;

    btn.disabled = true;
    btn.textContent = 'Scheduling All Shorts…';
    if (bar) bar.hidden = false;
    if (bar) bar.querySelector('i').style.width = '30%';
    if (msg) msg.textContent = 'Allocating YouTube cloud schedule slots and dispatching uploads…';

    try {
      const res = await post(`/api/projects/${p.id}/batch-schedule`, { startDay, region, autoThumbnail, channelId });
      if (bar) bar.querySelector('i').style.width = '100%';
      if (msg) msg.textContent = `✓ Successfully scheduled ${res.scheduledCount} Short(s)!`;
      toast(`🚀 Scheduled ${res.scheduledCount} Shorts on YouTube!`);
      await selectProject(p.id);
      setTimeout(() => {
        $('#batch-sched-modal')?.close();
      }, 1400);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = '🚀 Confirm & Schedule All Shorts';
      if (bar) bar.hidden = true;
      if (msg) msg.textContent = '';
      toast(err.message, true);
    }
  });

  $('#batch-sched-cancel')?.addEventListener('click', () => {
    $('#batch-sched-modal')?.close();
  });

  // Quick offset click
  $('#ytu-tab-quick')?.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const offset = b.dataset.offset;
    const preset = b.dataset.preset;
    const d = new Date();
    if (offset) {
      d.setTime(d.getTime() + Number(offset) * 3600000);
    } else if (preset === 'tonight') {
      if (d.getHours() >= 20) d.setDate(d.getDate() + 1);
      d.setHours(20, 30, 0, 0);
    } else if (preset === 'tomorrow_morning') {
      d.setDate(d.getDate() + 1);
      d.setHours(10, 0, 0, 0);
    }
    $('#ytu-time').value = toLocalISOString(d);
    updateTimezonePreview(d);
    $$('.ytu-slot-btn').forEach((btn) => btn.classList.remove('active'));
  });

  // AI Description & Hashtags generator
  $('#ytu-gen-ai')?.addEventListener('click', async () => {
    if (!ytActiveClipId) return;
    const btn = $('#ytu-gen-ai');
    const origHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="ai-sparkle">⏳</span> Generating with AI…`;
    try {
      const res = await api(`/api/clips/${ytActiveClipId}/describe`, { method: 'POST' });
      if (res.description) {
        const hashtags = (res.hashtags || []).map((h) => (h.startsWith('#') ? h : `#${h}`));
        $('#ytu-desc').value = `${res.description}\n\n${hashtags.join(' ')}`.trim();
        $('#ytu-tags').value = (res.hashtags || []).join(', ');
        const c = clipOf(ytActiveClipId);
        if (c) {
          c.description = res.description;
          c.hashtags = res.hashtags;
        }
        toast('✨ Viral description & hashtags generated with AI!');
      }
    } catch (err) {
      toast(`AI generation failed: ${err.message}`, true);
    } finally {
      btn.disabled = false;
      btn.innerHTML = origHtml;
    }
  });

  // Copy title, description & hashtags to clipboard
  $('#ytu-copy-all')?.addEventListener('click', () => {
    const title = $('#ytu-title')?.value || '';
    const desc = $('#ytu-desc')?.value || '';
    const tags = $('#ytu-tags')?.value || '';
    const text = `${title}\n\n${desc}\n\n${tags}`;
    navigator.clipboard?.writeText(text).then(() => {
      toast('📋 Title, description & hashtags copied to clipboard!');
    }).catch(() => {
      toast('Could not copy to clipboard', true);
    });
  });

  // Cancel button
  $('#ytu-close-btn')?.addEventListener('click', () => {
    $('#yt-upload-modal')?.close();
  });

  $('#ytu-submit')?.addEventListener('click', async () => {
    if (!ytActiveClipId) return;
    const c = clipOf(ytActiveClipId);
    if (!c) return;
    if (!state.config.youtubeStatus?.connected) {
      toast('Please connect your YouTube account first', true);
      openYouTubeSettingsModal();
      return;
    }
    const mode = $('#ytu-mode').value;
    let publishAt = null;
    let privacyStatus = mode;
    if (mode === 'schedule') {
      const v = $('#ytu-time').value;
      if (!v) return toast('Please choose a scheduled time', true);
      const d = new Date(v);
      if (isNaN(d.getTime()) || d.getTime() <= Date.now() + 60000) {
        return toast('Scheduled time must be at least 2 minutes in the future', true);
      }
      publishAt = d.toISOString();
      privacyStatus = 'private';
    }

    const title = $('#ytu-title').value.trim();
    const description = $('#ytu-desc').value.trim();
    const hashtags = $('#ytu-tags').value.split(/[\s,]+/).map((h) => h.replace(/^#/, '')).filter(Boolean);

    const btn = $('#ytu-submit');
    btn.disabled = true;
    btn.textContent = 'Uploading to YouTube…';
    $('#ytu-bar').hidden = false;
    $('#ytu-bar i').style.width = '10%';
    $('#ytu-msg').textContent = 'Connecting and uploading video to YouTube…';

    try {
      const channelId = $('#ytu-channel-select')?.value || null;
      const autoThumbnail = $('#ytu-auto-thumb')?.checked !== false;
      const res = await post(`/api/clips/${c.id}/youtube`, {
        title,
        description,
        hashtags,
        publishAt,
        privacyStatus,
        channelId,
        autoThumbnail,
      });
      const i = state.project.clips.findIndex((x) => x.id === c.id);
      if (i !== -1) state.project.clips[i] = { ...state.project.clips[i], ...res };
      updateCards();
      toast('Upload started in background');
      syncYouTubeUploadModal(c.id);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Upload & Schedule Short';
      $('#ytu-bar').hidden = true;
      $('#ytu-msg').textContent = '';
      toast(err.message, true);
    }
  });

  window.addEventListener('message', async (ev) => {
    if (ev.data?.type === 'youtube-connected') {
      toast('YouTube connected successfully!');
      const st = await api('/api/youtube/status').catch(() => ({}));
      state.config.youtubeStatus = st;
      renderYouTubeChip();
      const modal = $('#yt-modal');
      if (modal?.open) renderYouTubeSettings(st);
      const uModal = $('#yt-upload-modal');
      if (uModal?.open && ytActiveClipId) openYouTubeUploadModal(ytActiveClipId);
    }
  });
}

function wireAutopilot() {
  const btn = $('#autopilot-btn');
  const modal = $('#autopilot-modal');
  if (!btn || !modal) return;

  btn.addEventListener('click', () => {
    modal.showModal();
    loadAutopilotStatus();
  });

  const minScoreInput = $('#auto-min-score');
  const minScoreVal = $('#auto-min-score-val');
  if (minScoreInput && minScoreVal) {
    minScoreInput.addEventListener('input', () => {
      minScoreVal.textContent = minScoreInput.value;
    });
  }

  const launchBtn = $('#auto-launch-btn');
  if (launchBtn) {
    launchBtn.addEventListener('click', async () => {
      const url = $('#auto-yt-url')?.value?.trim();
      const minScore = Number($('#auto-min-score')?.value) || 85;
      if (!url) {
        toast('Please enter a YouTube podcast link', true);
        return;
      }
      launchBtn.disabled = true;
      launchBtn.textContent = '⏳ Launching...';
      try {
        await api('/api/autopilot/run', { method: 'POST', body: JSON.stringify({ url, minScore }) });
        toast('⚡ Zero-Touch Autopilot started! Curation & scheduling running in background.');
        if ($('#auto-yt-url')) $('#auto-yt-url').value = '';
        modal.close();
        loadProjects();
      } catch (err) {
        toast(err.message, true);
      } finally {
        launchBtn.disabled = false;
        launchBtn.textContent = '⚡ Start Zero-Touch Autopilot';
      }
    });
  }

  const tgSaveBtn = $('#auto-tg-save');
  if (tgSaveBtn) {
    tgSaveBtn.addEventListener('click', async () => {
      const token = $('#auto-tg-token')?.value?.trim();
      const chat = $('#auto-tg-chat')?.value?.trim();
      tgSaveBtn.disabled = true;
      tgSaveBtn.textContent = 'Saving...';
      try {
        await api('/api/telegram/config', {
          method: 'POST',
          body: JSON.stringify({ botToken: token, allowedChatId: chat || null }),
        });
        toast('Telegram configuration saved!');
        await loadAutopilotStatus();
      } catch (err) {
        toast(err.message, true);
      } finally {
        tgSaveBtn.disabled = false;
        tgSaveBtn.textContent = 'Save & Connect Bot';
      }
    });
  }
}

async function loadAutopilotStatus() {
  const statusEl = $('#auto-tg-status');
  const listEl = $('#auto-schedule-list');
  try {
    const data = await api('/api/autopilot/status');
    if (statusEl) {
      if (data.telegram?.active) {
        statusEl.innerHTML = '<span style="color:#15803d;font-weight:600">✅ Telegram Bot Active & Listening</span>';
      } else if (data.telegram?.configured) {
        statusEl.innerHTML = '<span style="color:#b45309">⚠️ Bot Token Saved (Connecting...)</span>';
      } else {
        statusEl.innerHTML = '<span style="color:var(--soft)">Not configured</span>';
      }
    }

    if (listEl) {
      const scheduled = data.scheduled || [];
      const upcoming = data.upcomingSlots || [];

      if (!scheduled.length && !upcoming.length) {
        listEl.innerHTML = '<p class="note">No scheduled videos yet.</p>';
        return;
      }

      let html = '';
      if (scheduled.length) {
        html += '<div style="margin-bottom:12px"><strong style="font-size:13px">Queue of Scheduled YouTube Shorts:</strong></div>';
        html += scheduled.slice(0, 6).map((s) => `
          <div class="sched-slot-card">
            <div>
              <div class="sched-slot-title">${esc(s.title)}</div>
              <div class="sched-slot-time">🕒 ${s.usDateLabel} EST</div>
              <div class="sched-slot-ist">🇮🇳 ${s.istDateLabel} IST</div>
            </div>
            <div>
              <span class="sched-badge ${s.status === 'scheduled' ? '' : 'queued'}">${s.status === 'scheduled' ? 'Scheduled on YT' : 'Ready locally'}</span>
              ${s.videoUrl ? `<a href="${s.videoUrl}" target="_blank" class="ghost" style="padding:2px 8px;font-size:11px;margin-left:6px">View</a>` : ''}
            </div>
          </div>
        `).join('');
      }

      if (upcoming.length) {
        html += '<div style="margin-top:14px;margin-bottom:6px"><strong style="font-size:13px">Next Available US Peak Slots:</strong></div>';
        html += upcoming.slice(0, 3).map((slot) => `
          <div style="font-size:12px;padding:6px 10px;background:rgba(212,175,55,0.06);border:1px solid rgba(212,175,55,0.2);border-radius:6px;margin-bottom:4px;color:var(--soft)">
            ⚡ <strong style="color:#b8860b">${slot.usLabel}</strong> (<em>${slot.istLabel}</em>)
          </div>
        `).join('');
      }

      listEl.innerHTML = html;
    }

    const histStatsEl = $('#auto-history-stats');
    const histListEl = $('#auto-history-list');
    if (data.historyStats) {
      const hs = data.historyStats;
      if (histStatsEl) {
        histStatsEl.innerHTML = `
          <span>Total Evaluated: <strong>${hs.totalClips}</strong></span> • 
          <span style="color:#15803d">✅ Shared: <strong>${hs.sharedToYt}</strong></span> • 
          <span style="color:#b45309">📁 Saved Locally: <strong>${hs.readyLocal}</strong></span> • 
          <span style="color:var(--soft)">⏭️ Skipped: <strong>${hs.skipped}</strong></span>
        `;
      }
      if (histListEl) {
        if (!hs.records?.length) {
          histListEl.innerHTML = '<p class="note">No audit records yet. Run autopilot on an episode to view history.</p>';
        } else {
          histListEl.innerHTML = hs.records.slice(0, 20).map((r) => {
            const isShared = r.status === 'shared';
            const isReady = r.status === 'not_shared_ready';
            const badgeColor = isShared ? '#15803d' : isReady ? '#b45309' : '#64748b';
            const badgeText = isShared ? 'Shared to YouTube' : isReady ? 'Saved Locally (Ready)' : 'Skipped';
            return `
              <div class="sched-slot-card" style="padding:8px 12px;margin-bottom:6px">
                <div style="flex:1;min-width:0">
                  <div class="sched-slot-title" style="font-size:12.5px">${esc(r.clipTitle)}</div>
                  <div style="font-size:11.5px;color:var(--soft);margin-top:2px">${esc(r.shareReason || '')}</div>
                </div>
                <div style="flex-shrink:0;text-align:right">
                  <span style="display:inline-block;padding:2px 7px;border-radius:4px;font-size:10.5px;font-weight:700;background:rgba(0,0,0,0.06);color:${badgeColor}">${badgeText}</span>
                  ${r.videoUrl ? `<a href="${r.videoUrl}" target="_blank" class="ghost" style="padding:2px 6px;font-size:10px;margin-left:4px">View</a>` : ''}
                </div>
              </div>
            `;
          }).join('');
        }
      }
    }
  } catch (e) {
    if (statusEl) statusEl.textContent = 'Error loading status';
  }
}

async function loadStorageStats() {
  try {
    const res = await api('/api/system/storage');
    const label = $('#storage-label');
    if (label) label.textContent = `Disk: ${res.freeGb} GB Free`;

    const freeGbEl = $('#sm-free-gb');
    const totalGbEl = $('#sm-total-gb');
    const rawGbEl = $('#sm-raw-gb');
    const clipsGbEl = $('#sm-clips-gb');
    const orphanGbEl = $('#sm-orphan-gb');

    if (freeGbEl) freeGbEl.textContent = `${res.freeGb} GB`;
    if (totalGbEl) totalGbEl.textContent = `of ${res.totalGb} GB`;
    if (rawGbEl) rawGbEl.textContent = `${res.rawGb} GB`;
    if (clipsGbEl) clipsGbEl.textContent = `${res.clipsGb} GB`;
    if (orphanGbEl) orphanGbEl.textContent = `${res.orphanGb} GB`;
  } catch (err) {
    console.error('Failed to load storage stats', err);
  }
}

async function uploadBrandLogoFile(file) {
  if (!file) return null;
  const r = await fetch('/api/brand/logo', {
    method: 'PUT',
    headers: { 'content-type': file.type || 'image/png' },
    body: file,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Logo upload failed');
  state.config.logo = Boolean(j.logo);
  state.config.logoUrl = j.logoUrl || null;
  if (j.brandPrefs) state.config.brandPrefs = j.brandPrefs;
  syncSettingsBrandLogoUI();
  syncLiveOverlays();
  toast('🏷️ Channel logo updated!');
  return j;
}

function syncSettingsBrandLogoUI() {
  const prev = $('#settings-logo-preview');
  const empty = $('#settings-logo-empty');
  const status = $('#settings-logo-status');
  const rmBtn = $('#settings-logo-remove');
  const autoCb = $('#settings-auto-logo');
  const posSel = $('#settings-logo-pos');
  const sizeSel = $('#settings-logo-size');
  const hasLogo = Boolean(state.config.logo && state.config.logoUrl);
  const prefs = state.config.brandPrefs || { autoLogo: false, pos: 'tr', size: 0.14 };

  if (prev) {
    prev.hidden = !hasLogo;
    if (hasLogo) prev.src = state.config.logoUrl;
  }
  if (empty) empty.hidden = hasLogo;
  if (status) status.textContent = hasLogo ? (prefs.autoLogo ? 'Active (auto-applied to new Shorts)' : 'Uploaded (enable in Studio or Auto-apply)') : 'No logo uploaded yet';
  if (rmBtn) rmBtn.hidden = !hasLogo;
  if (autoCb) autoCb.checked = Boolean(prefs.autoLogo);
  if (posSel) posSel.value = prefs.pos || 'tr';
  if (sizeSel) {
    const targetVal = String(prefs.size || 0.14);
    if ([...sizeSel.options].some((o) => o.value === targetVal)) sizeSel.value = targetVal;
  }
}

function wireSettingsModal() {
  const modal = $('#settings-modal');
  const btn = $('#settings-btn');
  if (!modal || !btn) return;
  btn.addEventListener('click', () => {
    updateHeaderUser(state.auth?.user || null);
    syncSettingsBrandLogoUI();
    if ($('#profile-password-box')) $('#profile-password-box').hidden = true;
    if ($('#pw-msg')) $('#pw-msg').textContent = '';
    if (!modal.open) modal.showModal();
    modal.scrollTop = 0;
  });

  // Profile password toggle & update
  $('#settings-pw-toggle-btn')?.addEventListener('click', () => {
    const box = $('#profile-password-box');
    if (!box) return;
    box.hidden = !box.hidden;
    if (!box.hidden) {
      if ($('#pw-msg')) $('#pw-msg').textContent = '';
      $('#pw-current')?.focus();
    }
  });
  $('#pw-cancel-btn')?.addEventListener('click', () => {
    if ($('#profile-password-box')) $('#profile-password-box').hidden = true;
    $('#pw-update-form')?.reset();
  });
  $('#pw-update-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const cur = $('#pw-current')?.value || '';
    const nw = $('#pw-new')?.value || '';
    const conf = $('#pw-confirm')?.value || '';
    const msg = $('#pw-msg');
    const saveBtn = $('#pw-save-btn');
    if (nw.length < 6) {
      if (msg) { msg.className = 'err'; msg.textContent = 'New password must be at least 6 characters.'; }
      return;
    }
    if (nw !== conf) {
      if (msg) { msg.className = 'err'; msg.textContent = 'New password and confirmation do not match.'; }
      return;
    }
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }
    try {
      const res = await post('/api/auth/password', { currentPassword: cur, newPassword: nw });
      updateHeaderUser(res.user);
      $('#pw-update-form')?.reset();
      if ($('#profile-password-box')) $('#profile-password-box').hidden = true;
      toast('🔐 Password updated successfully!');
    } catch (err) {
      if (msg) { msg.className = 'err'; msg.textContent = err.message; }
    } finally {
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save New Password'; }
    }
  });

  // Channel Logo upload & prefs
  $('#settings-logo-input')?.addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try {
      await uploadBrandLogoFile(f);
    } catch (err) {
      toast(err.message, true);
    }
  });
  $('#settings-logo-remove')?.addEventListener('click', async () => {
    try {
      const r = await fetch('/api/brand/logo', { method: 'DELETE' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Could not remove logo');
      state.config.logo = Boolean(j.logo);
      state.config.logoUrl = j.logoUrl || null;
      if (j.brandPrefs) state.config.brandPrefs = j.brandPrefs;
      syncSettingsBrandLogoUI();
      syncLiveOverlays();
      toast('Logo removed');
    } catch (err) {
      toast(err.message, true);
    }
  });
  const saveBrandPrefsFromSettings = async () => {
    try {
      const res = await post('/api/brand/prefs', {
        autoLogo: $('#settings-auto-logo')?.checked,
        pos: $('#settings-logo-pos')?.value || 'tr',
        size: Number($('#settings-logo-size')?.value || 0.14),
      });
      state.config.brandPrefs = res.brandPrefs;
      syncSettingsBrandLogoUI();
      toast('Watermark preference saved');
    } catch (err) {
      toast(err.message, true);
    }
  };
  $('#settings-auto-logo')?.addEventListener('change', saveBrandPrefsFromSettings);
  $('#settings-logo-pos')?.addEventListener('change', saveBrandPrefsFromSettings);
  $('#settings-logo-size')?.addEventListener('change', saveBrandPrefsFromSettings);
  $('#settings-open-yt')?.addEventListener('click', () => {
    if (modal.open) modal.close();
    openYouTubeSettingsModal();
  });
  $('#settings-open-cookies')?.addEventListener('click', () => {
    if (modal.open) modal.close();
    $('#yt-cookies-open-btn')?.click();
  });
  $('#settings-logout-btn')?.addEventListener('click', () => {
    if (modal.open) modal.close();
    performLogout();
  });
  $('#settings-open-music')?.addEventListener('click', () => {
    if (modal.open) modal.close();
    openMusicLibraryModal();
  });
  $('#settings-open-usage')?.addEventListener('click', () => {
    if (modal.open) modal.close();
    openUsagePage();
  });
  $('#autopilot-btn')?.addEventListener('click', () => {
    if (modal.open) modal.close();
  });
  $('#storage-btn')?.addEventListener('click', () => {
    if (modal.open) modal.close();
  });
}

let activeBillingCoupon = '';
let cachedWallet = null;
let usageFilter = 'all';

function fmtDurationSec(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (!s) return '—';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem ? `${m}m ${rem}s` : `${m}m`;
}

async function loadBillingStatus() {
  try {
    const w = await api('/api/billing/status');
    cachedWallet = w;
    const btn = $('#usage-btn');
    const iconEl = $('#usage-btn-icon');
    const lbl = $('#usage-balance-lbl');
    const isLow = !w.exempt && Number(w.balance) < 50;
    if (btn) btn.classList.toggle('low-credit-btn', isLow);
    if (iconEl) iconEl.textContent = isLow ? '⚠️' : '⚡';
    if (lbl) lbl.textContent = w.exempt ? 'Admin ∞' : isLow ? `Low credits: ${Math.floor(w.balance)}` : `${Math.floor(w.balance)} cr`;
    return w;
  } catch {
    return null;
  }
}

function loadRazorpayScript() {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.onload = resolve;
    s.onerror = () => reject(new Error('Could not load Razorpay Checkout'));
    document.head.appendChild(s);
  });
}

function classifyLedgerTx(tx) {
  const kind = tx.kind || (String(tx.note || '').startsWith('Analyze:') ? 'analysis' : String(tx.note || '').startsWith('Render:') ? 'render' : tx.type);
  if (kind === 'render') return { group: 'render', label: 'Clip rendering', cls: 'active' };
  if (kind === 'analysis') return { group: 'analysis', label: 'Video analysis', cls: 'admin' };
  if (tx.type === 'refund' || kind === 'refund') return { group: 'refund', label: 'Refund', cls: 'reviewed' };
  if (tx.type === 'topup') return { group: 'credit', label: 'Data Top-Up', cls: 'active' };
  if (tx.type === 'purchase') return { group: 'credit', label: 'Plan purchase', cls: 'active' };
  if (tx.type === 'bonus' || tx.type === 'admin_add') return { group: 'credit', label: 'Bonus / Admin +', cls: 'planned' };
  if (tx.type === 'admin_remove') return { group: 'refund', label: 'Admin adjust', cls: 'disabled' };
  return { group: 'all', label: tx.type || 'Usage', cls: '' };
}

function renderUsagePage(w) {
  if (!w) return;
  const balEl = $('#usage-wallet-balance');
  const planEl = $('#usage-wallet-plan');
  const totEl = $('#usage-wallet-totals');
  const rzpEl = $('#usage-razorpay-badge');
  const lowBanner = $('#usage-low-banner');
  const isLow = !w.exempt && Number(w.balance) < 50;
  if (balEl) balEl.textContent = w.exempt ? '∞ Unlimited (Admin)' : `${Number(w.balance || 0).toFixed(2).replace(/\.00$/, '')} credits`;
  if (planEl) {
    const exp = w.planActive && w.planExpiresAt ? ` · Active until ${new Date(w.planExpiresAt).toLocaleDateString()}` : '';
    planEl.textContent = w.exempt ? 'Workspace Admin Account (Exempt)' : `Plan: ${w.planName}${exp}`;
  }
  if (totEl) totEl.textContent = `Purchased: ${w.totalPurchasedCredits || 0} cr · Spent: ${w.totalSpentCredits || 0} cr`;
  if (rzpEl) rzpEl.textContent = w.razorpayEnabled ? 'Razorpay Live (UPI / Cards Ready)' : 'Razorpay Not Configured';
  if (lowBanner) lowBanner.hidden = !isLow;

  const st = w.stats || {};
  const statsGrid = $('#usage-stats-grid');
  const splitWrap = $('#usage-split-wrap');
  const analysisCr = Number(st.analysisCreditsSpent || 0);
  const renderCr = Number(st.renderCreditsSpent || 0);
  const totalSplit = analysisCr + renderCr;
  const avgPerClip = st.renderEvents > 0 ? (renderCr / st.renderEvents).toFixed(1) : '0';
  if (statsGrid) {
    statsGrid.innerHTML = `
      <div class="admin-stat"><span>Total Credits Spent</span><strong>${w.totalSpentCredits || 0} cr</strong></div>
      <div class="admin-stat"><span>Video Analysis</span><strong>${analysisCr} cr</strong><div class="note" style="margin:2px 0 0">${st.analysisEvents || 0} runs · ${fmtDurationSec(st.totalAnalyzedSec)}</div></div>
      <div class="admin-stat"><span>Clip Rendering</span><strong>${renderCr} cr</strong><div class="note" style="margin:2px 0 0">${st.renderEvents || 0} Shorts · ${fmtDurationSec(st.totalRenderedSec)}</div></div>
      <div class="admin-stat"><span>Avg Cost / Short</span><strong>${avgPerClip} cr</strong><div class="note" style="margin:2px 0 0">Previews &amp; edits: 0 cr</div></div>
      <div class="admin-stat"><span>Auto-Refunded</span><strong>${st.refundedCredits || 0} cr</strong><div class="note" style="margin:2px 0 0">Failed / cancelled jobs</div></div>
    `;
  }
  if (splitWrap) {
    if (totalSplit > 0) {
      const aPct = Math.round((analysisCr / totalSplit) * 100);
      const rPct = 100 - aPct;
      splitWrap.innerHTML = `
        <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--soft)">
          <span><strong style="color:#2563eb">Analysis:</strong> ${analysisCr} cr (${aPct}%)</span>
          <span><strong style="color:#059669">Clip Rendering:</strong> ${renderCr} cr (${rPct}%)</span>
        </div>
        <div class="split-bar-track"><div class="split-bar-a" style="width:${aPct}%"></div><div class="split-bar-r" style="width:${rPct}%"></div></div>
      `;
    } else {
      splitWrap.innerHTML = `<div class="note" style="margin:0">Analyze a video or render a Short to see your Analysis vs Rendering credit split chart.</div>`;
    }
  }

  const cp = activeBillingCoupon.trim().toUpperCase();
  const plansGrid = $('#billing-plans-grid');
  if (plansGrid) {
    plansGrid.innerHTML = (w.plans || []).map((pl) => {
      let priceHtml = `<strong>₹${pl.priceInr}</strong>`;
      if (cp === 'WELCOME80' && pl.id === 'weekly' && !(w.usedCoupons || []).includes('WELCOME80')) {
        priceHtml = `<span style="text-decoration:line-through;color:var(--soft);font-size:12px">₹${pl.priceInr}</span> <strong style="color:#16a34a;font-size:20px">₹39</strong>`;
      } else if ((cp === 'CLIP20' && ['weekly', 'monthly', 'pro'].includes(pl.id)) || (cp === 'PRO20' && pl.id === 'pro')) {
        priceHtml = `<span style="text-decoration:line-through;color:var(--soft);font-size:12px">₹${pl.priceInr}</span> <strong style="color:#16a34a;font-size:20px">₹${Math.round(pl.priceInr * 0.8)}</strong>`;
      } else if (cp === 'YEAR15' && pl.id === 'yearly') {
        priceHtml = `<span style="text-decoration:line-through;color:var(--soft);font-size:12px">₹${pl.priceInr}</span> <strong style="color:#16a34a;font-size:20px">₹${Math.round(pl.priceInr * 0.85)}</strong>`;
      }
      return `
        <div class="plan-card ${pl.id === 'monthly' ? 'popular' : ''}">
          <div>
            ${pl.badge ? `<span class="plan-badge">${esc(pl.badge)}</span>` : ''}
            <div style="font-weight:800;font-size:15px">${esc(pl.name)}</div>
            <div style="margin:6px 0;font-size:18px">${priceHtml} <span style="font-size:11.5px;color:var(--soft)">/ ${pl.durationDays}d</span></div>
            <div style="font-size:12px;font-weight:700;color:#2563eb;margin-bottom:6px">${pl.credits.toLocaleString()} Rollover Credits</div>
            <ul style="margin:0;padding-left:16px;font-size:11.5px;color:var(--soft);line-height:1.45">
              ${(pl.features || []).map((f) => `<li>${esc(f)}</li>`).join('')}
            </ul>
          </div>
          <button type="button" class="primary" data-buy-item="${esc(pl.id)}" style="margin:0;width:100%;padding:8px;font-size:12.5px">Buy ${esc(pl.name)}</button>
        </div>
      `;
    }).join('');
  }

  const topGrid = $('#billing-topups-grid');
  if (topGrid) {
    topGrid.innerHTML = (w.topups || []).map((tp) => {
      const unlocked = Boolean(w.planActive);
      return `
        <div class="topup-card ${unlocked ? '' : 'locked'}">
          <div>
            <div style="font-weight:800;font-size:14px">${esc(tp.name)}</div>
            <div style="font-size:12px;color:#15803d;font-weight:700">${tp.credits.toLocaleString()} Credits · ₹${tp.priceInr}</div>
            <div style="font-size:11px;color:var(--soft)">${esc(tp.rateNote)}</div>
          </div>
          <button type="button" class="${unlocked ? 'primary' : 'ghost'}" data-buy-item="${esc(tp.id)}" ${unlocked ? '' : 'disabled'} style="margin:0;padding:7px 12px;font-size:12px">
            ${unlocked ? `Top Up ₹${tp.priceInr}` : 'Needs Active Plan'}
          </button>
        </div>
      `;
    }).join('');
  }

  const tbody = $('#usage-ledger-tbody');
  if (tbody) {
    const allRows = w.ledger || [];
    const filtered = usageFilter === 'all' ? allRows : allRows.filter((tx) => classifyLedgerTx(tx).group === usageFilter);
    tbody.innerHTML = filtered.length
      ? filtered.map((tx) => {
          const isPlus = Number(tx.delta) >= 0;
          const meta = classifyLedgerTx(tx);
          const durText = fmtDurationSec(tx.durationSec);
          const detailsText = tx.details || tx.note || '—';
          const videoText = tx.videoTitle || '—';
          return `
            <tr>
              <td style="white-space:nowrap;font-size:12px;color:var(--soft)">${new Date(tx.at).toLocaleString()}</td>
              <td><span class="status-pill ${meta.cls}">${esc(meta.label)}</span></td>
              <td style="white-space:nowrap">${esc(durText)}</td>
              <td style="white-space:nowrap;font-weight:800;color:${isPlus ? '#16a34a' : '#dc2626'}">${isPlus ? `+${tx.delta}` : tx.delta}</td>
              <td style="max-width:240px">${esc(detailsText)}</td>
              <td style="max-width:220px;color:var(--soft)">${esc(videoText)}</td>
              <td style="white-space:nowrap;font-weight:600">${tx.balanceAfter} cr</td>
            </tr>
          `;
        }).join('')
      : '<tr><td colspan="7" style="color:var(--soft);padding:14px">No credit transactions match this filter yet.</td></tr>';
  }
}

async function openUsagePage({ pushHistory = true } = {}) {
  if (!state.auth?.authenticated && state.auth?.authEnabled) {
    showAuthOverlay('Sign in to view your credit usage & billing statistics.');
    return;
  }
  const w = await loadBillingStatus();
  if (w) renderUsagePage(w);
  api('/api/referral/status').then((r) => {
    if ($('#ref-stats-lbl')) $('#ref-stats-lbl').textContent = `Code: ${r.referralCode || '--'} · Referrals: ${r.referredCount || 0}`;
    if ($('#ref-link-input')) $('#ref-link-input').value = r.referralCode ? `${window.location.origin}/?ref=${r.referralCode}` : '';
  }).catch(() => {});
  showUsagePageView();
  if (pushHistory && window.location.pathname !== '/usage' && window.location.pathname !== '/studio/usage') {
    window.history.pushState({ view: 'usage' }, document.title, '/usage');
  } else if (window.location.hash && window.location.hash !== '#usage-plans-anchor') {
    window.history.replaceState({ view: 'usage' }, document.title, window.location.pathname);
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

let pendingCheckoutItemId = null;

async function refreshCheckoutQuote(itemId, couponCode) {
  const q = await post('/api/billing/quote', { itemId, couponCode });
  if ($('#co-item-name')) $('#co-item-name').textContent = q.item?.name || 'Plan';
  if ($('#co-item-credits')) $('#co-item-credits').textContent = `+${Number(q.credits || 0).toLocaleString()} Rollover Credits${q.item?.durationDays ? ` · ${q.item.durationDays} days` : ''}`;
  if ($('#co-base-price')) $('#co-base-price').textContent = `₹${q.listInr}`;
  if ($('#co-disc-row')) $('#co-disc-row').hidden = !(q.discountInr > 0);
  if ($('#co-disc-val')) $('#co-disc-val').textContent = `-₹${q.discountInr}`;
  if ($('#co-subtotal')) $('#co-subtotal').textContent = `₹${q.subtotalInr}`;
  if ($('#co-tax-label')) $('#co-tax-label').textContent = q.taxLabel || `Tax (${q.taxPct || 0}%)`;
  if ($('#co-tax-val')) $('#co-tax-val').textContent = `₹${q.taxInr || 0}`;
  if ($('#co-total-val')) $('#co-total-val').textContent = `₹${q.finalInr}`;
  if ($('#co-coupon-row')) $('#co-coupon-row').hidden = q.item?.kind === 'topup';
  return q;
}

async function openCheckoutConfirmModal(itemId) {
  pendingCheckoutItemId = itemId;
  const modal = $('#checkout-confirm-modal');
  if (!modal) return startRazorpayCheckout(itemId);
  if ($('#co-coupon-input')) $('#co-coupon-input').value = activeBillingCoupon;
  if ($('#co-coupon-msg')) { $('#co-coupon-msg').hidden = true; $('#co-coupon-msg').textContent = ''; }
  try {
    await refreshCheckoutQuote(itemId, activeBillingCoupon);
    modal.showModal();
  } catch (err) {
    toast(err.message, true);
  }
}

async function startRazorpayCheckout(itemId) {
  try {
    toast('Creating Razorpay order…');
    const [order] = await Promise.all([
      post('/api/billing/order', { itemId, couponCode: activeBillingCoupon }),
      loadRazorpayScript(),
    ]);
    const rzp = new window.Razorpay({
      key: order.keyId,
      amount: order.amountPaise,
      currency: order.currency || 'INR',
      name: 'Cliphunt',
      description: `${order.quote.item.name} (${order.quote.credits} Credits)`,
      order_id: order.orderId,
      prefill: order.prefill || {},
      theme: { color: '#2563eb' },
      handler: async (resp) => {
        try {
          const res = await post('/api/billing/verify', {
            orderId: resp.razorpay_order_id,
            paymentId: resp.razorpay_payment_id,
            signature: resp.razorpay_signature,
          });
          cachedWallet = res.wallet;
          renderUsagePage(res.wallet);
          await loadBillingStatus();
          toast(`⚡ Payment successful! +${order.quote.credits} credits added.`);
        } catch (err) {
          toast(err.message, true);
        }
      },
    });
    rzp.on('payment.failed', (resp) => {
      toast(resp?.error?.description || 'Payment failed', true);
    });
    rzp.open();
  } catch (err) {
    toast(err.message, true);
  }
}

let usageWired = false;
function wireUsagePage() {
  if (usageWired) return;
  usageWired = true;
  $('#usage-btn')?.addEventListener('click', (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
    e.preventDefault();
    openUsagePage();
  });
  $('#usage-refresh-btn')?.addEventListener('click', () => openUsagePage({ pushHistory: false }));
  $('#ref-copy-btn')?.addEventListener('click', async () => {
    const val = $('#ref-link-input')?.value;
    if (!val) return;
    try { await navigator.clipboard.writeText(val); toast('🎁 Referral invite link copied!'); } catch { toast(val); }
  });
  $('#usage-back-btn')?.addEventListener('click', () => {
    hideLandingView();
    if (window.location.pathname !== '/') window.history.pushState({}, document.title, '/');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  $('#usage-filter-tabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-ufilter]');
    if (!btn) return;
    usageFilter = btn.dataset.ufilter || 'all';
    $$('#usage-filter-tabs button').forEach((b) => b.classList.toggle('on', b === btn));
    if (cachedWallet) renderUsagePage(cachedWallet);
  });

  const page = $('#usage-page-view');
  if (!page) return;

  page.addEventListener('click', async (e) => {
    const cpBtn = e.target.closest('[data-apply-coupon]');
    if (cpBtn) {
      activeBillingCoupon = cpBtn.dataset.applyCoupon || '';
      if ($('#usage-coupon-input')) $('#usage-coupon-input').value = activeBillingCoupon;
      if ($('#usage-coupon-status')) $('#usage-coupon-status').textContent = `Applied "${activeBillingCoupon}" preview — discounted prices shown below.`;
      renderUsagePage(cachedWallet);
      return;
    }
    const buyBtn = e.target.closest('[data-buy-item]');
    if (buyBtn && !buyBtn.disabled) {
      await openCheckoutConfirmModal(buyBtn.dataset.buyItem);
    }
  });

  $('#co-cancel-btn')?.addEventListener('click', () => $('#checkout-confirm-modal')?.close());
  $('#co-coupon-apply')?.addEventListener('click', async () => {
    if (!pendingCheckoutItemId) return;
    const code = ($('#co-coupon-input')?.value || '').trim().toUpperCase();
    const msgEl = $('#co-coupon-msg');
    try {
      const q = await refreshCheckoutQuote(pendingCheckoutItemId, code);
      activeBillingCoupon = code;
      if ($('#usage-coupon-input')) $('#usage-coupon-input').value = code;
      if (msgEl) {
        msgEl.hidden = false;
        msgEl.textContent = code ? `✓ Coupon "${code}" applied (-₹${q.discountInr})` : 'Coupon cleared.';
      }
      renderUsagePage(cachedWallet);
    } catch (err) {
      if (msgEl) { msgEl.hidden = false; msgEl.textContent = `⚠️ ${err.message}`; }
    }
  });
  $('#co-pay-btn')?.addEventListener('click', async () => {
    if (!pendingCheckoutItemId) return;
    $('#checkout-confirm-modal')?.close();
    await startRazorpayCheckout(pendingCheckoutItemId);
  });

  $('#usage-coupon-apply')?.addEventListener('click', async () => {
    activeBillingCoupon = ($('#usage-coupon-input')?.value || '').trim().toUpperCase();
    const stEl = $('#usage-coupon-status');
    if (!activeBillingCoupon) {
      if (stEl) stEl.textContent = 'Coupon cleared.';
      renderUsagePage(cachedWallet);
      return;
    }
    try {
      const targetPlan = activeBillingCoupon === 'YEAR15' ? 'yearly' : activeBillingCoupon === 'PRO20' ? 'pro' : activeBillingCoupon === 'WELCOME80' ? 'weekly' : 'monthly';
      const q = await post('/api/billing/quote', { itemId: targetPlan, couponCode: activeBillingCoupon });
      if (stEl) stEl.textContent = `✓ Coupon "${activeBillingCoupon}" valid! (${q.coupon?.label || ''} → ₹${q.finalInr})`;
      renderUsagePage(cachedWallet);
    } catch (err) {
      if (stEl) stEl.textContent = `⚠️ ${err.message}`;
    }
  });
}

async function loadMyFeedback() {
  const box = $('#fb-mine-list');
  if (!box) return;
  if (!state.auth?.authenticated && state.auth?.authEnabled) {
    box.innerHTML = '<div class="note">Sign in to view your personal feedback ticket status.</div>';
    return;
  }
  try {
    const res = await api('/api/feedback/mine');
    const items = res.items || [];
    box.innerHTML = items.length
      ? items.map((f) => `
          <div class="yt-box" style="margin:0;padding:10px 12px">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
              <strong>${esc(f.subject)}</strong>
              <span class="status-pill ${esc(f.status)}">${esc(f.status)}</span>
            </div>
            <div style="font-size:12px;color:var(--soft);margin:4px 0">${esc(f.message)}</div>
            <div style="font-size:11px;color:var(--soft)">${new Date(f.createdAt).toLocaleString()} · ${'⭐'.repeat(f.rating || 5)}</div>
            ${f.adminNote ? `<div style="margin-top:6px;padding:6px 8px;border-radius:6px;background:#eef2ff;font-size:12px"><strong>Admin Reply:</strong> ${esc(f.adminNote)}</div>` : ''}
          </div>
        `).join('')
      : '<div class="note">No feedback submitted yet. Share any idea or bug on the left!</div>';
  } catch {
    box.innerHTML = '<div class="note">Sign in to track your feedback submissions.</div>';
  }
}

async function openFeedbackPage({ pushHistory = true } = {}) {
  showFeedbackPageView();
  if (pushHistory && window.location.pathname !== '/feedback') {
    window.history.pushState({ view: 'feedback' }, document.title, '/feedback');
  }
  await loadMyFeedback();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function openHelpPage({ pushHistory = true } = {}) {
  showHelpPageView();
  if (pushHistory && window.location.pathname !== '/help') {
    window.history.pushState({ view: 'help' }, document.title, '/help');
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

let feedbackHelpWired = false;
function wireFeedbackAndHelpPages() {
  if (feedbackHelpWired) return;
  feedbackHelpWired = true;

  for (const sel of ['#feedback-nav-btn', '#footer-feedback-link', '#help-open-feedback-btn']) {
    $(sel)?.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
      e.preventDefault();
      openFeedbackPage();
    });
  }
  for (const sel of ['#help-nav-btn', '#footer-help-link']) {
    $(sel)?.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
      e.preventDefault();
      openHelpPage();
    });
  }

  const goBackFromSubpage = () => {
    if (window.location.pathname !== '/') window.history.pushState({}, document.title, '/');
    if (state.auth?.authenticated || !state.auth?.authEnabled) hideLandingView();
    else showLandingView();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  $('#fb-back-btn')?.addEventListener('click', goBackFromSubpage);
  $('#help-back-btn')?.addEventListener('click', goBackFromSubpage);
  $('#fb-refresh-btn')?.addEventListener('click', loadMyFeedback);

  $('#feedback-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#fb-submit-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
    try {
      await post('/api/feedback', {
        name: ($('#fb-name')?.value || '').trim(),
        email: ($('#fb-email')?.value || '').trim(),
        category: $('#fb-category')?.value || 'feature',
        rating: Number($('#fb-rating')?.value || 5),
        subject: ($('#fb-subject')?.value || '').trim(),
        message: ($('#fb-message')?.value || '').trim(),
        page: document.referrer || window.location.pathname,
      });
      if ($('#fb-subject')) $('#fb-subject').value = '';
      if ($('#fb-message')) $('#fb-message').value = '';
      toast('💬 Thank you! Your feedback has been sent to the Cliphunt team.');
      await loadMyFeedback();
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Send Feedback'; }
    }
  });
}

let cachedLibraryItems = [];
let libFilter = 'all';

function renderLibraryGrid() {
  const grid = $('#library-grid');
  if (!grid) return;
  const q = ($('#lib-search')?.value || '').trim().toLowerCase();
  const rows = cachedLibraryItems.filter((c) => {
    if (libFilter === 'ready' && c.status !== 'ready') return false;
    if (libFilter === 'scheduled' && !c.youtube?.videoId && !c.youtube?.publishAt) return false;
    if (!q) return true;
    return `${c.title || ''} ${c.projectTitle || ''}`.toLowerCase().includes(q);
  });
  grid.innerHTML = rows.length
    ? rows.map((c) => `
        <article class="clip">
          <div class="th" style="cursor:default">
            ${c.thumbUrl ? `<img src="${esc(c.thumbUrl)}" alt="">` : ''}
            <span class="score">${Math.round(c.score || 80)}</span>
            <span class="state ${c.status === 'ready' ? 'ok' : ''}">${c.youtube?.videoId ? 'YouTube' : esc(c.status)}</span>
          </div>
          <div class="body">
            <h3>${esc(c.title || 'Untitled Short')}</h3>
            <div class="range">${esc(c.projectTitle)}</div>
            <div class="acts" style="margin-top:auto">
              ${c.videoUrl ? `<a class="ghost" href="${esc(c.videoUrl)}?download=1" download>Download</a>` : `<button type="button" class="ghost" data-lib-open="${esc(c.projectId)}">Open Project</button>`}
              <button type="button" class="ghost" data-lib-open="${esc(c.projectId)}">Studio</button>
            </div>
          </div>
        </article>
      `).join('')
    : '<p class="empty">No clips found matching this filter yet.</p>';
}

async function openLibraryPage({ pushHistory = true } = {}) {
  showLibraryPageView();
  if (pushHistory && window.location.pathname !== '/library') {
    window.history.pushState({ view: 'library' }, document.title, '/library');
  }
  try {
    const res = await api('/api/library');
    cachedLibraryItems = res.items || [];
    renderLibraryGrid();
  } catch (err) {
    toast(err.message, true);
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function openPostsPage({ pushHistory = true } = {}) {
  showPostsPageView();
  if (pushHistory && window.location.pathname !== '/posts') {
    window.history.pushState({ view: 'posts' }, document.title, '/posts');
  }
  try {
    const [sched, yt] = await Promise.all([
      api('/api/youtube/scheduled').catch(() => ({ items: [] })),
      api('/api/youtube/status').catch(() => ({ connected: false })),
    ]);
    const postsEl = $('#posts-list');
    const items = sched.items || [];
    if (postsEl) {
      postsEl.innerHTML = items.length
        ? items.map((x) => `
            <div class="yt-box" style="margin:0;padding:12px 14px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
              <div>
                <strong>${esc(x.title || 'YouTube Short')}</strong>
                <div class="note" style="margin:2px 0 0">${x.publishAt ? `Scheduled: ${new Date(x.publishAt).toLocaleString()}` : 'Published'} · ${esc(x.privacyStatus || 'public')}</div>
              </div>
              ${x.url ? `<a class="ghost" href="${esc(x.url)}" target="_blank" rel="noreferrer" style="padding:5px 10px;font-size:12px">Watch on YouTube</a>` : ''}
            </div>
          `).join('')
        : '<div class="note">No YouTube Shorts scheduled or posted yet. Open any rendered clip and click <strong>Schedule / Upload</strong>.</div>';
    }
    const accEl = $('#posts-accounts-list');
    if (accEl) {
      accEl.innerHTML = `
        <div class="yt-box" style="margin:0;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
          <div>
            <strong>📺 YouTube</strong>
            <div class="note" style="margin:2px 0 0">${yt.connected ? `Connected: ${esc(yt.channel?.title || 'Channel Ready')}` : 'Connect your YouTube channel to auto-upload & schedule Shorts.'}</div>
          </div>
          <button type="button" class="${yt.connected ? 'ghost' : 'primary'}" id="posts-yt-connect-btn" style="margin:0;padding:7px 14px;font-size:12.5px">${yt.connected ? 'Manage' : 'Connect'}</button>
        </div>
        ${[
          ['📸 Instagram Reels', 'Use QR Phone Transfer on any rendered Short to post immediately (Meta Graph API coming soon)'],
          ['📘 Facebook Pages', 'Coming soon — requires Meta App Review'],
          ['🧵 Threads & X', 'Coming soon'],
          ['🎵 TikTok', 'Coming soon'],
        ].map(([name, desc]) => `
          <div class="yt-box" style="margin:0;display:flex;justify-content:space-between;align-items:center;gap:12px;opacity:0.8">
            <div><strong>${name}</strong><div class="note" style="margin:2px 0 0">${desc}</div></div>
            <span class="status-pill reviewed">Soon</span>
          </div>
        `).join('')}
      `;
      $('#posts-yt-connect-btn')?.addEventListener('click', openYouTubeSettingsModal);
    }
  } catch (err) {
    toast(err.message, true);
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

let libPostsWired = false;
function wireLibraryAndPostsPages() {
  if (libPostsWired) return;
  libPostsWired = true;
  $('#library-nav-btn')?.addEventListener('click', (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
    e.preventDefault();
    openLibraryPage();
  });
  $('#posts-nav-btn')?.addEventListener('click', (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
    e.preventDefault();
    openPostsPage();
  });
  const backToStudio = () => {
    hideLandingView();
    if (window.location.pathname !== '/') window.history.pushState({}, document.title, '/');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  $('#lib-back-btn')?.addEventListener('click', backToStudio);
  $('#posts-back-btn')?.addEventListener('click', backToStudio);
  $('#lib-refresh-btn')?.addEventListener('click', () => openLibraryPage({ pushHistory: false }));
  $('#posts-refresh-btn')?.addEventListener('click', () => openPostsPage({ pushHistory: false }));
  $('#lib-search')?.addEventListener('input', renderLibraryGrid);
  $('#lib-filter-tabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-lfilter]');
    if (!btn) return;
    libFilter = btn.dataset.lfilter || 'all';
    $$('#lib-filter-tabs button').forEach((b) => b.classList.toggle('on', b === btn));
    renderLibraryGrid();
  });
  $('#library-grid')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-lib-open]');
    if (!btn) return;
    hideLandingView();
    window.history.pushState({}, document.title, '/');
    await selectProject(btn.dataset.libOpen);
  });
  $('#posts-tabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-ptab]');
    if (!btn) return;
    const t = btn.dataset.ptab;
    $$('#posts-tabs button').forEach((b) => b.classList.toggle('on', b === btn));
    if ($('#posts-pane-posts')) $('#posts-pane-posts').hidden = t !== 'posts';
    if ($('#posts-pane-accounts')) $('#posts-pane-accounts').hidden = t !== 'accounts';
  });
}

let modalMusicTab = 'library';
let modalMusicCat = 'All';
let modalMusicQuery = '';
let modalDiscoverMood = 'Trending';
let modalDiscoverQuery = '';

async function renderMusicLibraryModalList() {
  const catsEl = $('#ml-cats');
  const listEl = $('#ml-list');
  $$('#ml-tabs [data-mltab]').forEach((b) => b.classList.toggle('on', b.dataset.mltab === modalMusicTab));

  if (modalMusicTab === 'discover') {
    if (catsEl) {
      catsEl.innerHTML = DISCOVER_MOODS.map((c) => `<button type="button" class="music-cat-btn ${modalDiscoverMood === c ? 'on' : ''}" data-mlcat="${c}">${c}</button>`).join('');
    }
    if (listEl) listEl.innerHTML = '<p class="note" style="padding:10px 2px">Loading trending royalty-free YouTube songs…</p>';
    try {
      const items = await fetchDiscoverCatalog(modalDiscoverQuery, modalDiscoverMood);
      if (listEl && modalMusicTab === 'discover') listEl.innerHTML = renderDiscoverCardsHTML(items);
    } catch (err) {
      if (listEl) listEl.innerHTML = `<p class="err">${esc(err.message)}</p>`;
    }
    return;
  }

  if (catsEl) {
    catsEl.innerHTML = MUSIC_CATS.map((c) => `<button type="button" class="music-cat-btn ${modalMusicCat === c ? 'on' : ''}" data-mlcat="${c}">${c}</button>`).join('');
  }
  if (listEl) {
    listEl.innerHTML = renderMusicCardsHTML(state.music, {
      selectedId: state.draft?.settings?.music?.track || '',
      showNone: Boolean(state.draft),
      cat: modalMusicCat,
      query: modalMusicQuery,
    });
  }
}

async function openMusicLibraryModal() {
  const pop = $('#music-library-modal');
  if (!pop) return;
  try {
    state.music = await api('/api/music');
    await renderMusicLibraryModalList();
    if (!pop.open) pop.showModal();
  } catch (err) {
    toast(err.message, true);
  }
}

function wireMusicLibraryModal() {
  const pop = $('#music-library-modal');
  if (!pop) return;
  let mlTimer = null;
  pop.addEventListener('close', stopMusicPreview);
  $('#ml-tabs')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-mltab]');
    if (!b) return;
    modalMusicTab = b.dataset.mltab;
    if ($('#ml-search')) {
      $('#ml-search').value = modalMusicTab === 'discover' ? modalDiscoverQuery : modalMusicQuery;
    }
    renderMusicLibraryModalList();
  });
  $('#ml-search')?.addEventListener('input', (e) => {
    if (modalMusicTab === 'discover') {
      modalDiscoverQuery = e.target.value;
      clearTimeout(mlTimer);
      mlTimer = setTimeout(renderMusicLibraryModalList, 260);
    } else {
      modalMusicQuery = e.target.value;
      renderMusicLibraryModalList();
    }
  });
  $('#ml-cats')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-mlcat]');
    if (!b) return;
    if (modalMusicTab === 'discover') modalDiscoverMood = b.dataset.mlcat;
    else modalMusicCat = b.dataset.mlcat;
    renderMusicLibraryModalList();
  });
  $('#ml-upload-input')?.addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      toast(`Uploading "${f.name}"…`);
      const created = await uploadMusicFile(f);
      if (created?.id && state.draft) {
        state.draft.settings.music.track = created.id;
        scheduleSave();
        if (activeStudioTool === 'music') openFlyout('music');
      }
      modalMusicTab = 'library';
      modalMusicCat = 'All';
      modalMusicQuery = '';
      renderMusicLibraryModalList();
      toast(`✓ Added "${created?.name || f.name}" to music library`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      e.target.value = '';
    }
  });
  $('#ml-url-import-btn')?.addEventListener('click', async () => {
    const inp = $('#ml-url-input');
    const url = inp?.value?.trim();
    if (!url) return toast('Paste an MP3 or audio URL first', true);
    const btn = $('#ml-url-import-btn');
    btn.disabled = true;
    btn.textContent = 'Importing…';
    try {
      const added = await importMusicUrlToLibrary(url);
      if (inp) inp.value = '';
      if (added?.id && state.draft) {
        state.draft.settings.music.track = added.id;
        scheduleSave();
        if (activeStudioTool === 'music') openFlyout('music');
      }
      modalMusicTab = 'library';
      modalMusicCat = 'All';
      await renderMusicLibraryModalList();
      toast(`✓ Imported "${added?.name || 'Track'}" to music library`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '⬇ Import URL';
    }
  });
  $('#ml-list')?.addEventListener('click', async (e) => {
    const playBtn = e.target.closest('[data-mplay]');
    if (playBtn) {
      e.stopPropagation();
      const key = playBtn.dataset.mplay;
      const url = playBtn.dataset.murl || `/api/music/${encodeURIComponent(key)}`;
      toggleMusicPreview(key, url, state.draft?.settings?.music?.volume ?? 0.25, state.draft?.settings?.music?.startSec || 0);
      return;
    }
    const impBtn = e.target.closest('[data-mimport]');
    if (impBtn) {
      e.stopPropagation();
      const file = impBtn.dataset.mimport;
      impBtn.disabled = true;
      impBtn.textContent = 'Adding…';
      try {
        const added = await importCatalogTrackToLibrary(file);
        if (added?.id && state.draft) {
          state.draft.settings.music.track = added.id;
          scheduleSave();
          if (activeStudioTool === 'music') openFlyout('music');
          toast(`✓ Added & applied "${added.name}"`);
        } else {
          toast(`✓ Added "${added?.name || file}" to My Library`);
        }
        renderMusicLibraryModalList();
      } catch (err) {
        toast(err.message, true);
        impBtn.disabled = false;
        impBtn.textContent = '⬇ Add';
      }
      return;
    }
    const useBtn = e.target.closest('[data-muse]');
    if (useBtn && state.draft) {
      e.stopPropagation();
      const id = useBtn.dataset.muse;
      state.draft.settings.music.track = id;
      scheduleSave();
      if (activeStudioTool === 'music') openFlyout('music');
      const item = state.music.find((m) => m.id === id);
      toast(`✓ Applied: ${item?.name || id}`);
      pop.close();
      return;
    }
    const delBtn = e.target.closest('[data-mdel]');
    if (delBtn) {
      e.stopPropagation();
      const id = delBtn.dataset.mdel;
      if (!confirm('Delete this uploaded track?')) return;
      try {
        if (musicPreviewTrackId === id) stopMusicPreview();
        const r = await api(`/api/music/${encodeURIComponent(id)}`, { method: 'DELETE' });
        state.music = r.music || [];
        if (state.draft?.settings?.music?.track === id) {
          state.draft.settings.music.track = '';
          scheduleSave();
          if (activeStudioTool === 'music') openFlyout('music');
        }
        renderMusicLibraryModalList();
        toast('Track deleted');
      } catch (err) {
        toast(err.message, true);
      }
      return;
    }
    const card = e.target.closest('[data-mselect]');
    if (card && state.draft) {
      const id = card.dataset.mselect || '';
      state.draft.settings.music.track = id;
      scheduleSave();
      if (activeStudioTool === 'music') openFlyout('music');
      const item = state.music.find((m) => m.id === id);
      toast(id ? `✓ Applied: ${item?.name || id}` : 'Background music turned off');
      renderMusicLibraryModalList();
    }
  });
}

function wireStorageModal() {
  const btn = $('#storage-btn');
  const modal = $('#storage-modal');
  if (!btn || !modal) return;

  btn.addEventListener('click', () => {
    modal.showModal();
    loadStorageStats();
  });

  $('#sm-refresh-btn')?.addEventListener('click', () => {
    loadStorageStats();
    toast('Storage stats updated');
  });

  $('#sm-clean-orphans-btn')?.addEventListener('click', async () => {
    const cleanBtn = $('#sm-clean-orphans-btn');
    cleanBtn.disabled = true;
    cleanBtn.textContent = 'Cleaning…';
    try {
      const res = await post('/api/system/clean-orphans', {});
      toast(`🧹 Cleaned ${res.freedGb} GB of orphaned temp files!`);
      await loadStorageStats();
    } catch (err) {
      toast(err.message, true);
    } finally {
      cleanBtn.disabled = false;
      cleanBtn.textContent = '🧹 Clean Abandoned Temp Files';
    }
  });
}

// ---------- public landing page (no login required) ----------
let landingWired = false;
async function loadPublicCatalog() {
  const grid = $('#landing-plans-grid');
  if (!grid) return;
  try {
    const cat = await fetch('/api/public/catalog').then((r) => r.json());
    grid.innerHTML = (cat.plans || []).map((pl) => `
      <div class="plan-card ${pl.id === 'monthly' ? 'popular' : ''}">
        <div>
          ${pl.badge ? `<span class="plan-badge">${esc(pl.badge)}</span>` : ''}
          <div style="font-weight:800;font-size:15px">${esc(pl.name)}</div>
          <div style="margin:6px 0;font-size:20px"><strong>₹${pl.priceInr}</strong> <span style="font-size:11.5px;color:var(--soft)">/ ${pl.durationDays}d</span></div>
          <div style="font-size:12px;font-weight:700;color:#2563eb;margin-bottom:6px">${pl.credits.toLocaleString()} Rollover Credits</div>
          <ul style="margin:0;padding-left:16px;font-size:11.5px;color:var(--soft);line-height:1.45">
            ${(pl.features || []).map((f) => `<li>${esc(f)}</li>`).join('')}
          </ul>
        </div>
        <button type="button" class="primary" data-landing-plan="${esc(pl.id)}" style="margin:0;width:100%;padding:8px;font-size:12.5px">Start with ${esc(pl.name)}</button>
      </div>
    `).join('');
  } catch {}
}

function wirePublicLanding() {
  if (landingWired) return;
  landingWired = true;

  $('#landing-signin-btn')?.addEventListener('click', () => {
    setAuthMode('login');
    showAuthOverlay('');
  });
  for (const id of ['#landing-signup-btn', '#hero-get-started-btn', '#hero-trial-btn', '#landing-coupon-cta']) {
    $(id)?.addEventListener('click', () => {
      setAuthMode('register');
      showAuthOverlay('');
    });
  }
  $('#landing-plans-grid')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-landing-plan]')) {
      setAuthMode('register');
      showAuthOverlay('');
    }
  });

  // Interactive 9:16 Simulator
  const simPhone = $('#sim-phone');
  const simHook = $('#sim-hook');
  const simCap = $('#sim-cap');
  $('#landing-sim')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-sim]');
    if (!b || !simPhone || !simHook || !simCap) return;
    $$('#landing-sim [data-sim]').forEach((btn) => btn.classList.toggle('on', btn === b));
    const m = b.dataset.sim;
    simPhone.classList.toggle('zoomed', m === 'zoom');
    if (m === 'gold') {
      simHook.style.color = '#ffd23f';
      simHook.textContent = 'WHY 99% STAY BROKE';
      simCap.innerHTML = '<span style="color:#ffd23f">COMPOUND</span> HABITS WIN';
    } else if (m === 'neon') {
      simHook.style.color = '#00f3ff';
      simHook.textContent = 'AI WILL REPLACE THIS';
      simCap.innerHTML = '<span style="color:#00f3ff">ADAPT</span> BEFORE 2027';
    } else if (m === 'hindi') {
      simHook.style.color = '#00e5a3';
      simHook.textContent = 'सच या झूठ?';
      simCap.innerHTML = '<span style="color:#00e5a3">रोज़ 1%</span> बेहतर बनो';
    } else if (m === 'zoom') {
      simHook.style.color = '#ffd23f';
      simHook.textContent = 'DYNAMIC FRAMING 115%';
      simCap.innerHTML = '<span style="color:#ffd23f">ZERO REUSE</span> CONTENT RISK';
    }
  });

  // Interactive Credit Calculator
  const minsEl = $('#calc-mins');
  const clipsEl = $('#calc-clips');
  const updateCalc = () => {
    const mins = Number(minsEl?.value || 60);
    const clips = Number(clipsEl?.value || 5);
    const total = mins + Math.round(clips * 45 * 0.25);
    if ($('#calc-mins-val')) $('#calc-mins-val').textContent = String(mins);
    if ($('#calc-clips-val')) $('#calc-clips-val').textContent = String(clips);
    if ($('#calc-total-cr')) $('#calc-total-cr').textContent = `${total} Credits`;
    if ($('#calc-summary')) {
      const renderCr = Math.round(clips * 45 * 0.25);
      $('#calc-summary').textContent = total <= 300
        ? `${mins} cr analysis + ${renderCr} cr rendering · Covered by ₹39 WELCOME80 Trial (300 cr)!`
        : `${mins} cr analysis + ${renderCr} cr rendering · Recommended: Creator Monthly (1,200 cr)`;
    }
  };
  minsEl?.addEventListener('input', updateCalc);
  clipsEl?.addEventListener('input', updateCalc);
}

// ---------- separate admin portal & RBAC panel ----------
let adminWired = false;
let adminCache = null;

function renderAdminUsersTable() {
  const tbody = $('#adm-users-tbody');
  if (!tbody || !adminCache) return;
  const q = ($('#adm-user-search')?.value || '').trim().toLowerCase();
  const list = (adminCache.users || []).filter((u) => !q || `${u.name} ${u.email}`.toLowerCase().includes(q));
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--soft);padding:16px">No users match your search.</td></tr>';
    return;
  }
  tbody.innerHTML = list.map((u) => `
    <tr>
      <td>
        <strong>${esc(u.name || 'Unnamed')}</strong>
        <div style="font-size:11px;color:var(--soft)">${esc(u.email)}</div>
      </td>
      <td>
        <span class="status-pill ${u.role === 'admin' ? 'admin' : ''}">${esc(u.role)}</span>
        <span class="status-pill ${u.active !== false ? 'active' : 'disabled'}">${u.active !== false ? 'Active' : 'Suspended'}</span>
      </td>
      <td><strong>⚡ ${u.balance} cr</strong></td>
      <td>
        <div>${esc(u.planName || 'Free')}</div>
        ${u.planActive && u.planExpiresAt ? `<div style="font-size:10.5px;color:var(--soft)">Until ${new Date(u.planExpiresAt).toLocaleDateString()}</div>` : ''}
      </td>
      <td>${u.projectCount || 0} proj · ${u.clipCount || 0} clips</td>
      <td>
        <div style="display:flex;gap:4px;flex-wrap:wrap">
          <button type="button" class="ghost" data-adm-credit="${esc(u.id)}" data-adm-name="${esc(u.name)}" style="padding:3px 7px;font-size:11px">± Credits</button>
          ${u.role !== 'admin' || u.id !== state.auth?.user?.id ? `
            <button type="button" class="ghost" data-adm-toggle="${esc(u.id)}" data-adm-active="${u.active !== false ? '0' : '1'}" style="padding:3px 7px;font-size:11px">${u.active !== false ? 'Suspend' : 'Activate'}</button>
            <button type="button" class="ghost danger" data-adm-del-user="${esc(u.id)}" data-adm-name="${esc(u.name)}" style="padding:3px 7px;font-size:11px">Delete</button>
          ` : ''}
        </div>
      </td>
    </tr>
  `).join('');
}

function renderAdminOverview(data) {
  adminCache = data;
  const stats = data.stats || {};
  if ($('#adm-stats-grid')) {
    $('#adm-stats-grid').innerHTML = `
      <div class="admin-stat"><span>End Users</span><strong>${stats.totalUsers || 0} (${stats.activeUsers || 0} active)</strong></div>
      <div class="admin-stat"><span>Admins</span><strong>${stats.totalAdmins || 1}</strong></div>
      <div class="admin-stat"><span>Projects / Clips</span><strong>${stats.totalProjects || 0} / ${stats.totalClips || 0}</strong></div>
      <div class="admin-stat"><span>Razorpay Revenue</span><strong>₹${(stats.totalRevenueInr || 0).toLocaleString()}</strong></div>
      <div class="admin-stat"><span>Paid Orders</span><strong>${stats.totalOrdersPaid || 0}</strong></div>
      <div class="admin-stat"><span>Feedback Inbox</span><strong>${stats.newFeedback || 0} new (${stats.totalFeedback || 0} total)</strong></div>
    `;
  }
  renderAdminUsersTable();

  const cat = data.catalog || {};
  const plansBox = $('#adm-plans-list');
  if (plansBox) {
    const allItems = [...(cat.plans || []), ...(cat.topups || [])];
    plansBox.innerHTML = allItems.map((p) => `
      <div class="yt-box" style="margin:0;padding:10px 12px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <strong>${esc(p.name)}</strong>
          <span class="status-pill ${p.active !== false ? 'active' : 'disabled'}">${p.kind === 'topup' ? 'Top-Up' : 'Plan'}</span>
        </div>
        <div style="font-size:12.5px;margin:4px 0">₹${p.priceInr} · <strong>${p.credits} cr</strong> ${p.durationDays ? `· ${p.durationDays}d` : ''}</div>
        <div style="font-size:11px;color:var(--soft);margin-bottom:8px">ID: <code>${esc(p.id)}</code></div>
        <div style="display:flex;gap:6px">
          <button type="button" class="ghost" data-adm-edit-plan="${esc(p.id)}" style="padding:3px 8px;font-size:11px">Edit</button>
          <button type="button" class="ghost danger" data-adm-del-plan="${esc(p.id)}" style="padding:3px 8px;font-size:11px">Delete</button>
        </div>
      </div>
    `).join('');
  }

  const couponsBox = $('#adm-coupons-list');
  if (couponsBox) {
    const list = Object.values(cat.coupons || {});
    couponsBox.innerHTML = list.map((c) => `
      <div class="yt-box" style="margin:0;padding:10px 12px">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>🎟️ ${esc(c.code)}</strong>
          <span class="status-pill ${c.active !== false ? 'active' : 'disabled'}">${c.active !== false ? 'Active' : 'Off'}</span>
        </div>
        <div style="font-size:12.5px;margin:4px 0">${c.fixedInr > 0 ? `Fixed ₹${c.fixedInr}` : `${c.discountPct}% OFF`} · Plans: ${esc((c.plans || []).join(', '))}</div>
        <div style="font-size:11px;color:var(--soft);margin-bottom:8px">${esc(c.label)} ${c.oncePerUser ? '· 1x/user' : ''}</div>
        <div style="display:flex;gap:6px">
          <button type="button" class="ghost" data-adm-edit-coupon="${esc(c.code)}" style="padding:3px 8px;font-size:11px">Edit</button>
          <button type="button" class="ghost danger" data-adm-del-coupon="${esc(c.code)}" style="padding:3px 8px;font-size:11px">Delete</button>
        </div>
      </div>
    `).join('');
  }

  const adminsBox = $('#adm-admins-list');
  if (adminsBox) {
    const admins = (data.users || []).filter((u) => u.role === 'admin');
    adminsBox.innerHTML = `<div class="yt-box" style="margin:0;padding:10px 12px"><strong>Root Env Admin</strong> <span class="status-pill admin">admin</span> · <code>APP_PASSWORD</code></div>` +
      admins.map((a) => `
        <div class="yt-box" style="margin:0;padding:10px 12px;display:flex;justify-content:space-between;align-items:center">
          <div><strong>${esc(a.name)}</strong> (${esc(a.email)}) <span class="status-pill admin">admin</span></div>
          ${a.id !== state.auth?.user?.id ? `<button type="button" class="ghost danger" data-adm-del-user="${esc(a.id)}" data-adm-name="${esc(a.name)}" style="padding:3px 8px;font-size:11px">Remove</button>` : '<span class="note">Current Session</span>'}
        </div>
      `).join('');
  }

  const fbBox = $('#adm-feedback-list');
  if (fbBox) {
    const fbList = data.feedback || [];
    fbBox.innerHTML = fbList.length
      ? fbList.map((f) => `
          <div class="yt-box" style="margin:0;padding:12px 14px">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
              <div>
                <strong>${esc(f.subject)}</strong>
                <span class="status-pill ${esc(f.status)}">${esc(f.status)}</span>
                <span class="note" style="margin-left:6px">${esc(f.category)} · ${'⭐'.repeat(f.rating || 5)}</span>
              </div>
              <span class="note">${new Date(f.createdAt).toLocaleString()}</span>
            </div>
            <div style="font-size:13px;margin:6px 0">${esc(f.message)}</div>
            <div class="note" style="margin-bottom:8px">From: <strong>${esc(f.userName)}</strong> ${f.userEmail ? `(${esc(f.userEmail)})` : ''}</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              <select data-adm-fb-status="${esc(f.id)}" style="padding:4px 8px;font-size:12px">
                ${['new', 'reviewed', 'planned', 'resolved'].map((st) => `<option value="${st}" ${f.status === st ? 'selected' : ''}>${st}</option>`).join('')}
              </select>
              <input type="text" data-adm-fb-note="${esc(f.id)}" value="${esc(f.adminNote || '')}" placeholder="Reply / Admin note..." style="flex:1;min-width:180px;padding:4px 8px;font-size:12px;margin:0">
              <button type="button" class="primary" data-adm-fb-save="${esc(f.id)}" style="margin:0;padding:5px 10px;font-size:12px">Save</button>
              <button type="button" class="ghost danger" data-adm-fb-del="${esc(f.id)}" style="padding:5px 10px;font-size:12px">Delete</button>
            </div>
          </div>
        `).join('')
      : '<div class="note">No user feedback or suggestions received yet.</div>';
  }
}

async function openAdminPanelPage({ pushHistory = true } = {}) {
  const page = $('#admin-page-view');
  if (!page) return;
  try {
    const data = await api('/api/admin/overview');
    renderAdminOverview(data);
    showAdminPageView();
    if (pushHistory && window.location.pathname !== '/admin') {
      window.history.pushState({ view: 'admin' }, document.title, '/admin');
    } else if (window.location.hash) {
      window.history.replaceState({ view: 'admin' }, document.title, '/admin');
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    toast(err.message, true);
  }
}

function wireAdminPortal() {
  if (adminWired) return;
  adminWired = true;

  $('#open-admin-login-btn')?.addEventListener('click', () => {
    $('#admin-login-error').hidden = true;
    $('#admin-login-modal')?.showModal();
  });
  $('#admin-panel-btn')?.addEventListener('click', (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
    e.preventDefault();
    openAdminPanelPage();
  });
  $('#adm-refresh-btn')?.addEventListener('click', () => openAdminPanelPage({ pushHistory: false }));
  $('#adm-back-studio-btn')?.addEventListener('click', () => {
    hideLandingView();
    if (window.location.pathname === '/admin') {
      window.history.pushState({}, document.title, '/');
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  window.addEventListener('popstate', () => {
    const p = window.location.pathname;
    if (p === '/admin' && state.auth?.user?.role === 'admin') {
      openAdminPanelPage({ pushHistory: false });
    } else if (p === '/usage' || p === '/studio/usage') {
      openUsagePage({ pushHistory: false });
    } else if (p === '/library') {
      openLibraryPage({ pushHistory: false });
    } else if (p === '/posts') {
      openPostsPage({ pushHistory: false });
    } else if (p === '/feedback') {
      openFeedbackPage({ pushHistory: false });
    } else if (p === '/help') {
      openHelpPage({ pushHistory: false });
    } else if (state.auth?.authenticated || !state.auth?.authEnabled) {
      hideLandingView();
    } else {
      showLandingView();
    }
  });

  $('#admin-login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = ($('#admin-login-email')?.value || '').trim();
    const password = $('#admin-login-password')?.value || '';
    const errEl = $('#admin-login-error');
    const btn = $('#admin-login-submit');
    if (errEl) errEl.hidden = true;
    if (btn) { btn.disabled = true; btn.textContent = 'Verifying Admin…'; }
    try {
      const res = await post('/api/admin/login', { email, password });
      $('#admin-login-password').value = '';
      $('#admin-login-modal')?.close();
      hideAuthOverlay();
      if ($('#auth-logout-btn')) $('#auth-logout-btn').hidden = false;
      updateHeaderUser(res.user);
      if (window.location.pathname !== '/admin') {
        window.history.replaceState({ view: 'admin' }, document.title, '/admin');
      }
      if (!appBooted) await bootApp();
      else {
        state.config = await api('/api/config').catch(() => state.config);
        syncSettingsBrandLogoUI();
        await loadBillingStatus();
        await loadProjects();
        await openAdminPanelPage({ pushHistory: false });
      }
      toast(`🛡️ Welcome Admin (${res.user?.name || 'Admin'})`);
    } catch (err) {
      if (errEl) { errEl.hidden = false; errEl.textContent = err.message; }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Sign In to Admin Panel'; }
    }
  });

  const panel = $('#admin-page-view');
  if (!panel) return;

  $('#adm-tabs')?.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-admtab]');
    if (!b) return;
    const t = b.dataset.admtab;
    $$('#adm-tabs button').forEach((btn) => btn.classList.toggle('on', btn === b));
    for (const k of ['users', 'plans', 'coupons', 'admins', 'feedback', 'library']) {
      if ($(`#adm-pane-${k}`)) $(`#adm-pane-${k}`).hidden = k !== t;
    }
    if (t === 'library') loadAdminAllLibrary();
  });
  $('#adm-lib-back')?.addEventListener('click', () => {
    if ($('#adm-library-clips')) $('#adm-library-clips').hidden = true;
    if ($('#adm-library-list')) $('#adm-library-list').hidden = false;
  });

  $('#adm-user-search')?.addEventListener('input', renderAdminUsersTable);

  // Inject clean inline credit editor bar inside Users pane
  const paneUsers = $('#adm-pane-users');
  if (paneUsers && !$('#adm-credit-box')) {
    const box = document.createElement('form');
    box.id = 'adm-credit-box';
    box.className = 'yt-box';
    box.hidden = true;
    box.style.cssText = 'margin-bottom:10px;display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap';
    box.innerHTML = `
      <input type="hidden" id="adm-cr-uid">
      <div style="flex:1;min-width:140px"><strong id="adm-cr-title" style="font-size:12.5px">Adjust Credits</strong></div>
      <label style="margin:0;font-size:11.5px">Credits (+ add / - remove)<input type="number" id="adm-cr-delta" required value="100" style="width:120px;padding:5px 8px"></label>
      <label style="margin:0;font-size:11.5px">Plan Days (+optional)<input type="number" id="adm-cr-days" min="0" value="0" style="width:90px;padding:5px 8px"></label>
      <label style="margin:0;font-size:11.5px">Reason<input type="text" id="adm-cr-reason" placeholder="Admin adjustment" style="width:160px;padding:5px 8px"></label>
      <button type="submit" class="primary" style="margin:0;padding:6px 12px;font-size:12px">Apply</button>
      <button type="button" class="ghost" id="adm-cr-cancel" style="padding:6px 10px;font-size:12px">Cancel</button>
    `;
    paneUsers.insertBefore(box, paneUsers.firstChild.nextSibling);
    $('#adm-cr-cancel')?.addEventListener('click', () => { box.hidden = true; });
    box.addEventListener('submit', async (e) => {
      e.preventDefault();
      const uid = $('#adm-cr-uid').value;
      const delta = Number($('#adm-cr-delta').value);
      const grantPlanDays = Number($('#adm-cr-days').value || 0);
      const reason = $('#adm-cr-reason').value.trim();
      try {
        await post(`/api/admin/users/${uid}/credits`, { delta, grantPlanDays, reason });
        box.hidden = true;
        toast('Credits updated!');
        await openAdminPanelPage({ pushHistory: false });
      } catch (err) {
        toast(err.message, true);
      }
    });
  }

  panel.addEventListener('click', async (e) => {
    const crBtn = e.target.closest('[data-adm-credit]');
    if (crBtn) {
      const box = $('#adm-credit-box');
      if (box) {
        $('#adm-cr-uid').value = crBtn.dataset.admCredit;
        $('#adm-cr-title').textContent = `Adjust Credits: ${crBtn.dataset.admName || crBtn.dataset.admCredit}`;
        box.hidden = false;
      }
      return;
    }
    const togBtn = e.target.closest('[data-adm-toggle]');
    if (togBtn) {
      try {
        await post(`/api/admin/users/${togBtn.dataset.admToggle}/status`, { active: togBtn.dataset.admActive === '1' }, 'PATCH');
        toast('User status updated');
        await openAdminPanelPage({ pushHistory: false });
      } catch (err) { toast(err.message, true); }
      return;
    }
    const delUserBtn = e.target.closest('[data-adm-del-user]');
    if (delUserBtn) {
      if (!confirm(`Permanently delete "${delUserBtn.dataset.admName || delUserBtn.dataset.admDelUser}" and all their projects?`)) return;
      try {
        await api(`/api/admin/users/${delUserBtn.dataset.admDelUser}`, { method: 'DELETE' });
        toast('User deleted');
        await openAdminPanelPage({ pushHistory: false });
      } catch (err) { toast(err.message, true); }
      return;
    }
    const editPlanBtn = e.target.closest('[data-adm-edit-plan]');
    if (editPlanBtn && adminCache?.catalog) {
      const all = [...(adminCache.catalog.plans || []), ...(adminCache.catalog.topups || [])];
      const pl = all.find((x) => x.id === editPlanBtn.dataset.admEditPlan);
      if (pl) {
        $('#adm-p-kind').value = pl.kind || 'plan';
        $('#adm-p-id').value = pl.id;
        $('#adm-p-name').value = pl.name;
        $('#adm-p-price').value = pl.priceInr;
        $('#adm-p-credits').value = pl.credits;
        $('#adm-p-days').value = pl.durationDays || 30;
        $('#adm-p-badge').value = pl.badge || pl.rateNote || '';
        $('#adm-p-active').checked = pl.active !== false;
      }
      return;
    }
    const delPlanBtn = e.target.closest('[data-adm-del-plan]');
    if (delPlanBtn) {
      if (!confirm(`Delete plan "${delPlanBtn.dataset.admDelPlan}"?`)) return;
      try {
        await api(`/api/admin/plans/${delPlanBtn.dataset.admDelPlan}`, { method: 'DELETE' });
        toast('Plan deleted');
        await openAdminPanelPage({ pushHistory: false });
      } catch (err) { toast(err.message, true); }
      return;
    }
    const editCpBtn = e.target.closest('[data-adm-edit-coupon]');
    if (editCpBtn && adminCache?.catalog?.coupons) {
      const cp = adminCache.catalog.coupons[editCpBtn.dataset.admEditCoupon];
      if (cp) {
        $('#adm-c-code').value = cp.code;
        $('#adm-c-pct').value = cp.discountPct || 0;
        $('#adm-c-fixed').value = cp.fixedInr || 0;
        $('#adm-c-plans').value = (cp.plans || []).join(',');
        $('#adm-c-label').value = cp.label || '';
        $('#adm-c-once').checked = Boolean(cp.oncePerUser);
        $('#adm-c-active').checked = cp.active !== false;
      }
      return;
    }
    const delCpBtn = e.target.closest('[data-adm-del-coupon]');
    if (delCpBtn) {
      if (!confirm(`Delete coupon "${delCpBtn.dataset.admDelCoupon}"?`)) return;
      try {
        await api(`/api/admin/coupons/${delCpBtn.dataset.admDelCoupon}`, { method: 'DELETE' });
        toast('Coupon deleted');
        await openAdminPanelPage({ pushHistory: false });
      } catch (err) { toast(err.message, true); }
      return;
    }
    const saveFbBtn = e.target.closest('[data-adm-fb-save]');
    if (saveFbBtn) {
      const fbId = saveFbBtn.dataset.admFbSave;
      const st = panel.querySelector(`[data-adm-fb-status="${fbId}"]`)?.value || 'reviewed';
      const note = panel.querySelector(`[data-adm-fb-note="${fbId}"]`)?.value || '';
      try {
        await post(`/api/admin/feedback/${fbId}`, { status: st, adminNote: note }, 'PATCH');
        toast('Feedback updated!');
        await openAdminPanelPage({ pushHistory: false });
      } catch (err) { toast(err.message, true); }
      return;
    }
    const openLibBtn = e.target.closest('[data-adm-open-lib]');
    if (openLibBtn) {
      openAdminLibraryProject(openLibBtn.dataset.admOpenLib);
      return;
    }
    const delFbBtn = e.target.closest('[data-adm-fb-del]');
    if (delFbBtn) {
      if (!confirm('Delete this feedback entry?')) return;
      try {
        await api(`/api/admin/feedback/${delFbBtn.dataset.admFbDel}`, { method: 'DELETE' });
        toast('Feedback removed');
        await openAdminPanelPage({ pushHistory: false });
      } catch (err) { toast(err.message, true); }
    }
  });

  $('#adm-plan-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await post('/api/admin/plans', {
        kind: $('#adm-p-kind').value,
        id: $('#adm-p-id').value.trim(),
        name: $('#adm-p-name').value.trim(),
        priceInr: Number($('#adm-p-price').value),
        credits: Number($('#adm-p-credits').value),
        durationDays: Number($('#adm-p-days').value || 30),
        badge: $('#adm-p-badge').value.trim(),
        rateNote: $('#adm-p-badge').value.trim(),
        active: $('#adm-p-active').checked,
      });
      toast('Plan saved!');
      await openAdminPanelPage({ pushHistory: false });
    } catch (err) { toast(err.message, true); }
  });

  $('#adm-coupon-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await post('/api/admin/coupons', {
        code: $('#adm-c-code').value.trim().toUpperCase(),
        discountPct: Number($('#adm-c-pct').value || 0),
        fixedInr: Number($('#adm-c-fixed').value || 0),
        plans: $('#adm-c-plans').value,
        label: $('#adm-c-label').value.trim(),
        oncePerUser: $('#adm-c-once').checked,
        active: $('#adm-c-active').checked,
      });
      toast('Coupon saved!');
      await openAdminPanelPage({ pushHistory: false });
    } catch (err) { toast(err.message, true); }
  });

  $('#adm-create-admin-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await post('/api/admin/admins', {
        name: $('#adm-new-name').value.trim(),
        email: $('#adm-new-email').value.trim(),
        password: $('#adm-new-pass').value,
      });
      $('#adm-create-admin-form').reset();
      toast('🛡️ New Admin created!');
      await openAdminPanelPage({ pushHistory: false });
    } catch (err) { toast(err.message, true); }
  });
}

async function loadAdminAllLibrary() {
  const listEl = $('#adm-library-list');
  const clipsWrap = $('#adm-library-clips');
  if (!listEl) return;
  if (clipsWrap) clipsWrap.hidden = true;
  listEl.hidden = false;
  listEl.innerHTML = '<div class="note">Loading projects…</div>';
  try {
    const res = await api('/api/admin/library');
    const items = res.items || [];
    listEl.innerHTML = items.length
      ? items.map((p) => `
          <button type="button" class="yt-box" data-adm-open-lib="${esc(p.id)}" style="margin:0;padding:10px 14px;width:100%;text-align:left;cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:10px">
            <div>
              <strong>🎬 ${esc(p.title)}</strong>
              <div class="note" style="margin:2px 0 0">${esc(p.ownerName)}${p.ownerEmail ? ` (${esc(p.ownerEmail)})` : ''} · ${new Date(p.createdAt || Date.now()).toLocaleDateString()}</div>
            </div>
            <span class="status-pill active">${p.readyCount}/${p.clipCount} clips →</span>
          </button>
        `).join('')
      : '<div class="note">No projects found across users yet.</div>';
  } catch (err) {
    listEl.innerHTML = `<div class="err">${esc(err.message)}</div>`;
  }
}

async function openAdminLibraryProject(pid) {
  const listEl = $('#adm-library-list');
  const clipsWrap = $('#adm-library-clips');
  const grid = $('#adm-lib-clips-grid');
  if (!clipsWrap || !grid) return;
  try {
    const res = await api(`/api/admin/library/${pid}`);
    if ($('#adm-lib-proj-title')) $('#adm-lib-proj-title').textContent = `🎬 ${res.project?.title || 'Project'} (${(res.clips || []).length} clips)`;
    grid.innerHTML = (res.clips || []).length
      ? res.clips.map((c) => `
          <article class="clip">
            <div class="th" style="cursor:default">
              ${c.thumbUrl ? `<img src="${esc(c.thumbUrl)}" alt="">` : ''}
              <span class="score">${Math.round(c.score || 80)}</span>
              <span class="state ${c.status === 'ready' ? 'ok' : ''}">${c.youtube?.videoId ? 'YouTube' : esc(c.status)}</span>
            </div>
            <div class="body">
              <h3>${esc(c.title || 'Untitled Short')}</h3>
              <div class="acts" style="margin-top:auto">
                ${c.videoUrl ? `<a class="ghost" href="${esc(c.videoUrl)}" target="_blank" rel="noreferrer">Preview</a><a class="ghost" href="${esc(c.videoUrl)}?download=1" download>Download</a>` : '<span class="note">Not rendered yet</span>'}
              </div>
            </div>
          </article>
        `).join('')
      : '<p class="empty">No generated clips in this project.</p>';
    if (listEl) listEl.hidden = true;
    clipsWrap.hidden = false;
  } catch (err) {
    toast(err.message, true);
  }
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || $('#editor').hidden || $('#react-pop')?.open || $('#yt-modal')?.open || $('#yt-upload-modal')?.open || $('#yt-cookies-modal')?.open || $('#storage-modal')?.open || $('#music-library-modal')?.open || $('#mobile-export-modal')?.open || $('#settings-modal')?.open) return;
  $('#ed-close').click();
});
init().catch((e) => toast(e.message, true));

