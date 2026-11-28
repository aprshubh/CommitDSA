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
  findUniqueRepoFilePath
} from '../utils/path.js';

const log = Logger.prototype.child ? new Logger().child('App') : new Logger('App');

const ALLOWED_LEETCODE_HOSTS = new Set([
  'leetcode.com',
  'www.leetcode.com'
]);

const ALLOWED_GFG_HOSTS = new Set([
  'geeksforgeeks.org',
  'www.geeksforgeeks.org',
  'practice.geeksforgeeks.org'
]);

const ALLOWED_SENDER_HOSTS = new Set([
  ...ALLOWED_LEETCODE_HOSTS,
  ...ALLOWED_GFG_HOSTS
]);

function isExtensionPageSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (sender.tab) return false;
  if (typeof sender.url !== 'string' || !sender.url) return false;
  const extOrigin = chrome.runtime.getURL('');
  return sender.url.startsWith(extOrigin);
}

function isAllowedPlatformSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const rawUrl = sender.tab?.url || sender.url || '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_SENDER_HOSTS.has(host);
  } catch (e) {
    return false;
  }
}

/**
 * Ensures a content-script sender's tab hostname matches the claimed platform ID
 * so a compromised page on one platform cannot spoof submissions for another.
 *
 * @param {any} sender
 * @param {string} platformId - Normalized lowercase platform ID ('leetcode' | 'gfg')
 * @returns {boolean}
 */
function senderMatchesPlatform(sender, platformId) {
  if (isExtensionPageSender(sender)) return true;
  const rawUrl = sender?.tab?.url || sender?.url || '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (platformId === 'leetcode') {
      return ALLOWED_LEETCODE_HOSTS.has(host);
    }
    if (platformId === 'gfg') {
      return ALLOWED_GFG_HOSTS.has(host);
    }
    return false;
  } catch (e) {
    return false;
  }
}

/**
 * Checks whether the given platform is currently enabled in user settings.
 *
 * @param {string} platformId
 * @returns {Promise<boolean>}
 */
async function isPlatformEnabled(platformId) {
  const data = await StorageService.get('enabledPlatforms');
  const enabled = Array.isArray(data.enabledPlatforms)
    ? data.enabledPlatforms
    : ['leetcode', 'gfg'];
  return enabled.includes(platformId.toLowerCase());
}

/**
 * Maps recognized GFG difficulty labels to stat counter keys.
 * Returns null when difficulty is missing or unrecognized so local estimates aren't corrupted.
 *
 * @param {any} rawDifficulty
 * @returns {'basic' | 'easy' | 'medium' | 'hard' | null}
 */
