// @ts-check

/**
 * @fileoverview Custom operational error classes for CommitDSA.
 */

/**
 * Base custom operational error.
 */
export class OperationalError extends Error {
  /**
   * @param {string} message
   * @param {string} reasonCode
   */
  constructor(message, reasonCode) {
    super(message);
    this.name = this.constructor.name;
    this.reasonCode = reasonCode;
    // @ts-ignore
    if (Error.captureStackTrace) {
      // @ts-ignore
      Error.captureStackTrace(this, this.constructor);
    }
  }
}

/**
 * Triggered when there is a network connectivity issue.
 */
export class NetworkError extends OperationalError {
  /**
   * @param {string} message
   */
  constructor(message = 'Network connectivity is offline.') {
    super(message, 'NETWORK_ERROR');
  }
}

/**
 * Triggered when hitting platform/provider rate limits (HTTP 429 / 403 rate limit).
 */
export class RateLimitError extends OperationalError {
  /**
   * @param {string} message
   * @param {number} [retryAfterSeconds]
   */
  constructor(message = 'Rate limit exceeded.', retryAfterSeconds = 60) {
    super(message, 'RATE_LIMIT');
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Triggered when GitHub returns a transient 5xx server error or transient SHA conflict.
 */
export class ServerError extends OperationalError {
  /**
   * @param {string} message
   * @param {number} [status]
   */
  constructor(message = 'GitHub server error.', status = 500) {
    super(message, 'SERVER_ERROR');
    this.status = status;
  }
}

/**
 * Triggered when the GitHub PAT is invalid or expired (HTTP 401).
 */
export class InvalidTokenError extends OperationalError {
  /**
   * @param {string} message
   */
  constructor(message = 'GitHub Personal Access Token is invalid or has expired.') {
    super(message, 'INVALID_TOKEN');
  }
}

/**
 * Triggered when the GitHub PAT lacks write/contents permissions for the target repository (HTTP 403).
 */
export class InsufficientPermissionsError extends OperationalError {
  /**
   * @param {string} message
   */
  constructor(message = 'GitHub token lacks required repository write permissions.') {
    super(message, 'INSUFFICIENT_PERMISSIONS');
  }
}

/**
 * Triggered when the organization requires SAML SSO authorization for the token (HTTP 403).
 */
export class SsoRequiredError extends OperationalError {
  /**
   * @param {string} message
   */
  constructor(message = 'GitHub organization requires SAML SSO authorization for this token.') {
    super(message, 'SSO_REQUIRED');
  }
}

/**
 * Triggered when the target GitHub repository path is invalid or cannot be found (HTTP 404).
 */
export class RepoNotFoundError extends OperationalError {
  /**
   * @param {string} message
   */
  constructor(message = 'Target repository path not found.') {
    super(message, 'REPO_NOT_FOUND');
  }
}

/**
 * Triggered when the target file path inside the repository is invalid or rejected (HTTP 422).
 * Not retried until the item's path is corrected.
 */
export class InvalidPathError extends OperationalError {
  /**
   * @param {string} message
   */
  constructor(message = 'Invalid repository destination file path.') {
    super(message, 'INVALID_PATH');
  }
}
