// @ts-check

import { StorageService } from '../services/StorageService.js';
import { QueueService, QUEUE_RETRY_ALARM } from '../services/QueueService.js';
import { LeetCodeService } from '../platforms/leetcode/service.js';
import { GfgService } from '../platforms/gfg/service.js';
import { Logger } from '../utils/Logger.js';
import { QUEUE_STATUS } from '../utils/constants.js';
import {
  getActiveDateString,
  getSyncPath,
  sanitizeRepoFilePath,
  sanitizePlatformUrl,
  findDestinationPathConflict,
  disambiguateRepoFilePath
} from '../utils/path.js';

const log = Logger.prototype.child ? new Logger().child('App') : new Logger('App');

const ALLOWED_SENDER_HOSTS = [
  'leetcode.com',
  'www.geeksforgeeks.org',
  'practice.geeksforgeeks.org'
];

function isExtensionPageSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (sender.tab) return false;
  const extOrigin = chrome.runtime.getURL('');
  return !sender.url || sender.url.startsWith(extOrigin);
}

function isAllowedPlatformSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const rawUrl = sender.tab?.url || sender.url || '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_SENDER_HOSTS.some(
      (allowed) => host === allowed || (allowed === 'leetcode.com' && host.endsWith('.leetcode.com'))
    );
  } catch (e) {
    return false;
  }
}

/**
 * Validates and normalizes an incoming SolvedProblem payload from a content script.
 * @param {any} raw
 * @returns {import('../models/types.js').SolvedProblem | null}
 */
function validateSubmissionPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const platform = typeof raw.platform === 'string' ? raw.platform.trim().slice(0, 20) : '';
  const normalizedPlatform = platform.toLowerCase();
  if (!['leetcode', 'gfg'].includes(normalizedPlatform)) return null;

  const slug = typeof raw.slug === 'string' ? raw.slug.trim() : '';
  if (!slug || slug.length > 160 || !/^[a-zA-Z0-9-_]+$/.test(slug)) return null;

  const language = typeof raw.language === 'string' ? raw.language.trim() : '';
  if (!language || language.length > 60 || !/^[a-zA-Z0-9+#._ -]+$/.test(language)) return null;

  const code = typeof raw.code === 'string' ? raw.code : '';
  if (!code.trim() || code.length > 1_000_000) return null;

  const title = (typeof raw.title === 'string' ? raw.title.trim().slice(0, 220) : '') || slug;
  const difficulty = (typeof raw.difficulty === 'string' ? raw.difficulty.trim().slice(0, 40) : '') || 'Medium';

  let customPath;
  if (raw.customPath !== undefined && raw.customPath !== null && raw.customPath !== '') {
    const safeCustom = sanitizeRepoFilePath(raw.customPath);
    if (!safeCustom) return null;
    customPath = safeCustom;
  }

  return {
    id: `${normalizedPlatform}-${slug}-${language.toLowerCase()}`,
    title,
    slug,
    platform,
    language,
    difficulty,
    topics: Array.isArray(raw.topics)
      ? raw.topics.filter(t => typeof t === 'string').map(t => t.trim().slice(0, 80)).filter(Boolean).slice(0, 30)
      : [],
    code,
    url: sanitizePlatformUrl(raw.url, normalizedPlatform),
    solvedAt: typeof raw.solvedAt === 'number' ? raw.solvedAt : Date.now(),
    metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
    ...(customPath ? { customPath } : {})
  };
}

// Mapping of platform identifiers to their background service fetchers
const platforms = {
  leetcode: LeetCodeService,
  gfg: GfgService
};

// ─── Dynamic Scripting & Alarms Helper ──────────────────────────────────────

const PLATFORM_MATCHES = {
  leetcode: [
    'https://leetcode.com/problems/*',
    'https://www.leetcode.com/problems/*'
  ],
  gfg: [
    'https://www.geeksforgeeks.org/problems/*',
    'https://practice.geeksforgeeks.org/problems/*'
  ]
};

let contentScriptUpdateQueue = Promise.resolve();

async function getRegisteredScriptIds() {
  const registered = await chrome.scripting.getRegisteredContentScripts();
  return registered.map(script => script.id);
}

async function registerContentScriptIfMissing(scriptConfig, label) {
  const registeredIds = await getRegisteredScriptIds();
  if (registeredIds.includes(scriptConfig.id)) return;

  try {
    await chrome.scripting.registerContentScripts([scriptConfig]);
    log.info(`Registered ${label}`);
  } catch (err) {
    if (err && typeof err.message === 'string' && err.message.includes('Duplicate script ID')) {
      log.debug(`Content script already registered: ${scriptConfig.id}`);
      return;
    }
    throw err;
  }
}

/**
 * Dynamically registers or unregisters content and injection scripts for enabled platforms.
 * 
 * @param {Array<string>} enabled - List of enabled platform IDs.
 */
async function updateContentScripts(enabled) {
  contentScriptUpdateQueue = contentScriptUpdateQueue
    .catch(() => {})
    .then(() => applyContentScripts(enabled));
  return contentScriptUpdateQueue;
}

async function applyContentScripts(enabled) {
  try {
    for (const platformId of Object.keys(PLATFORM_MATCHES)) {
      const scriptId = `script_${platformId}`;
      const injectId = `inject_${platformId}`;
      const matches = PLATFORM_MATCHES[platformId];

      if (enabled.includes(platformId)) {
        await registerContentScriptIfMissing({
            id: scriptId,
            js: ['content/content.js'],
            matches: matches,
            runAt: 'document_idle',
            world: 'ISOLATED'
          },
          `ISOLATED content script for platform: ${platformId}`
        );

        await registerContentScriptIfMissing({
            id: injectId,
            js: [`platforms/${platformId}/inject.js`],
            matches: matches,
            runAt: 'document_start',
            world: 'MAIN'
          },
          `MAIN world injection script for platform: ${platformId}`
        );
      } else {
        const registeredIds = await getRegisteredScriptIds();
        // Clean up scripts for disabled platforms
        const toClean = [];
        if (registeredIds.includes(scriptId)) toClean.push(scriptId);
        if (registeredIds.includes(injectId)) toClean.push(injectId);
        if (toClean.length > 0) {
          await chrome.scripting.unregisterContentScripts({ ids: toClean });
          log.info(`Unregistered scripting context for disabled platform: ${platformId}`);
        }
      }
    }
  } catch (err) {
    log.error('Error in updateContentScripts:', err);
  }
}

/**
 * Synchronizes background alarms based on enabled platforms.
 * 
 * @param {Array<string>} enabled - List of enabled platform IDs.
 */
async function updateAlarms(enabled) {
  try {
    for (const platformId of Object.keys(PLATFORM_MATCHES)) {
      const alarmName = `fetch_${platformId}_DailyChallenge`;
      if (enabled.includes(platformId)) {
        const existing = await chrome.alarms.get(alarmName);
        if (!existing) {
          chrome.alarms.create(alarmName, { periodInMinutes: 1440 }); // Daily
          log.info(`Created daily alarm for platform: ${platformId}`);
        }
      } else {
        const cleared = await chrome.alarms.clear(alarmName);
        if (cleared) log.info(`Cleared daily alarm for disabled platform: ${platformId}`);
      }
    }
  } catch (err) {
    log.error('Error in updateAlarms:', err);
  }
}

// ─── Storage Migrations ──────────────────────────────────────────────────────

const LATEST_STORAGE_VERSION = 2;

const migrations = {
  1: async () => {
    log.info('Running migration: v1 -> v2');
    const data = await StorageService.get(['syncQueue', 'enabledPlatforms']);
    const updates = {};
    if (!data.syncQueue) updates.syncQueue = [];
    if (!data.enabledPlatforms) updates.enabledPlatforms = ['leetcode', 'gfg'];
    if (Object.keys(updates).length > 0) {
      await StorageService.set(updates);
    }
  }
};

async function runMigrations() {
  const data = await StorageService.get('storageVersion');
  const currentVersion = data.storageVersion || 1;
  log.info(`Current storage version: ${currentVersion} | Target: ${LATEST_STORAGE_VERSION}`);

  for (let v = currentVersion; v < LATEST_STORAGE_VERSION; v++) {
    if (migrations[v]) {
      await migrations[v]();
    }
  }
  await StorageService.set({ storageVersion: LATEST_STORAGE_VERSION });
  log.info(`Storage migrated to version ${LATEST_STORAGE_VERSION} successfully.`);
}

// ─── Synchronous Listeners Registration ──────────────────────────────────────

export function registerListeners() {
  // 0. Network Online Listener (resumes deferred queue when service worker is active)
  if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
    self.addEventListener('online', () => {
      log.info('Network connection restored. Resuming sync queue.');
      QueueService.processQueue().catch(err => log.error('Failed to process queue on online event:', err));
    });
  }

  // 1. Storage Change Listener
  chrome.storage.onChanged.addListener(async (changes, areaName) => {
    if (areaName === 'local' && changes.enabledPlatforms) {
      const active = changes.enabledPlatforms.newValue || ['leetcode', 'gfg'];
      log.info('Platform configurations changed. Re-synchronizing script rules.');
      await updateContentScripts(active);
      await updateAlarms(active);
    }
  });

  // 2. Alarms Listener
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    log.info(`Alarm fired: ${alarm.name}`);
    if (alarm.name === QUEUE_RETRY_ALARM) {
      try {
        await QueueService.processQueue();
      } catch (e) {
        log.error('Failed to process retry queue alarm:', e);
      }
      return;
    }
    for (const platformId of Object.keys(platforms)) {
      if (alarm.name === `fetch_${platformId}_DailyChallenge`) {
        try {
          await platforms[platformId].fetchDailyChallenge();
        } catch (e) {
          log.error(`Failed to fetch daily challenge for: ${platformId}`, e);
        }
      }
    }
  });

  // 3. OnInstalled Listener
  chrome.runtime.onInstalled.addListener(async (details) => {
    if (details.reason === 'install') {
      chrome.tabs.create({ url: chrome.runtime.getURL('ui/welcome/welcome.html') });
    }
    const res = await StorageService.get('enabledPlatforms');
    if (!res.enabledPlatforms) {
      await StorageService.set({ enabledPlatforms: ['leetcode', 'gfg'] });
    }
  });

  // 4. Message Dispatcher
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (!request || typeof request !== 'object' || sender?.id !== chrome.runtime.id) {
      return false;
    }

    const fromExtensionPage = isExtensionPageSender(sender);
    const fromAllowedPlatform = isAllowedPlatformSender(sender);
    if (!fromExtensionPage && !fromAllowedPlatform) {
      log.warn('Rejected message from unauthorized sender:', sender?.url || sender?.tab?.url);
      return false;
    }

    const type = request.type;

    if (type === 'CHECK_SYNC_CONFIG') {
      StorageService.get(['githubEnabled', 'syncMode']).then(res => {
        sendResponse({
          githubEnabled: res.githubEnabled || false,
          syncMode: res.syncMode === 'auto' ? 'auto' : 'manual'
        });
      });
      return true; // async reply
    }

    if (type === 'NETWORK_ONLINE') {
      QueueService.processQueue()
        .then(() => sendResponse({ success: true }))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;
    }

    if (type === 'GET_REPO_INFO') {
      StorageService.get('githubRepo').then(res => {
        sendResponse(res.githubRepo || '');
      });
      return true;
    }

    if (type === 'ENRICH_SUBMISSION_DETAILS') {
      const solvedProblem = request.data;
      if (!solvedProblem || typeof solvedProblem !== 'object') {
        sendResponse(null);
        return false;
      }
      const platform = typeof solvedProblem.platform === 'string' ? solvedProblem.platform.toLowerCase() : '';
      const slug = typeof solvedProblem.slug === 'string' ? solvedProblem.slug.trim() : '';
      if (platform === 'leetcode' && slug && /^[a-zA-Z0-9-_]{1,160}$/.test(slug)) {
        const query = `
          query questionTitle($titleSlug: String!) {
            question(titleSlug: $titleSlug) {
              questionFrontendId
              title
              difficulty
            }
          }
        `;
        fetch('https://leetcode.com/graphql/', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Referer': 'https://leetcode.com'
          },
          body: JSON.stringify({
            query,
            variables: { titleSlug: slug }
          })
        })
          .then(res => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.json();
          })
          .then(result => {
            const question = result.data?.question;
            if (question && question.questionFrontendId) {
              solvedProblem.title = `${question.questionFrontendId}. ${question.title}`;
              solvedProblem.difficulty = question.difficulty;
            }
            sendResponse(solvedProblem);
          })
          .catch(err => {
            log.warn(`Failed to enrich LeetCode details for slug ${slug}:`, err);
            sendResponse(solvedProblem);
          });
      } else {
        sendResponse(solvedProblem);
      }
      return true; // async response
    }

    if (type === 'FORCE_RUN_QUEUE') {
      if (!fromExtensionPage) {
        sendResponse({ success: false, error: 'Unauthorized sender' });
        return false;
      }
      QueueService.processQueue()
        .then(() => sendResponse({ success: true }))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;
    }

    if (type === 'RETRY_FAILED_QUEUE') {
      if (!fromExtensionPage) {
        sendResponse({ success: false, error: 'Unauthorized sender' });
        return false;
      }
      QueueService.retryFailedItems()
        .then((retriedCount) => sendResponse({ success: true, retriedCount }))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;
    }

    if (type === 'GET_SYNC_PATH') {
      const p = request.data;
      if (!p || typeof p !== 'object' || typeof p.platform !== 'string' || typeof p.title !== 'string') {
        sendResponse('');
        return false;
      }
      const syncPath = getSyncPath(p.platform, p.difficulty || 'Medium', p.title, p.language || 'cpp', p.slug || '');
      sendResponse(syncPath);
      return false; // synchronous reply
    }

    if (type === 'CHECK_PATH_CONFLICT') {
      const p = request.data;
      if (!p || typeof p !== 'object' || typeof p.path !== 'string') {
        sendResponse({ conflict: false });
        return false;
      }
      const safePath = sanitizeRepoFilePath(p.path);
      if (!safePath) {
        sendResponse({ conflict: false });
        return false;
      }
      StorageService.get('syncQueue').then(({ syncQueue = [] }) => {
        const conflictItem = findDestinationPathConflict(syncQueue, safePath, p.id || '');
        if (conflictItem) {
          sendResponse({
            conflict: true,
            conflictingTitle: conflictItem.payload?.title || conflictItem.id,
            suggestedPath: disambiguateRepoFilePath(safePath, p.slug || '')
          });
        } else {
          sendResponse({ conflict: false });
        }
      }).catch(() => sendResponse({ conflict: false }));
      return true;
    }

    if (type === 'COMMIT_SUBMISSION') {
      const validated = validateSubmissionPayload(request.data);
      if (!validated) {
        sendResponse({ success: false, error: 'Invalid submission payload or destination path.' });
        return false;
      }
      (async () => {
        try {
          // Best-effort refresh of real platform stats so README stays accurate
          const platformId = validated.platform.toLowerCase();
          const platformService = platforms[platformId];
          if (platformService && typeof platformService.fetchUserStats === 'function') {
            try {
              const cfg = await StorageService.get([`${platformService.storagePrefix}_username`]);
              const username = cfg[`${platformService.storagePrefix}_username`];
              if (username || platformId === 'leetcode') {
                await platformService.fetchUserStats(username);
              }
            } catch (statsErr) {
              log.warn(`Non-blocking stats refresh failed for ${platformId}:`, statsErr);
            }
          }

          await QueueService.enqueue(validated);
          await QueueService.processQueue();

          const { syncQueue = [] } = await StorageService.get('syncQueue');
          const item = syncQueue.find(entry => entry.id === validated.id);
          if (item && item.status === QUEUE_STATUS.FAILED) {
            sendResponse({
              success: false,
              error: item.error?.message || 'Failed to push to GitHub.'
            });
            return;
          }
          const isQueued = item && item.status !== QUEUE_STATUS.COMPLETED;
          sendResponse({ success: true, queued: Boolean(isQueued) });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    if (type === 'REGISTER_LOCAL_SOLVE') {
      const solvedProblem = request.data;
      if (
        !solvedProblem ||
        typeof solvedProblem !== 'object' ||
        typeof solvedProblem.platform !== 'string' ||
        typeof solvedProblem.slug !== 'string' ||
        !/^[a-zA-Z0-9-_]{1,160}$/.test(solvedProblem.slug)
      ) {
        sendResponse({ success: false, error: 'Invalid solve payload' });
        return false;
      }
      const platformId = solvedProblem.platform.toLowerCase();
      if (!['leetcode', 'gfg'].includes(platformId)) {
        sendResponse({ success: false, error: 'Unsupported platform' });
        return false;
      }
      const todayStr = getActiveDateString(platformId);

      const completedKey = `${platformId}_completedDates`;
      const solvedSlugsKey = `${platformId}_solvedSlugs`;
      const solvedKey = `${platformId}_solvedStats`;
      const dailyQuestionKey = `${platformId}_dailyQuestion`;

      StorageService.updateMany(
        [completedKey, solvedSlugsKey, solvedKey, dailyQuestionKey],
        (data) => {
          const completedDates = Array.isArray(data[completedKey]) ? [...data[completedKey]] : [];
          const solvedSlugs = Array.isArray(data[solvedSlugsKey]) ? [...data[solvedSlugsKey]] : [];
          const solvedStats = data[solvedKey]
            ? { ...data[solvedKey] }
            : { total: 0, easy: 0, medium: 0, hard: 0 };

          const todayPotd = data[dailyQuestionKey];
          const shouldMarkCompleted = Boolean(
            todayPotd &&
            todayPotd.date === todayStr &&
            todayPotd.titleSlug &&
            todayPotd.titleSlug === solvedProblem.slug
          );

          if (shouldMarkCompleted && !completedDates.includes(todayStr)) {
            completedDates.push(todayStr);
          }

          if (platformId !== 'leetcode' && !solvedSlugs.includes(solvedProblem.slug)) {
            solvedSlugs.push(solvedProblem.slug);

            const diff = (solvedProblem.difficulty || 'medium').toLowerCase().trim();
            let category = 'easy';
            if (diff === 'medium') category = 'medium';
            else if (diff === 'hard') category = 'hard';
            else if (diff === 'basic' || diff === 'school') category = 'basic';

            solvedStats[category] = (solvedStats[category] || 0) + 1;
            solvedStats.total = (solvedStats.total || 0) + 1;
            solvedStats.lastUpdated = Date.now();
          }

          const updates = { [completedKey]: completedDates };
          if (platformId !== 'leetcode') {
            updates[solvedSlugsKey] = solvedSlugs;
            updates[solvedKey] = solvedStats;
          }

          return updates;
        }
      )
        .then(() => sendResponse({ success: true }))
        .catch(err => {
          log.error('Failed to register local solve:', err);
          sendResponse({ success: false, error: err.message });
        });
      return true;
    }

    if (type === 'GET_DASHBOARD_DATA' || type === 'FORCE_REFRESH_DAILY') {
      if (!fromExtensionPage) {
        sendResponse({ error: 'Unauthorized sender' });
        return false;
      }
      const platformId = request.platform || 'leetcode';
      const normalizedPlatform = platformId.toLowerCase();
      const service = platforms[normalizedPlatform];
      if (!service) {
        sendResponse({ error: `Unsupported platform: ${platformId}` });
        return;
      }

      const completedKey = `${service.storagePrefix}_completedDates`;
      const statsKey = `${service.storagePrefix}_solvedStats`;
      const dailyQuestKey = `${service.storagePrefix}_dailyQuestion`;
      const lastSyncTimeKey = normalizedPlatform === 'leetcode' ? 'lastSyncTime' : 'lastGfgSyncTime';

      const fetchFreshData = () => {
        service.fetchDailyChallenge().then(async (challengeData) => {
          const config = await StorageService.get([`${service.storagePrefix}_username`]);
          const username = config[`${service.storagePrefix}_username`];

          let solvedStats = null;
          if (username || platformId.toLowerCase() === 'leetcode') {
            solvedStats = await service.fetchUserStats(username);
          } else {
            const cache = await StorageService.get(statsKey);
            solvedStats = cache[statsKey] || null;
          }

          await StorageService.set({ [lastSyncTimeKey]: Date.now() });
          sendResponse({
            dailyQuestion: challengeData.dailyQuestion,
            completedDates: challengeData.completedDates,
            solvedStats: solvedStats
          });
        }).catch(err => {
          log.warn(`Fresh sync failed for: ${platformId}`, err);
          StorageService.get([completedKey, statsKey, dailyQuestKey]).then(cache => {
            sendResponse({
              dailyQuestion: cache[dailyQuestKey] || null,
              completedDates: cache[completedKey] || [],
              solvedStats: cache[statsKey] || null,
              error: err.message || 'Sync failed'
            });
          });
        });
      };

      if (type === 'FORCE_REFRESH_DAILY') {
        fetchFreshData();
      } else {
        const CACHE_DURATION = 60 * 60 * 1000;
        StorageService.get([lastSyncTimeKey, completedKey, statsKey, dailyQuestKey]).then(cache => {
          const isCacheValid = cache[lastSyncTimeKey] && (Date.now() - cache[lastSyncTimeKey] < CACHE_DURATION);
          if (isCacheValid && cache[dailyQuestKey]) {
            sendResponse({
              dailyQuestion: cache[dailyQuestKey] || null,
              completedDates: cache[completedKey] || [],
              solvedStats: cache[statsKey] || null
            });
          } else {
            fetchFreshData();
          }
        });
      }
      return true;
    }
  });
}

// ─── Asynchronous App Bootstrapper ──────────────────────────────────────────

export async function initializeApp() {
  log.info('Initializing CommitDSA runtime...');
  
  // 1. Run migrations first
  await runMigrations();

  // 2. Restore active queue processing states
  await QueueService.restoreProcessingItems();

  // 3. Set initial state of alarms and content scripts
  const settings = await StorageService.get('enabledPlatforms');
  const enabled = settings.enabledPlatforms || ['leetcode', 'gfg'];
  await updateContentScripts(enabled);
  await updateAlarms(enabled);

  log.info('CommitDSA initialization finished.');
}