function resolveGfgStatCategory(rawDifficulty) {
  if (typeof rawDifficulty !== 'string') return null;
  const diff = rawDifficulty.trim().toLowerCase();
  if (diff === 'school' || diff === 'basic') return 'basic';
  if (diff === 'easy') return 'easy';
  if (diff === 'medium') return 'medium';
  if (diff === 'hard') return 'hard';
  return null;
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
  const difficulty = (typeof raw.difficulty === 'string' ? raw.difficulty.trim().slice(0, 40) : '') || 'Unknown';

  let customPath;
  if (raw.customPath !== undefined && raw.customPath !== null && raw.customPath !== '') {
    const safeCustom = sanitizeRepoFilePath(raw.customPath);
    if (!safeCustom) return null;
    customPath = safeCustom;
  }
  const allowOverwrite = Boolean(customPath && raw.allowOverwrite === true);

  const rawMeta = raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {};
  const submissionId = typeof rawMeta.submissionId === 'string' || typeof rawMeta.submissionId === 'number'
    ? String(rawMeta.submissionId).trim().slice(0, 80)
    : '';
  const metadata = {
    ...(submissionId ? { submissionId } : {}),
    ...(typeof rawMeta.runtime === 'string' ? { runtime: rawMeta.runtime.trim().slice(0, 40) } : {}),
    ...(typeof rawMeta.memory === 'string' ? { memory: rawMeta.memory.trim().slice(0, 40) } : {}),
    sourceVerified: rawMeta.sourceVerified === true
  };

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
    metadata,
    ...(customPath ? { customPath } : {}),
    ...(allowOverwrite ? { allowOverwrite: true } : {})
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

async function ensureContentScriptRegistered(scriptConfig, label) {
  const registered = await chrome.scripting.getRegisteredContentScripts();
  const existing = registered.find(script => script.id === scriptConfig.id);
  if (existing) {
    if (existing.runAt === scriptConfig.runAt) {
      return;
    }
    await chrome.scripting.unregisterContentScripts({ ids: [scriptConfig.id] });
  }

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
        await ensureContentScriptRegistered(
          {
            id: scriptId,
            js: ['content/content.js'],
            matches,
            runAt: 'document_start',
            world: 'ISOLATED'
          },
          `ISOLATED content script for platform: ${platformId}`
        );

        await ensureContentScriptRegistered(
          {
            id: injectId,
            js: [`platforms/${platformId}/inject.js`],
            matches,
            runAt: 'document_start',
            world: 'MAIN'
          },
          `MAIN world injection script for platform: ${platformId}`
        );
      } else {
        const registered = await chrome.scripting.getRegisteredContentScripts();
        const registeredIds = registered.map(script => script.id);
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

const LATEST_STORAGE_VERSION = 3;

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
  },
  2: async () => {
    log.info('Running migration: v2 -> v3 (pruning completed source code)');
    await QueueService.sanitizeCompletedQueueItems();
    const { lastSolvedSubmission } = await StorageService.get('lastSolvedSubmission');
    if (lastSolvedSubmission && typeof lastSolvedSubmission === 'object' && 'code' in lastSolvedSubmission) {
      const { code: _omitted, ...metaOnly } = lastSolvedSubmission;
      await StorageService.set({ lastSolvedSubmission: metaOnly });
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

  // 1. Storage Change Listener (platform script sync + automatic queue resume on GitHub config save)
  chrome.storage.onChanged.addListener(async (changes, areaName) => {
    if (areaName !== 'local') return;

    if (changes.enabledPlatforms) {
      const active = changes.enabledPlatforms.newValue || ['leetcode', 'gfg'];
      log.info('Platform configurations changed. Re-synchronizing script rules.');
      await updateContentScripts(active);
      await updateAlarms(active);
    }

    if (changes.githubToken || changes.githubRepo || changes.githubBranch || changes.githubEnabled) {
      try {
        await QueueService.onGitHubConfigUpdated({
          tokenChanged: Boolean(changes.githubToken),
          repoChanged: Boolean(changes.githubRepo || changes.githubBranch)
        });
      } catch (err) {
        log.error('Failed to resume queue after GitHub configuration change:', err);
      }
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
      return true;
    }

    if (type === 'GET_THEME') {
      StorageService.get('theme').then(res => {
        sendResponse({ theme: res.theme === 'dark' ? 'dark' : 'light' });
      }).catch(() => sendResponse({ theme: 'light' }));
      return true;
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

      if (!['leetcode', 'gfg'].includes(platform) || !senderMatchesPlatform(sender, platform)) {
        sendResponse({ disabled: true });
        return false;
      }

      (async () => {
        if (!(await isPlatformEnabled(platform))) {
          sendResponse({ disabled: true });
          return;
        }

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
          try {
            const res = await fetch('https://leetcode.com/graphql/', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Referer': 'https://leetcode.com'
              },
              body: JSON.stringify({
                query,
                variables: { titleSlug: slug }
              })
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const result = await res.json();
            const question = result.data?.question;
            if (question && question.questionFrontendId) {
              solvedProblem.title = `${question.questionFrontendId}. ${question.title}`;
              solvedProblem.difficulty = question.difficulty;
            }
          } catch (err) {
            log.warn(`Failed to enrich LeetCode details for slug ${slug}:`, err);
          }
        }
        sendResponse(solvedProblem);
      })();
      return true;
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
      return false;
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
            suggestedPath: findUniqueRepoFilePath(syncQueue, safePath, p.slug || '', p.id || '')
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

      const platformId = validated.platform.toLowerCase();
      if (!senderMatchesPlatform(sender, platformId)) {
        sendResponse({ success: false, error: 'Sender origin does not match submission platform.' });
        return false;
      }

      const isAutoSync = Boolean(request.autoSync);

      (async () => {
        try {
          if (!(await isPlatformEnabled(platformId))) {
            sendResponse({ success: false, disabled: true, error: `Platform "${platformId}" is disabled.` });
            return;
          }

          const platformService = platforms[platformId];

          // Independently validate accepted submission status & source before automatic uploads
          if (isAutoSync) {
            if (!platformService || typeof platformService.verifyAcceptedSubmission !== 'function') {
              sendResponse({ success: false, error: 'Auto-sync verification unavailable for platform.' });
              return;
            }
            const verification = await platformService.verifyAcceptedSubmission(validated);
            if (!verification || !verification.verified) {
              log.warn(`Rejected unverified auto-sync for ${validated.id}: ${verification?.reason || 'unknown'}`);
              sendResponse({
                success: false,
                error: verification?.reason || 'Submission could not be independently verified for auto-sync.'
              });
              return;
            }
            if (typeof verification.code === 'string' && verification.code.trim()) {
              validated.code = verification.code;
            }
            if (typeof verification.language === 'string' && verification.language.trim()) {
              validated.language = verification.language.trim();
              validated.id = `${platformId}-${validated.slug}-${validated.language.toLowerCase()}`;
            }
            if (typeof verification.title === 'string' && verification.title.trim()) {
              validated.title = verification.title.trim();
            }
            if (typeof verification.difficulty === 'string' && verification.difficulty.trim()) {
              validated.difficulty = verification.difficulty.trim();
            }
          }

          // Best-effort refresh of real platform stats so README stays accurate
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
              status: QUEUE_STATUS.FAILED,
              error: item.error?.message || 'Failed to push to GitHub.'
            });
            return;
          }
          const resolvedStatus = item?.status || QUEUE_STATUS.COMPLETED;
          const isQueued = resolvedStatus !== QUEUE_STATUS.COMPLETED;
          sendResponse({ success: true, queued: Boolean(isQueued), status: resolvedStatus });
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
      if (!senderMatchesPlatform(sender, platformId)) {
        sendResponse({ success: false, error: 'Sender origin mismatch' });
        return false;
      }

      (async () => {
        try {
          if (!(await isPlatformEnabled(platformId))) {
            sendResponse({ success: false, disabled: true, error: 'Platform is disabled' });
            return;
          }

          const todayStr = getActiveDateString(platformId);
          const completedKey = `${platformId}_completedDates`;
          const solvedSlugsKey = `${platformId}_solvedSlugs`;
          const solvedKey = `${platformId}_solvedStats`;
          const dailyQuestionKey = `${platformId}_dailyQuestion`;
          const lastSyncTimeKey = platformId === 'leetcode' ? 'lastSyncTime' : 'lastGfgSyncTime';

          const { code: _omittedCode, ...lastSolvedMeta } = solvedProblem;

          await StorageService.updateMany(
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

              // Invalidate dashboard cache so opening popup shortly after a solve fetches fresh stats
              const updates = {
                [completedKey]: completedDates,
                [lastSyncTimeKey]: 0,
                lastSolvedSubmission: lastSolvedMeta
              };

              if (platformId !== 'leetcode' && !solvedSlugs.includes(solvedProblem.slug)) {
                const category = resolveGfgStatCategory(solvedProblem.difficulty);
                if (category) {
                  solvedSlugs.push(solvedProblem.slug);
                  solvedStats[category] = (solvedStats[category] || 0) + 1;
                  solvedStats.total = (solvedStats.total || 0) + 1;
                  solvedStats.isEstimate = true;
                  solvedStats.lastUpdated = Date.now();
                  updates[solvedSlugsKey] = solvedSlugs;
                  updates[solvedKey] = solvedStats;
                }
              }

              return updates;
            }
          );

          sendResponse({ success: true });
        } catch (err) {
          log.error('Failed to register local solve:', err);
          sendResponse({ success: false, error: err.message });
        }
      })();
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
        return false;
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
            solvedStats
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

    return false;
  });
}

// ─── Asynchronous App Bootstrapper ──────────────────────────────────────────

export async function initializeApp() {
  log.info('Initializing CommitDSA runtime...');

  // 0. Restrict chrome.storage.local (containing githubToken) to trusted extension contexts only
  if (typeof chrome !== 'undefined' && chrome.storage?.local?.setAccessLevel) {
    try {
      await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    } catch (err) {
      log.warn('Failed to restrict chrome.storage.local access level:', err);
    }
  }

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
