// @ts-check

import { StorageService } from './StorageService.js';
import { SyncService } from './SyncService.js';
import {
  resolveItemRepoPath,
  findDestinationPathConflict,
  findUniqueRepoFilePath,
  sanitizeRepoFilePath
} from '../utils/path.js';
import { formatSourceCode, formatCommitMessage } from '../utils/sourceFormatter.js';
import { QUEUE_STATUS } from '../utils/constants.js';
import { Logger } from '../utils/Logger.js';
import {
  InvalidTokenError,
  InsufficientPermissionsError,
  SsoRequiredError,
  RepoNotFoundError,
  InvalidPathError,
  NetworkError,
  RateLimitError,
  ServerError
} from '../utils/errors.js';

const log = Logger.prototype.child ? new Logger().child('QueueService') : new Logger('QueueService');

export const QUEUE_RETRY_ALARM = 'retry_sync_queue';
export const MAX_COMPLETED_QUEUE_ITEMS = 100;
export const PROCESSING_LEASE_MS = 2 * 60 * 1000;
const MAX_ITEM_RETRIES = 5;
const MAX_README_RETRIES = 3;

/** @type {Promise<void> | null} */
let activeProcessPromise = null;
let pendingRescan = false;
let revisionSeq = 0;
let claimSeq = 0;

function createRevision() {
  revisionSeq += 1;
  return `${Date.now()}-${revisionSeq}`;
}

function createClaimId() {
  claimSeq += 1;
  return `claim-${Date.now()}-${claimSeq}`;
}

function revisionsMatch(itemRevision, expectedRevision) {
  return (itemRevision ?? null) === (expectedRevision ?? null);
}

function claimsMatch(itemClaimId, expectedClaimId) {
  if (expectedClaimId === undefined) return true;
  return (itemClaimId ?? null) === (expectedClaimId ?? null);
}

/**
 * Computes a deterministic SHA-256 hex digest of source code so completed queue
 * entries can deduplicate without retaining raw source code in chrome.storage.local.
 *
 * @param {string} code
 * @returns {Promise<string>}
 */
export async function computeCodeHash(code) {
  const normalized = typeof code === 'string' ? code : '';
  if (globalThis.crypto && globalThis.crypto.subtle) {
    const bytes = new TextEncoder().encode(normalized);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Deterministic fallback hash if Web Crypto is unavailable in a custom test runner
  let h1 = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    h1 ^= normalized.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193);
  }
  return `fnv1a-${(h1 >>> 0).toString(16).padStart(8, '0')}-${normalized.length}`;
}

/**
 * Strips source code from a SolvedProblem payload while retaining metadata needed
 * for path conflict detection and history tracking.
 *
 * @param {import('../models/types.js').SolvedProblem} payload
 * @returns {import('../models/types.js').SolvedProblem}
 */
function stripPayloadSourceCode(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const { code: _omitted, ...metadataOnly } = payload;
  return metadataOnly;
}

/**
 * Caps completed queue items to MAX_COMPLETED_QUEUE_ITEMS (keeping newest),
 * while preserving all pending, processing, and failed items untouched.
 *
 * @param {Array<import('../models/types.js').QueueItem>} queue
 * @returns {Array<import('../models/types.js').QueueItem>}
 */
function pruneCompletedHistory(queue) {
  if (!Array.isArray(queue) || queue.length <= MAX_COMPLETED_QUEUE_ITEMS) {
    return queue;
  }
  const completed = queue.filter(item => item.status === QUEUE_STATUS.COMPLETED);
  if (completed.length <= MAX_COMPLETED_QUEUE_ITEMS) {
    return queue;
  }
  completed.sort((a, b) => (b.completedAt || b.createdAt || 0) - (a.completedAt || a.createdAt || 0));
  const keepIds = new Set(completed.slice(0, MAX_COMPLETED_QUEUE_ITEMS).map(item => item.id));
  return queue.filter(item => item.status !== QUEUE_STATUS.COMPLETED || keepIds.has(item.id));
}

