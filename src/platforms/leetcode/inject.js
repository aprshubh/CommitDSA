// @ts-check

/**
 * @fileoverview Injected script that runs in the MAIN execution world of LeetCode.
 * Intercepts LeetCode network requests and fetches solved code directly from page state.
 */

(function() {
  const originalFetch = window.fetch;
  
  // Local cache for code submissions (by slug and by submissionId)
  window._lastLcSubmittedCode = window._lastLcSubmittedCode || {};
  window._lcSubmissionCodeById = window._lcSubmissionCodeById || {};
  window._pendingLcSyncJobs = window._pendingLcSyncJobs || {};

  // ─── DOM Helpers ────────────────────────────────────────────────────────────

  function getTitleSlug() {
    const match = window.location.pathname.match(/\/problems\/([^/?#]+)/);
    return match ? match[1] : 'unknown-leetcode-problem';
  }

  function getTitleFromDOM() {
    const el = document.querySelector('div[class*="text-title-large"], div[data-cy="question-title"], .question-title');
    if (el) return el.textContent.trim();
    return document.title.split(' - ')[0].split(' | ')[0].trim();
  }

  function getDifficultyFromDOM() {
    const lcDiff = document.querySelector('[class*="text-difficulty-"], [class*="text-easy"], [class*="text-medium"], [class*="text-hard"]');
    if (lcDiff) {
      const txt = lcDiff.textContent.trim();
      if (['Easy', 'Medium', 'Hard'].includes(txt)) return txt;
    }
    // Fallback: search DOM for matching text, excluding common sidebar/nav areas
    const elements = document.querySelectorAll('div, span, p, a, h4');
    for (let el of elements) {
      if (el.closest('nav') || el.closest('header') || el.closest('[class*="sidebar"]') || el.closest('[class*="recommend"]')) {
        continue;
      }
      if (el.childNodes.length === 1 || el.children.length === 0) {
        const txt = (el.textContent || '').trim();
        if (['Easy', 'Medium', 'Hard'].includes(txt)) return txt;
      }
    }
    return 'Medium'; // general default
  }

  function getCodeFromMonaco() {
    if (window.monaco && window.monaco.editor) {
      try {
        const editors = window.monaco.editor.getEditors();
        // Prefer focused/active visible editor first
        let firstVisibleCode = '';
        for (const editor of editors) {
          const domNode = editor.getDomNode();
          if (domNode && domNode.clientWidth > 0 && domNode.clientHeight > 0) {
            const model = editor.getModel();
            if (model) {
              const val = model.getValue();
              if (val && val.trim().length > 0) {
                if (typeof editor.hasTextFocus === 'function' && editor.hasTextFocus()) {
                  return val;
                }
                if (!firstVisibleCode) firstVisibleCode = val;
              }
            }
          }
        }
        if (firstVisibleCode) return firstVisibleCode;

        // Fallback to non-empty models (preferring the most recently created/attached model)
        const models = window.monaco.editor.getModels();
        for (let i = models.length - 1; i >= 0; i--) {
          const val = models[i].getValue();
          if (val && val.trim().length > 0) return val;
        }
      } catch (e) {}
    }
    // Textarea fallback
    const textareas = document.querySelectorAll('textarea');
    for (let ta of textareas) {
      if (ta.value && ta.value.length > 100) return ta.value;
    }
    return '';
  }

  function getLanguageFromMonaco() {
    if (window.monaco && window.monaco.editor) {
      try {
        const editors = window.monaco.editor.getEditors();
        for (const editor of editors) {
          const domNode = editor.getDomNode();
          if (domNode && domNode.clientWidth > 0 && domNode.clientHeight > 0) {
            const model = editor.getModel();
            if (model) return model.getLanguageId ? model.getLanguageId() : '';
          }
        }
      } catch (e) {}
    }
    return '';
  }

  // ─── Network Normalizer & Sender ───────────────────────────────────────────

  /**
   * Deduplicates accepted submission events by submissionId when available,
   * falling back to a 5-second slug window only when submissionId is absent.
   *
   * @param {string} slug
   * @param {string} [submissionId]
   * @returns {boolean} True if this event should be dispatched.
   */
  function shouldDispatchSubmission(slug, submissionId) {
    const now = Date.now();
    if (submissionId) {
      const subKey = `sub_${submissionId}`;
      if (window._pendingLcSyncJobs[subKey] && (now - window._pendingLcSyncJobs[subKey]) < 300000) {
        return false;
      }
      window._pendingLcSyncJobs[subKey] = now;
      return true;
    }
    const slugKey = `slug_${slug}`;
    if (window._pendingLcSyncJobs[slugKey] && (now - window._pendingLcSyncJobs[slugKey]) <= 5000) {
      return false;
    }
    window._pendingLcSyncJobs[slugKey] = now;
    return true;
  }

  /**
   * Builds the normalized payload and posts it to the content script.
   * Prioritizes submitted code payload (from response or intercepted submit request)
   * and uses Monaco editor scraping only as a fallback.
   * 
   * @param {string} titleSlug
   * @param {Object} [meta] - Optional submission metadata (runtime, memory, submissionId, code, lang)
   */
  function dispatchSolvedSubmission(titleSlug, meta = {}) {
    let code = '';
    let lang = '';

    // 1. Highest priority: code/lang directly from accepted response payload (e.g. GraphQL submissionDetails)
    if (typeof meta.code === 'string' && meta.code.trim().length > 0) {
      code = meta.code;
      if (meta.lang) lang = meta.lang;
    }

    // 2. Next priority: exact cached submit payload matched by submissionId
    if (!code && meta.submissionId) {
      const byId = window._lcSubmissionCodeById[String(meta.submissionId)];
      if (byId && byId.code && byId.code.trim().length > 0) {
        code = byId.code;
        if (!lang && byId.lang) lang = byId.lang;
      }
    }

    // 3. Next priority: recent cached submit payload for this slug
    if (!code) {
      const cached = window._lastLcSubmittedCode[titleSlug];
      if (cached && (Date.now() - cached.timestamp) < 120000) {
        code = cached.code;
        if (!lang && cached.lang) lang = cached.lang;
      }
    }

    // 4. Fallback: scrape from Monaco editor
    if (!code) {
      code = getCodeFromMonaco();
    }
    if (!lang) {
      lang = getLanguageFromMonaco();
    }

    if (!code || code.trim().length === 0) {
      console.warn('[CommitDSA] LeetCode: Solved but no source code found. Skipping sync.');
      return;
    }

    const cleanMeta = {
      runtime: meta.runtime || '',
      memory: meta.memory || '',
      submissionId: meta.submissionId || ''
    };

    const problemPayload = {
      platform: 'LeetCode',
      title: getTitleFromDOM(),
      titleSlug: titleSlug,
      difficulty: getDifficultyFromDOM(),
      lang: lang || 'cpp',
      code: code,
      url: `https://leetcode.com/problems/${titleSlug}/`,
      topics: [],
      metadata: cleanMeta
    };

    window.postMessage({
      type: 'CODESYNC_SUBMISSION_ACCEPTED',
      payload: problemPayload
    }, window.location.origin);
  }

  // ─── Request Interceptor ───────────────────────────────────────────────────

  function cacheLcCodeSubmission(url, body) {
    if (!body || typeof body !== 'string') return null;
    try {
      const parsed = JSON.parse(body);
      const code = parsed.typed_code || parsed.code || parsed.source_code;
      const lang = parsed.lang || parsed.language;
      if (code && code.trim().length > 0) {
        const slug = getTitleSlug();
        const entry = {
          code: code,
          lang: lang,
          timestamp: Date.now()
        };
        window._lastLcSubmittedCode[slug] = entry;
        return entry;
      }
    } catch (e) {}
    return null;
  }

  window.fetch = async function(...args) {
    const rawUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url ? args[0].url : '');
    const url = (rawUrl && !rawUrl.startsWith('http')) ? (window.location.origin + rawUrl) : rawUrl;
    const options = args[1] || (args[0] && args[0].method !== undefined ? args[0] : {});
    const method = (options.method || 'GET').toUpperCase();

    // Cache outgoing code payload
    let submittedEntry = null;
    if (method === 'POST' && (url.includes('/submit') || url.includes('/submissions') || url.includes('/graphql'))) {
      const body = options.body || (args[0] && args[0].body);
      submittedEntry = cacheLcCodeSubmission(url, body);
    }

    const response = await originalFetch.apply(this, args);

    if (!url) return response;

    // Bind returned submission_id to the exact submitted code payload
    if (method === 'POST' && url.includes('/submit') && submittedEntry) {
      try {
        const clone = response.clone();
        const submitRes = await clone.json();
        if (submitRes && submitRes.submission_id) {
          window._lcSubmissionCodeById[String(submitRes.submission_id)] = submittedEntry;
        }
      } catch (e) {}
    }

    // Check check-status polling response (REST API)
    if (url.includes('/submissions/detail/') && url.includes('/check/')) {
      try {
        const idMatch = url.match(/\/submissions\/detail\/([^/]+)\//);
        const checkId = idMatch ? idMatch[1] : null;
        // Run code checks use alpha-numeric IDs; real submissions use digits
        if (checkId && /^\d+$/.test(checkId)) {
          const clone = response.clone();
          const data = await clone.json();
          if (data && (data.status_msg === 'Accepted' || data.status_code === 10)) {
            const slug = getTitleSlug();
            if (shouldDispatchSubmission(slug, checkId)) {
              const meta = {
                runtime: data.status_runtime || '',
                memory: data.status_memory || '',
                submissionId: checkId,
                code: typeof data.code === 'string' ? data.code : '',
                lang: data.lang || ''
              };
              dispatchSolvedSubmission(slug, meta);
            }
          }
        }
      } catch (e) {}
    } 
    
    // Check GraphQL response (New LeetCode layout submits via GraphQL)
    else if (url.includes('/graphql')) {
      try {
        const clone = response.clone();
        const data = await clone.json();
        if (data && data.data && data.data.submissionDetails) {
          const sd = data.data.submissionDetails;
          if (sd.statusDisplay === 'Accepted' || sd.statusCode === 10) {
            const slug = getTitleSlug();
            const submissionId = sd.id ? String(sd.id) : '';
            if (shouldDispatchSubmission(slug, submissionId)) {
              const meta = {
                runtime: sd.runtimeDisplay || '',
                memory: sd.memoryDisplay || '',
                submissionId,
                code: typeof sd.code === 'string' ? sd.code : '',
                lang: (sd.lang && typeof sd.lang === 'object' ? sd.lang.name : sd.lang) || ''
              };
              dispatchSolvedSubmission(slug, meta);
            }
          }
        }
      } catch (e) {}
    }

    return response;
  };
})();
