'use strict';

/**
 * @fileoverview Main logic for the Extension Popup (Dashboard & Settings).
 * Handles platform switching, data rendering from local storage, and configuration management.
 */

/* ================================================================
   PLATFORM CONFIG — add new platforms here only.
   Every other part of the code reads from this object.
================================================================ */
const ALLOWED_PLATFORM_HOSTS = {
  leetcode: ['leetcode.com', 'www.leetcode.com'],
  gfg: ['geeksforgeeks.org', 'www.geeksforgeeks.org', 'practice.geeksforgeeks.org']
};

function sanitizePlatformUrl(rawUrl, platform) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const allowedHosts = ALLOWED_PLATFORM_HOSTS[platform];
  if (!allowedHosts) return '';
  const baseOrigin = platform === 'leetcode'
    ? 'https://leetcode.com'
    : 'https://www.geeksforgeeks.org';
  try {
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.startsWith('//')) return '';
    const parsed = trimmed.startsWith('/') ? new URL(trimmed, baseOrigin) : new URL(trimmed);
    if (parsed.protocol !== 'https:') return '';
    const host = parsed.hostname.toLowerCase();
    return allowedHosts.includes(host) ? parsed.toString() : '';
  } catch (e) {
    return '';
  }
}

function isValidRepoPath(repo) {
  if (!repo || typeof repo !== 'string') return false;
  const parts = repo.split('/');
  if (parts.length !== 2) return false;
  const [owner, name] = parts;
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(owner)) return false;
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(name)) return false;
  if (name === '.' || name === '..') return false;
  return true;
}

const PLATFORMS = {
  leetcode: {
    id:         'leetcode',
    label:      'LeetCode',
    emoji:      '🟡',
    prefix:     'leetcode_',
    rankClass:  'lc-rank',
    rankKey:    'ranking',
    solveUrl:   (q) => sanitizePlatformUrl(q.link, 'leetcode')
                  || `https://leetcode.com/problems/${encodeURIComponent(q.titleSlug || '')}/`,
  },
  gfg: {
    id:         'gfg',
    label:      'GFG',
    emoji:      '🟢',
    prefix:     'gfg_',
    rankClass:  'gfg-rank',
    rankKey:    'rank',
    solveUrl:   (q) => sanitizePlatformUrl(q.link, 'gfg')
                  || `https://www.geeksforgeeks.org/problems/${encodeURIComponent(q.titleSlug || '')}/1`,
  },
};

/* ================================================================
   STATE
================================================================ */
let activePlatform      = 'leetcode';
let countdownTimer      = null;
let statusHideTimer     = null;
let refreshCooldownInt  = null;
let initialSettingsSnap = null;
let hasStoredToken      = false;
let dashboardRequestGen = 0;
let backlogRequestGen   = 0;
let statusRequestGen    = 0;
let tabsRequestGen      = 0;

/* ================================================================
   UTILITIES
================================================================ */
function getActiveDateString(platform = 'leetcode') {
  const d = new Date();
  if (platform === 'leetcode') {
    return d.toISOString().split('T')[0]; // UTC date
  }
  // GFG (IST date)
  const utcTime = d.getTime() + (d.getTimezoneOffset() * 60000);
  const istTime = new Date(utcTime + (330 * 60000)); // +5:30
  const yyyy = istTime.getFullYear();
  const mm   = String(istTime.getMonth() + 1).padStart(2, '0');
  const dd   = String(istTime.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function formatCountdown(ms) {
  if (ms <= 0) return '00:00:00';
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function nextReset(platform) {
  const now = new Date();
  if (platform === 'leetcode') {
    const next = new Date(Date.UTC(
      now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()
    ));
    if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
    return next;
  }
  const next = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 18, 30
  ));
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function cleanRepoInput(raw) {
  return (raw || '').trim()
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\.git$/i, '')
    .replace(/\/$/, '');
}

/* ================================================================
   THEME SYSTEM
================================================================ */
function initTheme() {
  chrome.storage.local.get(['theme'], ({ theme }) => {
    const activeTheme = theme || 'light';
    document.body.className = `theme-${activeTheme}`;
  });

  const btn = document.getElementById('theme-toggle-btn');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const isDark = document.body.classList.contains('theme-dark');
    const nextTheme = isDark ? 'light' : 'dark';
    document.body.className = `theme-${nextTheme}`;
    chrome.storage.local.set({ theme: nextTheme });
  });
}

/* ================================================================
   VIEW SWITCHING
================================================================ */
function showView(id) {
  document.querySelectorAll('.view').forEach(v => {
    v.style.display = 'none';
    v.classList.remove('visible');
  });
  const el = document.getElementById(id);
  if (el) {
    el.style.display = 'block';
    void el.offsetWidth;
    el.classList.add('visible');
  }
  window.scrollTo({ top: 0 });
}

function showDashboard() {
  showView('dashboard-view');
  setTimeout(updateTabHighlight, 0);
}

function showSettings() {
  buildPlatformCards();
  loadSettingsValues();
  clearFieldErrors();
  showView('settings-view');
}

/* ================================================================
   PLATFORM TABS — built dynamically from PLATFORMS config
================================================================ */
function updateTabHighlight() {
  const activeTab = document.querySelector('.tab-btn.active');
  const highlight = document.getElementById('tab-highlight');
  if (!activeTab || !highlight) return;

  highlight.style.width     = `${activeTab.offsetWidth}px`;
  highlight.style.transform = `translateX(${activeTab.offsetLeft}px)`;
}

