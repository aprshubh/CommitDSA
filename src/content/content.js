// @ts-check

/**
 * @fileoverview Main content script for CommitDSA.
 * Runs in the ISOLATED world on coding platform pages.
 * Listens to submission accepted events from the page context (MAIN world),
 * displays the manual sync confirmation modal inside a Shadow DOM, and relays messages to the background worker.
 */

const ALLOWED_PLATFORM_ORIGINS = {
  leetcode: ['leetcode.com'],
  gfg: ['geeksforgeeks.org']
};

/** @type {string | null} */
let cachedModalCss = null;

function safeString(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength);
}

function isAllowedPlatformHost(platform, host) {
  const normalizedPlatform = platform.toLowerCase();
  const allowedHosts = ALLOWED_PLATFORM_ORIGINS[normalizedPlatform] || [];
  return allowedHosts.some((allowedHost) => host === allowedHost || host.endsWith(`.${allowedHost}`));
}

function parseSafeProblemUrl(rawUrl, platform) {
  try {
    const url = new URL(rawUrl || window.location.href);
    if (url.protocol !== 'https:') return '';
    if (!isAllowedPlatformHost(platform, url.hostname)) return '';
    return url.toString();
  } catch (e) {
    return '';
  }
}

function normalizeAcceptedSubmission(rawProblem) {
  if (!rawProblem || typeof rawProblem !== 'object') return null;

  const platform = safeString(rawProblem.platform, 20);
  const normalizedPlatform = platform.toLowerCase();
  if (!['leetcode', 'gfg'].includes(normalizedPlatform)) return null;
  if (!isAllowedPlatformHost(normalizedPlatform, window.location.hostname)) return null;

  const titleSlug = safeString(rawProblem.titleSlug, 160);
  const lang = safeString(rawProblem.lang, 60);
  const code = typeof rawProblem.code === 'string' ? rawProblem.code : '';
  if (!titleSlug || !/^[a-zA-Z0-9-_]+$/.test(titleSlug)) return null;
  if (!lang || !/^[a-zA-Z0-9+#._ -]+$/.test(lang)) return null;
  if (!code.trim() || code.length > 1_000_000) return null;

  const title = safeString(rawProblem.title, 220) || titleSlug;
  const difficulty = safeString(rawProblem.difficulty, 40) || 'Medium';
  const topics = Array.isArray(rawProblem.topics)
    ? rawProblem.topics.filter(topic => typeof topic === 'string').map(topic => safeString(topic, 80)).filter(Boolean).slice(0, 30)
    : [];

  return {
    id: `${normalizedPlatform}-${titleSlug}-${lang.toLowerCase().trim()}`,
    title,
    slug: titleSlug,
    platform,
    language: lang,
    difficulty,
    topics,
    code,
    url: parseSafeProblemUrl(rawProblem.url, normalizedPlatform),
    solvedAt: Date.now(),
    metadata: rawProblem.metadata && typeof rawProblem.metadata === 'object' ? rawProblem.metadata : {}
  };
}

/**
 * Loads the modal stylesheet text once so Shadow DOM renders with zero FOUC.
 * @returns {Promise<string>}
 */
async function loadModalStyles() {
  if (cachedModalCss !== null) return cachedModalCss;
  try {
    const res = await fetch(chrome.runtime.getURL('content/content.css'));
    if (res.ok) {
      cachedModalCss = await res.text();
      return cachedModalCss;
    }
  } catch (e) {
    // Fallback to <link> inside shadow root if fetch fails
  }
  return '';
}

/**
 * Reads active theme preference before mounting to prevent dark/light flash.
 * @returns {Promise<string>}
 */
function getActiveTheme() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['theme'], (res) => {
      resolve(res && res.theme ? res.theme : 'light');
    });
  });
}

/**
 * Renders the in-page confirmation modal prompting manual solution upload inside an isolated Shadow DOM.
 *
 * @param {import('../models/types.js').SolvedProblem} solvedProblem
 */