export class QueueService {
  /**
   * Enqueues a solved problem for synchronization.
   * Deterministic ID (platform-slug-language) acts as the deduplication key.
   * If a pending/failed entry exists for the same problem/language, it is updated.
   *
   * @param {import('../models/types.js').SolvedProblem} solvedProblem
   * @returns {Promise<void>}
   */
  static async enqueue(solvedProblem) {
    const dedupeKey = solvedProblem.id;
    const codeHash = await computeCodeHash(solvedProblem.code || '');

    log.debug(`Enqueue request for: ${dedupeKey}`);

    await StorageService.update('syncQueue', async (queue = []) => {
      const existingIdx = queue.findIndex(item => item.id === dedupeKey);

      const { allowOverwrite = false, ...cleanProblem } = solvedProblem;

      // Validate destination path and prevent silent overwrites of another problem's file
      let payloadToStore = cleanProblem;
      if (cleanProblem.customPath) {
        const safeCustomPath = sanitizeRepoFilePath(cleanProblem.customPath);
        if (!safeCustomPath) {
          throw new InvalidPathError(`Invalid repository file path: "${cleanProblem.customPath}"`);
        }
        const customConflict = findDestinationPathConflict(queue, safeCustomPath, dedupeKey);
        if (customConflict && allowOverwrite !== true) {
          const conflictingLabel = customConflict.payload?.title || customConflict.id;
          throw new InvalidPathError(
            `Destination path "${safeCustomPath}" is already used by "${conflictingLabel}". Choose a unique path or explicitly confirm overwrite.`
          );
        }
        payloadToStore = { ...cleanProblem, customPath: safeCustomPath };
      } else {
        const autoPath = resolveItemRepoPath(cleanProblem);
        if (!sanitizeRepoFilePath(autoPath)) {
          throw new InvalidPathError(`Invalid repository file path: "${autoPath}"`);
        }
        const conflict = findDestinationPathConflict(queue, autoPath, dedupeKey);
        if (conflict) {
          const uniquePath = findUniqueRepoFilePath(queue, autoPath, cleanProblem.slug, dedupeKey);
          log.warn(`Path collision detected for ${dedupeKey} with ${conflict.id} (${autoPath}). Using ${uniquePath}.`);
          payloadToStore = { ...cleanProblem, customPath: uniquePath };
        }
      }

      /** @type {import('../models/types.js').QueueItem} */
      const newItem = {
        id: dedupeKey,
        revision: createRevision(),
        codeHash,
        status: QUEUE_STATUS.PENDING,
        retryCount: 0,
        createdAt: Date.now(),
        lastAttempt: 0,
        retryable: true,
        error: null,
        payload: payloadToStore
      };

      if (existingIdx !== -1) {
        const existing = queue[existingIdx];
        const existingHash = existing.codeHash || (existing.payload?.code ? await computeCodeHash(existing.payload.code) : '');
        const sameCode = Boolean(existingHash) && existingHash === codeHash;
        const samePath = resolveItemRepoPath(existing.payload) === resolveItemRepoPath(payloadToStore);

        if (
          (existing.status === QUEUE_STATUS.COMPLETED || existing.status === QUEUE_STATUS.PROCESSING) &&
          sameCode &&
          samePath
        ) {
          log.debug(`Item ${dedupeKey} is already synced/syncing with identical content. Skipping.`);
          return queue;
        }

        // Preserve retryCount only if updating a retryable failed item at the same destination path
        if (existing.status === QUEUE_STATUS.FAILED && existing.retryable && samePath) {
          newItem.retryCount = existing.retryCount;
        }

        log.debug(`Updating existing queue item: ${dedupeKey} (previous status: ${existing.status}, new revision: ${newItem.revision})`);
        queue[existingIdx] = newItem;
      } else {
        queue.push(newItem);
      }

      return pruneCompletedHistory(queue);
    });

    // Fire processing in the background asynchronously
    this.processQueue().catch(err => log.error('processQueue async error:', err));
  }

  /**
   * Processes all pending and retryable failed queue items sequentially.
   * Uses an execution lock to prevent parallel processing loops.
   *
   * @returns {Promise<void>}
   */
  static async processQueue() {
    if (activeProcessPromise) {
      pendingRescan = true;
      log.debug('Queue processing is locked (already active). Marked for rescan.');
      return activeProcessPromise;
    }

    activeProcessPromise = this._runProcessLoop();
    try {
      await activeProcessPromise;
    } finally {
      activeProcessPromise = null;
    }
  }

