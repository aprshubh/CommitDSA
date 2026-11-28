// @ts-check

/**
 * @fileoverview Injected script that runs in the MAIN execution world of LeetCode.
 * Intercepts LeetCode network requests, correlates submission IDs to exact submitted source code,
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
   * Kept in closure so page scripts cannot inspect or spoof cached code.
   * @type {Map<string, { code: string, lang: string, slug: string, timestamp: number }>}
   */
  const submissionCodeById = new Map();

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
    for (const [key, ts] of dispatchedSubmissions.entries()) {
      if (now - ts > 10 * 60 * 1000) {
        dispatchedSubmissions.delete(key);
      }
    }
  }

  // ─── DOM Helpers ────────────────────────────────────────────────────────────

  function getTitleSlug() {
    const match = window.location.pathname.match(/\/problems\/([^/?#]+)/);
    return match ? match[1] : 'unknown-leetcode-problem';
  }

  function getTitleFromDOM() {
    const el = document.querySelector('div[class*="text-title-large"], div[data-cy="question-title"], .question-title');
    if (el && el.textContent) return el.textContent.trim();
    return document.title.split(' - ')[0].split(' | ')[0].trim();
  }

  function getDifficultyFromDOM() {
    const lcDiff = document.querySelector('[class*="text-difficulty-"], [class*="text-easy"], [class*="text-medium"], [class*="text-hard"]');
    if (lcDiff && lcDiff.textContent) {
      const txt = lcDiff.textContent.trim();
      if (['Easy', 'Medium', 'Hard'].includes(txt)) return txt;
    }
    const elements = document.querySelectorAll('div, span, p, a, h4');
    for (const el of elements) {
      if (el.closest('nav') || el.closest('header') || el.closest('[class*="sidebar"]') || el.closest('[class*="recommend"]')) {
        continue;
      }
      if (el.childNodes.length === 1 || el.children.length === 0) {
        const txt = (el.textContent || '').trim();
        if (['Easy', 'Medium', 'Hard'].includes(txt)) return txt;
      }
    }
    return 'Medium';
  }

  function getLanguageFromMonacoFallback() {
    // @ts-ignore
    if (window.monaco && window.monaco.editor) {
      try {
        // @ts-ignore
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

  // ─── Network Normalizer & Exact Correlation ────────────────────────────────

  /**
   * Deduplicates accepted submission events by submissionId when available,
   * falling back to a 5-second slug window only when submissionId is absent.
   *
   * @param {string} slug
   * @param {string} [submissionId]
   * @returns {boolean}
   */
  function shouldDispatchSubmission(slug, submissionId) {
    const now = Date.now();
    if (submissionId) {
      const subKey = `sub_${submissionId}`;
      const prev = dispatchedSubmissions.get(subKey);
      if (prev && (now - prev) < 300000) {
        return false;
      }
      dispatchedSubmissions.set(subKey, now);
      return true;
    }
    const slugKey = `slug_${slug}`;
    const prev = dispatchedSubmissions.get(slugKey);
    if (prev && (now - prev) <= 5000) {
      return false;
    }
    dispatchedSubmissions.set(slugKey, now);
    return true;
  }

  /**
   * Builds the normalized payload and posts it over the private bridge.
   * Strictly requires either code in the accepted response or an exact submissionId match.
   * Never falls back to slug-wide caches or live Monaco editor scraping to avoid syncing unrelated edits.
   *
   * @param {string} currentSlug
   * @param {Object} [meta]
   */
  function dispatchSolvedSubmission(currentSlug, meta = {}) {
    pruneStaleEntries();

    let code = '';
    let lang = '';
    let resolvedSlug = currentSlug;
    let sourceVerified = false;

    const submissionId = meta.submissionId ? String(meta.submissionId).trim() : '';

    // 1. Highest priority: code directly from the accepted response payload (e.g. GraphQL submissionDetails)
    if (typeof meta.code === 'string' && meta.code.trim().length > 0) {
      code = meta.code;
      if (meta.lang) lang = meta.lang;
      if (meta.slug) resolvedSlug = meta.slug;
      sourceVerified = true;
    }

    // 2. Next priority: exact cached submit payload matched by submissionId
    if (!code && submissionId) {
      const byId = submissionCodeById.get(submissionId);
      if (byId && byId.code && byId.code.trim().length > 0) {
        code = byId.code;
        if (!lang && byId.lang) lang = byId.lang;
        if (byId.slug) resolvedSlug = byId.slug;
        sourceVerified = true;
      }
    }

    if (!code || code.trim().length === 0) {
      console.warn(
        `[CommitDSA] LeetCode: Exact source code for accepted submission ${submissionId || '(unknown)'} could not be verified. Skipping sync to avoid uploading unrelated code.`
      );
      return;
    }

    if (!lang) {
      lang = getLanguageFromMonacoFallback();
    }

    if (!shouldDispatchSubmission(resolvedSlug, submissionId)) {
      return;
    }

    const cleanMeta = {
      runtime: meta.runtime || '',
      memory: meta.memory || '',
      submissionId,
      sourceVerified
    };

    const problemPayload = {
      platform: 'LeetCode',
      title: getTitleFromDOM(),
      titleSlug: resolvedSlug,
      difficulty: getDifficultyFromDOM(),
      lang: lang || 'cpp',
      code,
      url: `https://leetcode.com/problems/${resolvedSlug}/`,
      topics: [],
      metadata: cleanMeta
    };

    if (submissionId) {
      submissionCodeById.delete(submissionId);
    }

    postAcceptedPayload(problemPayload);
  }

  // ─── Request Interceptor ───────────────────────────────────────────────────

  function parseLcCodeSubmission(url, body) {
    if (!body) return null;
    try {
      let parsed = null;
      if (typeof body === 'string') {
        try {
          parsed = JSON.parse(body);
        } catch (e) {
          const params = new URLSearchParams(body);
          if (params.has('typed_code') || params.has('code') || params.has('source_code')) {
            parsed = Object.fromEntries(params.entries());
          }
        }
      } else if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
        parsed = Object.fromEntries(body.entries());
      } else if (typeof FormData !== 'undefined' && body instanceof FormData) {
        parsed = Object.create(null);
        for (const [k, v] of body.entries()) {
          parsed[k] = v;
        }
      }
      if (!parsed || typeof parsed !== 'object') return null;
      // Support both REST (/problems/<slug>/submit/) and GraphQL submit mutations
      const vars = parsed.variables && typeof parsed.variables === 'object' ? parsed.variables : null;
      const input = vars && vars.input && typeof vars.input === 'object' ? vars.input : vars;
      const code =
        parsed.typed_code ||
        parsed.code ||
        parsed.source_code ||
        (input && (input.typedCode || input.typed_code || input.code));
      const lang =
        parsed.lang ||
        parsed.language ||
        (input && (input.lang || input.languageSlug || input.language)) ||
        '';
      const urlSlugMatch = url.match(/\/problems\/([^/?#]+)\/submit/);
      const slug =
        (urlSlugMatch && urlSlugMatch[1]) ||
        (input && (input.titleSlug || input.questionSlug)) ||
        getTitleSlug();

      if (typeof code === 'string' && code.trim().length > 0) {
        return {
          code,
          lang: typeof lang === 'string' ? lang.trim() : '',
          slug,
          timestamp: Date.now()
        };
      }
    } catch (e) {}
    return null;
  }

  function extractSubmittedIdFromResponse(submitRes) {
    if (!submitRes || typeof submitRes !== 'object') return '';
    const direct = submitRes.submission_id || submitRes.submissionId;
    if (direct) return String(direct).trim();
    const gqlData = submitRes.data;
    if (gqlData && typeof gqlData === 'object') {
      const id =
        gqlData.submitCode?.submissionId ||
        gqlData.submitCode?.submission_id ||
        gqlData.submitSolution?.submissionId ||
        gqlData.submitSolution?.submission_id;
      if (id) return String(id).trim();
    }
    return '';
  }

  window.fetch = async function (...args) {
    const rawUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url ? args[0].url : '');
    const url = (rawUrl && !rawUrl.startsWith('http')) ? (window.location.origin + rawUrl) : rawUrl;
    const options = args[1] || (args[0] && args[0].method !== undefined ? args[0] : {});
    const method = (options.method || 'GET').toUpperCase();

    let submittedEntry = null;
    if (method === 'POST' && (url.includes('/submit') || url.includes('/submissions') || url.includes('/graphql'))) {
      let body = options.body;
      if (body === undefined && args[0] && typeof args[0] === 'object' && typeof args[0].clone === 'function') {
        try {
          body = await args[0].clone().text();
        } catch (e) {}
      } else if (body === undefined && args[0] && args[0].body !== undefined) {
        body = args[0].body;
      }
      submittedEntry = parseLcCodeSubmission(url, body);
    }

    const response = await originalFetch.apply(this, args);

    if (!url) return response;

    // Bind returned submission_id to the exact submitted code payload
    if (method === 'POST' && submittedEntry && (url.includes('/submit') || url.includes('/graphql'))) {
      try {
        const clone = response.clone();
        const submitRes = await clone.json();
        const boundId = extractSubmittedIdFromResponse(submitRes);
        if (boundId) {
          submissionCodeById.set(boundId, submittedEntry);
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
      } catch (e) {}
    } else if (url.includes('/graphql')) {
      // Check GraphQL response (New LeetCode layout submits/polls via GraphQL)
      try {
        const clone = response.clone();
        const data = await clone.json();
        if (data && data.data && data.data.submissionDetails) {
          const sd = data.data.submissionDetails;
          if (sd.statusDisplay === 'Accepted' || sd.statusCode === 10) {
            const slug = (sd.question && sd.question.titleSlug) ? String(sd.question.titleSlug) : getTitleSlug();
            const submissionId = sd.id ? String(sd.id) : '';
            const meta = {
              runtime: sd.runtimeDisplay || '',
              memory: sd.memoryDisplay || '',
              submissionId,
              slug,
              code: typeof sd.code === 'string' ? sd.code : '',
              lang: (sd.lang && typeof sd.lang === 'object' ? sd.lang.name : sd.lang) || ''
            };
            dispatchSolvedSubmission(slug, meta);
          }
        }
      } catch (e) {}
    }

    return response;
  };
})();