const showManualSyncModal = async (solvedProblem) => {
  if (document.getElementById('algosync-manual-modal-host')) return;

  const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const [activeTheme, cssText] = await Promise.all([getActiveTheme(), loadModalStyles()]);

  // Re-check in case another modal opened while awaiting storage/CSS
  if (document.getElementById('algosync-manual-modal-host')) return;

  const host = document.createElement('div');
  host.id = 'algosync-manual-modal-host';
  const shadow = host.attachShadow({ mode: 'closed' });

  if (cssText) {
    const styleEl = document.createElement('style');
    styleEl.textContent = cssText;
    shadow.appendChild(styleEl);
  } else {
    const linkEl = document.createElement('link');
    linkEl.rel = 'stylesheet';
    linkEl.href = chrome.runtime.getURL('content/content.css');
    shadow.appendChild(linkEl);
  }

  const modal = document.createElement('div');
  modal.id = 'algosync-manual-modal';
  modal.className = `algosync-modal-overlay theme-${activeTheme}`;

  const card = document.createElement('div');
  card.className = 'algosync-modal-card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'false');
  card.setAttribute('aria-labelledby', 'algosync-modal-title');

  // Header with CommitDSA branding + close button
  const headerEl = document.createElement('div');
  headerEl.className = 'algosync-modal-header';

  const logoArea = document.createElement('div');
  logoArea.className = 'modal-logo-area';

  const logoDot = document.createElement('span');
  logoDot.className = 'modal-logo-dot';
  logoDot.setAttribute('aria-hidden', 'true');

  const logoTitle = document.createElement('h3');
  logoTitle.id = 'algosync-modal-title';
  logoTitle.className = 'algosync-modal-logo';
  logoTitle.textContent = 'CommitDSA';

  logoArea.appendChild(logoDot);
  logoArea.appendChild(logoTitle);

  const closeIconBtn = document.createElement('button');
  closeIconBtn.type = 'button';
  closeIconBtn.className = 'modal-close-icon';
  closeIconBtn.setAttribute('aria-label', 'Dismiss sync prompt');
  closeIconBtn.title = 'Dismiss (Esc)';
  closeIconBtn.innerHTML = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';

  headerEl.appendChild(logoArea);
  headerEl.appendChild(closeIconBtn);

  // Body
  const bodyEl = document.createElement('div');
  bodyEl.className = 'algosync-modal-body';

  const probInfo = document.createElement('p');
  probInfo.className = 'problem-info';

  const titleSpan = document.createElement('span');
  titleSpan.className = 'modal-prob-title';
  titleSpan.textContent = solvedProblem.title;

  const diffSpan = document.createElement('span');
  const normalizedDiff = solvedProblem.difficulty.toLowerCase().trim();
  diffSpan.className = `diff-text ${normalizedDiff}`;
  diffSpan.textContent = solvedProblem.difficulty.toUpperCase();

  probInfo.appendChild(titleSpan);
  probInfo.appendChild(diffSpan);

  const targetInfo = document.createElement('p');
  targetInfo.className = 'target-info';

  const platText = document.createElement('span');
  const normalizedPlat = solvedProblem.platform.toLowerCase().trim();
  platText.className = `plat-text ${normalizedPlat}`;
  platText.textContent = solvedProblem.platform.toUpperCase();

  const repoText = document.createElement('span');
  repoText.id = 'modal-repo-path';
  repoText.className = 'repo-text';
  repoText.textContent = 'Loading...';

  targetInfo.appendChild(platText);
  targetInfo.appendChild(document.createTextNode(' · '));
  targetInfo.appendChild(repoText);

  // Editable destination path
  const pathRow = document.createElement('div');
  pathRow.className = 'path-row';

  const pathLabel = document.createElement('label');
  pathLabel.className = 'path-label';
  pathLabel.htmlFor = 'algosync-path-input';
  pathLabel.textContent = 'Destination Path (Editable)';

  const pathInputContainer = document.createElement('div');
  pathInputContainer.className = 'path-input-container';

  const folderIcon = document.createElement('span');
  folderIcon.className = 'path-folder-icon';
  folderIcon.setAttribute('aria-hidden', 'true');
  folderIcon.innerHTML = '<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>';

  const pathInput = document.createElement('input');
  pathInput.type = 'text';
  pathInput.id = 'algosync-path-input';
  pathInput.className = 'path-input-field';
  pathInput.value = 'Calculating...';

  pathInputContainer.appendChild(folderIcon);
  pathInputContainer.appendChild(pathInput);
  pathRow.appendChild(pathLabel);
  pathRow.appendChild(pathInputContainer);

  const conflictEl = document.createElement('div');
  conflictEl.className = 'modal-status-msg warning-state';
  conflictEl.setAttribute('role', 'status');
  conflictEl.setAttribute('aria-live', 'polite');
  conflictEl.style.display = 'none';

  const statusEl = document.createElement('p');
  statusEl.className = 'modal-status-msg';
  statusEl.setAttribute('role', 'status');
  statusEl.setAttribute('aria-live', 'polite');
  statusEl.style.display = 'none';

  bodyEl.appendChild(probInfo);
  bodyEl.appendChild(targetInfo);
  bodyEl.appendChild(pathRow);
  bodyEl.appendChild(conflictEl);
  bodyEl.appendChild(statusEl);

  // Footer
  const footerEl = document.createElement('div');
  footerEl.className = 'algosync-modal-footer';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'modal-btn cancel-btn';
  cancelBtn.id = 'algosync-cancel-btn';
  cancelBtn.textContent = 'Dismiss';

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'modal-btn confirm-btn';
  confirmBtn.id = 'algosync-confirm-btn';
  confirmBtn.textContent = 'Push to GitHub';

  footerEl.appendChild(cancelBtn);
  footerEl.appendChild(confirmBtn);

  card.appendChild(headerEl);
  card.appendChild(bodyEl);
  card.appendChild(footerEl);
  modal.appendChild(card);
  shadow.appendChild(modal);
  document.body.appendChild(host);

  // Retrieve current repository setting from background
  chrome.runtime.sendMessage({ type: 'GET_REPO_INFO' }, (repoPath) => {
    const cleaned = (repoPath || '').replace('https://github.com/', '').replace(/\/$/, '');
    repoText.textContent = cleaned || 'Not Configured';
  });

  const checkPathConflict = (candidatePath) => {
    const trimmed = (candidatePath || '').trim();
    if (!trimmed) {
      conflictEl.style.display = 'none';
      conflictEl.textContent = '';
      return;
    }
    chrome.runtime.sendMessage({
      type: 'CHECK_PATH_CONFLICT',
      data: { path: trimmed, id: solvedProblem.id, slug: solvedProblem.slug }
    }, (res) => {
      if (chrome.runtime.lastError || !res || !res.conflict) {
        conflictEl.style.display = 'none';
        conflictEl.textContent = '';
        return;
      }
      conflictEl.textContent = '';
      const msg = document.createElement('span');
      msg.textContent = `Path already used by "${res.conflictingTitle}". Pushing will overwrite it.`;
      conflictEl.appendChild(msg);
      if (res.suggestedPath && res.suggestedPath !== trimmed) {
        const useUniqueBtn = document.createElement('button');
        useUniqueBtn.type = 'button';
        useUniqueBtn.className = 'path-conflict-btn';
        useUniqueBtn.textContent = `Use unique path (${res.suggestedPath.split('/').pop()})`;
        useUniqueBtn.addEventListener('click', () => {
          pathInput.value = res.suggestedPath;
          checkPathConflict(res.suggestedPath);
        });
        conflictEl.appendChild(useUniqueBtn);
      }
      conflictEl.style.display = 'flex';
    });
  };

  // Calculate and retrieve default sync path from background
  chrome.runtime.sendMessage({ type: 'GET_SYNC_PATH', data: solvedProblem }, (syncPath) => {
    pathInput.value = syncPath || '';
    checkPathConflict(pathInput.value);
  });

  let conflictDebounce = null;
  pathInput.addEventListener('input', () => {
    if (conflictDebounce) clearTimeout(conflictDebounce);
    conflictDebounce = setTimeout(() => checkPathConflict(pathInput.value), 200);
  });

  // Fade-in animation
  requestAnimationFrame(() => {
    modal.classList.add('show');
    confirmBtn.focus({ preventScroll: true });
  });

  let closed = false;
  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeModal();
    }
  };

  const closeModal = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKeyDown, true);
    modal.classList.remove('show');
    modal.classList.add('hide');

    const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setTimeout(() => {
      host.remove();
      if (previouslyFocused && document.contains(previouslyFocused)) {
        previouslyFocused.focus({ preventScroll: true });
      }
    }, reducedMotion ? 0 : 300);
  };

  const submitPush = () => {
    if (confirmBtn.disabled) return;
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Pushing...';
    statusEl.style.display = 'none';
    statusEl.className = 'modal-status-msg';

    const customPath = pathInput.value.trim();
    const payload = {
      ...solvedProblem,
      customPath: customPath || undefined
    };

    chrome.runtime.sendMessage({
      type: 'COMMIT_SUBMISSION',
      data: payload
    }, (res) => {
      if (!chrome.runtime.lastError && res && res.success) {
        confirmBtn.textContent = res.queued ? 'Queued ✓' : 'Pushed ✓';
        confirmBtn.classList.add('pushed');
        setTimeout(closeModal, 1200);
      } else {
        confirmBtn.disabled = false;
        confirmBtn.textContent = 'Push to GitHub';
        confirmBtn.classList.remove('pushed');

        statusEl.className = 'modal-status-msg error-state';
        statusEl.setAttribute('role', 'alert');
        const errMsg = chrome.runtime.lastError?.message || (res && res.error);
        statusEl.textContent = errMsg ? `Error: ${errMsg}` : 'Failed to push. Try again.';
        statusEl.style.display = 'block';
      }
    });
  };

  document.addEventListener('keydown', onKeyDown, true);
  closeIconBtn.addEventListener('click', closeModal);
  cancelBtn.addEventListener('click', closeModal);
  confirmBtn.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    submitPush();
  });
  pathInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!e.isTrusted) return;
      submitPush();
    }
  });
};

