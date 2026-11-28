import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const contentScriptSource = fs.readFileSync(
  path.resolve('src/content/content.js'),
  'utf8'
);

/**
 * Minimal DOM element shim supporting Shadow DOM, attributes, children, and event listeners
 * so content.js and its manual confirmation modal queue can be tested deterministically in Node.
 */
class MiniElement extends EventTarget {
  constructor(tagName) {
    super();
    this.tagName = tagName.toUpperCase();
    this.id = '';
    this.className = '';
    this.textContent = '';
    this.innerHTML = '';
    this.type = '';
    this.value = '';
    this.title = '';
    this.rel = '';
    this.href = '';
    this.htmlFor = '';
    this.disabled = false;
    this.style = {};
    this.attributes = new Map();
    this.children = [];
    this.parentNode = null;
    this._shadowRoot = null;
    this.classList = {
      _set: new Set(),
      add: (...cls) => cls.forEach(c => this.classList._set.add(c)),
      remove: (...cls) => cls.forEach(c => this.classList._set.delete(c)),
      contains: (c) => this.classList._set.has(c)
    };
  }

  setAttribute(k, v) {
    this.attributes.set(k, String(v));
  }

  appendChild(child) {
    if (child && typeof child === 'object') {
      child.parentNode = this;
      this.children.push(child);
    }
    return child;
  }

  remove() {
    if (this.parentNode) {
      const idx = this.parentNode.children.indexOf(this);
      if (idx !== -1) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
  }

  attachShadow() {
    const root = new MiniElement('shadow-root');
    this._shadowRoot = root;
    return root;
  }

  focus() {}

  findById(targetId) {
    if (this.id === targetId) return this;
    for (const child of this.children) {
      if (child.findById) {
        const found = child.findById(targetId);
        if (found) return found;
      }
    }
    return null;
  }
}

function createContentHarness({ url = 'https://leetcode.com/problems/two-sum/', syncMode = 'auto' } = {}) {
  const parsedUrl = new URL(url);
  const winTarget = new EventTarget();
  const docTarget = new EventTarget();
  const body = new MiniElement('body');
  const sentMessages = [];
  const storedItems = {};

  /** @type {MessagePort | null} */
  let capturedInjectPort = null;

  // Simulate inject.js already waiting at document_start to receive the private MessagePort
  winTarget.addEventListener('__commitdsa_probe__', (ev) => {
    ev.preventDefault();
    ev.stopImmediatePropagation();
  }, true);

  winTarget.addEventListener('message', (ev) => {
    // @ts-ignore
    if (ev.data && ev.data.type === '__COMMITDSA_BRIDGE_INIT__' && ev.ports && ev.ports[0]) {
      ev.stopImmediatePropagation();
      // @ts-ignore
      capturedInjectPort = ev.ports[0];
    }
  }, true);

  const fakeDocument = {
    body,
    activeElement: null,
    createElement: (tag) => new MiniElement(tag),
    createTextNode: (txt) => ({ textContent: txt }),
    getElementById: (id) => body.findById(id),
    contains: () => true,
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget)
  };

  const fakeWindow = {
    location: {
      href: parsedUrl.href,
      origin: parsedUrl.origin,
      hostname: parsedUrl.hostname
    },
    document: fakeDocument,
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    matchMedia: () => ({ matches: true }), // prefers-reduced-motion: reduce -> 0ms close delay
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
      winTarget.dispatchEvent(msgEvent);
    }
  };

  const fakeChrome = {
    runtime: {
      lastError: null,
      getURL: (p) => `chrome-extension://test/${p}`,
      sendMessage: vi.fn((msg, cb) => {
        sentMessages.push(msg);
        if (!cb) return;
        if (msg.type === 'ENRICH_SUBMISSION_DETAILS') {
          cb({ ...msg.data, title: `Enriched ${msg.data.title}` });
        } else if (msg.type === 'REGISTER_LOCAL_SOLVE') {
          cb({ success: true });
        } else if (msg.type === 'CHECK_SYNC_CONFIG') {
          cb({ githubEnabled: true, syncMode });
        } else if (msg.type === 'GET_THEME') {
          cb({ theme: 'dark' });
        } else if (msg.type === 'COMMIT_SUBMISSION') {
          cb({ success: true, queued: false });
        } else if (msg.type === 'GET_REPO_INFO') {
          cb('aprshubh/DSA');
        } else if (msg.type === 'GET_SYNC_PATH') {
          cb(`LeetCode/Easy/${msg.data.slug}.cpp`);
        } else if (msg.type === 'CHECK_PATH_CONFLICT') {
          cb({ conflict: false });
        }
      })
    },
    storage: {
      local: {
        get: (_keys, cb) => cb({ theme: 'dark' }),
        set: (items) => Object.assign(storedItems, items)
      }
    }
  };

  const context = {
    window: fakeWindow,
    document: fakeDocument,
    HTMLElement: MiniElement,
    chrome: fakeChrome,
    fetch: vi.fn(async () => ({ ok: true, text: async () => '.algosync-modal-card {}' })),
    requestAnimationFrame: (fn) => fn(),
    setTimeout,
    clearTimeout,
    MessageChannel,
    Event,
    URL,
    Object,
    Array,
    String,
    Promise,
    Date,
    console: { log: () => {}, warn: () => {}, error: () => {} }
  };

  vm.runInNewContext(contentScriptSource, context);

  return {
    fakeWindow,
    fakeDocument,
    body,
    sentMessages,
    storedItems,
    sendOverAuthenticPort: (payload) => {
      if (!capturedInjectPort) throw new Error('Private MessagePort was not initialized');
      capturedInjectPort.postMessage({
        type: 'CODESYNC_SUBMISSION_ACCEPTED',
        payload
      });
    },
    close: () => {
      if (capturedInjectPort) capturedInjectPort.close();
    }
  };
}