function selectPlatformTab(container, platformId) {
  activePlatform = platformId;
  container.querySelectorAll('.tab-btn').forEach(b => {
    const isSelected = b.dataset.platform === platformId;
    b.classList.toggle('active', isSelected);
    b.setAttribute('aria-selected', String(isSelected));
    b.setAttribute('tabindex', isSelected ? '0' : '-1');
  });
  updateRankBadge();
  restartCountdown();
  loadDashboard(false);
  updateTabHighlight();
}

function buildTabs(onReady) {
  const container  = document.getElementById('platform-tabs');
  const mainGrid   = document.getElementById('main-grid');
  const emptyState = document.getElementById('empty-platforms-state');
  const rankBadge  = document.getElementById('rank-badge');

  if (!container) {
    if (onReady) onReady();
    return;
  }
  const reqGen = ++tabsRequestGen;

  chrome.storage.local.get(['enabledPlatforms'], (data) => {
    if (reqGen !== tabsRequestGen || chrome.runtime.lastError) return;
    container.textContent = '';
    const enabledList  = data.enabledPlatforms || Object.keys(PLATFORMS);
    const enabledPlats = Object.values(PLATFORMS).filter(cfg => enabledList.includes(cfg.id));

    if (enabledPlats.length === 0) {
      container.style.display = 'none';
      if (mainGrid) mainGrid.style.display = 'none';
      if (emptyState) emptyState.style.display = 'flex';
      if (rankBadge) rankBadge.style.display = 'none';
      if (onReady) onReady(false);
      return;
    }

    container.style.display = 'flex';
    if (mainGrid) mainGrid.style.display = 'grid';
    if (emptyState) emptyState.style.display = 'none';
    if (rankBadge) rankBadge.style.display = 'flex';

    if (!enabledList.includes(activePlatform)) {
      activePlatform = enabledPlats[0].id;
    }

    // Add sliding highlight
    const highlight = document.createElement('div');
    highlight.className = 'tab-highlight';
    highlight.id        = 'tab-highlight';
    highlight.setAttribute('aria-hidden', 'true');
    container.appendChild(highlight);

    enabledPlats.forEach((cfg, index) => {
      const isSelected = cfg.id === activePlatform;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tab-btn' + (isSelected ? ' active' : '');
      btn.dataset.platform = cfg.id;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(isSelected));
      btn.setAttribute('tabindex', isSelected ? '0' : '-1');
      btn.textContent = cfg.label;

      btn.addEventListener('click', () => {
        selectPlatformTab(container, cfg.id);
      });

      btn.addEventListener('keydown', (e) => {
        const tabs = Array.from(container.querySelectorAll('.tab-btn'));
        let nextIndex = index;
        if (e.key === 'ArrowRight') {
          nextIndex = (index + 1) % tabs.length;
        } else if (e.key === 'ArrowLeft') {
          nextIndex = (index - 1 + tabs.length) % tabs.length;
        } else if (e.key === 'Home') {
          nextIndex = 0;
        } else if (e.key === 'End') {
          nextIndex = tabs.length - 1;
        } else {
          return;
        }
        e.preventDefault();
        const nextTab = tabs[nextIndex];
        if (nextTab) {
          nextTab.focus();
          selectPlatformTab(container, nextTab.dataset.platform);
        }
      });

      container.appendChild(btn);
    });

    setTimeout(updateTabHighlight, 0);
    if (onReady) onReady(true);
  });
}

/* ================================================================
   RANK BADGE
================================================================ */
function updateRankBadge() {
  const badge = document.getElementById('rank-badge');
  const valEl = document.getElementById('rank-val');
  if (!badge || !valEl) return;

  const targetPlatform = activePlatform;
  const cfg = PLATFORMS[targetPlatform];
  if (!cfg) return;
  badge.className = `rank-badge ${cfg.rankClass}`;

  const key = `${cfg.prefix}solvedStats`;

  chrome.storage.local.get([key], (data) => {
    if (activePlatform !== targetPlatform) return;
    const stats   = data[key] || null;
    const rank    = stats ? (stats[cfg.rankKey] || stats.rank || stats.ranking) : null;
    const emojiEl = document.getElementById('rank-emoji');

    if (targetPlatform === 'gfg') {
      const score = stats ? (stats.score || 0) : 0;
      valEl.textContent = score ? Number(score).toLocaleString() : '—';
      valEl.title = 'GFG Score';
      if (emojiEl) emojiEl.textContent = '⭐';
      badge.title = 'GeeksforGeeks Score';
    } else {
      valEl.textContent = rank ? Number(rank).toLocaleString() : '—';
      valEl.title = 'Global Rank';
      if (emojiEl) emojiEl.textContent = '🏆';
      badge.title = 'Global Rank';
    }
  });
}