  /**
   * Internal sequential queue loop invoked exclusively by processQueue().
   *
   * @private
   * @returns {Promise<void>}
   */
  static async _runProcessLoop() {
    log.debug('Starting queue processing...');

    let nextRetryDelaySeconds = null;

    try {
      do {
        pendingRescan = false;

        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          log.warn('Device is offline. Deferring queue processing until connection returns.');
          const offlineData = await StorageService.get(['syncQueue', 'readmeSyncStatus']);
          const offlineQueue = offlineData.syncQueue || [];
          const hasWork =
            offlineQueue.some(item =>
              item.status === QUEUE_STATUS.PENDING ||
              (item.status === QUEUE_STATUS.FAILED && item.retryable)
            ) ||
            Boolean(offlineData.readmeSyncStatus?.pendingRetry);
          if (hasWork) {
            nextRetryDelaySeconds = nextRetryDelaySeconds ? Math.min(nextRetryDelaySeconds, 60) : 60;
          }
          break;
        }

        // 1. Fetch UserConfig & Queue
        const data = await StorageService.get([
          'githubToken',
          'githubRepo',
          'githubBranch',
          'syncQueue',
          'readmeSyncStatus'
        ]);
        const githubToken = data.githubToken;
        const githubRepo = data.githubRepo;
        const githubBranch = data.githubBranch || 'main';
        const queue = data.syncQueue || [];
        const readmeSyncStatus = data.readmeSyncStatus || null;

        if (!githubToken || !githubRepo) {
          log.warn('GitHub is not configured. Queue processing suspended.');
          return;
        }

        // Reclaim any processing items whose worker lease has expired
        const nowTs = Date.now();
        const hasExpiredLease = queue.some(item =>
          item.status === QUEUE_STATUS.PROCESSING &&
          typeof item.leaseExpiresAt === 'number' &&
          item.leaseExpiresAt <= nowTs
        );
        let activeQueue = queue;
        if (hasExpiredLease) {
          activeQueue = await this._reclaimExpiredLeases(nowTs);
        }

        // 2. Identify work items
        const itemsToProcess = activeQueue.filter(item =>
          item.status === QUEUE_STATUS.PENDING ||
          (item.status === QUEUE_STATUS.FAILED && item.retryable)
        );

        const shouldRetryReadme = Boolean(readmeSyncStatus && readmeSyncStatus.pendingRetry);

        if (itemsToProcess.length === 0 && !shouldRetryReadme) {
          log.debug('No pending or retryable items in queue.');
          break;
        }

        // Sort by creation time (FIFO)
        itemsToProcess.sort((a, b) => a.createdAt - b.createdAt);

        if (itemsToProcess.length > 0) {
          log.info(`Found ${itemsToProcess.length} items to sync.`);
        }

        let anySynced = false;

        for (const item of itemsToProcess) {
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            log.warn('Network lost during queue sync. Stopping.');
            nextRetryDelaySeconds = nextRetryDelaySeconds ? Math.min(nextRetryDelaySeconds, 60) : 60;
            break;
          }

          // Exponential backoff check (2^retryCount * 2 seconds)
          if (item.retryCount > 0) {
            const backoffDelay = Math.pow(2, item.retryCount) * 2000;
            const timeSinceLastAttempt = Date.now() - item.lastAttempt;
            if (timeSinceLastAttempt < backoffDelay) {
              const remainingSeconds = Math.ceil((backoffDelay - timeSinceLastAttempt) / 1000);
              nextRetryDelaySeconds = nextRetryDelaySeconds
                ? Math.min(nextRetryDelaySeconds, remainingSeconds)
                : remainingSeconds;
              log.debug(`Item ${item.id} is cooling down. Retrying in ${remainingSeconds}s.`);
              continue;
            }
          }

          log.info(`Syncing queue item: ${item.id}`);
          const expectedRevision = item.revision;

          // Guard against corrupted item missing source code
          if (!item.payload || typeof item.payload.code !== 'string' || !item.payload.code.trim()) {
            await this._markItemFailed(
              item.id,
              'MISSING_SOURCE_CODE',
              'Queued item is missing solution source code.',
              item.retryCount + 1,
              false,
              expectedRevision
            );
            continue;
          }

          // Claim item with a durable lease + ownership token (guarded by revision)
          const claimId = await this._claimItemForProcessing(item.id, expectedRevision);
          if (!claimId) {
            log.info(`Queue item ${item.id} was updated or claimed by another worker before processing started. Rescanning.`);
            pendingRescan = true;
            continue;
          }

          try {
            const solvedProblem = item.payload;

            const path = resolveItemRepoPath(solvedProblem);
            const content = formatSourceCode(solvedProblem);
            const commitMessage = formatCommitMessage(solvedProblem);
            const itemCodeHash = item.codeHash || await computeCodeHash(solvedProblem.code);

            await SyncService.pushToGitHub(
              { path, content, commitMessage },
              { githubToken, githubRepo, githubBranch }
            );

            // Mark completed and strip raw source code (retaining metadata + content hash)
            const markedCompleted = await this._markItemCompleted(item.id, expectedRevision, itemCodeHash, claimId);
            if (!markedCompleted) {
              log.info(`Newer revision arrived for ${item.id} during upload; keeping newer revision pending.`);
              pendingRescan = true;
            }
            anySynced = true;
            log.info(`Queue item sync complete: ${item.id}`);
          } catch (err) {
            log.error(`Failed to sync queue item ${item.id}:`, err);

            const retryCount = item.retryCount + 1;
            const classification = this._classifySyncError(err, retryCount);

            const marked = await this._markItemFailed(
              item.id,
              classification.reasonCode,
              classification.errorMsg,
              retryCount,
              classification.retryable,
              expectedRevision,
              claimId
            );
            if (!marked) {
              pendingRescan = true;
              continue;
            }

            if (classification.retryable && classification.delaySeconds > 0) {
              nextRetryDelaySeconds = nextRetryDelaySeconds
                ? Math.min(nextRetryDelaySeconds, classification.delaySeconds)
                : classification.delaySeconds;
            }

            if (classification.stopBatch) {
              break;
            }
          }
        }

        // Update README.md with dashboard stats if any items synced or a previous README update needs retry
        if (anySynced || shouldRetryReadme) {
          const readmeRetryDelay = await this._syncReadmeStats(
            { githubToken, githubRepo, githubBranch },
            readmeSyncStatus
          );
          if (readmeRetryDelay !== null) {
            nextRetryDelaySeconds = nextRetryDelaySeconds
              ? Math.min(nextRetryDelaySeconds, readmeRetryDelay)
              : readmeRetryDelay;
          }
        }
      } while (pendingRescan);

