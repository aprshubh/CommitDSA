// @ts-check

/**
 * @fileoverview Injected script that runs in the MAIN execution world of GeeksforGeeks.
 * Intercepts GFG network requests, correlates submission IDs to exact submitted code,
 * and relays verified accepted submissions over a private MessageChannel port.
 */

(function () {
  const originalFetch = window.fetch;
  const nativeAddEventListener = window.addEventListener.bind(window);
  const nativeRemoveEventListener = window.removeEventListener.bind(window);
  const nativeDispatchEvent = window.dispatchEvent.bind(window);

  /** @type {MessagePort | null} */
  let bridgePort = null;
  let bridgeConnected = false;
  /** @type {Array<Object>} */
  const pendingBridgePayloads = [];

  /**
   * Maps submissionId -> { code, lang, slug, timestamp }
   * Stored in closure (never on window) so page scripts cannot tamper with cached code.
   * @type {Map<string, { code: string, lang: string, slug: string, timestamp: number }>}
   */
  const submissionCodeById = new Map();

  /**
   * Tracks submissions whose POST response did not include a submission ID.
   * Used only when strictly unambiguous (single submission in flight for slug).
   * @type {Array<{ id: number, code: string, lang: string, slug: string, timestamp: number, consumed: boolean }>}
   */
  const unassignedSubmissions = [];
  let submissionSeq = 0;

  /** @type {Map<string, number>} */
  const dispatchedSubmissions = new Map();

  // ─── Private MessageChannel Handshake (MAIN ↔ ISOLATED) ────────────────────

  function onProbeEvent(event) {
    if (bridgeConnected) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function onBridgeInitMessage(event) {
    if (bridgeConnected) return;
    if (event.source !== window || event.origin !== window.location.origin) return;
    if (!event.data || event.data.type !== '__COMMITDSA_BRIDGE_INIT__') return;
    const port = event.ports && event.ports[0];
    if (!port) return;

    event.stopImmediatePropagation();
    bridgeConnected = true;
    bridgePort = port;
    nativeRemoveEventListener('__commitdsa_probe__', onProbeEvent, true);
    nativeRemoveEventListener('message', onBridgeInitMessage, true);

    while (pendingBridgePayloads.length > 0) {
      const nextPayload = pendingBridgePayloads.shift();
      bridgePort.postMessage({
        type: 'CODESYNC_SUBMISSION_ACCEPTED',
        payload: nextPayload
      });
    }
  }

  nativeAddEventListener('__commitdsa_probe__', onProbeEvent, true);
  nativeAddEventListener('message', onBridgeInitMessage, true);
  nativeDispatchEvent(new Event('__commitdsa_inject_ready__'));

  function postAcceptedPayload(problemPayload) {
    if (bridgePort) {
      bridgePort.postMessage({
        type: 'CODESYNC_SUBMISSION_ACCEPTED',
        payload: problemPayload
      });
      return;
    }
    if (pendingBridgePayloads.length < 10) {
      pendingBridgePayloads.push(problemPayload);
    }
  }

  function pruneStaleEntries() {
    const now = Date.now();
    for (const [id, entry] of submissionCodeById.entries()) {
      if (now - entry.timestamp > 10 * 60 * 1000 || submissionCodeById.size > 100) {
        submissionCodeById.delete(id);
      }
    }
    for (let i = unassignedSubmissions.length - 1; i >= 0; i--) {
      if (now - unassignedSubmissions[i].timestamp > 2 * 60 * 1000) {
        unassignedSubmissions.splice(i, 1);
      }
    }
    for (const [key, ts] of dispatchedSubmissions.entries()) {
      if (now - ts > 10 * 60 * 1000) {
        dispatchedSubmissions.delete(key);
      }
    }
  }

  // ─── DOM Helpers ────────────────────────────────────────────────────────────

  function getTitleSlug() {
    const match = window.location.pathname.match(/\/problems\/([^/?#]+)/);
    return match ? match[1] : 'unknown-gfg-problem';
  }

  function getTitleFromDOM() {
    const el = document.querySelector('.problem-tab__name, .problem-title, h1[class*="title"], .problems-header h1, .problem-statement h1');
    if (el && el.textContent) return el.textContent.trim().replace(/\s+/g, ' ');
    return document.title.split(' - ')[0].split(' | ')[0].trim();
  }

  function getDifficultyFromDOM() {
    const descEl = document.querySelector('div[class*="problems_header_description"]');
    if (descEl) {
      const spans = descEl.querySelectorAll('span');
      for (const span of spans) {
        if (span.textContent && span.textContent.includes('Difficulty:')) {
          const strong = span.querySelector('strong');
          if (strong && strong.textContent) return strong.textContent.trim();
          const cleaned = span.textContent.replace('Difficulty:', '').trim();
          if (['School', 'Basic', 'Easy', 'Medium', 'Hard'].includes(cleaned)) return cleaned;
        }
      }
    }

    const selectors = [
      '.problems_header_strength__e835_',
      'div[class*="problems_header_strength"]',
      '.problem-tab__difficulty',
      '.problems-header .difficulty',
      '.problems_header_strength_rating__',
      'div[class*="problems_header_strength_rating"]'
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.textContent) {
        const txt = el.textContent.trim();
        if (['School', 'Basic', 'Easy', 'Medium', 'Hard'].includes(txt)) return txt;
      }
    }

    const container = document.querySelector('.problems-header, .problems_header_content, .problem-statement, .problem-tab');
    if (container) {
      const elements = container.querySelectorAll('div, span, p, a, h4');
      for (const el of elements) {
        if (el.childNodes.length === 1 || el.children.length === 0) {
          const txt = (el.textContent || '').trim();
          if (['School', 'Basic', 'Easy', 'Medium', 'Hard'].includes(txt)) {
            return txt;
          }
        }
      }
    }

    const elements = document.querySelectorAll('div, span, p, a, h4');
    for (const el of elements) {
      if (el.closest('nav') || el.closest('header') || el.closest('[class*="sidebar"]') || el.closest('[class*="recommend"]')) {
        continue;
      }
      if (el.childNodes.length === 1 || el.children.length === 0) {
        const txt = (el.textContent || '').trim();
        if (['School', 'Basic', 'Easy', 'Medium', 'Hard'].includes(txt)) {
          return txt;
        }
      }
    }

    return 'Unknown';
  }

  function getLanguageFromEditorFallback() {
    if (window.ace) {
      try {
        const editorEls = document.querySelectorAll('.ace_editor');
        for (let i = 0; i < editorEls.length; i++) {
          const editor = window.ace.edit(editorEls[i]);
          if (!editor.getReadOnly()) {
            const modeId = editor.getSession().getMode().$id || '';
            if (modeId) return modeId.split('/').pop();
          }
        }
      } catch (e) {}
    }
    try {
      const cm = document.querySelector('.CodeMirror');
      // @ts-ignore
      if (cm && cm.CodeMirror && typeof cm.CodeMirror.getOption === 'function') {
        // @ts-ignore
        const mode = cm.CodeMirror.getOption('mode');
        if (typeof mode === 'string' && mode) return mode.split('/').pop();
        if (mode && typeof mode === 'object' && mode.name) return String(mode.name);
      }
    } catch (e) {}
    return '';
  }

  // ─── Network Normalizer & Exact Correlation ────────────────────────────────

  /**
   * Resolves the exact submitted source code for an accepted GFG response.
   * Never scrapes live editor code or guesses across concurrent submissions.
   *
   * @param {string} currentSlug
   * @param {string} submissionId
   * @param {any} responseData
   * @param {{ code: string, lang: string, slug: string, timestamp: number } | null} [directSubmittedEntry]
   */
  function resolveCorrelatedSource(currentSlug, submissionId, responseData, directSubmittedEntry = null) {
    // 1. Authoritative code directly present in accepted response payload
    const responseCode = extractCodeFromResponse(responseData);
    if (responseCode) {
      const responseLang = extractLangFromResponse(responseData);
      const byId = submissionId ? submissionCodeById.get(submissionId) : null;
      return {
        code: responseCode,
        lang: responseLang || (byId && byId.lang) || (directSubmittedEntry && directSubmittedEntry.lang) || getLanguageFromEditorFallback() || 'cpp',
        slug: (byId && byId.slug) || currentSlug,
        sourceVerified: true
      };
    }

    // 2. Exact match by submissionId captured at submit time
    if (submissionId) {
      const matched = submissionCodeById.get(submissionId);
      if (matched && matched.code && matched.code.trim().length > 0) {
        return {
          code: matched.code,
          lang: matched.lang || getLanguageFromEditorFallback() || 'cpp',
          slug: matched.slug || currentSlug,
          sourceVerified: true
        };
      }

      // Same-request POST that returned both acceptance and a fresh submissionId
      if (directSubmittedEntry && directSubmittedEntry.code && directSubmittedEntry.code.trim().length > 0) {
        submissionCodeById.set(submissionId, directSubmittedEntry);
        return {
          code: directSubmittedEntry.code,
          lang: directSubmittedEntry.lang || getLanguageFromEditorFallback() || 'cpp',
          slug: directSubmittedEntry.slug || currentSlug,
          sourceVerified: true
        };
      }

      // Do NOT fall back to slug-level cache when a specific submissionId failed to match!
      return null;
    }

    // 3. Synchronous POST response where no submissionId was issued by server
    if (directSubmittedEntry && directSubmittedEntry.code && directSubmittedEntry.code.trim().length > 0) {
      return {
        code: directSubmittedEntry.code,
        lang: directSubmittedEntry.lang || getLanguageFromEditorFallback() || 'cpp',
        slug: directSubmittedEntry.slug || currentSlug,
        sourceVerified: false
      };
    }

    // 4. Legacy ID-less polling: allow ONLY if strictly 1 unambiguous submission is in flight for this slug
    const now = Date.now();
    const recentUnassignedForSlug = unassignedSubmissions.filter(
      (entry) => entry.slug === currentSlug && !entry.consumed && (now - entry.timestamp) < 30000
    );
    let recentAssignedForSlugCount = 0;
    for (const entry of submissionCodeById.values()) {
      if (entry.slug === currentSlug && (now - entry.timestamp) < 60000) {
        recentAssignedForSlugCount += 1;
      }
    }

    if (recentUnassignedForSlug.length === 1 && recentAssignedForSlugCount === 0) {
      const soleEntry = recentUnassignedForSlug[0];
      soleEntry.consumed = true;
      return {
        code: soleEntry.code,
        lang: soleEntry.lang || getLanguageFromEditorFallback() || 'cpp',
        slug: soleEntry.slug || currentSlug,
        sourceVerified: false
      };
    }

    return null;
  }

  function handleAcceptedResponse(currentSlug, submissionId, responseData, directSubmittedEntry = null) {
    pruneStaleEntries();
    const now = Date.now();

    if (submissionId) {
      const subKey = `_sub_${submissionId}`;
      const prev = dispatchedSubmissions.get(subKey);
      if (prev && (now - prev) < 300000) {
        return;
      }
    } else {
      const slugKey = `_last_${currentSlug}`;
      const prev = dispatchedSubmissions.get(slugKey);
      if (prev && (now - prev) <= 5000) {
        return;
      }
    }

    const correlated = resolveCorrelatedSource(currentSlug, submissionId, responseData, directSubmittedEntry);
    if (!correlated || !correlated.code || !correlated.code.trim()) {
      console.warn(
        `[CommitDSA] GFG: Could not correlate accepted submission ${submissionId || '(no-id)'} to exact submitted source code. Skipping sync to avoid uploading wrong solution.`
      );
      return;
    }

    if (submissionId) {
      dispatchedSubmissions.set(`_sub_${submissionId}`, now);
    } else {
      dispatchedSubmissions.set(`_last_${correlated.slug}`, now);
    }

    const problemPayload = {
      platform: 'GFG',
      title: getTitleFromDOM(),
      titleSlug: correlated.slug,
      difficulty: getDifficultyFromDOM(),
      lang: correlated.lang || 'cpp',
      code: correlated.code,
      url: `https://practice.geeksforgeeks.org/problems/${correlated.slug}/1`,
      topics: [],
      metadata: {
        submissionId: submissionId || '',
        sourceVerified: correlated.sourceVerified
      }
    };

    if (submissionId) {
      submissionCodeById.delete(submissionId);
    }

    postAcceptedPayload(problemPayload);
  }

  const EXACT_GFG_ACCEPTED_VERDICTS = new Set([
    'correct',
    'accepted',
    'correct answer',
    'problem solved successfully',
    'all test cases passed'
  ]);

  function isExactAcceptedVerdict(value) {
    if (typeof value !== 'string') return false;
    const normalized = value.toLowerCase().replace(/[!.\s]+/g, ' ').trim();
    if (!normalized) return false;
    if (/\b(incorrect|not\s+correct|wrong|failed|error|partial)\b/.test(normalized)) return false;
    return EXACT_GFG_ACCEPTED_VERDICTS.has(normalized);
  }

  function isGfgSubmissionEndpoint(url) {
    if (!url || typeof url !== 'string') return false;
    let parsed;
    try {
      parsed = new URL(url, window.location.origin);
    } catch (e) {
      return false;
    }
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'geeksforgeeks.org' && !host.endsWith('.geeksforgeeks.org')) {
      return false;
    }
    const lowerPath = parsed.pathname.toLowerCase();
    return (
      lowerPath.includes('/submit') ||
      lowerPath.includes('/submission') ||
      lowerPath.includes('/check') ||
      lowerPath.includes('/result') ||
      lowerPath.includes('/status')
    );
  }

  function isGfgAccepted(data) {
    if (!data || typeof data !== 'object') return false;
    if (data.status === 'SUCCESS' && (data.sub_status === 1 || data.view_mode === 'correct')) return true;
    if (data.view_mode === 'correct') return true;
    if (data.passed === true || data.allTestCasesPassed === true) return true;
    if (data.percent === 100 || data.percent === '100') return true;

    if (isExactAcceptedVerdict(data.verdict) || isExactAcceptedVerdict(data.result)) return true;
    if (data.message && typeof data.message === 'object') {
      if (
        isExactAcceptedVerdict(data.message.verdict) ||
        isExactAcceptedVerdict(data.message.status) ||
        isExactAcceptedVerdict(data.message.result)
      ) {
        return true;
      }
    }

    if (typeof data.message === 'string' && isExactAcceptedVerdict(data.message)) {
      return true;
    }
    return false;
  }

  function extractGfgSubmissionId(data) {
    if (!data || typeof data !== 'object') return '';
    const raw =
      data.submission_id ||
      data.sub_id ||
      data.submissionId ||
      data.id ||
      (data.results && (data.results.submission_id || data.results.sub_id || data.results.id)) ||
      (data.data && (data.data.submission_id || data.data.sub_id || data.data.id)) ||
      (data.message && typeof data.message === 'object' && (data.message.submission_id || data.message.sub_id)) ||
      '';
    return raw !== '' && raw !== null && raw !== undefined ? String(raw).trim() : '';
  }

  const RESERVED_GFG_SEGMENTS = new Set([
    'submit',
    'submission',
    'submissions',
    'check',
    'result',
    'results',
    'status',
    'user',
    'latest',
    'problems',
    'api',
    'v1',
    'v2',
    'v3'
  ]);

  function extractSubmissionIdFromUrl(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const parsed = new URL(url, window.location.origin);
      const fromQuery = parsed.searchParams.get('submission_id') || parsed.searchParams.get('sub_id') || parsed.searchParams.get('submissionId');
      if (fromQuery && /^[A-Za-z0-9_-]{2,80}$/.test(fromQuery.trim())) {
        return fromQuery.trim();
      }
      const match = parsed.pathname.match(/\/(?:submissions?|check|result|status)\/([A-Za-z0-9_-]{2,80})(?:\/|$)/i);
      if (match && match[1] && !RESERVED_GFG_SEGMENTS.has(match[1].toLowerCase())) {
        return match[1];
      }
    } catch (e) {}
    return '';
  }

  function extractCodeFromResponse(data) {
    if (!data || typeof data !== 'object') return '';
    const candidate =
      data.user_code ||
      data.source_code ||
      data.sourceCode ||
      (data.results && (data.results.user_code || data.results.source_code)) ||
      (data.data && (data.data.user_code || data.data.source_code)) ||
      '';
    return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate : '';
  }

  function extractLangFromResponse(data) {
    if (!data || typeof data !== 'object') return '';
    const candidate =
      data.lang ||
      data.language ||
      (data.results && (data.results.lang || data.results.language)) ||
      (data.data && (data.data.lang || data.data.language)) ||
      '';
    return typeof candidate === 'string' ? candidate.trim() : '';
  }

  // ─── Request Interceptor ───────────────────────────────────────────────────

  function parseGfgCodeSubmission(body) {
    if (!body) return null;
    try {
      let parsed = null;
      if (typeof body === 'string') {
        try {
          parsed = JSON.parse(body);
        } catch (e) {}
        if (!parsed) {
          parsed = Object.create(null);
          const params = new URLSearchParams(body);
          for (const [k, v] of params.entries()) {
            parsed[k] = v;
          }
        }
      } else if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
        parsed = Object.create(null);
        for (const [k, v] of body.entries()) {
          parsed[k] = v;
        }
      } else if (typeof FormData !== 'undefined' && body instanceof FormData) {
        parsed = Object.create(null);
        for (const [key, val] of body.entries()) {
          parsed[key] = val;
        }
      }

      if (parsed) {
        const code = parsed.source || parsed.code || parsed.source_code || parsed.sourceCode || parsed.user_code;
        const lang = parsed.lang || parsed.language || parsed.source_code_language || parsed.langCode || '';
        if (typeof code === 'string' && code.trim().length > 0) {
          return {
            code,
            lang: typeof lang === 'string' ? lang.trim() : '',
            slug: getTitleSlug(),
            timestamp: Date.now()
          };
        }
      }
    } catch (e) {}
    return null;
  }

  function recordSubmittedEntry(submittedEntry, responseData) {
    if (!submittedEntry) return '';
    const subId = extractGfgSubmissionId(responseData);
    if (subId) {
      submissionCodeById.set(subId, submittedEntry);
      return subId;
    }
    submissionSeq += 1;
    unassignedSubmissions.push({
      id: submissionSeq,
      ...submittedEntry,
      consumed: false
    });
    if (unassignedSubmissions.length > 20) {
      unassignedSubmissions.shift();
    }
    return '';
  }

  window.fetch = async function (...args) {
    const rawUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url ? args[0].url : '');
    const url = (rawUrl && !rawUrl.startsWith('http')) ? (window.location.origin + rawUrl) : rawUrl;
    const options = args[1] || (args[0] && args[0].method !== undefined ? args[0] : {});
    const method = (options.method || 'GET').toUpperCase();

    let submittedEntry = null;
    if (method === 'POST' && (url.includes('/submit') || url.includes('/submissions') || url.includes('practiceapi'))) {
      let body = options.body;
      if (body === undefined && args[0] && typeof args[0] === 'object' && typeof args[0].clone === 'function') {
        try {
          body = await args[0].clone().text();
        } catch (e) {}
      } else if (body === undefined && args[0] && args[0].body !== undefined) {
        body = args[0].body;
      }
      submittedEntry = parseGfgCodeSubmission(body);
    }

    const response = await originalFetch.apply(this, args);

    if (!isGfgSubmissionEndpoint(url) && !submittedEntry) {
      return response;
    }

    if (method === 'POST' || method === 'GET') {
      try {
        const clone = response.clone();
        const data = await clone.json();
        const boundId = submittedEntry ? recordSubmittedEntry(submittedEntry, data) : '';
        if (isGfgSubmissionEndpoint(url) && isGfgAccepted(data)) {
          const submissionId = boundId || extractGfgSubmissionId(data) || extractSubmissionIdFromUrl(url);
          handleAcceptedResponse(getTitleSlug(), submissionId, data, submittedEntry);
        }
      } catch (e) {
        if (submittedEntry) {
          recordSubmittedEntry(submittedEntry, null);
        }
      }
    }

    return response;
  };

  // XMLHttpRequest Interceptor (GFG legacy API support)
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    const rawUrl = typeof url === 'string' ? url : '';
    this._cdGfgUrl = (rawUrl && !rawUrl.startsWith('http')) ? (window.location.origin + rawUrl) : rawUrl;
    this._cdGfgMethod = (method || '').toUpperCase();
    return originalOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function (body) {
    const url = this._cdGfgUrl;
    const method = this._cdGfgMethod;

    let submittedEntry = null;
    if (method === 'POST' && url && (url.includes('/submit') || url.includes('/submissions') || url.includes('practiceapi'))) {
      submittedEntry = parseGfgCodeSubmission(body);
    }

    this.addEventListener('load', function () {
      if (!isGfgSubmissionEndpoint(url) && !submittedEntry) return;
      try {
        const data = JSON.parse(this.responseText);
        const boundId = submittedEntry ? recordSubmittedEntry(submittedEntry, data) : '';
        if (isGfgSubmissionEndpoint(url) && isGfgAccepted(data)) {
          const submissionId = boundId || extractGfgSubmissionId(data) || extractSubmissionIdFromUrl(url);
          handleAcceptedResponse(getTitleSlug(), submissionId, data, submittedEntry);
        }
      } catch (e) {
        if (submittedEntry) {
          recordSubmittedEntry(submittedEntry, null);
        }
      }
    });

    return originalSend.apply(this, arguments);
  };
})();