/* ================================================================
   LEFT COLUMN — Daily Challenge
================================================================ */
function renderChallenge(dailyQuestion, completedDates) {
  const card     = document.getElementById('chal-card');
  const diffEl   = document.getElementById('chal-diff');
  const dateEl   = document.getElementById('chal-date');
  const titleEl  = document.getElementById('chal-title');
  const solveBtn = document.getElementById('solve-btn');
  if (!card) return;

  if (!dailyQuestion || !dailyQuestion.title) {
    if (diffEl)  { diffEl.textContent = '—'; diffEl.className = 'diff-badge'; }
    if (dateEl)  dateEl.textContent  = '—';
    if (titleEl) titleEl.textContent = 'No challenge available';
    if (solveBtn) solveBtn.style.display = 'none';
    return;
  }

  if (solveBtn) solveBtn.style.display = '';

  const diff = (dailyQuestion.difficulty || 'Medium').toLowerCase();
  if (diffEl) {
    diffEl.textContent = dailyQuestion.difficulty || '—';
    diffEl.className   = `diff-badge ${diff}`;
  }

  if (dateEl) {
    const d = dailyQuestion.date
      ? new Date(dailyQuestion.date + 'T00:00:00')
      : new Date();
    dateEl.textContent = d.toLocaleDateString('en-IN', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  if (titleEl) titleEl.textContent = dailyQuestion.title;

  const today       = dailyQuestion.date || getActiveDateString(activePlatform);
  const isCompleted = Array.isArray(completedDates) && completedDates.includes(today);

  if (isCompleted) {
    card.classList.add('completed');
    if (solveBtn) {
      solveBtn.textContent = 'Solved ✓';
      solveBtn.className   = 'solve-btn solved';
      solveBtn.onclick     = null;
    }
  } else {
    card.classList.remove('completed');
    if (solveBtn) {
      solveBtn.textContent = 'Solve →';
      solveBtn.className   = 'solve-btn';
      solveBtn.onclick     = () => {
        const cfg = PLATFORMS[activePlatform];
        chrome.tabs.create({ url: cfg.solveUrl(dailyQuestion) });
      };
    }
  }
}

/* ================================================================
   RIGHT COLUMN — Stats & Segmented Progress Bar
================================================================ */
function renderStats(solvedStats) {
  const totalEl = document.getElementById('stat-total');
  if (totalEl) {
    totalEl.textContent = solvedStats?.total ?? '—';
    totalEl.title = solvedStats?.isEstimate
      ? 'Estimated locally — add your handle in Settings for exact profile sync'
      : '';
  }

  const diffList = document.getElementById('diff-list');
  const diffBar  = document.getElementById('diff-bar');
  if (!diffList) return;
  diffList.textContent = '';
  if (diffBar) diffBar.textContent = '';

  const categories = [];
  if (activePlatform === 'gfg') {
    categories.push({ id: 'basic', label: 'Basic', css: 'basic' });
  }
  categories.push({ id: 'easy',   label: 'Easy', css: 'easy'   });
  categories.push({ id: 'medium', label: 'Med',  css: 'medium' });
  categories.push({ id: 'hard',   label: 'Hard', css: 'hard'   });

  const sumForBar = categories.reduce((acc, cat) => acc + (Number(solvedStats?.[cat.id]) || 0), 0);

  categories.forEach(cat => {
    const count = Number(solvedStats?.[cat.id]) || 0;

    if (diffBar && sumForBar > 0 && count > 0) {
      const seg = document.createElement('div');
      seg.className = `diff-seg ${cat.css}`;
      seg.style.width = `${(count / sumForBar) * 100}%`;
      diffBar.appendChild(seg);
    }

    const row = document.createElement('div');
    row.className = 'diff-row';

    const dot = document.createElement('span');
    dot.className = `diff-dot ${cat.css}`;
    dot.setAttribute('aria-hidden', 'true');

    const name = document.createElement('span');
    name.className = 'diff-name';
    name.textContent = cat.label;

    const val = document.createElement('span');
    val.className = 'diff-val';
    val.id = `stat-${cat.id}`;
    val.textContent = solvedStats ? (solvedStats[cat.id] ?? '—') : '—';

    row.appendChild(dot);
    row.appendChild(name);
    row.appendChild(val);
    diffList.appendChild(row);
  });
}

function showSyncError() {
  const el = document.getElementById('countdown-text');
  if (!el) return;
  if (countdownTimer) clearInterval(countdownTimer);
  el.textContent = 'Sync Failed: Check connection ⚠️';
  el.style.color = 'var(--hard)';
  setTimeout(() => {
    el.style.color = '';
    restartCountdown();
  }, 3000);
}

/* ================================================================
   COUNTDOWN
================================================================ */
function restartCountdown() {
  if (countdownTimer) clearInterval(countdownTimer);
  const el = document.getElementById('countdown-text');
  if (!el) return;
  const tick = () => {
    const next = nextReset(activePlatform);
    if (!next) { el.textContent = 'Next challenge in —'; return; }
    el.textContent = `Next challenge in ${formatCountdown(next - Date.now())}`;
  };
  tick();
  countdownTimer = setInterval(tick, 1000);
}

/* ================================================================
   GITHUB PUSH TOGGLE & STATUS
================================================================ */
function updateGitHubStatus() {
  const dot     = document.getElementById('gh-status-dot');
  const repoSub = document.getElementById('gh-repo-sub');
  if (!dot) return;

  const reqGen = ++statusRequestGen;

  chrome.storage.local.get(
    ['githubToken', 'githubRepo', 'githubEnabled', 'readmeSyncStatus'],
    ({ githubToken, githubRepo, githubEnabled, readmeSyncStatus }) => {
      if (reqGen !== statusRequestGen || chrome.runtime.lastError) return;
      const hasToken  = !!(githubToken && githubToken.trim().length > 0);
      const cleanRepo = cleanRepoInput(githubRepo);
      const hasRepo   = cleanRepo.length > 0;

      if (githubEnabled && hasToken && hasRepo) {
        if (readmeSyncStatus && readmeSyncStatus.status === 'failed') {
          const reason = readmeSyncStatus.error?.message || readmeSyncStatus.error?.reason || 'README update failed';
          dot.className = 'status-pulse warning';
          dot.title = `Solutions synced, but README update failed: ${reason}`;
          dot.setAttribute('aria-label', `GitHub Connected — README update failed: ${reason}`);
        } else {
          dot.className = 'status-pulse connected';
          dot.title = 'GitHub Connected & Active';
          dot.setAttribute('aria-label', 'GitHub Connected and Active');
        }
      } else if (hasToken || hasRepo) {
        dot.className = 'status-pulse warning';
        dot.title = 'Configuration Incomplete / Disabled';
        dot.setAttribute('aria-label', 'GitHub Configuration Incomplete or Disabled');
      } else {
        dot.className = 'status-pulse';
        dot.title = 'GitHub Sync Not Configured';
        dot.setAttribute('aria-label', 'GitHub Sync Not Configured');
      }

      if (repoSub) {
        if (hasRepo) {
          repoSub.textContent = cleanRepo;
          repoSub.title = cleanRepo;
          repoSub.style.display = 'block';
        } else {
          repoSub.textContent = '';
          repoSub.style.display = 'none';
        }
      }
    }
  );
}

function initPushToggle() {
  const toggle  = document.getElementById('push-toggle');
  const hint    = document.getElementById('no-gh-hint');
  const hintBtn = document.getElementById('no-gh-link');

  if (hintBtn) hintBtn.addEventListener('click', showSettings);

  chrome.storage.local.get(['githubEnabled', 'githubToken', 'githubRepo'], ({ githubEnabled, githubToken, githubRepo }) => {
    const isConfigured = !!(githubToken && githubToken.trim() && githubRepo && githubRepo.trim());
    if (toggle) toggle.checked = !!(githubEnabled && isConfigured);
    if (hint)   hint.style.display = (githubEnabled && !isConfigured) ? 'block' : 'none';
    updateGitHubStatus();
  });

  if (!toggle) return;
  toggle.addEventListener('change', () => {
    const want = toggle.checked;
    chrome.storage.local.get(['githubToken', 'githubRepo'], ({ githubToken, githubRepo }) => {
      const isConfigured = !!(githubToken && githubToken.trim() && githubRepo && githubRepo.trim());
      if (want && !isConfigured) {
        toggle.checked = false;
        if (hint) hint.style.display = 'block';
        updateGitHubStatus();
        return;
      }
      chrome.storage.local.set({ githubEnabled: want }, () => {
        if (chrome.runtime.lastError) {
          toggle.checked = !want;
          showSyncError('Failed to save GitHub toggle.');
          return;
        }
        updateGitHubStatus();
        if (want) {
          chrome.runtime.sendMessage({ type: 'FORCE_RUN_QUEUE' }, () => {
            void chrome.runtime.lastError;
          });
        }
      });
      if (hint) hint.style.display = 'none';
    });
  });
}

/* ================================================================
   BACKLOG SYNC
================================================================ */
function updateBacklogPanel() {
  const panel = document.getElementById('backlog-sync-panel');
  const text  = document.getElementById('sync-backlog-text');
  const btn   = document.getElementById('sync-backlog-btn');
  if (!panel || !text || !btn) return;

  const reqGen = ++backlogRequestGen;

  chrome.storage.local.get(['syncQueue'], (data) => {
    if (reqGen !== backlogRequestGen || chrome.runtime.lastError) return;
    const queue = data.syncQueue || [];
    const pendingCount = queue.filter(item =>
      item.status === 'pending' || (item.status === 'failed' && item.retryable)
    ).length;
    const retryableFailedCount = queue.filter(item =>
      item.status === 'failed' && !item.retryable && item.error?.reason !== 'INVALID_PATH'
    ).length;
    const invalidPathCount = queue.filter(item =>
      item.status === 'failed' && item.error?.reason === 'INVALID_PATH'
    ).length;

    if (pendingCount > 0 || retryableFailedCount > 0) {
      panel.style.display = 'flex';
      btn.dataset.hasFailed = retryableFailedCount > 0 ? 'true' : 'false';
      if (retryableFailedCount > 0 && pendingCount > 0) {
        text.textContent = `Retry ${retryableFailedCount} Failed & Sync ${pendingCount} Pending`;
      } else if (retryableFailedCount > 0) {
        text.textContent = `Retry ${retryableFailedCount} Failed Solution${retryableFailedCount > 1 ? 's' : ''}`;
      } else {
        text.textContent = `Sync ${pendingCount} Backlog Solution${pendingCount > 1 ? 's' : ''}`;
      }
      btn.disabled = false;
    } else if (invalidPathCount > 0) {
      panel.style.display = 'flex';
      btn.dataset.hasFailed = 'false';
      text.textContent = `${invalidPathCount} Solution${invalidPathCount > 1 ? 's Have' : ' Has'} Invalid Path (Re-submit)`;
      btn.disabled = true;
    } else {
      btn.dataset.hasFailed = 'false';
      panel.style.display = 'none';
    }
  });
}

function initBacklogSync() {
  const btn  = document.getElementById('sync-backlog-btn');
  const text = document.getElementById('sync-backlog-text');
  if (!btn || !text) return;

  btn.addEventListener('click', () => {
    btn.disabled = true;
    const hasFailed = btn.dataset.hasFailed === 'true';
    text.textContent = hasFailed ? 'Retrying Failed...' : 'Syncing Backlog...';

    const messageType = hasFailed ? 'RETRY_FAILED_QUEUE' : 'FORCE_RUN_QUEUE';
    chrome.runtime.sendMessage({ type: messageType }, () => {
      setTimeout(() => {
        updateBacklogPanel();
        loadDashboard(false);
      }, 1500);
    });
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes.syncQueue) {
      updateBacklogPanel();
    }
    if (changes.readmeSyncStatus) {
      updateGitHubStatus();
    }
  });
}

/* ================================================================
   LOAD DASHBOARD DATA
================================================================ */
function setDashboardLoading(isLoading) {
  const elements = [
    document.getElementById('chal-diff'),
    document.getElementById('chal-date'),
    document.getElementById('chal-title'),
    document.getElementById('stat-total'),
    document.getElementById('solve-btn')
  ];
  document.querySelectorAll('.diff-val').forEach(el => elements.push(el));

  elements.forEach(el => {
    if (!el) return;
    el.classList.toggle('skeleton', isLoading);
  });
}

function loadDashboard(forceRefresh = false) {
  const targetPlatform = activePlatform;
  const reqGen = ++dashboardRequestGen;
  const cfg = PLATFORMS[targetPlatform];
  if (!cfg) return;
  const prefix = cfg.prefix;

  const completedKey  = `${prefix}completedDates`;
  const statsKey      = `${prefix}solvedStats`;
  const dailyQuestKey = `${prefix}dailyQuestion`;

  setDashboardLoading(true);

  function renderFromStorage(callback) {
    chrome.storage.local.get([completedKey, statsKey, dailyQuestKey], (data) => {
      if (reqGen !== dashboardRequestGen || activePlatform !== targetPlatform || chrome.runtime.lastError) return;
      const completedDates = data[completedKey] || [];
      const solvedStats    = data[statsKey]     || null;
      const dailyQuestion  = data[dailyQuestKey] || null;

      renderChallenge(dailyQuestion, completedDates);
      renderStats(solvedStats);
      updateRankBadge();
      updateBacklogPanel();

      if (solvedStats && dailyQuestion) {
        setDashboardLoading(false);
      }
      if (callback) callback();
    });
  }

  renderFromStorage(() => {
    const msgType = forceRefresh ? 'FORCE_REFRESH_DAILY' : 'GET_DASHBOARD_DATA';
    chrome.runtime.sendMessage({ type: msgType, platform: targetPlatform }, (res) => {
      if (reqGen !== dashboardRequestGen || activePlatform !== targetPlatform) return;
      if (chrome.runtime.lastError) {
        console.warn('[CommitDSA] Background msg error:', chrome.runtime.lastError.message);
        setDashboardLoading(false);
        return;
      }
      if (res && res.error && forceRefresh) {
        showSyncError(res.error);
      }
      renderFromStorage(() => {
        setDashboardLoading(false);
      });
    });
  });
}

/* ================================================================
   SETTINGS — Platform Cards (auto-saved on toggle)
================================================================ */
function showSettingsStatus(message, type = 'success') {
  const stat = document.getElementById('settings-status');
  if (!stat) return;
  if (statusHideTimer) clearTimeout(statusHideTimer);
  stat.textContent = message;
  stat.className   = `status-msg ${type}`;
  stat.style.display = 'block';
  statusHideTimer = setTimeout(() => {
    stat.style.display = 'none';
  }, 3000);
}

function persistEnabledPlatforms() {
  const enabledPlatforms = [];
  Object.values(PLATFORMS).forEach(cfg => {
    const pToggle = document.getElementById(`plat-toggle-${cfg.id}`);
    if (pToggle && pToggle.checked) {
      enabledPlatforms.push(cfg.id);
    }
  });

  chrome.storage.local.set({ enabledPlatforms }, () => {
    if (chrome.runtime.lastError) {
      showSettingsStatus(`Failed to update platforms: ${chrome.runtime.lastError.message}`, 'error');
      return;
    }
    buildTabs();
    showSettingsStatus('Platforms updated', 'success');
  });
}

function buildPlatformCards() {
  const container = document.getElementById('platform-cards-container');
  if (!container) return;
  container.textContent = '';

  chrome.storage.local.get(['enabledPlatforms'], (data) => {
    const enabledList = data.enabledPlatforms || Object.keys(PLATFORMS);

    Object.values(PLATFORMS).forEach(cfg => {
      const isPlatEnabled = enabledList.includes(cfg.id);

      const card = document.createElement('div');
      card.className = `platform-card ${cfg.id}-card` + (isPlatEnabled ? ' active-card' : '');

      const header = document.createElement('div');
      header.className = 'pc-header';

      const nameLabel = document.createElement('label');
      nameLabel.className = 'pc-name';
      nameLabel.htmlFor = `plat-toggle-${cfg.id}`;
      nameLabel.textContent = `${cfg.emoji} ${cfg.label}`;
      header.appendChild(nameLabel);

      const platToggle = document.createElement('label');
      platToggle.className = 'toggle-switch sm';

      const platInput = document.createElement('input');
      platInput.type = 'checkbox';
      platInput.id = `plat-toggle-${cfg.id}`;
      platInput.setAttribute('aria-label', `Enable ${cfg.label}`);
      if (isPlatEnabled) platInput.checked = true;

      platInput.addEventListener('change', () => {
        card.classList.toggle('active-card', platInput.checked);
        persistEnabledPlatforms();
      });

      const platSlider = document.createElement('span');
      platSlider.className = 'toggle-slider';

      platToggle.appendChild(platInput);
      platToggle.appendChild(platSlider);
      header.appendChild(platToggle);

      card.appendChild(header);
      container.appendChild(card);
    });
  });
}

/* ================================================================
   SETTINGS — Validation, Dirty State, Load & Save
================================================================ */
function setFieldError(inputId, errorId, message) {
  const input = document.getElementById(inputId);
  const error = document.getElementById(errorId);
  if (input) {
    input.classList.toggle('invalid', !!message);
    if (message) {
      input.setAttribute('aria-invalid', 'true');
    } else {
      input.removeAttribute('aria-invalid');
    }
  }
  if (error) {
    error.textContent = message || '';
    error.classList.toggle('visible', !!message);
  }
}

function clearFieldErrors() {
  setFieldError('github-token', 'github-token-error', '');
  setFieldError('github-repo', 'github-repo-error', '');
}

function getFormSnapshot() {
  return JSON.stringify({
    token:    (document.getElementById('github-token')?.value || '').trim(),
    repo:     (document.getElementById('github-repo')?.value  || '').trim(),
    syncMode: document.getElementById('sync-mode')?.value     || 'manual',
    gfg:      (document.getElementById('gfg-handle')?.value   || '').trim(),
    lc:       (document.getElementById('lc-handle')?.value    || '').trim(),
  });
}

function updateSaveDirtyState() {
  const saveBtn = document.getElementById('save-config-btn');
  if (!saveBtn || initialSettingsSnap === null) return;
  const isDirty = getFormSnapshot() !== initialSettingsSnap;
  saveBtn.classList.toggle('has-changes', isDirty);
  saveBtn.textContent = isDirty ? 'Save Changes' : 'Save Configuration';
}

function updateGitHubButtonsState() {
  const generateTokenBtn = document.getElementById('generate-token-btn');
  const newTokenBtn      = document.getElementById('new-token-btn');
  const createRepoBtn    = document.getElementById('create-repo-btn');
  const newRepoBtn       = document.getElementById('new-repo-btn');

  chrome.storage.local.get(['githubToken', 'githubRepo'], ({ githubToken, githubRepo }) => {
    if (generateTokenBtn && newTokenBtn) {
      const hasToken = !!(githubToken && githubToken.trim().length > 0);
      generateTokenBtn.disabled = hasToken;
      newTokenBtn.disabled = !hasToken;
    }
    if (createRepoBtn && newRepoBtn) {
      const hasRepo = !!(githubRepo && githubRepo.trim().length > 0);
      createRepoBtn.disabled = hasRepo;
      newRepoBtn.disabled = !hasRepo;
    }
  });
}

function showInlineConfirm(targetElement, message, onConfirm) {
  const parent = targetElement.closest('.field-row');
  if (!parent || parent.querySelector('.inline-confirm-box')) return;

  const confirmBox = document.createElement('div');
  confirmBox.className = 'inline-confirm-box';

  const msgSpan = document.createElement('span');
  msgSpan.className = 'confirm-msg';
  msgSpan.textContent = message;

  const actionsDiv = document.createElement('div');
  actionsDiv.className = 'confirm-actions';

  const yesBtn = document.createElement('button');
  yesBtn.type = 'button';
  yesBtn.className = 'inline-confirm-btn yes-btn';
  yesBtn.textContent = 'Reset';

  const noBtn = document.createElement('button');
  noBtn.type = 'button';
  noBtn.className = 'inline-confirm-btn no-btn';
  noBtn.textContent = 'Cancel';

  actionsDiv.appendChild(noBtn);
  actionsDiv.appendChild(yesBtn);
  confirmBox.appendChild(msgSpan);
  confirmBox.appendChild(actionsDiv);

  const labelRow = parent.querySelector('.field-label-row');
  if (labelRow) {
    labelRow.after(confirmBox);
  } else {
    parent.appendChild(confirmBox);
  }

  noBtn.addEventListener('click', () => {
    if (prefersReducedMotion()) {
      confirmBox.remove();
      return;
    }
    confirmBox.style.animation = 'slideUp var(--speed) var(--ease) forwards';
    setTimeout(() => confirmBox.remove(), 200);
  });

  yesBtn.addEventListener('click', () => {
    confirmBox.remove();
    onConfirm();
  });
}

function loadSettingsValues() {
  chrome.storage.local.get(['githubToken', 'githubRepo', 'syncMode', 'gfg_username', 'leetcode_username', 'leetcode_solvedStats'], (data) => {
    const tokenEl    = document.getElementById('github-token');
    const repoEl     = document.getElementById('github-repo');
    const syncModeEl = document.getElementById('sync-mode');
    const gfgEl      = document.getElementById('gfg-handle');
    const lcEl       = document.getElementById('lc-handle');

    hasStoredToken = !!(data.githubToken && data.githubToken.trim().length > 0);
    if (tokenEl) {
      tokenEl.value = '';
      tokenEl.placeholder = hasStoredToken
        ? '•••••••• (Saved — paste new to replace)'
        : 'github_pat_... or ghp_...';
    }
    if (repoEl)     repoEl.value     = data.githubRepo || '';
    if (syncModeEl) syncModeEl.value = data.syncMode === 'auto' ? 'auto' : 'manual';
    if (gfgEl)      gfgEl.value      = data.gfg_username || '';

    const autoLcUser = data.leetcode_solvedStats ? data.leetcode_solvedStats.username : '';
    if (lcEl)       lcEl.value       = data.leetcode_username || autoLcUser || '';

    initialSettingsSnap = getFormSnapshot();
    updateSaveDirtyState();
    updateGitHubButtonsState();
  });
}

function validateGitHubFields(token, repo) {
  clearFieldErrors();
  let valid = true;

  if (repo && !isValidRepoPath(repo)) {
    setFieldError('github-repo', 'github-repo-error', 'Use valid owner/repo format (e.g., aprshubh/DSA).');
    valid = false;
  }

  if (token && !/^(ghp_|github_pat_|gho_|ghu_|ghs_)[A-Za-z0-9_]+$/.test(token)) {
    setFieldError('github-token', 'github-token-error', 'Token should start with github_pat_ or ghp_.');
    valid = false;
  }

  return valid;
}

function saveSettings() {
  const enteredToken = (document.getElementById('github-token')?.value || '').trim();
  const repo  = cleanRepoInput(document.getElementById('github-repo')?.value || '');

  const repoEl = document.getElementById('github-repo');
  if (repoEl) repoEl.value = repo;

  if (!validateGitHubFields(enteredToken, repo)) {
    showSettingsStatus('Please fix the highlighted field(s).', 'error');
    return;
  }

  const gfgHandle = (document.getElementById('gfg-handle')?.value || '').trim();
  const lcHandle  = (document.getElementById('lc-handle')?.value  || '').trim();

  if (gfgHandle && !/^[a-zA-Z0-9._-]{1,64}$/.test(gfgHandle)) {
    showSettingsStatus('Invalid GeeksforGeeks handle format.', 'error');
    return;
  }
  if (lcHandle && !/^[a-zA-Z0-9._-]{1,64}$/.test(lcHandle)) {
    showSettingsStatus('Invalid LeetCode handle format.', 'error');
    return;
  }

  const enabledPlatforms = [];
  Object.values(PLATFORMS).forEach(cfg => {
    const pToggle = document.getElementById(`plat-toggle-${cfg.id}`);
    if (pToggle && pToggle.checked) {
      enabledPlatforms.push(cfg.id);
    }
  });

  const rawSyncMode = document.getElementById('sync-mode')?.value;
  const syncMode = rawSyncMode === 'auto' ? 'auto' : 'manual';

  chrome.storage.local.get(['githubToken', 'githubRepo', 'githubEnabled'], (stored) => {
    const wasConfigured = Boolean((stored.githubToken || '').trim() && (stored.githubRepo || '').trim());
    const hasTokenAfterSave = Boolean(enteredToken || (stored.githubToken || '').trim() || hasStoredToken);
    const isConfiguredAfterSave = Boolean(hasTokenAfterSave && repo);

    // Preserve explicit user toggle state when already configured; auto-enable only on first-time setup
    const nextGithubEnabled = !isConfiguredAfterSave
      ? false
      : (wasConfigured ? Boolean(stored.githubEnabled) : true);

    const updates = {
      githubRepo:        repo,
      gfg_username:      gfgHandle,
      leetcode_username: lcHandle,
      syncMode,
      githubEnabled:     nextGithubEnabled,
      enabledPlatforms,
    };
    if (enteredToken) {
      updates.githubToken = enteredToken;
    }

    chrome.storage.local.set(updates, () => {
      if (chrome.runtime.lastError) {
        showSettingsStatus(`Failed to save configuration: ${chrome.runtime.lastError.message}`, 'error');
        return;
      }
      if (enteredToken) {
        hasStoredToken = true;
        const tokenEl = document.getElementById('github-token');
        if (tokenEl) {
          tokenEl.value = '';
          tokenEl.placeholder = '•••••••• (Saved — paste new to replace)';
        }
      }
      initialSettingsSnap = getFormSnapshot();
      updateSaveDirtyState();
      showSettingsStatus('Configuration Saved!', 'success');

      const pushToggle = document.getElementById('push-toggle');
      if (pushToggle) pushToggle.checked = nextGithubEnabled;

      buildTabs();
      updateGitHubButtonsState();
      updateGitHubStatus();

      if (nextGithubEnabled) {
        chrome.runtime.sendMessage({ type: 'FORCE_RUN_QUEUE' }, () => {
          void chrome.runtime.lastError;
        });
      }
    });
  });
}

/* ================================================================
   INIT
================================================================ */
document.addEventListener('DOMContentLoaded', () => {
  initTheme();

  showDashboard();
  initPushToggle();
  initBacklogSync();
  buildTabs((hasPlatforms) => {
    if (hasPlatforms) {
      restartCountdown();
      loadDashboard(false);
    }
  });

  // ── Settings & Empty State Navigation
  document.getElementById('settings-btn')
    ?.addEventListener('click', showSettings);
  document.getElementById('empty-open-settings-btn')
    ?.addEventListener('click', showSettings);

  // ── Back to Dashboard (both header icon and footer button)
  const returnToDashboard = () => {
    showDashboard();
    buildTabs((hasPlatforms) => {
      if (hasPlatforms) {
        restartCountdown();
        loadDashboard(false);
      }
    });
  };
  document.getElementById('back-btn')?.addEventListener('click', returnToDashboard);
  document.getElementById('settings-back-icon-btn')?.addEventListener('click', returnToDashboard);

  // ── Save config + dirty state tracking
  document.getElementById('save-config-btn')
    ?.addEventListener('click', saveSettings);

  ['github-token', 'github-repo', 'gfg-handle', 'lc-handle'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', () => {
      if (id === 'github-token') setFieldError('github-token', 'github-token-error', '');
      if (id === 'github-repo')  setFieldError('github-repo', 'github-repo-error', '');
      updateSaveDirtyState();
    });
  });

  document.getElementById('sync-mode')?.addEventListener('change', updateSaveDirtyState);

  window.addEventListener('online', () => {
    chrome.runtime.sendMessage({ type: 'NETWORK_ONLINE' }, () => {
      void chrome.runtime.lastError;
    });
  });

  // ── GitHub Token buttons
  const FINE_GRAINED_PAT_URL = 'https://github.com/settings/personal-access-tokens/new';
  const tokenInput = document.getElementById('github-token');
  document.getElementById('generate-token-btn')?.addEventListener('click', () => {
    chrome.tabs.create({ url: FINE_GRAINED_PAT_URL });
  });

  const newTokenBtn = document.getElementById('new-token-btn');
  if (newTokenBtn) {
    newTokenBtn.addEventListener('click', () => {
      showInlineConfirm(newTokenBtn, 'Reset GitHub Token?', () => {
        hasStoredToken = false;
        if (tokenInput) {
          tokenInput.value = '';
          tokenInput.placeholder = 'github_pat_... or ghp_...';
        }
        chrome.storage.local.set({
          githubToken: '',
          githubEnabled: false
        }, () => {
          updateGitHubButtonsState();
          updateGitHubStatus();
          initialSettingsSnap = getFormSnapshot();
          updateSaveDirtyState();

          const pushToggle = document.getElementById('push-toggle');
          if (pushToggle) pushToggle.checked = false;
          const hint = document.getElementById('no-gh-hint');
          if (hint) hint.style.display = 'none';

          chrome.tabs.create({ url: FINE_GRAINED_PAT_URL });
        });
      });
    });
  }

  // ── GitHub Repository buttons
  const repoInput = document.getElementById('github-repo');
  document.getElementById('create-repo-btn')?.addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://github.com/new' });
  });

  const newRepoBtn = document.getElementById('new-repo-btn');
  if (newRepoBtn) {
    newRepoBtn.addEventListener('click', () => {
      showInlineConfirm(newRepoBtn, 'Reset Repository?', () => {
        if (repoInput) repoInput.value = '';
        chrome.storage.local.set({
          githubRepo: '',
          githubEnabled: false
        }, () => {
          updateGitHubButtonsState();
          updateGitHubStatus();
          initialSettingsSnap = getFormSnapshot();
          updateSaveDirtyState();

          const pushToggle = document.getElementById('push-toggle');
          if (pushToggle) pushToggle.checked = false;
          const hint = document.getElementById('no-gh-hint');
          if (hint) hint.style.display = 'none';

          chrome.tabs.create({ url: 'https://github.com/new' });
        });
      });
    });
  }

  // ── Refresh button with live Cooldown tooltip
  const refreshBtn = document.getElementById('refresh-btn');
  let isCooldown = false;

  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      if (isCooldown) return;

      const svg = refreshBtn.querySelector('svg');
      if (svg && !prefersReducedMotion()) {
        svg.style.transition = 'transform 0.55s ease';
        svg.style.transform  = 'rotate(360deg)';
      }

      isCooldown = true;
      refreshBtn.disabled = true;
      let remaining = 60;
      const updateCooldownLabel = () => {
        const msg = `Refreshed — available again in ${remaining}s`;
        refreshBtn.title = msg;
        refreshBtn.setAttribute('aria-label', msg);
      };
      updateCooldownLabel();

      loadDashboard(true);

      if (refreshCooldownInt) clearInterval(refreshCooldownInt);
      refreshCooldownInt = setInterval(() => {
        remaining -= 1;
        if (remaining <= 0) {
          clearInterval(refreshCooldownInt);
          refreshCooldownInt = null;
          isCooldown = false;
          refreshBtn.disabled = false;
          refreshBtn.title = 'Refresh data';
          refreshBtn.setAttribute('aria-label', 'Refresh dashboard data');
          if (svg) {
            svg.style.transition = '';
            svg.style.transform  = 'none';
          }
        } else {
          updateCooldownLabel();
        }
      }, 1000);
    });
  }

  // ── Quick Links
  document.getElementById('setup-guide-btn')
    ?.addEventListener('click', () =>
      chrome.tabs.create({ url: chrome.runtime.getURL('ui/welcome/welcome.html') })
    );

  document.getElementById('rate-us-btn')
    ?.addEventListener('click', () =>
      chrome.tabs.create({ url: 'https://chromewebstore.google.com/detail/commitdsa/hnkhnpgnfccaeicaaekcooopbpncnkgm/reviews' })
    );

  document.getElementById('report-bug-btn')
    ?.addEventListener('click', () =>
      chrome.tabs.create({ url: 'https://github.com/aprShubh/CommitDSA/issues/new' })
    );

  // ── Password visibility toggles
  document.querySelectorAll('.toggle-password-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const inp = document.getElementById(btn.dataset.target);
      if (!inp) return;
      const isPass = inp.type === 'password';
      inp.type = isPass ? 'text' : 'password';
      btn.textContent = isPass ? '🙈' : '👁️';
      btn.setAttribute('aria-label', isPass ? 'Hide GitHub token' : 'Show GitHub token');
      btn.title = isPass ? 'Hide token' : 'Show token';
    });
  });
});
