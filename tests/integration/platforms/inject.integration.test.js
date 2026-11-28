import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const gfgInjectSource = fs.readFileSync(
  path.resolve('src/platforms/gfg/inject.js'),
  'utf8'
);
const lcInjectSource = fs.readFileSync(
  path.resolve('src/platforms/leetcode/inject.js'),
  'utf8'
);

/**
 * Boots an inject.js script in an isolated VM window context and connects
 * the private MessageChannel handshake just like content.js does at document_start.
 */
function createInjectHarness({ url, scriptSource, titleText = 'Two Sum', difficultyText = 'Medium', fetchImpl }) {
  const parsedUrl = new URL(url);
  const target = new EventTarget();
  const warnings = [];

  class FakeXMLHttpRequest extends EventTarget {
    open(method, reqUrl) {
      this._method = method;
      this._url = reqUrl;
    }
    send() {}
  }

  const fakeDocument = {
    title: `${titleText} | Practice`,
    querySelector: (sel) => {
      if (sel.includes('title')) return { textContent: titleText };
      if (sel.includes('difficulty') || sel.includes('strength')) return { textContent: difficultyText };
      return null;
    },
    querySelectorAll: () => []
  };

  const fakeWindow = {
    location: {
      href: parsedUrl.href,
      origin: parsedUrl.origin,
      pathname: parsedUrl.pathname,
      hostname: parsedUrl.hostname
    },
    document: fakeDocument,
    fetch: fetchImpl,
    XMLHttpRequest: FakeXMLHttpRequest,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    postMessage: (data, targetOrigin, transfer = []) => {
      const msgEvent = new Event('message', { cancelable: true });
      // @ts-ignore
      msgEvent.data = data;
      // @ts-ignore
      msgEvent.origin = targetOrigin === '*' ? parsedUrl.origin : targetOrigin;
      // @ts-ignore
      msgEvent.source = fakeWindow;
      // @ts-ignore
      msgEvent.ports = transfer;
      target.dispatchEvent(msgEvent);
    },
    // Simulate a live Monaco/Ace editor holding DIFFERENT/WRONG code to ensure fallbacks never scrape it
    monaco: {
      editor: {
        getEditors: () => [{
          getDomNode: () => ({ clientWidth: 500, clientHeight: 400 }),
          getModel: () => ({
            getValue: () => '/* WRONG LIVE MONACO EDITOR CODE */',
            getLanguageId: () => 'cpp'
          })
        }],
        getModels: () => []
      }
    },
    ace: {
      edit: () => ({
        getReadOnly: () => false,
        getValue: () => '/* WRONG LIVE ACE EDITOR CODE */',
        getSession: () => ({ getMode: () => ({ $id: 'ace/mode/c_cpp' }) })
      })
    }
  };

  const context = {
    window: fakeWindow,
    document: fakeDocument,
    XMLHttpRequest: FakeXMLHttpRequest,
    Event,
    CustomEvent,
    URL,
    URLSearchParams,
    FormData: globalThis.FormData,
    console: {
      log: () => {},
      warn: (...args) => warnings.push(args.join(' ')),
      error: () => {}
    },
    Date,
    Set,
    Map,
    JSON,
    String,
    Number,
    Boolean,
    Object,
    RegExp,
    Array,
    Promise
  };

  vm.runInNewContext(scriptSource, context);

  // Perform the private MessageChannel handshake (identical to content.js)
  const receivedPayloads = [];
  const probeNotCanceled = fakeWindow.dispatchEvent(new Event('__commitdsa_probe__', { cancelable: true }));
  expect(probeNotCanceled).toBe(false); // inject.js must acknowledge probe before handshake

  const channel = new MessageChannel();
  channel.port1.onmessage = (ev) => {
    if (ev.data && ev.data.type === 'CODESYNC_SUBMISSION_ACCEPTED') {
      receivedPayloads.push(ev.data.payload);
    }
  };
  channel.port1.start();
  fakeWindow.postMessage({ type: '__COMMITDSA_BRIDGE_INIT__' }, parsedUrl.origin, [channel.port2]);

  // Subsequent probes from page scripts after handshake must NOT be acknowledged
  const secondProbe = fakeWindow.dispatchEvent(new Event('__commitdsa_probe__', { cancelable: true }));
  expect(secondProbe).toBe(true);

  return { fakeWindow, receivedPayloads, warnings, close: () => channel.port1.close() };
}