// Listen to submission accepted events dispatched by the MAIN world injected script
window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data) return;
  if (event.origin !== window.location.origin) return;

  if (event.data.type !== 'CODESYNC_SUBMISSION_ACCEPTED') return;

  /** @type {import('../models/types.js').SolvedProblem} */
  const solvedProblem = normalizeAcceptedSubmission(event.data.payload);
  if (!solvedProblem) return;

  console.log(`[CommitDSA] Solution accepted event received: ${solvedProblem.id}. enriching details...`);

  // Enrich details via background GraphQL fetch to prevent DOM scraping failures
  chrome.runtime.sendMessage({
    type: 'ENRICH_SUBMISSION_DETAILS',
    data: solvedProblem
  }, (enrichedProblem) => {
    const activeProblem = enrichedProblem || solvedProblem;
    Object.freeze(activeProblem);

    // Cache last submission in case user wants to manually retry from the popup dashboard
    chrome.storage.local.set({ lastSolvedSubmission: activeProblem });

    // 1. Register local solve (streak stats)
    chrome.runtime.sendMessage({
      type: 'REGISTER_LOCAL_SOLVE',
      data: activeProblem
    }, () => {
      // 2. Fetch configuration to decide between manual prompt vs background auto-queueing
      chrome.runtime.sendMessage({ type: 'CHECK_SYNC_CONFIG' }, (config) => {
        if (config && config.githubEnabled) {
          if (config.syncMode === 'auto') {
            chrome.runtime.sendMessage({
              type: 'COMMIT_SUBMISSION',
              data: activeProblem
            }, (res) => {
              if (chrome.runtime.lastError || !res || !res.success) {
                console.warn('[CommitDSA] Auto-sync error:', chrome.runtime.lastError?.message || res?.error);
              } else {
                console.log(`[CommitDSA] Auto-synced submission: ${activeProblem.id}`);
              }
            });
          } else {
            showManualSyncModal(activeProblem);
          }
        }
      });
    });
  });
});

// Notify background worker when network reconnects so deferred queue resumes immediately
window.addEventListener('online', () => {
  chrome.runtime.sendMessage({ type: 'NETWORK_ONLINE' }, () => {
    void chrome.runtime.lastError;
  });
});
