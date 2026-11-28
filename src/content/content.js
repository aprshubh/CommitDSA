// @ts-check

/**
 * @fileoverview Main content script for CommitDSA.
 * Runs in the ISOLATED world at document_start on coding platform pages.
 * Establishes a private MessageChannel port with the MAIN-world submission detector
 * (eliminating window.postMessage spoofing), queues manual sync confirmation modals
 * inside a closed Shadow DOM so rapid solves are never dropped, and relays verified
 * events to the background service worker.
 */

(function () {
  // Guard against duplicate execution in the same isolated world
  // @ts-ignore
  if (window.__commitDsaContentLoaded) return;
  // @ts-ignore
  window.__commitDsaContentLoaded = true;

  const ALLOWED_PLATFORM_ORIGINS = {
    leetcode: ['leetcode.com', 'www.leetcode.com'],
    gfg: ['geeksforgeeks.org', 'www.geeksforgeeks.org', 'practice.geeksforgeeks.org']
  };

  /** @type {string | null} */
  let cachedModalCss = null;

  /**
   * FIFO queue of solved problems waiting for manual confirmation modal display.
   * @type {Array<import('../models/types.js').SolvedProblem>}
   */
  const manualModalQueue = [];
  let isModalActive = false;

  function safeString(value, maxLength) {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, maxLength);
  }

  function isAllowedPlatformHost(platform, host) {
    const normalizedPlatform = platform.toLowerCase();
    const allowedHosts = ALLOWED_PLATFORM_ORIGINS[normalizedPlatform] || [];
    return allowedHosts.includes((host || '').toLowerCase());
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

  function sanitizeMetadata(rawMeta) {
    if (!rawMeta || typeof rawMeta !== 'object') return {};
    const submissionId = typeof rawMeta.submissionId === 'string' || typeof rawMeta.submissionId === 'number'
      ? safeString(String(rawMeta.submissionId), 80)
      : '';
    return {
      ...(submissionId ? { submissionId } : {}),
      ...(typeof rawMeta.runtime === 'string' ? { runtime: safeString(rawMeta.runtime, 40) } : {}),
      ...(typeof rawMeta.memory === 'string' ? { memory: safeString(rawMeta.memory, 40) } : {}),
      sourceVerified: rawMeta.sourceVerified === true
    };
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
      metadata: sanitizeMetadata(rawProblem.metadata)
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
   * Reads active theme preference from the background service worker
   * (since chrome.storage.local is restricted to TRUSTED_CONTEXTS).
   * @returns {Promise<string>}
   */
  function getActiveTheme() {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'GET_THEME' }, (res) => {
        if (chrome.runtime.lastError || !res) {
          resolve('light');
          return;
        }
        resolve(res.theme === 'dark' ? 'dark' : 'light');
      });
    });
  }

  /**
   * Ensures document.body is ready before mounting modal UI.
   * @returns {Promise<HTMLElement>}
   */
  function waitForDocumentBody() {
    if (document.body) return Promise.resolve(document.body);
    return new Promise((resolve) => {
      const onReady = () => {
        if (document.body) {
          document.removeEventListener('DOMContentLoaded', onReady);
          resolve(document.body);
        }
      };
      document.addEventListener('DOMContentLoaded', onReady);
    });
  }

  /**
   * Enqueues a solved problem for manual confirmation modal display.
   * Updates an already-queued item in place if the same problem/language is solved again,
   * while queueing distinct problems FIFO so no prompt is ever dropped.
   *
   * @param {import('../models/types.js').SolvedProblem} solvedProblem
   */
  function enqueueManualSyncModal(solvedProblem) {
    const existingIdx = manualModalQueue.findIndex(item => item.id === solvedProblem.id);
    if (existingIdx !== -1) {
      manualModalQueue[existingIdx] = solvedProblem;
    } else {
      manualModalQueue.push(solvedProblem);
    }
    drainManualModalQueue();
  }

  function drainManualModalQueue() {
    if (isModalActive || manualModalQueue.length === 0) return;
    const nextProblem = manualModalQueue.shift();
    if (!nextProblem) return;
    isModalActive = true;
    renderManualSyncModal(nextProblem).catch((err) => {
      console.warn('[CommitDSA] Failed to render manual sync modal:', err);
      isModalActive = false;
      drainManualModalQueue();
    });
  }

  /**
   * Renders a single in-page confirmation modal inside an isolated closed Shadow DOM.
   *
   * @param {import('../models/types.js').SolvedProblem} solvedProblem
   */
  async function renderManualSyncModal(solvedProblem) {
    const bodyRoot = await waitForDocumentBody();
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const [activeTheme, cssText] = await Promise.all([getActiveTheme(), loadModalStyles()]);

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
    logoTitle.textContent = manualModalQueue.length > 0
      ? `CommitDSA (+${manualModalQueue.length} queued)`
      : 'CommitDSA';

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
    bodyRoot.appendChild(host);

    // Retrieve current repository setting from background
    chrome.runtime.sendMessage({ type: 'GET_REPO_INFO' }, (repoPath) => {
      const cleaned = (repoPath || '').replace('https://github.com/', '').replace(/\/$/, '');
      repoText.textContent = cleaned || 'Not Configured';
    });

    let hasPathConflict = false;
    const checkPathConflict = (candidatePath) => {
      const trimmed = (candidatePath || '').trim();
      if (!trimmed) {
        hasPathConflict = false;
        conflictEl.style.display = 'none';
        conflictEl.textContent = '';
        return;
      }
      chrome.runtime.sendMessage({
        type: 'CHECK_PATH_CONFLICT',
        data: { path: trimmed, id: solvedProblem.id, slug: solvedProblem.slug }
      }, (res) => {
        if (chrome.runtime.lastError || !res || !res.conflict) {
          hasPathConflict = false;
          conflictEl.style.display = 'none';
          conflictEl.textContent = '';
          return;
        }
        hasPathConflict = true;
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
      if (conflictDebounce) clearTimeout(conflictDebounce);
      document.removeEventListener('keydown', onKeyDown, true);
      modal.classList.remove('show');
      modal.classList.add('hide');

      const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      setTimeout(() => {
        host.remove();
        isModalActive = false;
        if (manualModalQueue.length > 0) {
          drainManualModalQueue();
        } else if (previouslyFocused && document.contains(previouslyFocused)) {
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
        customPath: customPath || undefined,
        ...(customPath && hasPathConflict ? { allowOverwrite: true } : {})
      };

      chrome.runtime.sendMessage({
        type: 'COMMIT_SUBMISSION',
        autoSync: false,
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
  }

  // ─── Submission Event Handler (over Private MessagePort Only) ──────────────

  function handleAcceptedSubmissionPayload(rawPayload) {
    /** @type {import('../models/types.js').SolvedProblem | null} */
    const solvedProblem = normalizeAcceptedSubmission(rawPayload);
    if (!solvedProblem) return;

    console.log(`[CommitDSA] Solution accepted event received: ${solvedProblem.id}. Enriching details...`);

    // Enrich details via background GraphQL fetch to prevent DOM scraping failures
    chrome.runtime.sendMessage({
      type: 'ENRICH_SUBMISSION_DETAILS',
      data: solvedProblem
    }, (enrichedProblem) => {
      if (chrome.runtime.lastError || (enrichedProblem && enrichedProblem.disabled)) {
        return;
      }
      const activeProblem = enrichedProblem || solvedProblem;
      Object.freeze(activeProblem);

      // 1. Register local solve (streak stats + metadata-only lastSolvedSubmission in background)
      chrome.runtime.sendMessage({
        type: 'REGISTER_LOCAL_SOLVE',
        data: activeProblem
      }, (solveRes) => {
        if (solveRes && solveRes.disabled) return;

        // 2. Fetch configuration to decide between manual prompt vs background auto-queueing
        chrome.runtime.sendMessage({ type: 'CHECK_SYNC_CONFIG' }, (config) => {
          if (config && config.githubEnabled) {
            if (config.syncMode === 'auto') {
              chrome.runtime.sendMessage({
                type: 'COMMIT_SUBMISSION',
                autoSync: true,
                data: activeProblem
              }, (res) => {
                if (chrome.runtime.lastError || !res || !res.success) {
                  console.warn('[CommitDSA] Auto-sync error:', chrome.runtime.lastError?.message || res?.error);
                } else {
                  console.log(`[CommitDSA] Auto-synced submission: ${activeProblem.id}`);
                }
              });
            } else {
              enqueueManualSyncModal(activeProblem);
            }
          }
        });
      });
    });
  }

  // ─── Private MessageChannel Bootstrap (MAIN ↔ ISOLATED) ────────────────────

  let bridgeEstablished = false;

  function connectPrivateBridge() {
    if (bridgeEstablished) return;
    bridgeEstablished = true;

    const channel = new MessageChannel();
    channel.port1.onmessage = (event) => {
      if (!event.data || event.data.type !== 'CODESYNC_SUBMISSION_ACCEPTED') return;
      handleAcceptedSubmissionPayload(event.data.payload);
    };
    if (typeof channel.port1.start === 'function') {
      channel.port1.start();
    }

    window.postMessage({ type: '__COMMITDSA_BRIDGE_INIT__' }, window.location.origin, [channel.port2]);
  }

  const injectAlreadyReady = !window.dispatchEvent(new Event('__commitdsa_probe__', { cancelable: true }));
  if (injectAlreadyReady) {
    connectPrivateBridge();
  } else {
    const onInjectReady = (event) => {
      event.stopImmediatePropagation();
      window.removeEventListener('__commitdsa_inject_ready__', onInjectReady, true);
      connectPrivateBridge();
    };
    window.addEventListener('__commitdsa_inject_ready__', onInjectReady, true);
  }

  // Notify background worker when network reconnects so deferred queue resumes immediately
  window.addEventListener('online', () => {
    chrome.runtime.sendMessage({ type: 'NETWORK_ONLINE' }, () => {
      void chrome.runtime.lastError;
    });
  });
})();