function jsonResponse(bodyObj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    clone() {
      return jsonResponse(bodyObj, status);
    },
    async json() {
      return bodyObj;
    }
  };
}

describe('Platform inject.js submission correlation tests', () => {
  it('GFG: correlates accepted response to exact submission A even when submission B is submitted before A finishes', async () => {
    const fetchMock = vi.fn(async (url, opts = {}) => {
      if (opts.method === 'POST' && String(url).includes('/submit')) {
        const parsed = JSON.parse(opts.body);
        if (parsed.source.includes('SOLUTION_A')) {
          return jsonResponse({ submission_id: 'gfg_sub_A' });
        }
        return jsonResponse({ submission_id: 'gfg_sub_B' });
      }
      if (String(url).includes('/submission/gfg_sub_A')) {
        return jsonResponse({
          submission_id: 'gfg_sub_A',
          status: 'SUCCESS',
          sub_status: 1,
          verdict: 'Problem Solved Successfully'
        });
      }
      return jsonResponse({});
    });

    const harness = createInjectHarness({
      url: 'https://practice.geeksforgeeks.org/problems/detect-loop-in-linked-list/1',
      scriptSource: gfgInjectSource,
      titleText: 'Detect Loop in linked list',
      difficultyText: 'Medium',
      fetchImpl: fetchMock
    });

    try {
      // 1. Submit Solution A
      await harness.fakeWindow.fetch('https://practiceapi.geeksforgeeks.org/api/latest/problems/submit/', {
        method: 'POST',
        body: JSON.stringify({ source: 'bool solve() { /* SOLUTION_A */ return true; }', lang: 'cpp' })
      });

      // 2. Submit Solution B BEFORE A's verdict arrives
      await harness.fakeWindow.fetch('https://practiceapi.geeksforgeeks.org/api/latest/problems/submit/', {
        method: 'POST',
        body: JSON.stringify({ source: 'bool solve() { /* SOLUTION_B_UNACCEPTED */ return false; }', lang: 'python3' })
      });

      // 3. Submission A's status poll returns Accepted
      await harness.fakeWindow.fetch('https://practiceapi.geeksforgeeks.org/api/latest/submission/gfg_sub_A/status/', {
        method: 'GET'
      });

      await new Promise(resolve => setTimeout(resolve, 30));

      expect(harness.receivedPayloads.length).toBe(1);
      expect(harness.receivedPayloads[0].code).toContain('SOLUTION_A');
      expect(harness.receivedPayloads[0].code).not.toContain('SOLUTION_B');
      expect(harness.receivedPayloads[0].lang).toBe('cpp');
      expect(harness.receivedPayloads[0].metadata).toEqual({
        submissionId: 'gfg_sub_A',
        sourceVerified: true
      });
    } finally {
      harness.close();
    }
  });

  it('GFG: refuses to guess or scrape live editor when concurrent ID-less submissions are ambiguous', async () => {
    const fetchMock = vi.fn(async (url, opts = {}) => {
      if (opts.method === 'POST') {
        return jsonResponse({ queued: true }); // No submission_id returned
      }
      return jsonResponse({ status: 'SUCCESS', view_mode: 'correct' }); // No submission_id in poll either
    });

    const harness = createInjectHarness({
      url: 'https://practice.geeksforgeeks.org/problems/two-sum/1',
      scriptSource: gfgInjectSource,
      fetchImpl: fetchMock
    });

    try {
      await harness.fakeWindow.fetch('https://practiceapi.geeksforgeeks.org/api/submit', {
        method: 'POST',
        body: JSON.stringify({ source: 'int a() { return 1; }', lang: 'cpp' })
      });
      await harness.fakeWindow.fetch('https://practiceapi.geeksforgeeks.org/api/submit', {
        method: 'POST',
        body: JSON.stringify({ source: 'int b() { return 2; }', lang: 'cpp' })
      });

      await harness.fakeWindow.fetch('https://practiceapi.geeksforgeeks.org/api/result', {
        method: 'GET'
      });

      await new Promise(resolve => setTimeout(resolve, 30));

      expect(harness.receivedPayloads.length).toBe(0);
      expect(harness.warnings.some(w => w.includes('Could not correlate accepted submission'))).toBe(true);
    } finally {
      harness.close();
    }
  });

  it('LeetCode: correlates accepted submission ID to exact submitted code and refuses unverified fallbacks', async () => {
    const fetchMock = vi.fn(async (url, opts = {}) => {
      if (opts.method === 'POST' && String(url).includes('/submit/')) {
        const parsed = JSON.parse(opts.body);
        if (parsed.typed_code.includes('LC_SOLUTION_A')) {
          return jsonResponse({ submission_id: 5001 });
        }
        return jsonResponse({ submission_id: 5002 });
      }
      if (String(url).includes('/submissions/detail/5001/check/')) {
        return jsonResponse({
          status_code: 10,
          status_msg: 'Accepted',
          status_runtime: '4 ms',
          status_memory: '10.2 MB'
        });
      }
      if (String(url).includes('/submissions/detail/9999/check/')) {
        // Unknown submission ID with no code in check response
        return jsonResponse({
          status_code: 10,
          status_msg: 'Accepted'
        });
      }
      return jsonResponse({});
    });

    const harness = createInjectHarness({
      url: 'https://leetcode.com/problems/two-sum/',
      scriptSource: lcInjectSource,
      titleText: '1. Two Sum',
      difficultyText: 'Easy',
      fetchImpl: fetchMock
    });

    try {
      // Submit A (5001) and then Submit B (5002)
      await harness.fakeWindow.fetch('https://leetcode.com/problems/two-sum/submit/', {
        method: 'POST',
        body: JSON.stringify({ typed_code: 'class Solution { /* LC_SOLUTION_A */ };', lang: 'cpp' })
      });
      await harness.fakeWindow.fetch('https://leetcode.com/problems/two-sum/submit/', {
        method: 'POST',
        body: JSON.stringify({ typed_code: 'class Solution { /* LC_SOLUTION_B */ };', lang: 'python3' })
      });

      // 1. Unknown submission ID 9999 arrives -> must NOT fall back to 5002 or Monaco editor!
      await harness.fakeWindow.fetch('https://leetcode.com/submissions/detail/9999/check/', {
        method: 'GET'
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(harness.receivedPayloads.length).toBe(0);
      expect(harness.warnings.some(w => w.includes('9999'))).toBe(true);

      // 2. Submission 5001 arrives -> must match exact LC_SOLUTION_A!
      await harness.fakeWindow.fetch('https://leetcode.com/submissions/detail/5001/check/', {
        method: 'GET'
      });
      await new Promise(resolve => setTimeout(resolve, 30));

      expect(harness.receivedPayloads.length).toBe(1);
      expect(harness.receivedPayloads[0].code).toContain('LC_SOLUTION_A');
      expect(harness.receivedPayloads[0].code).not.toContain('LC_SOLUTION_B');
      expect(harness.receivedPayloads[0].code).not.toContain('WRONG LIVE MONACO');
      expect(harness.receivedPayloads[0].lang).toBe('cpp');
      expect(harness.receivedPayloads[0].metadata.submissionId).toBe('5001');
      expect(harness.receivedPayloads[0].metadata.sourceVerified).toBe(true);
    } finally {
      harness.close();
    }
  });

  it('LeetCode: parses URLSearchParams and Request-like submission bodies without consuming the original request', async () => {
    const fetchMock = vi.fn(async (input, opts = {}) => {
      const url = typeof input === 'string' ? input : input.url;
      if (String(url).includes('/submit/')) {
        return jsonResponse({ submission_id: 6001 });
      }
      if (String(url).includes('/submissions/detail/6001/check/')) {
        return jsonResponse({ status_code: 10, status_msg: 'Accepted' });
      }
      return jsonResponse({});
    });

    const harness = createInjectHarness({
      url: 'https://leetcode.com/problems/two-sum/',
      scriptSource: lcInjectSource,
      titleText: '1. Two Sum',
      difficultyText: 'Easy',
      fetchImpl: fetchMock
    });

    try {
      const fakeReq = {
        url: 'https://leetcode.com/problems/two-sum/submit/',
        method: 'POST',
        clone: () => ({
          text: async () => JSON.stringify({ typed_code: 'int reqCloneCode() { return 42; }', lang: 'cpp' })
        })
      };
      await harness.fakeWindow.fetch(fakeReq);
      await harness.fakeWindow.fetch('https://leetcode.com/submissions/detail/6001/check/', { method: 'GET' });
      await new Promise(resolve => setTimeout(resolve, 20));

      expect(harness.receivedPayloads.length).toBe(1);
      expect(harness.receivedPayloads[0].code).toContain('reqCloneCode()');
    } finally {
      harness.close();
    }
  });
});