      if (nextRetryDelaySeconds !== null) {
        this._scheduleRetryAlarm(nextRetryDelaySeconds);
      }
    } catch (e) {
      log.error('Fatal error in processQueue:', e);
    } finally {
      log.debug('Queue processing released.');
    }
  }

  /**
   * Classifies sync errors into explicit per-type retry policies.
   *
   * @private
   * @param {any} err
   * @param {number} retryCount
   * @returns {{ reasonCode: string, errorMsg: string, retryable: boolean, delaySeconds: number, stopBatch: boolean }}
   */
  static _classifySyncError(err, retryCount) {
    const errorMsg = (err && err.message) ? err.message : 'Unknown error';
    const exponentialSec = Math.ceil((Math.pow(2, retryCount) * 2000) / 1000);

    // 1. Invalid token — wait until credentials change
    if (err instanceof InvalidTokenError) {
      return {
        reasonCode: 'INVALID_TOKEN',
        errorMsg,
        retryable: false,
        delaySeconds: 0,
        stopBatch: true
      };
    }

    // 1b. Insufficient permissions — wait until token/repo permissions change
    if (err instanceof InsufficientPermissionsError) {
      return {
        reasonCode: 'INSUFFICIENT_PERMISSIONS',
        errorMsg,
        retryable: false,
        delaySeconds: 0,
        stopBatch: true
      };
    }

    // 1c. Organization SAML SSO authorization required
    if (err instanceof SsoRequiredError) {
      return {
        reasonCode: 'SSO_REQUIRED',
        errorMsg,
        retryable: false,
        delaySeconds: 0,
        stopBatch: true
      };
    }

    // 2. Repository not found — wait until configuration changes
    if (err instanceof RepoNotFoundError) {
      return {
        reasonCode: 'REPO_NOT_FOUND',
        errorMsg,
        retryable: false,
        delaySeconds: 0,
        stopBatch: true
      };
    }

    // 3. Invalid destination path — permanent until item path is corrected
    if (err instanceof InvalidPathError) {
      return {
        reasonCode: 'INVALID_PATH',
        errorMsg,
        retryable: false,
        delaySeconds: 0,
        stopBatch: false
      };
    }

    // 4. GitHub rate limit — respect Retry-After up to retry threshold
    if (err instanceof RateLimitError) {
      const retryable = retryCount < MAX_ITEM_RETRIES;
      const delay = err.retryAfterSeconds || 60;
      if (retryable) {
        log.warn(`Rate limit hit. Pausing queue sync for ${delay} seconds (attempt ${retryCount}/${MAX_ITEM_RETRIES}).`);
      } else {
        log.warn(`Rate limit retry budget exhausted for item after ${retryCount} attempts.`);
      }
      return {
        reasonCode: 'RATE_LIMIT',
        errorMsg,
        retryable,
        delaySeconds: retryable ? delay : 0,
        stopBatch: true
      };
    }

    // 5. Network offline/drop — automatic retry, pause current batch
    if (err instanceof NetworkError) {
      const retryable = retryCount < MAX_ITEM_RETRIES;
      return {
        reasonCode: 'NETWORK_ERROR',
        errorMsg,
        retryable,
        delaySeconds: retryable ? exponentialSec : 0,
        stopBatch: true
      };
    }

    // 6. GitHub 5xx / transient conflict — exponential backoff retry
    if (err instanceof ServerError) {
      const retryable = retryCount < MAX_ITEM_RETRIES;
      return {
        reasonCode: 'SERVER_ERROR',
        errorMsg,
        retryable,
        delaySeconds: retryable ? exponentialSec : 0,
        stopBatch: false
      };
    }

    const retryable = retryCount < MAX_ITEM_RETRIES;
    return {
      reasonCode: 'UNKNOWN_ERROR',
      errorMsg,
      retryable,
      delaySeconds: retryable ? exponentialSec : 0,
      stopBatch: false
    };
  }

  /**
   * Executes README.md update and persists its status independently from solution sync status.
   *
   * @private
   * @param {{ githubToken: string, githubRepo: string, githubBranch: string }} config
   * @param {any} previousStatus
   * @returns {Promise<number | null>} Seconds until next README retry, or null if none needed.
   */
  static async _syncReadmeStats(config, previousStatus) {
    try {
      const statsData = await StorageService.get([
        'enabledPlatforms',
        'leetcode_solvedStats',
        'gfg_solvedStats'
      ]);
      const enabledPlatforms = Array.isArray(statsData.enabledPlatforms)
        ? statsData.enabledPlatforms
        : ['leetcode', 'gfg'];
      const platformStats = {
        leetcode: enabledPlatforms.includes('leetcode') ? (statsData.leetcode_solvedStats || null) : null,
        gfg: enabledPlatforms.includes('gfg') ? (statsData.gfg_solvedStats || null) : null
      };

      if (!platformStats.leetcode && !platformStats.gfg) {
        log.debug('Sync completed. Skipping README update (no fetched platform stats yet).');
        if (previousStatus?.pendingRetry) {
          await StorageService.set({
            readmeSyncStatus: {
              status: 'idle',
              updatedAt: Date.now(),
              pendingRetry: false,
              retryCount: 0,
              error: null
            }
          });
        }
        return null;
      }

      log.info('Sync completed. Updating README with latest dashboard stats.');

      let result;
      if (typeof SyncService.updateReadmeWithDetails === 'function') {
        result = await SyncService.updateReadmeWithDetails(platformStats, config);
      } else {
        const ok = await SyncService.updateReadme(platformStats, config);
        result = ok
          ? { success: true, status: 200 }
          : { success: false, reason: 'README_UPDATE_FAILED', message: 'Failed to update README.md', retryable: false };
      }

      if (result.success) {
        await StorageService.set({
          readmeSyncStatus: {
            status: 'synced',
            updatedAt: Date.now(),
            pendingRetry: false,
            retryCount: 0,
            error: null
          }
        });
        return null;
      }

      if (result.skipped) {
        return null;
      }

      const prevRetries = Number(previousStatus?.retryCount) || 0;
      const nextRetries = prevRetries + 1;
      const pendingRetry = Boolean(result.retryable) && nextRetries < MAX_README_RETRIES;

      await StorageService.set({
        readmeSyncStatus: {
          status: 'failed',
          updatedAt: Date.now(),
          pendingRetry,
          retryCount: nextRetries,
          error: {
            status: result.status || 0,
            reason: result.reason || 'README_UPDATE_FAILED',
            message: result.message || 'Failed to update README.md'
          }
        }
      });

      return pendingRetry ? Math.pow(2, nextRetries) * 15 : null;
    } catch (readmeErr) {
      log.error('Non-blocking README update failed:', readmeErr);
      await StorageService.set({
        readmeSyncStatus: {
          status: 'failed',
          updatedAt: Date.now(),
          pendingRetry: false,
          retryCount: (Number(previousStatus?.retryCount) || 0) + 1,
          error: {
            status: 0,
            reason: 'README_EXCEPTION',
            message: readmeErr?.message || 'Unexpected README update error'
          }
        }
      });
      return null;
    }
  }

  /**
   * Schedules a one-shot MV3 alarm to retry cooling-down or rate-limited queue items.
   *
   * @private
   * @param {number} delaySeconds
   */
  static _scheduleRetryAlarm(delaySeconds) {
    try {
      if (typeof chrome !== 'undefined' && chrome.alarms && chrome.alarms.create) {
        const delayInMinutes = Math.max(0.5, delaySeconds / 60);
        chrome.alarms.create(QUEUE_RETRY_ALARM, { delayInMinutes });
        log.info(`Scheduled queue retry alarm in ${Math.round(delayInMinutes * 60)}s.`);
      }
    } catch (err) {
      log.warn('Failed to schedule queue retry alarm:', err);
    }
  }

  /**
   * Claims a queue item for processing with a unique claimId and lease expiry.
   *
   * @private
   * @param {string} itemId
   * @param {string} [expectedRevision]
   * @returns {Promise<string | null>} Claim token if acquired, or null.
   */
  static async _claimItemForProcessing(itemId, expectedRevision) {
    const claimId = createClaimId();
    let acquired = false;
    await StorageService.update('syncQueue', (queue = []) => {
      const now = Date.now();
      return queue.map(item => {
        const canClaim =
          item.id === itemId &&
          revisionsMatch(item.revision, expectedRevision) &&
          (item.status !== QUEUE_STATUS.PROCESSING || (typeof item.leaseExpiresAt === 'number' && item.leaseExpiresAt <= now));
        if (canClaim) {
          acquired = true;
          return {
            ...item,
            status: QUEUE_STATUS.PROCESSING,
            claimId,
            claimedAt: now,
            leaseExpiresAt: now + PROCESSING_LEASE_MS,
            lastAttempt: now
          };
        }
        return item;
      });
    });
    return acquired ? claimId : null;
  }

  /**
   * Reclaims any PROCESSING items whose lease has expired back to PENDING.
   *
   * @private
   * @param {number} [now]
   * @returns {Promise<Array<import('../models/types.js').QueueItem>>}
   */
  static async _reclaimExpiredLeases(now = Date.now()) {
    return StorageService.update('syncQueue', (queue = []) => {
      return queue.map(item => {
        if (
          item.status === QUEUE_STATUS.PROCESSING &&
          typeof item.leaseExpiresAt === 'number' &&
          item.leaseExpiresAt <= now
        ) {
          log.warn(`Reclaiming expired processing lease for queue item: ${item.id}`);
          const { claimId: _c, claimedAt: _ca, leaseExpiresAt: _le, ...rest } = item;
          return { ...rest, status: QUEUE_STATUS.PENDING };
        }
        return item;
      });
    });
  }

  /**
   * Safe transaction helper to update an item's status in storage.
   * Only updates if the stored revision matches expectedRevision.
   *
   * @private
   * @param {string} itemId
   * @param {string} status
   * @param {string} [expectedRevision]
   * @returns {Promise<boolean>} True if the item matched and was updated.
   */
  static async _updateItemStatus(itemId, status, expectedRevision) {
    let updated = false;
    await StorageService.update('syncQueue', (queue = []) => {
      return queue.map(item => {
        if (item.id === itemId && revisionsMatch(item.revision, expectedRevision)) {
          updated = true;
          return {
            ...item,
            status,
            lastAttempt: status === QUEUE_STATUS.PROCESSING ? Date.now() : item.lastAttempt
          };
        }
        return item;
      });
    });
    return updated;
  }

  /**
   * Marks an item completed, stores its content hash, strips raw source code from storage,
   * and prunes old completed entries beyond MAX_COMPLETED_QUEUE_ITEMS.
   *
   * @private
   * @param {string} itemId
   * @param {string} [expectedRevision]
   * @param {string} [codeHash]
   * @param {string} [expectedClaimId]
   * @returns {Promise<boolean>}
   */
  static async _markItemCompleted(itemId, expectedRevision, codeHash, expectedClaimId) {
    let updated = false;
    await StorageService.update('syncQueue', (queue = []) => {
      const nextQueue = queue.map(item => {
        if (
          item.id === itemId &&
          revisionsMatch(item.revision, expectedRevision) &&
          claimsMatch(item.claimId, expectedClaimId)
        ) {
          updated = true;
          const { claimId: _c, claimedAt: _ca, leaseExpiresAt: _le, ...rest } = item;
          return {
            ...rest,
            codeHash: codeHash || item.codeHash || '',
            status: QUEUE_STATUS.COMPLETED,
            completedAt: Date.now(),
            error: null,
            payload: stripPayloadSourceCode(item.payload)
          };
        }
        return item;
      });
      return updated ? pruneCompletedHistory(nextQueue) : nextQueue;
    });
    return updated;
  }

  /**
   * Safe transaction helper to mark a queue item as failed with detailed metadata.
   * Only updates if the stored revision and claim match.
   *
   * @private
   * @param {string} itemId
   * @param {string} reason
   * @param {string} message
   * @param {number} retryCount
   * @param {boolean} retryable
   * @param {string} [expectedRevision]
   * @param {string} [expectedClaimId]
   * @returns {Promise<boolean>} True if the item matched and was updated.
   */
  static async _markItemFailed(itemId, reason, message, retryCount, retryable, expectedRevision, expectedClaimId) {
    let updated = false;
    await StorageService.update('syncQueue', (queue = []) => {
      return queue.map(item => {
        if (
          item.id === itemId &&
          revisionsMatch(item.revision, expectedRevision) &&
          claimsMatch(item.claimId, expectedClaimId)
        ) {
          updated = true;
          const { claimId: _c, claimedAt: _ca, leaseExpiresAt: _le, ...rest } = item;
          return {
            ...rest,
            status: QUEUE_STATUS.FAILED,
            retryCount,
            retryable,
            lastAttempt: Date.now(),
            error: { reason, message }
          };
        }
        return item;
      });
    });
    return updated;
  }

  /**
   * Resets eligible failed queue items back to pending state with retryCount = 0
   * and immediately triggers queue processing.
   * Permanent path errors (INVALID_PATH) are NOT reset until the item's path is corrected.
   *
   * @returns {Promise<number>} Number of failed items reset for retry.
   */
  static async retryFailedItems() {
    let resetCount = 0;
    await StorageService.update('syncQueue', (queue = []) => {
      return queue.map(item => {
        if (item.status === QUEUE_STATUS.FAILED && item.error?.reason !== 'INVALID_PATH') {
          resetCount += 1;
          return {
            ...item,
            status: QUEUE_STATUS.PENDING,
            retryCount: 0,
            retryable: true,
            lastAttempt: 0,
            error: null
          };
        }
        return item;
      });
    });

    log.info(`Reset ${resetCount} failed queue item(s) to pending for retry.`);
    await this.processQueue();
    return resetCount;
  }

  /**
   * Invoked when GitHub configuration (token, repo, branch, or enabled flag) is saved/updated.
   * Resets failed items blocked on credentials/repository errors and resumes suspended pending items.
   *
   * @param {{ tokenChanged?: boolean, repoChanged?: boolean }} [options]
   * @returns {Promise<{ resumed: boolean, resetCount: number }>}
   */
  static async onGitHubConfigUpdated(options = {}) {
    const { tokenChanged = false, repoChanged = false } = options;
    const cfg = await StorageService.get(['githubToken', 'githubRepo', 'githubEnabled']);
    const isConfigured = Boolean(
      typeof cfg.githubToken === 'string' &&
      cfg.githubToken.trim() &&
      typeof cfg.githubRepo === 'string' &&
      cfg.githubRepo.trim()
    );
    if (!isConfigured || cfg.githubEnabled === false) {
      return { resumed: false, resetCount: 0 };
    }

    const recoverableReasons = new Set();
    if (tokenChanged) {
      recoverableReasons.add('INVALID_TOKEN');
      recoverableReasons.add('INSUFFICIENT_PERMISSIONS');
      recoverableReasons.add('SSO_REQUIRED');
    }
    if (repoChanged) {
      recoverableReasons.add('REPO_NOT_FOUND');
      recoverableReasons.add('INSUFFICIENT_PERMISSIONS');
    }
    if (!tokenChanged && !repoChanged) {
      recoverableReasons.add('INVALID_TOKEN');
      recoverableReasons.add('INSUFFICIENT_PERMISSIONS');
      recoverableReasons.add('SSO_REQUIRED');
      recoverableReasons.add('REPO_NOT_FOUND');
    }

    let resetCount = 0;
    await StorageService.update('syncQueue', (queue = []) => {
      return queue.map(item => {
        if (
          item.status === QUEUE_STATUS.FAILED &&
          item.error?.reason &&
          recoverableReasons.has(item.error.reason)
        ) {
          resetCount += 1;
          return {
            ...item,
            status: QUEUE_STATUS.PENDING,
            retryCount: 0,
            retryable: true,
            lastAttempt: 0,
            error: null
          };
        }
        return item;
      });
    });

    log.info(`GitHub configuration active. Resuming queue (reset ${resetCount} config-blocked item(s)).`);
    await this.processQueue();
    return { resumed: true, resetCount };
  }

  /**
   * Migrates any legacy completed queue entries by computing their codeHash,
   * stripping stored source code, and pruning excess completed entries.
   *
   * @returns {Promise<void>}
   */
  static async sanitizeCompletedQueueItems() {
    await StorageService.update('syncQueue', async (queue = []) => {
      if (!Array.isArray(queue) || queue.length === 0) return [];
      const sanitized = [];
      for (const item of queue) {
        if (item && item.status === QUEUE_STATUS.COMPLETED && item.payload && typeof item.payload.code === 'string') {
          const codeHash = item.codeHash || await computeCodeHash(item.payload.code);
          sanitized.push({
            ...item,
            codeHash,
            payload: stripPayloadSourceCode(item.payload)
          });
        } else {
          sanitized.push(item);
        }
      }
      return pruneCompletedHistory(sanitized);
    });
  }

  /**
   * Restores any items marked as 'processing' back to 'pending' state.
   * To be invoked on background service worker boot to recover from sudden shutdowns or crashes.
   *
   * @returns {Promise<void>}
   */
  static async restoreProcessingItems() {
    log.info('Recovering queue: resetting stuck processing states.');
    await StorageService.update('syncQueue', (queue = []) => {
      return queue.map(item => {
        if (item.status === QUEUE_STATUS.PROCESSING) {
          log.info(`Resetting stuck item: ${item.id} back to pending.`);
          const { claimId: _c, claimedAt: _ca, leaseExpiresAt: _le, ...rest } = item;
          return { ...rest, status: QUEUE_STATUS.PENDING };
        }
        return item;
      });
    });
    // Trigger queue processing
    await this.processQueue();
  }
}
