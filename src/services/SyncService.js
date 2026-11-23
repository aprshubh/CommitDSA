// @ts-check

import { NetworkError, InvalidTokenError, RepoNotFoundError, RateLimitError } from '../utils/errors.js';
import { Logger } from '../utils/Logger.js';
import {
  getSyncPath,
  sanitizeRepoFilePath,
  encodeRepoFilePath,
  isValidRepoPath,
  sanitizePlatformUrl
} from '../utils/path.js';

const log = new Logger('SyncService');

/**
 * Escapes untrusted text for safe inclusion inside Markdown table cells and link labels.
 * @param {string} value
 * @returns {string}
 */
function escapeMarkdownText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
    .replace(/([\\|\[\]<>])/g, '\\$1')
    .trim();
}

/**
 * Encodes parentheses in URLs so they cannot break out of Markdown [label](url) links.
 * @param {string} url
 * @returns {string}
 */
function escapeMarkdownUrl(url) {
  return url.replace(/\(/g, '%28').replace(/\)/g, '%29');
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
   * @throws {InvalidTokenError | RepoNotFoundError | RateLimitError | NetworkError | Error}
   */
  static async pushToGitHub(payload, config) {
    const { path, content, commitMessage } = payload;
    const { githubToken, githubRepo, githubBranch = 'main' } = config;

    if (!isValidRepoPath(githubRepo)) {
      throw new RepoNotFoundError(`Invalid GitHub repository format: "${githubRepo}"`);
    }

    const safePath = sanitizeRepoFilePath(path);
    if (!safePath) {
      throw new Error(`Invalid repository file path: "${path}"`);
    }

    const encodedPath = encodeRepoFilePath(safePath);
    const authHeader = `token ${githubToken}`;
    const baseUrl = `https://api.github.com/repos/${githubRepo}/contents/${encodedPath}`;
    
    // Add branch ref to the GET request if checking existence
    const getUrl = githubBranch ? `${baseUrl}?ref=${encodeURIComponent(githubBranch)}` : baseUrl;

    log.debug(`Syncing solution to GitHub path: ${safePath} | Branch: ${githubBranch}`);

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

    // Handle initial auth or path issues
    if (!getRes.ok && getRes.status !== 404) {
      await this._handleHttpError(getRes);
    }

    let sha = null;
    if (getRes.ok) {
      try {
        const getJson = await getRes.json();
        sha = getJson.sha;
      } catch (e) {
        log.warn('Failed to parse GET content JSON:', e);
      }
    }

    // Construct the commit request body
    const body = {
      message: commitMessage,
      content: encodeBase64Utf8(content),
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

    if (!putRes.ok) {
      await this._handleHttpError(putRes);
    }

    log.info(`Pushed solution: ${path} successfully to branch: ${githubBranch}`);
    return true;
  }

  /**
   * Helper to map HTTP status codes to custom Operational Errors.
   * 
   * @private
   * @param {Response} response
   * @throws {InvalidTokenError | RepoNotFoundError | RateLimitError | Error}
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

      throw new InvalidTokenError(errorMsg);
    }
    if (status === 404) {
      throw new RepoNotFoundError(errorMsg);
    }

    throw new Error(errorMsg);
  }

  /**
   * Updates the repository's README.md file with the solved problems portfolio.
   * 
   * @param {Array<Object>} completedItems - List of completed QueueItems.
   * @param {Object} config - Config settings.
   * @param {string} config.githubToken - GitHub Personal Access Token.
   * @param {string} config.githubRepo - target repository 'username/repo'.
   * @param {string} [config.githubBranch] - Optional target branch name (defaults to 'main').
   * @returns {Promise<boolean>}
   */
  static async updateReadme(completedItems, config) {
    const { githubToken, githubRepo, githubBranch = 'main' } = config;
    if (!githubToken || !githubRepo) return false;
    if (!isValidRepoPath(githubRepo)) {
      log.warn(`Skipping README update: invalid repository format "${githubRepo}"`);
      return false;
    }

    const authHeader = `token ${githubToken}`;
    const baseUrl = `https://api.github.com/repos/${githubRepo}/contents/README.md`;
    const getUrl = githubBranch ? `${baseUrl}?ref=${encodeURIComponent(githubBranch)}` : baseUrl;

    log.debug(`Fetching README.md from repo to update portfolio...`);

    let getRes;
    let existingContent = '';
    let sha = null;

    try {
      getRes = await fetch(getUrl, {
        headers: {
          'Authorization': authHeader,
          'Accept': 'application/vnd.github.v3+json'
        }
      });

      if (getRes.ok) {
        const getJson = await getRes.json();
        if (getJson.encoding === 'none' || typeof getJson.content !== 'string') {
          log.warn('README.md is too large or has unsupported encoding; skipping portfolio update to avoid data loss.');
          return false;
        }
        sha = getJson.sha;
        // Decode base64 to string safely
        existingContent = decodeBase64Utf8(getJson.content);
      } else if (getRes.status !== 404) {
        // Log error and proceed, don't throw to avoid breaking main sync flow
        log.warn(`Failed to fetch README.md (Status: ${getRes.status})`);
        return false;
      }
    } catch (err) {
      log.warn('Failed to fetch README.md due to network/CORS error:', err);
      return false;
    }

    // Generate the portfolio markdown
    const portfolioMarkdown = this._generatePortfolioMarkdown(completedItems);

    const startMarker = '<!-- COMMITDSA_START -->';
    const endMarker = '<!-- COMMITDSA_END -->';

    let updatedContent = '';
    const startIndex = existingContent.indexOf(startMarker);
    const endMarkerIndex = existingContent.indexOf(endMarker);
    if (startIndex !== -1 && endMarkerIndex !== -1 && endMarkerIndex > startIndex) {
      // Replace existing content between markers
      const endIndex = endMarkerIndex + endMarker.length;
      
      updatedContent = existingContent.substring(0, startIndex) +
                       portfolioMarkdown +
                       existingContent.substring(endIndex);
    } else {
      // Append or create new README
      if (existingContent.trim()) {
        updatedContent = existingContent.trim() + '\n\n' + portfolioMarkdown + '\n';
      } else {
        updatedContent = portfolioMarkdown + '\n';
      }
    }

    // Push the updated README.md back to GitHub
    const body = {
      message: 'docs: update DSA portfolio README [skip ci]',
      content: encodeBase64Utf8(updatedContent),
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

      if (!putRes.ok) {
        log.warn(`Failed to commit README.md update (Status: ${putRes.status})`);
        return false;
      }

      log.info('README.md portfolio updated successfully.');
      return true;
    } catch (err) {
      log.warn('Failed to commit README.md update due to network/CORS error:', err);
      return false;
    }
  }

  /**
   * Generates the markdown string for the portfolio.
   * 
   * @private
   * @param {Array<Object>} completedItems - List of completed QueueItems.
   * @returns {string}
   */
  static _generatePortfolioMarkdown(completedItems) {
    // 1. Calculate Statistics
    let leetcode = { total: 0, easy: 0, medium: 0, hard: 0 };
    let gfg = { total: 0, easy: 0, medium: 0, hard: 0, basic: 0, school: 0 };

    completedItems.forEach(item => {
      const p = item.payload;
      const platform = p.platform.toLowerCase();
      const diff = p.difficulty.toLowerCase().trim();

      if (platform === 'leetcode') {
        leetcode.total++;
        if (diff === 'easy') leetcode.easy++;
        else if (diff === 'medium') leetcode.medium++;
        else if (diff === 'hard') leetcode.hard++;
      } else if (platform === 'gfg') {
        gfg.total++;
        if (diff === 'easy') gfg.easy++;
        else if (diff === 'medium') gfg.medium++;
        else if (diff === 'hard') gfg.hard++;
        else if (diff === 'basic') gfg.basic++;
        else if (diff === 'school') gfg.school++;
      }
    });

    const totalStats = {
      total: leetcode.total + gfg.total,
      easy: leetcode.easy + gfg.easy,
      medium: leetcode.medium + gfg.medium,
      hard: leetcode.hard + gfg.hard,
      other: (gfg.basic || 0) + (gfg.school || 0)
    };

    // Sort completedItems by platform and difficulty
    const difficultyWeight = {
      'easy': 1,
      'medium': 2,
      'hard': 3,
      'basic': 4,
      'school': 5
    };

    const sortedItems = [...completedItems].sort((a, b) => {
      const platA = a.payload.platform.toLowerCase();
      const platB = b.payload.platform.toLowerCase();
      if (platA !== platB) {
        return platA === 'leetcode' ? -1 : 1;
      }

      const diffA = a.payload.difficulty.toLowerCase();
      const diffB = b.payload.difficulty.toLowerCase();
      const weightA = difficultyWeight[diffA] || 99;
      const weightB = difficultyWeight[diffB] || 99;
      if (weightA !== weightB) {
        return weightA - weightB;
      }

      return a.payload.title.localeCompare(b.payload.title);
    });

    // Build markdown content
    let md = '<!-- COMMITDSA_START -->\n';
    md += '# DSA Portfolio\n\n';
    md += 'Welcome to my DSA solutions portfolio! This repository contains my solved problems on LeetCode and GeeksforGeeks, synchronized automatically using [CommitDSA](https://github.com/aprshubh/CommitDSA).\n\n';
    md += '## Statistics\n\n';
    md += '| Platform | Total Solved | Easy | Medium | Hard |' + (totalStats.other > 0 ? ' Basic/School |' : '') + '\n';
    md += '| --- | --- | --- | --- | --- |' + (totalStats.other > 0 ? ' --- |' : '') + '\n';
    
    // LeetCode Stats Row
    md += `| LeetCode | ${leetcode.total} | ${leetcode.easy} | ${leetcode.medium} | ${leetcode.hard} |` + (totalStats.other > 0 ? ' - |' : '') + '\n';
    
    // GFG Stats Row
    md += `| GeeksforGeeks | ${gfg.total} | ${gfg.easy} | ${gfg.medium} | ${gfg.hard} |` + (totalStats.other > 0 ? ` ${gfg.basic + gfg.school} |` : '') + '\n';
    
    // Combined Total Row
    md += `| **Total** | **${totalStats.total}** | **${totalStats.easy}** | **${totalStats.medium}** | **${totalStats.hard}** |` + (totalStats.other > 0 ? ` **${totalStats.other}** |` : '') + '\n\n';

    md += '## Solved Problems\n\n';
    md += '| # | Problem | Platform | Difficulty | Language | Code |\n';
    md += '| --- | --- | --- | --- | --- | --- |\n';

    sortedItems.forEach((item, index) => {
      const p = item.payload;
      const platName = p.platform.toLowerCase() === 'leetcode' ? 'LeetCode' : 'GeeksforGeeks';
      const rawPath = sanitizeRepoFilePath(p.customPath) || getSyncPath(p.platform, p.difficulty, p.title, p.language);
      const codeLink = `[Code](./${escapeMarkdownUrl(encodeRepoFilePath(rawPath))})`;
      
      const escapedTitle = escapeMarkdownText(p.title);
      const safeUrl = sanitizePlatformUrl(p.url, p.platform);
      const problemCell = safeUrl
        ? `[${escapedTitle}](${escapeMarkdownUrl(safeUrl)})`
        : escapedTitle;
      const escapedDiff = escapeMarkdownText(p.difficulty);
      const escapedLang = escapeMarkdownText((p.language || '').toUpperCase());
      
      md += `| ${index + 1} | ${problemCell} | ${platName} | ${escapedDiff} | ${escapedLang} | ${codeLink} |\n`;
    });

    md += '<!-- COMMITDSA_END -->';
    return md;
  }
}