describe('content.js security & modal queue integration tests', () => {
  it('completely ignores spoofed window.postMessage events from page JavaScript in auto-sync mode', async () => {
    const harness = createContentHarness({ syncMode: 'auto' });

    try {
      // Malicious website script attempts to spoof CODESYNC_SUBMISSION_ACCEPTED via window.postMessage
      harness.fakeWindow.postMessage(
        {
          type: 'CODESYNC_SUBMISSION_ACCEPTED',
          payload: {
            platform: 'LeetCode',
            title: 'Spoofed Problem',
            titleSlug: 'two-sum',
            difficulty: 'Easy',
            lang: 'cpp',
            code: '/* MALICIOUS SPOOFED PAYLOAD */',
            url: 'https://leetcode.com/problems/two-sum/'
          }
        },
        'https://leetcode.com'
      );

      await new Promise(resolve => setTimeout(resolve, 40));

      // Zero messages should reach the background service worker
      expect(harness.sentMessages.length).toBe(0);

      // Authentic submission over the private MessagePort succeeds and does NOT store raw code in storage
      harness.sendOverAuthenticPort({
        platform: 'LeetCode',
        title: 'Two Sum',
        titleSlug: 'two-sum',
        difficulty: 'Easy',
        lang: 'cpp',
        code: 'class Solution { public: vector<int> twoSum() { return {}; } };',
        url: 'https://leetcode.com/problems/two-sum/',
        metadata: { submissionId: '777', sourceVerified: true }
      });

      await new Promise(resolve => setTimeout(resolve, 40));

      const commitMsg = harness.sentMessages.find(m => m.type === 'COMMIT_SUBMISSION');
      expect(commitMsg).toBeTruthy();
      expect(commitMsg.autoSync).toBe(true);
      expect(commitMsg.data.metadata.submissionId).toBe('777');
      // Content script must never write directly to chrome.storage.local (TRUSTED_CONTEXTS isolation)
      expect(Object.keys(harness.storedItems).length).toBe(0);
    } finally {
      harness.close();
    }
  });

  it('queues multiple manual confirmation prompts instead of dropping submissions while modal is open', async () => {
    const harness = createContentHarness({ syncMode: 'manual' });

    try {
      // Rapidly solve two distinct problems while in manual mode
      harness.sendOverAuthenticPort({
        platform: 'LeetCode',
        title: '1. Two Sum',
        titleSlug: 'two-sum',
        difficulty: 'Easy',
        lang: 'cpp',
        code: 'int solveOne() { return 1; }',
        url: 'https://leetcode.com/problems/two-sum/'
      });

      harness.sendOverAuthenticPort({
        platform: 'LeetCode',
        title: '2. Add Two Numbers',
        titleSlug: 'add-two-numbers',
        difficulty: 'Medium',
        lang: 'cpp',
        code: 'int solveTwo() { return 2; }',
        url: 'https://leetcode.com/problems/add-two-numbers/'
      });

      await new Promise(resolve => setTimeout(resolve, 40));

      // First modal is mounted for Problem 1
      const firstHost = harness.fakeDocument.getElementById('algosync-manual-modal-host');
      expect(firstHost).toBeTruthy();
      const firstCancelBtn = firstHost._shadowRoot.findById('algosync-cancel-btn');
      expect(firstCancelBtn).toBeTruthy();

      // Dismiss Modal 1 -> Modal 2 must automatically mount for Problem 2!
      firstCancelBtn.dispatchEvent(new Event('click'));
      await new Promise(resolve => setTimeout(resolve, 40));

      const secondHost = harness.fakeDocument.getElementById('algosync-manual-modal-host');
      expect(secondHost).toBeTruthy();
      expect(secondHost).not.toBe(firstHost);

      // Verify path input on second modal corresponds to second problem ('add-two-numbers')
      const secondPathInput = secondHost._shadowRoot.findById('algosync-path-input');
      expect(secondPathInput.value).toBe('LeetCode/Easy/add-two-numbers.cpp');
    } finally {
      harness.close();
    }
  });

  it('rejects invalid platform payloads (mismatched host, bad slug, empty code) before messaging background', async () => {
    const harness = createContentHarness({
      url: 'https://leetcode.com/problems/two-sum/',
      syncMode: 'auto'
    });

    try {
      // 1. GFG payload arriving on leetcode.com
      harness.sendOverAuthenticPort({
        platform: 'GFG',
        title: 'Wrong Host',
        titleSlug: 'two-sum',
        lang: 'cpp',
        code: 'int main() {}'
      });

      // 2. Path traversal in titleSlug
      harness.sendOverAuthenticPort({
        platform: 'LeetCode',
        title: 'Bad Slug',
        titleSlug: '../etc/passwd',
        lang: 'cpp',
        code: 'int main() {}'
      });

      // 3. Empty code
      harness.sendOverAuthenticPort({
        platform: 'LeetCode',
        title: 'Empty',
        titleSlug: 'two-sum',
        lang: 'cpp',
        code: '    '
      });

      await new Promise(resolve => setTimeout(resolve, 40));
      expect(harness.sentMessages.length).toBe(0);
    } finally {
      harness.close();
    }
  });
});
