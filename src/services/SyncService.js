// @ts-check

import {
  NetworkError,
  InvalidTokenError,
  InsufficientPermissionsError,
  SsoRequiredError,
  RepoNotFoundError,
  RateLimitError,
  ServerError,
  InvalidPathError
} from '../utils/errors.js';
import { Logger } from '../utils/Logger.js';
import {
  sanitizeRepoFilePath,
  encodeRepoFilePath,
  isValidRepoPath
} from '../utils/path.js';

const log = new Logger('SyncService');

const SAFE_HANDLE_RE = /^[a-zA-Z0-9._-]{1,64}$/;

/**
 * Normalizes a numeric stat value into a safe non-negative integer.
 * @param {any} value
 * @returns {number}
 */
function toSafeCount(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

/**
 * Checks whether a platform stats object contains usable dashboard data.
 * @param {any} stats
 * @returns {boolean}
 */
function hasPlatformStats(stats) {
  if (!stats || typeof stats !== 'object') return false;
  return (
    typeof stats.total === 'number' ||
    typeof stats.easy === 'number' ||
    typeof stats.medium === 'number' ||
    typeof stats.hard === 'number' ||
    typeof stats.basic === 'number'
  );
}

/**
 * Encodes a UTF-8 string to Base64 without deprecated escape/unescape APIs.
 * @param {string} str
 * @returns {string}
 */
function encodeBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Decodes a Base64 string (including GitHub's newline-wrapped base64) to UTF-8.
 * @param {string} base64
 * @returns {string}
 */
function decodeBase64Utf8(base64) {
  const cleanBase64 = (base64 || '').replace(/\s+/g, '');
  const binary = atob(cleanBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export class SyncService {
  /**
   * Pushes a file payload directly to GitHub.
   * Strictly acts as a network caller; formatting/casing is delegated to utilities.
   *
   * @param {Object} payload - Pre-formatted solution payload.
   * @param {string} payload.path - Relative target repository path (e.g. 'LeetCode/Easy/1_TwoSum.py').
   * @param {string} payload.content - Formatted file content string.
   * @param {string} payload.commitMessage - Commit message text.
   * @param {Object} config - Config settings.
   * @param {string} config.githubToken - GitHub Personal Access Token.
   * @param {string} config.githubRepo - target repository 'username/repo'.
   * @param {string} [config.githubBranch] - Optional target branch name (defaults to 'main').
   * @returns {Promise<boolean>} Resolves to true on successful push.
   * @throws {InvalidTokenError | RepoNotFoundError | InvalidPathError | RateLimitError | ServerError | NetworkError | Error}
   */
  static async pushToGitHub(payload, config) {
    const { path, content, commitMessage } = payload;
    const { githubToken, githubRepo, githubBranch = 'main' } = config;

    if (!isValidRepoPath(githubRepo)) {
      throw new RepoNotFoundError(`Invalid GitHub repository format: "${githubRepo}"`);
    }

    const safePath = sanitizeRepoFilePath(path);
    if (!safePath) {
      throw new InvalidPathError(`Invalid repository file path: "${path}"`);
    }

    const encodedPath = encodeRepoFilePath(safePath);
    const authHeader = `token ${githubToken}`;
    const baseUrl = `https://api.github.com/repos/${githubRepo}/contents/${encodedPath}`;
    const getUrl = githubBranch ? `${baseUrl}?ref=${encodeURIComponent(githubBranch)}` : baseUrl;

    log.debug(`Syncing solution to GitHub path: ${safePath} | Branch: ${githubBranch}`);

    const encodedContent = encodeBase64Utf8(content);

    for (let attempt = 0; attempt < 2; attempt++) {
      let getRes;
      try {
        getRes = await fetch(getUrl, {
          headers: {
            'Authorization': authHeader,
            'Accept': 'application/vnd.github.v3+json'
          }
        });
      } catch (err) {
        log.warn('GitHub API fetch failed (network offline):', err);
        throw new NetworkError();
      }

      if (!getRes.ok && getRes.status !== 404) {
        await this._handleHttpError(getRes);
      }

      let sha = null;
      if (getRes.ok) {
        try {
          const getJson = await getRes.json();
          sha = getJson.sha;
          const remoteBase64 = typeof getJson.content === 'string'
            ? getJson.content.replace(/\s+/g, '')
            : '';
          if (
            remoteBase64 &&
            (!getJson.encoding || getJson.encoding === 'base64') &&
            remoteBase64 === encodedContent
          ) {
            log.info(`Remote file ${safePath} already has identical content. Skipping duplicate commit.`);
            return true;
          }
        } catch (e) {
          log.warn('Failed to parse GET content JSON:', e);
        }
      }

      const body = {
        message: commitMessage,
        content: encodedContent
      };
      if (sha) body.sha = sha;
      if (githubBranch) body.branch = githubBranch;

      let putRes;
      try {
        putRes = await fetch(baseUrl, {
          method: 'PUT',
          headers: {
            'Authorization': authHeader,
            'Accept': 'application/vnd.github.v3+json',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(body)
        });
      } catch (err) {
        log.warn('GitHub API PUT failed (network offline):', err);
        throw new NetworkError();
      }

      if (putRes.ok) {
        log.info(`Pushed solution: ${path} successfully to branch: ${githubBranch}`);
        return true;
      }

      // Automatically retry once if a concurrent commit changed the file SHA (409 Conflict)
      if (putRes.status === 409 && attempt === 0) {
        log.warn(`SHA conflict (409) pushing ${safePath}; re-fetching latest SHA and retrying once.`);
        continue;
      }

      await this._handleHttpError(putRes);
    }

    return true;
  }

  /**
   * Helper to map HTTP status codes to custom Operational Errors.
   *
   * @private
   * @param {Response} response
   * @throws {InvalidTokenError | RepoNotFoundError | InvalidPathError | RateLimitError | ServerError | Error}
   */
  static async _handleHttpError(response) {
    const status = response.status;
    let errorMsg = `GitHub API error (Status: ${status})`;
    try {
      const errorJson = await response.json();
      if (errorJson && errorJson.message) {
        errorMsg = errorJson.message;
      }
    } catch (e) {}

    if (status === 401) {
      throw new InvalidTokenError(errorMsg);
    }
    if (status === 403 || status === 429) {
      const remaining = response.headers?.get?.('X-RateLimit-Remaining');
      const retryAfter = response.headers?.get?.('Retry-After');
      const rateLimitReset = response.headers?.get?.('X-RateLimit-Reset');
      const isRateLimit =
        status === 429 ||
        remaining === '0' ||
        Boolean(retryAfter) ||
        /rate limit/i.test(errorMsg);

      if (isRateLimit) {
        let delaySeconds = 60;
        if (retryAfter && !Number.isNaN(parseInt(retryAfter, 10))) {
          delaySeconds = Math.max(1, parseInt(retryAfter, 10));
        } else if (rateLimitReset && !Number.isNaN(parseInt(rateLimitReset, 10))) {
          delaySeconds = Math.max(1, parseInt(rateLimitReset, 10) - Math.floor(Date.now() / 1000));
        }
        throw new RateLimitError(errorMsg, delaySeconds);
      }

      const ssoHeader = response.headers?.get?.('X-GitHub-SSO');
      if (ssoHeader || /\b(saml|sso)\b/i.test(errorMsg)) {
        throw new SsoRequiredError(errorMsg);
      }

      throw new InsufficientPermissionsError(errorMsg);
    }
    if (status === 404) {
      throw new RepoNotFoundError(errorMsg);
    }
    if (status === 409) {
      throw new ServerError(errorMsg, 409);
    }
    if (status === 422) {
      if (/\bsha\b/i.test(errorMsg)) {
        throw new ServerError(errorMsg, 422);
      }
      throw new InvalidPathError(errorMsg);
    }
    if (status >= 500) {
      throw new ServerError(errorMsg, status);
    }

    throw new Error(errorMsg);
  }

  /**
   * Updates the repository's README.md file with real fetched dashboard statistics,
   * returning structured status details and retrying once on HTTP 409 SHA conflicts.
   *
   * @param {Object} platformStats - Fetched platform stats from dashboard storage.
   * @param {Object|null} [platformStats.leetcode] - LeetCode solved stats.
   * @param {Object|null} [platformStats.gfg] - GeeksforGeeks solved stats.
   * @param {Object} config - Config settings.
   * @param {string} config.githubToken - GitHub Personal Access Token.
   * @param {string} config.githubRepo - target repository 'username/repo'.
   * @param {string} [config.githubBranch] - Optional target branch name (defaults to 'main').
   * @returns {Promise<{ success: boolean, skipped?: boolean, status?: number, reason?: string, message?: string, retryable?: boolean }>}
   */
  static async updateReadmeWithDetails(platformStats, config) {
    const { githubToken, githubRepo, githubBranch = 'main' } = config || {};
    if (!githubToken || !githubRepo) {
      return { success: false, skipped: true, reason: 'MISSING_CONFIG', message: 'GitHub credentials missing.', retryable: false };
    }
    if (!isValidRepoPath(githubRepo)) {
      log.warn(`Skipping README update: invalid repository format "${githubRepo}"`);
      return { success: false, reason: 'INVALID_REPO', message: `Invalid repository format "${githubRepo}"`, retryable: false };
    }

    const portfolioMarkdown = this._generatePortfolioMarkdown(platformStats);
    if (!portfolioMarkdown) {
      log.debug('Skipping README update: no fetched platform stats available.');
      return { success: false, skipped: true, reason: 'NO_STATS', message: 'No platform stats available.', retryable: false };
    }

    const authHeader = `token ${githubToken}`;
    const baseUrl = `https://api.github.com/repos/${githubRepo}/contents/README.md`;
    const getUrl = githubBranch ? `${baseUrl}?ref=${encodeURIComponent(githubBranch)}` : baseUrl;

    const startMarker = '<!-- COMMITDSA_START -->';
    const endMarker = '<!-- COMMITDSA_END -->';

    for (let attempt = 0; attempt < 2; attempt++) {
      log.debug(`Fetching README.md from repo to update stats (attempt ${attempt + 1})...`);

      let existingContent = '';
      let sha = null;

      try {
        const getRes = await fetch(getUrl, {
          headers: {
            'Authorization': authHeader,
            'Accept': 'application/vnd.github.v3+json'
          }
        });

        if (getRes.ok) {
          const getJson = await getRes.json();
          if (getJson.encoding === 'none' || typeof getJson.content !== 'string') {
            log.warn('README.md is too large or has unsupported encoding; skipping stats update to avoid data loss.');
            return {
              success: false,
              status: 200,
              reason: 'UNSUPPORTED_README',
              message: 'README.md exceeds size limit or uses unsupported encoding.',
              retryable: false
            };
          }
          sha = getJson.sha;
          existingContent = decodeBase64Utf8(getJson.content);
        } else if (getRes.status !== 404) {
          log.warn(`Failed to fetch README.md (Status: ${getRes.status})`);
          const retryable = getRes.status === 429 || getRes.status >= 500;
          return {
            success: false,
            status: getRes.status,
            reason: `HTTP_${getRes.status}`,
            message: `Failed to fetch README.md (HTTP ${getRes.status})`,
            retryable
          };
        }
      } catch (err) {
        log.warn('Failed to fetch README.md due to network/CORS error:', err);
        return {
          success: false,
          reason: 'NETWORK_ERROR',
          message: err?.message || 'Network error while fetching README.md',
          retryable: true
        };
      }

      let updatedContent = '';
      const startIndex = existingContent.indexOf(startMarker);
      const endMarkerIndex = existingContent.indexOf(endMarker);
      if (startIndex !== -1 && endMarkerIndex !== -1 && endMarkerIndex > startIndex) {
        const endIndex = endMarkerIndex + endMarker.length;
        updatedContent =
          existingContent.substring(0, startIndex) +
          portfolioMarkdown +
          existingContent.substring(endIndex);
      } else if (existingContent.trim()) {
        updatedContent = existingContent.trim() + '\n\n' + portfolioMarkdown + '\n';
      } else {
        updatedContent = portfolioMarkdown + '\n';
      }

      if (sha && updatedContent === existingContent) {
        log.debug('README.md stats are already up to date. Skipping redundant commit.');
        return { success: true, status: 200, unchanged: true };
      }

      const body = {
        message: 'docs: update DSA stats README [skip ci]',
        content: encodeBase64Utf8(updatedContent)
      };
      if (sha) body.sha = sha;
      if (githubBranch) body.branch = githubBranch;

      try {
        const putRes = await fetch(baseUrl, {
          method: 'PUT',
          headers: {
            'Authorization': authHeader,
            'Accept': 'application/vnd.github.v3+json',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(body)
        });

        if (putRes.ok) {
          log.info('README.md stats updated successfully.');
          return { success: true, status: putRes.status };
        }

        if (putRes.status === 409 && attempt === 0) {
          log.warn('README.md update hit 409 Conflict; re-fetching latest SHA and retrying once.');
          continue;
        }

        log.warn(`Failed to commit README.md update (Status: ${putRes.status})`);
        const retryable = putRes.status === 409 || putRes.status === 429 || putRes.status >= 500;
        return {
          success: false,
          status: putRes.status,
          reason: putRes.status === 409 ? 'CONFLICT' : `HTTP_${putRes.status}`,
          message: `Failed to commit README.md update (HTTP ${putRes.status})`,
          retryable
        };
      } catch (err) {
        log.warn('Failed to commit README.md update due to network/CORS error:', err);
        return {
          success: false,
          reason: 'NETWORK_ERROR',
          message: err?.message || 'Network error while updating README.md',
          retryable: true
        };
      }
    }

    return {
      success: false,
      status: 409,
      reason: 'CONFLICT',
      message: 'README.md update conflicted repeatedly.',
      retryable: true
    };
  }

  /**
   * Updates the repository's README.md file with real fetched dashboard statistics.
   *
   * @param {Object} platformStats - Fetched platform stats from dashboard storage.
   * @param {Object|null} [platformStats.leetcode] - LeetCode solved stats.
   * @param {Object|null} [platformStats.gfg] - GeeksforGeeks solved stats.
   * @param {Object} config - Config settings.
   * @param {string} config.githubToken - GitHub Personal Access Token.
   * @param {string} config.githubRepo - target repository 'username/repo'.
   * @param {string} [config.githubBranch] - Optional target branch name (defaults to 'main').
   * @returns {Promise<boolean>}
   */
  static async updateReadme(platformStats, config) {
    const result = await this.updateReadmeWithDetails(platformStats, config);
    return result.success;
  }

  /**
   * Generates a clean Markdown stats block from real fetched dashboard statistics.
   * Returns empty string when no platform stats are available.
   *
   * @private
   * @param {Object} [platformStats] - { leetcode, gfg } stats objects from storage.
   * @returns {string}
   */
  static _generatePortfolioMarkdown(platformStats) {
    if (!platformStats || typeof platformStats !== 'object') return '';

    const lcRaw = hasPlatformStats(platformStats.leetcode) ? platformStats.leetcode : null;
    const gfgRaw = hasPlatformStats(platformStats.gfg) ? platformStats.gfg : null;

    if (!lcRaw && !gfgRaw) return '';

    const lc = lcRaw
      ? {
          username: typeof lcRaw.username === 'string' && SAFE_HANDLE_RE.test(lcRaw.username.trim())
            ? lcRaw.username.trim()
            : '',
          total: toSafeCount(lcRaw.total),
          easy: toSafeCount(lcRaw.easy),
          medium: toSafeCount(lcRaw.medium),
          hard: toSafeCount(lcRaw.hard),
          ranking: toSafeCount(lcRaw.ranking)
        }
      : null;

    const gfg = gfgRaw
      ? {
          username: typeof gfgRaw.username === 'string' && SAFE_HANDLE_RE.test(gfgRaw.username.trim())
            ? gfgRaw.username.trim()
            : '',
          total: toSafeCount(gfgRaw.total),
          easy: toSafeCount(gfgRaw.easy),
          medium: toSafeCount(gfgRaw.medium),
          hard: toSafeCount(gfgRaw.hard),
          basic: toSafeCount(gfgRaw.basic),
          score: toSafeCount(gfgRaw.score)
        }
      : null;

    const showBasic = Boolean(gfg && gfg.basic > 0);
    const showRankOrScore = Boolean((lc && lc.ranking > 0) || (gfg && gfg.score > 0));

    let md = '<!-- COMMITDSA_START -->\n';
    md += '# DSA Progress\n\n';
    md += 'Automatically updated by [CommitDSA](https://github.com/aprshubh/CommitDSA).\n\n';
    md += '## Statistics\n\n';

    const headers = ['Platform', 'Total Solved', 'Easy', 'Medium', 'Hard'];
    if (showBasic) headers.push('Basic/School');
    if (showRankOrScore) headers.push('Rank / Score');

    md += `| ${headers.join(' | ')} |\n`;
    md += `| ${headers.map(() => '---').join(' | ')} |\n`;

    if (lc) {
      const label = lc.username
        ? `[LeetCode](https://leetcode.com/u/${encodeURIComponent(lc.username)}/)`
        : 'LeetCode';
      const cells = [label, String(lc.total), String(lc.easy), String(lc.medium), String(lc.hard)];
      if (showBasic) cells.push('-');
      if (showRankOrScore) cells.push(lc.ranking > 0 ? `#${lc.ranking.toLocaleString('en-US')}` : '-');
      md += `| ${cells.join(' | ')} |\n`;
    }

    if (gfg) {
      const label = gfg.username
        ? `[GeeksforGeeks](https://www.geeksforgeeks.org/profile/${encodeURIComponent(gfg.username)})`
        : 'GeeksforGeeks';
      const cells = [label, String(gfg.total), String(gfg.easy), String(gfg.medium), String(gfg.hard)];
      if (showBasic) cells.push(String(gfg.basic));
      if (showRankOrScore) cells.push(gfg.score > 0 ? `Score: ${gfg.score.toLocaleString('en-US')}` : '-');
      md += `| ${cells.join(' | ')} |\n`;
    }

    if (lc && gfg) {
      const totalCells = [
        '**Total**',
        `**${lc.total + gfg.total}**`,
        `**${lc.easy + gfg.easy}**`,
        `**${lc.medium + gfg.medium}**`,
        `**${lc.hard + gfg.hard}**`
      ];
      if (showBasic) totalCells.push(`**${gfg.basic}**`);
      if (showRankOrScore) totalCells.push('-');
      md += `| ${totalCells.join(' | ')} |\n`;
    }

    md += '<!-- COMMITDSA_END -->';
    return md;
  }
}
