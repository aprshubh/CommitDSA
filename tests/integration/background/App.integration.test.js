import { beforeEach, describe, it, expect, vi } from 'vitest';
import { QUEUE_STATUS } from '../../../src/utils/constants.js';

const mockStore = {};
const storageChangeListeners = [];
const messageListeners = [];
const registeredScripts = [];

global.fetch = vi.fn();

// @ts-ignore
global.chrome = {
  runtime: {
    id: 'ext-commitdsa-test',
    lastError: null,
    getURL: (path = '') => `chrome-extension://ext-commitdsa-test/${path}`,
    onInstalled: { addListener: vi.fn() },
    onMessage: {
      addListener: vi.fn((fn) => {
        messageListeners.push(fn);
      })
    }
  },
  tabs: {
    create: vi.fn()
  },
  alarms: {
    get: vi.fn().mockResolvedValue(null),
    create: vi.fn(),
    clear: vi.fn().mockResolvedValue(true),
    onAlarm: { addListener: vi.fn() }
  },
  scripting: {
    getRegisteredContentScripts: vi.fn(async () => [...registeredScripts]),
    registerContentScripts: vi.fn(async (scripts) => {
      for (const s of scripts) registeredScripts.push(s);
    }),
    unregisterContentScripts: vi.fn(async ({ ids }) => {
      for (const id of ids) {
        const idx = registeredScripts.findIndex(s => s.id === id);
        if (idx !== -1) registeredScripts.splice(idx, 1);
      }
    })
  },
  storage: {
    onChanged: {
      addListener: vi.fn((fn) => {
        storageChangeListeners.push(fn);
      })
    },
    local: {
      setAccessLevel: vi.fn().mockResolvedValue(undefined),
      get: vi.fn((keys, callback) => {
        const result = {};
        if (typeof keys === 'string') {
          result[keys] = mockStore[keys];
        } else if (Array.isArray(keys)) {
          keys.forEach(k => {
            result[k] = mockStore[k];
          });
        } else if (!keys) {
          Object.assign(result, mockStore);
        }
        callback(result);
      }),
      set: vi.fn((items, callback) => {
        const changes = {};
        for (const [k, v] of Object.entries(items)) {
          changes[k] = { oldValue: mockStore[k], newValue: v };
          mockStore[k] = v;
        }
        if (callback) callback();
        for (const listener of storageChangeListeners) {
          listener(changes, 'local');
        }
      }),
      remove: vi.fn((keys, callback) => {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) delete mockStore[k];
        if (callback) callback();
      })
    }
  }
};

import { registerListeners, initializeApp } from '../../../src/background/App.js';
import { GfgService } from '../../../src/platforms/gfg/service.js';

registerListeners();

function sendRuntimeMessage(request, sender) {
  return new Promise((resolve) => {
    let handledAsync = false;
    for (const listener of messageListeners) {
      const ret = listener(request, sender, (response) => {
        resolve(response);
      });
      if (ret === true) {
        handledAsync = true;
      }
    }
    if (!handledAsync) {
      setTimeout(() => resolve(undefined), 0);
    }
  });
}

const lcSender = {
  id: 'ext-commitdsa-test',
  tab: { id: 1, url: 'https://leetcode.com/problems/two-sum/' },
  url: 'https://leetcode.com/problems/two-sum/'
};

const gfgSender = {
  id: 'ext-commitdsa-test',
  tab: { id: 2, url: 'https://www.geeksforgeeks.org/problems/detect-loop-in-linked-list/1' },
  url: 'https://www.geeksforgeeks.org/problems/detect-loop-in-linked-list/1'
};

