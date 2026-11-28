/**
 * @fileoverview Unified JSDoc type definitions for CommitDSA.
 * Allows type safety and auto-complete in IDEs without a build step.
 */

/**
 * @typedef {Object} SolvedProblem
 * @property {string} id - Unique deterministic ID (e.g. `leetcode-two-sum-cpp`)
 * @property {string} title - Human-readable problem title (e.g. `Two Sum`)
 * @property {string} slug - Platform-specific URL slug (e.g. `two-sum`)
 * @property {string} platform - Coding platform ID ('leetcode' | 'gfg')
 * @property {string} language - Submission programming language (e.g. `cpp`, `python3`)
 * @property {string} difficulty - Normalized difficulty level ('Easy' | 'Medium' | 'Hard' | 'Basic')
 * @property {Array<string>} topics - Associated problem tags/topics
 * @property {string} [code] - Accepted solution source code (stripped once sync completes)
 * @property {string} url - Direct link to the problem page
 * @property {number} solvedAt - Timestamp of submission acceptance
 * @property {string} [customPath] - Optional user-specified relative repository path
 * @property {boolean} [allowOverwrite] - Explicit opt-in to overwrite an existing destination path owned by another problem
 * @property {Object} [metadata] - Flexible free-form container for metadata (e.g. runtime, memory, submissionId, sourceVerified)
 */

/**
 * @typedef {Object} UserConfig
 * @property {string} githubToken - GitHub Personal Access Token (PAT)
 * @property {string} githubRepo - Clean target repository path (e.g. 'username/repo')
 * @property {string} [githubBranch] - Repository branch to commit to (defaults to 'main')
 * @property {Array<string>} enabledPlatforms - Enabled platforms (e.g. ['leetcode', 'gfg'])
 * @property {string} syncMode - Sync mode ('manual' | 'auto').
 * @property {number} storageVersion - Internal DB schema version (current is 3)
 */

/**
 * @typedef {Object} QueueItemError
 * @property {string} reason - Structured error slug (e.g. `INVALID_TOKEN`, `NETWORK_ERROR`, `INVALID_PATH`)
 * @property {string} message - Descriptive error message
 */

/**
 * @typedef {Object} QueueItem
 * @property {string} id - Identifier matching the SolvedProblem.id
 * @property {string} [revision] - Unique revision identifier for the enqueued payload
 * @property {string} [claimId] - Active worker claim token while status is 'processing'
 * @property {number} [claimedAt] - Timestamp when the active processing claim was acquired
 * @property {number} [leaseExpiresAt] - Lease expiration timestamp after which a stuck processing item can be reclaimed
 * @property {string} [codeHash] - SHA-256 hex digest of the submitted code for deduplication without retaining source code
 * @property {string} status - Processing status ('pending' | 'processing' | 'completed' | 'failed')
 * @property {number} retryCount - Number of failed attempts
 * @property {number} createdAt - Timestamp when item was enqueued
 * @property {number} lastAttempt - Timestamp of the last attempt
 * @property {number} [completedAt] - Timestamp when item successfully synced
 * @property {boolean} retryable - Whether the item is eligible for automatic retry
 * @property {QueueItemError|null} error - Detailed error reason if failed
 * @property {SolvedProblem} payload - The normalized solved problem details (code omitted once completed)
 */

export {};
