// @ts-check

import { StorageService } from './StorageService.js';
import { SyncService } from './SyncService.js';
import {
  resolveItemRepoPath,
  findDestinationPathConflict,
  disambiguateRepoFilePath
} from '../utils/path.js';
import { formatSourceCode, formatCommitMessage } from '../utils/sourceFormatter.js';
import { QUEUE_STATUS } from '../utils/constants.js';
import { Logger } from '../utils/Logger.js';
import { InvalidTokenError, RepoNotFoundError, NetworkError, RateLimitError } from '../utils/errors.js';

const log = Logger.prototype.child ? new Logger().child('QueueService') : new Logger('QueueService');

export const QUEUE_RETRY_ALARM = 'retry_sync_queue';

let isProcessing = false;
let pendingRescan = false;
let revisionSeq = 0;

function createRevision() {
  revisionSeq += 1;
  return `${Date.now()}-${revisionSeq}`;
}

function revisionsMatch(itemRevision, expectedRevision) {
  return (itemRevision ?? null) === (expectedRevision ?? null);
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

    log.debug(`Enqueue request for: ${dedupeKey}`);

    await StorageService.update('syncQueue', (queue = []) => {
      // Find if item already exists
      const existingIdx = queue.findIndex(item => item.id === dedupeKey);

      // Avoid silent overwrites when auto-generated paths collide with a different problem
      let payloadToStore = solvedProblem;
      if (!solvedProblem.customPath) {
        const autoPath = resolveItemRepoPath(solvedProblem);
        const conflict = findDestinationPathConflict(queue, autoPath, dedupeKey);
        if (conflict) {
          const uniquePath = disambiguateRepoFilePath(autoPath, solvedProblem.slug);
          log.warn(`Path collision detected for ${dedupeKey} with ${conflict.id} (${autoPath}). Using ${uniquePath}.`);
          payloadToStore = { ...solvedProblem, customPath: uniquePath };
        }
      }

      /** @type {import('../models/types.js').QueueItem} */
      const newItem = {
        id: dedupeKey,
        revision: createRevision(),
        status: QUEUE_STATUS.PENDING,
        retryCount: 0,
        createdAt: Date.now(),
        lastAttempt: 0,
        retryable: true,
        error: null,
        payload: payloadToStore
      };

      if (existingIdx !== -1) {
        // If existing is already completed or currently processing with identical code & path, skip
        const existing = queue[existingIdx];
        const sameCode = existing.payload?.code === payloadToStore.code;
        const samePath = resolveItemRepoPath(existing.payload) === resolveItemRepoPath(payloadToStore);
        if (
          (existing.status === QUEUE_STATUS.COMPLETED || existing.status === QUEUE_STATUS.PROCESSING) &&
          sameCode &&
          samePath
        ) {
          log.debug(`Item ${dedupeKey} is already synced/syncing with identical content. Skipping.`);
          return queue;
        }
        
        // Preserve retryCount if we are updating a failed retryable item
        if (existing.status === QUEUE_STATUS.FAILED && existing.retryable) {
          newItem.retryCount = existing.retryCount;
        }

        log.debug(`Updating existing queue item: ${dedupeKey} (previous status: ${existing.status}, new revision: ${newItem.revision})`);
        queue[existingIdx] = newItem;
      } else {
        queue.push(newItem);
      }

      return queue;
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
    if (isProcessing) {
      pendingRescan = true;
      log.debug('Queue processing is locked (already active). Marked for rescan.');
      return;
    }

    isProcessing = true;
    log.debug('Starting queue processing...');

    let nextRetryDelaySeconds = null;

    try {
      do {
        pendingRescan = false;

        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          log.warn('Device is offline. Deferring queue processing until connection returns.');
          const offlineData = await StorageService.get('syncQueue');
          const offlineQueue = offlineData.syncQueue || [];
          const hasWork = offlineQueue.some(item =>
            item.status === QUEUE_STATUS.PENDING ||
            (item.status === QUEUE_STATUS.FAILED && item.retryable)
          );
          if (hasWork) {
            nextRetryDelaySeconds = nextRetryDelaySeconds ? Math.min(nextRetryDelaySeconds, 60) : 60;
          }
          break;
        }

        // 1. Fetch UserConfig
        const data = await StorageService.get(['githubToken', 'githubRepo', 'githubBranch', 'syncQueue']);
        const githubToken = data.githubToken;
        const githubRepo = data.githubRepo;
        const githubBranch = data.githubBranch || 'main';
        const queue = data.syncQueue || [];

        if (!githubToken || !githubRepo) {
          log.warn('GitHub is not configured. Queue processing suspended.');
          return;
        }

        // 2. Identify work items
        const itemsToProcess = queue.filter(item => 
          item.status === QUEUE_STATUS.PENDING || 
          (item.status === QUEUE_STATUS.FAILED && item.retryable)
        );

        if (itemsToProcess.length === 0) {
          log.debug('No pending or retryable items in queue.');
          break;
        }

        // Sort by creation time (FIFO)
        itemsToProcess.sort((a, b) => a.createdAt - b.createdAt);

        log.info(`Found ${itemsToProcess.length} items to sync.`);

        let anySynced = false;

        for (const item of itemsToProcess) {
          // Double check online status
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            log.warn('Network lost during queue sync. Stopping.');
            nextRetryDelaySeconds = nextRetryDelaySeconds ? Math.min(nextRetryDelaySeconds, 60) : 60;
            break;
          }

          // Exponential backoff check (e.g. wait 2^retryCount * 2 seconds before retrying)
          if (item.retryCount > 0) {
            const backoffDelay = Math.pow(2, item.retryCount) * 2000; // 4s, 8s, 16s, 32s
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

          // Update status to processing in storage (guarded by revision)
          const claimed = await this._updateItemStatus(item.id, QUEUE_STATUS.PROCESSING, expectedRevision);
          if (!claimed) {
            log.info(`Queue item ${item.id} was updated with a newer revision before processing started. Rescanning.`);
            pendingRescan = true;
            continue;
          }

          try {
            const solvedProblem = item.payload;
            
            // Generate file configurations
            const path = resolveItemRepoPath(solvedProblem);
            const content = formatSourceCode(solvedProblem);
            const commitMessage = formatCommitMessage(solvedProblem);

            // Invoke network caller
            await SyncService.pushToGitHub(
              { path, content, commitMessage },
              { githubToken, githubRepo, githubBranch }
            );

            // Mark completed only if this revision is still the current one in storage
            const markedCompleted = await this._updateItemStatus(item.id, QUEUE_STATUS.COMPLETED, expectedRevision);
            if (!markedCompleted) {
              log.info(`Newer revision arrived for ${item.id} during upload; keeping newer revision pending.`);
              pendingRescan = true;
            }
            anySynced = true;
            log.info(`Queue item sync complete: ${item.id}`);

          } catch (err) {
            log.error(`Failed to sync queue item ${item.id}:`, err);
            
            const retryCount = item.retryCount + 1;
            const maxRetries = 5;
            let retryable = retryCount < maxRetries;
            let reasonCode = 'UNKNOWN_ERROR';
            let errorMsg = err.message || 'Unknown error';

            if (err instanceof InvalidTokenError) {
              retryable = false; // Bad token won't succeed on retry
              reasonCode = 'INVALID_TOKEN';
            } else if (err instanceof RepoNotFoundError) {
              retryable = false; // Invalid repo won't succeed on retry
              reasonCode = 'REPO_NOT_FOUND';
            } else if (err instanceof NetworkError) {
              reasonCode = 'NETWORK_ERROR';
            } else if (err instanceof RateLimitError) {
              reasonCode = 'RATE_LIMIT';
              // If RateLimitError occurs, respect the GitHub requested delay
              const delay = err.retryAfterSeconds || 60;
              log.warn(`Rate limit hit. Pausing queue sync for ${delay} seconds.`);
              nextRetryDelaySeconds = nextRetryDelaySeconds ? Math.min(nextRetryDelaySeconds, delay) : delay;
              
              // Mark failed but retryable, update retry count (guarded by revision)
              const marked = await this._markItemFailed(item.id, reasonCode, errorMsg, retryCount, true, expectedRevision);
              if (!marked) pendingRescan = true;
              
              // Break loop (stop processing queue immediately)
              break;
            }

            const marked = await this._markItemFailed(item.id, reasonCode, errorMsg, retryCount, retryable, expectedRevision);
            if (!marked) {
              pendingRescan = true;
              continue;
            }

            if (retryable) {
              const backoffSec = Math.ceil((Math.pow(2, retryCount) * 2000) / 1000);
              nextRetryDelaySeconds = nextRetryDelaySeconds
                ? Math.min(nextRetryDelaySeconds, backoffSec)
                : backoffSec;
            }

            // Break loop on network errors to avoid cascading failure delays
            if (err instanceof NetworkError) {
              break;
            }
          }
        }

        // Update README.md with real dashboard stats if any items were synced successfully
        if (anySynced) {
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
            if (platformStats.leetcode || platformStats.gfg) {
              log.info('Sync completed. Updating README with latest dashboard stats.');
              await SyncService.updateReadme(platformStats, { githubToken, githubRepo, githubBranch });
            } else {
              log.debug('Sync completed. Skipping README update (no fetched platform stats yet).');
            }
          } catch (readmeErr) {
            log.error('Non-blocking README update failed:', readmeErr);
          }
        }
      } while (pendingRescan);

      if (nextRetryDelaySeconds !== null) {
        this._scheduleRetryAlarm(nextRetryDelaySeconds);
      }

    } catch (e) {
      log.error('Fatal error in processQueue:', e);
    } finally {
      isProcessing = false;
      log.debug('Queue processing released.');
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
   * Safe transaction helper to mark a queue item as failed with detailed metadata.
   * Only updates if the stored revision matches expectedRevision.
   * 
   * @private
   * @param {string} itemId
   * @param {string} reason
   * @param {string} message
   * @param {number} retryCount
   * @param {boolean} retryable
   * @param {string} [expectedRevision]
   * @returns {Promise<boolean>} True if the item matched and was updated.
   */
  static async _markItemFailed(itemId, reason, message, retryCount, retryable, expectedRevision) {
    let updated = false;
    await StorageService.update('syncQueue', (queue = []) => {
      return queue.map(item => {
        if (item.id === itemId && revisionsMatch(item.revision, expectedRevision)) {
          updated = true;
          return {
            ...item,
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
   * Resets all failed queue items (including non-retryable ones like INVALID_TOKEN)
   * back to pending state with retryCount = 0 and immediately triggers queue processing.
   *
   * @returns {Promise<number>} Number of failed items reset for retry.
   */
  static async retryFailedItems() {
    let resetCount = 0;
    await StorageService.update('syncQueue', (queue = []) => {
      return queue.map(item => {
        if (item.status === QUEUE_STATUS.FAILED) {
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
          return { ...item, status: QUEUE_STATUS.PENDING };
        }
        return item;
      });
    });
    // Trigger queue processing
    await this.processQueue();
  }
}