describe('App.js background integration tests', () => {
  beforeEach(() => {
    for (const key of Object.keys(mockStore)) {
      delete mockStore[key];
    }
    registeredScripts.length = 0;
    mockStore['githubToken'] = 'ghp_validToken123';
    mockStore['githubRepo'] = 'aprshubh/DSA';
    mockStore['githubBranch'] = 'main';
    mockStore['githubEnabled'] = true;
    mockStore['enabledPlatforms'] = ['leetcode', 'gfg'];
    mockStore['syncQueue'] = [];
    vi.clearAllMocks();
  });

  it('rejects spoofed auto-sync submissions when independent LeetCode verification fails', async () => {
    // LeetCode GraphQL says submission does not exist / not accepted
    // @ts-ignore
    fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          submissionDetails: {
            statusCode: 11, // Wrong Answer
            code: 'injected_evil()',
            lang: { name: 'cpp' },
            question: { titleSlug: 'two-sum', questionFrontendId: '1', title: 'Two Sum', difficulty: 'Easy' }
          }
        }
      })
    });

    const res = await sendRuntimeMessage({
      type: 'COMMIT_SUBMISSION',
      autoSync: true,
      data: {
        id: 'leetcode-two-sum-cpp',
        title: '1. Two Sum',
        slug: 'two-sum',
        platform: 'LeetCode',
        language: 'cpp',
        difficulty: 'Easy',
        code: '/* spoofed code */',
        url: 'https://leetcode.com/problems/two-sum/',
        metadata: { submissionId: '123456', sourceVerified: true }
      }
    }, lcSender);

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/not marked Accepted/i);
    expect(mockStore['syncQueue'].length).toBe(0);
  });

  it('commits server-authoritative code on verified LeetCode auto-sync even if page payload was tampered', async () => {
    // 1. Verify submission GraphQL -> returns server's real accepted code
    // 2. fetchUserStats (userStatus) -> signed out
    // 3. GitHub GET file -> 404
    // 4. GitHub PUT file -> 201
    // @ts-ignore
    fetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            submissionDetails: {
              statusCode: 10,
              code: 'class Solution { public: int authenticServerCode() { return 1; } };',
              lang: { name: 'cpp' },
              question: { titleSlug: 'two-sum', questionFrontendId: '1', title: 'Two Sum', difficulty: 'Easy' }
            }
          }
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { userStatus: { isSignedIn: false } } })
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ message: 'Not Found' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({})
      });

    const res = await sendRuntimeMessage({
      type: 'COMMIT_SUBMISSION',
      autoSync: true,
      data: {
        id: 'leetcode-two-sum-cpp',
        title: 'Two Sum',
        slug: 'two-sum',
        platform: 'LeetCode',
        language: 'cpp',
        difficulty: 'Easy',
        code: 'class Solution { /* tampered page code */ };',
        url: 'https://leetcode.com/problems/two-sum/',
        metadata: { submissionId: '888999', sourceVerified: true }
      }
    }, lcSender);

    expect(res.success).toBe(true);
    // Find the GitHub PUT call and verify the committed content used the server's code
    // @ts-ignore
    const putCall = fetch.mock.calls.find(call => call[1]?.method === 'PUT');
    expect(putCall).toBeTruthy();
    const putBody = JSON.parse(putCall[1].body);
    const decodedCommittedFile = Buffer.from(putBody.content, 'base64').toString('utf8');
    expect(decodedCommittedFile).toContain('authenticServerCode()');
    expect(decodedCommittedFile).not.toContain('tampered page code');
  });

  it('rejects cross-platform sender spoofing and disabled platforms', async () => {
    // 1. GFG sender trying to submit a LeetCode payload
    const crossSpoof = await sendRuntimeMessage({
      type: 'COMMIT_SUBMISSION',
      autoSync: false,
      data: {
        id: 'leetcode-two-sum-cpp',
        title: 'Two Sum',
        slug: 'two-sum',
        platform: 'LeetCode',
        language: 'cpp',
        difficulty: 'Easy',
        code: 'int main() {}'
      }
    }, gfgSender);

    expect(crossSpoof.success).toBe(false);
    expect(crossSpoof.error).toMatch(/Sender origin/i);

    // 2. Disable GFG in enabledPlatforms -> GFG solve & commit must be rejected
    mockStore['enabledPlatforms'] = ['leetcode'];

    const solveDisabled = await sendRuntimeMessage({
      type: 'REGISTER_LOCAL_SOLVE',
      data: {
        platform: 'GFG',
        slug: 'detect-loop-in-linked-list',
        difficulty: 'Medium'
      }
    }, gfgSender);
    expect(solveDisabled.disabled).toBe(true);
    expect(mockStore['gfg_solvedStats']).toBeUndefined();

    const commitDisabled = await sendRuntimeMessage({
      type: 'COMMIT_SUBMISSION',
      autoSync: false,
      data: {
        id: 'gfg-detect-loop-in-linked-list-cpp',
        title: 'Detect Loop',
        slug: 'detect-loop-in-linked-list',
        platform: 'GFG',
        language: 'cpp',
        difficulty: 'Medium',
        code: 'bool detectLoop() { return false; }'
      }
    }, gfgSender);
    expect(commitDisabled.success).toBe(false);
    expect(commitDisabled.disabled).toBe(true);
  });

  it('automatically resumes queued items when GitHub credentials are configured later via storage', async () => {
    // Start unconfigured
    mockStore['githubToken'] = '';
    mockStore['githubRepo'] = '';
    mockStore['githubEnabled'] = false;

    const queuedRes = await sendRuntimeMessage({
      type: 'COMMIT_SUBMISSION',
      autoSync: false,
      data: {
        id: 'gfg-detect-loop-in-linked-list-cpp',
        title: 'Detect Loop',
        slug: 'detect-loop-in-linked-list',
        platform: 'GFG',
        language: 'cpp',
        difficulty: 'Medium',
        code: 'bool detectLoop() { return true; }',
        url: 'https://www.geeksforgeeks.org/problems/detect-loop-in-linked-list/1'
      }
    }, gfgSender);

    expect(queuedRes.success).toBe(true);
    expect(queuedRes.queued).toBe(true);
    expect(mockStore['syncQueue'][0].status).toBe(QUEUE_STATUS.PENDING);

    // Mock GitHub GET 404 + PUT 201 when config is saved
    // @ts-ignore
    fetch
      .mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({}) });

    // Simulate user saving GitHub config in Popup / Welcome page
    global.chrome.storage.local.set({
      githubToken: 'ghp_newlyConfiguredToken',
      githubRepo: 'aprshubh/DSA',
      githubEnabled: true
    });

    await new Promise(resolve => setTimeout(resolve, 80));

    expect(mockStore['syncQueue'][0].status).toBe(QUEUE_STATUS.COMPLETED);
    expect(mockStore['syncQueue'][0].payload.code).toBeUndefined();
  });

  it('recovers stuck processing items and strips legacy completed source code on service worker restart', async () => {
    mockStore['storageVersion'] = 2;
    mockStore['lastSolvedSubmission'] = { id: 'old', code: 'secret_old_code' };
    mockStore['syncQueue'] = [
      {
        id: 'leetcode-legacy-done-cpp',
        status: QUEUE_STATUS.COMPLETED,
        retryCount: 0,
        createdAt: 1000,
        lastAttempt: 1000,
        retryable: true,
        error: null,
        payload: {
          id: 'leetcode-legacy-done-cpp',
          title: '1. Legacy',
          slug: 'legacy',
          platform: 'LeetCode',
          language: 'cpp',
          difficulty: 'Easy',
          topics: [],
          code: 'int legacyCodeStillStored() { return 0; }',
          url: 'https://leetcode.com/problems/legacy/',
          solvedAt: 1000
        }
      },
      {
        id: 'leetcode-interrupted-upload-cpp',
        revision: 'rev-stuck',
        status: QUEUE_STATUS.PROCESSING,
        retryCount: 0,
        createdAt: 2000,
        lastAttempt: 2000,
        retryable: true,
        error: null,
        payload: {
          id: 'leetcode-interrupted-upload-cpp',
          title: '2. Add Two Numbers',
          slug: 'add-two-numbers',
          platform: 'LeetCode',
          language: 'cpp',
          difficulty: 'Medium',
          topics: [],
          code: 'ListNode* addTwoNumbers() { return nullptr; }',
          url: 'https://leetcode.com/problems/add-two-numbers/',
          solvedAt: 2000
        }
      }
    ];

    // Mock GitHub GET 404 + PUT 201 for the recovered item
    // @ts-ignore
    fetch
      .mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({}) });

    await initializeApp();
    await new Promise(resolve => setTimeout(resolve, 60));

    expect(mockStore['storageVersion']).toBe(3);
    expect(mockStore['lastSolvedSubmission'].code).toBeUndefined();
    expect(mockStore['syncQueue'].length).toBe(2);
    expect(mockStore['syncQueue'].every(item => item.status === QUEUE_STATUS.COMPLETED)).toBe(true);
    expect(mockStore['syncQueue'].every(item => item.payload.code === undefined)).toBe(true);
    expect(mockStore['syncQueue'].every(item => Boolean(item.codeHash))).toBe(true);

    // Content scripts must be registered with document_start for secure handshake
    expect(registeredScripts.every(s => s.runAt === 'document_start')).toBe(true);
    // chrome.storage.local must be restricted to TRUSTED_CONTEXTS to protect githubToken from content scripts
    expect(global.chrome.storage.local.setAccessLevel).toHaveBeenCalledWith({
      accessLevel: 'TRUSTED_CONTEXTS'
    });
  });

  it('treats local GFG stats as estimates until authoritative API sync replaces them and syncs slugs', async () => {
    // 1. Unrecognized difficulty does not corrupt counters
    await sendRuntimeMessage({
      type: 'REGISTER_LOCAL_SOLVE',
      data: {
        platform: 'GFG',
        slug: 'weird-difficulty-prob',
        difficulty: 'UnknownDifficulty'
      }
    }, gfgSender);
    expect(mockStore['gfg_solvedStats']).toBeUndefined();

    // 2. Valid local solve marks stats as estimate
    await sendRuntimeMessage({
      type: 'REGISTER_LOCAL_SOLVE',
      data: {
        platform: 'GFG',
        slug: 'detect-loop-in-linked-list',
        difficulty: 'Medium'
      }
    }, gfgSender);

    expect(mockStore['gfg_solvedStats']).toMatchObject({
      total: 1,
      medium: 1,
      isEstimate: true
    });

    // 3. Authoritative GfgService.fetchUserStats replaces estimates and populates solvedSlugs
    // @ts-ignore
    fetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => '{"score": 320, "pod_solved_global_rank": 1500}'
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          count: 3,
          result: {
            Easy: { p1: { slug: 'reverse-a-string' } },
            Medium: { p2: { slug: 'detect-loop-in-linked-list' }, p3: { slug: 'kadanes-algorithm' } },
            Hard: {}
          }
        })
      });

    const syncedStats = await GfgService.fetchUserStats('shubh_gfg');
    expect(syncedStats).toMatchObject({
      username: 'shubh_gfg',
      total: 3,
      easy: 1,
      medium: 2,
      hard: 0,
      score: 320,
      isEstimate: false
    });
    expect(mockStore['gfg_solvedSlugs']).toContain('kadanes-algorithm');

    // Re-solving an already-synced server problem must NOT increment local counters
    await sendRuntimeMessage({
      type: 'REGISTER_LOCAL_SOLVE',
      data: {
        platform: 'GFG',
        slug: 'kadanes-algorithm',
        difficulty: 'Medium'
      }
    }, gfgSender);
    expect(mockStore['gfg_solvedStats'].total).toBe(3);
  });

  it('invalidates dashboard cache and stores metadata-only lastSolvedSubmission on REGISTER_LOCAL_SOLVE', async () => {
    mockStore['lastSyncTime'] = Date.now();
    await sendRuntimeMessage({
      type: 'REGISTER_LOCAL_SOLVE',
      data: {
        id: 'leetcode-two-sum-cpp',
        platform: 'LeetCode',
        slug: 'two-sum',
        title: '1. Two Sum',
        difficulty: 'Easy',
        code: 'secret_code_must_not_be_persisted'
      }
    }, lcSender);

    expect(mockStore['lastSyncTime']).toBe(0);
    expect(mockStore['lastSolvedSubmission']).toBeTruthy();
    expect(mockStore['lastSolvedSubmission'].slug).toBe('two-sum');
    expect(mockStore['lastSolvedSubmission'].code).toBeUndefined();
  });

  it('rejects extension-only commands when sender.url is missing', async () => {
    const res = await sendRuntimeMessage(
      { type: 'FORCE_RUN_QUEUE' },
      { id: 'ext-commitdsa-test' } // Missing sender.url
    );
    expect(res).toBeUndefined();
  });
});
