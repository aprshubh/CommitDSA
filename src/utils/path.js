// @ts-check

/**
 * @fileoverview Pure utility functions for clean paths, file extensions, and repo folder categorization.
 */

/**
 * Validates and cleans a GitHub repository path string.
 * Strips URLs, 'git@github.com', trailing slashes, and '.git' suffixes.
 * 
 * @param {string} repo - The raw repository string.
 * @returns {string} The cleaned 'username/repo' string.
 */
export function cleanRepoPath(repo) {
  if (!repo) return '';
  let cleaned = repo.trim();
  cleaned = cleaned.replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '');
  cleaned = cleaned.replace(/^git@github\.com:/i, '');
  cleaned = cleaned.replace(/\.git$/i, '');
  cleaned = cleaned.replace(/\/$/, '');
  return cleaned;
}

/**
 * Strictly validates a GitHub repository identifier ('owner/repo').
 * Rejects path traversal ('.', '..'), query/fragment chars, and invalid owner/repo names.
 *
 * @param {string} repo
 * @returns {boolean}
 */
export function isValidRepoPath(repo) {
  if (!repo || typeof repo !== 'string') return false;
  const parts = repo.split('/');
  if (parts.length !== 2) return false;
  const [owner, name] = parts;
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(owner)) return false;
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(name)) return false;
  if (name === '.' || name === '..') return false;
  return true;
}

const ALLOWED_PLATFORM_HOSTS = {
  leetcode: ['leetcode.com', 'www.leetcode.com'],
  gfg: ['geeksforgeeks.org', 'www.geeksforgeeks.org', 'practice.geeksforgeeks.org']
};

/**
 * Validates and normalizes a platform problem URL.
 * Enforces HTTPS and an allowlisted hostname for the given platform.
 *
 * @param {string} rawUrl - Absolute or relative problem URL.
 * @param {string} platform - Platform identifier ('leetcode' or 'gfg').
 * @returns {string} Safe normalized HTTPS URL, or empty string if invalid.
 */
export function sanitizePlatformUrl(rawUrl, platform) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const normalizedPlatform = (platform || '').toLowerCase().trim();
  const allowedHosts = ALLOWED_PLATFORM_HOSTS[normalizedPlatform];
  if (!allowedHosts) return '';

  const baseOrigin = normalizedPlatform === 'leetcode'
    ? 'https://leetcode.com'
    : 'https://www.geeksforgeeks.org';

  try {
    const trimmed = rawUrl.trim();
    if (!trimmed) return '';
    // Reject protocol-relative URLs (e.g. //evil.com)
    if (trimmed.startsWith('//')) return '';
    const parsed = trimmed.startsWith('/')
      ? new URL(trimmed, baseOrigin)
      : new URL(trimmed);

    if (parsed.protocol !== 'https:') return '';
    const host = parsed.hostname.toLowerCase();
    const isAllowed = allowedHosts.includes(host);
    if (!isAllowed) return '';
    return parsed.toString();
  } catch (e) {
    return '';
  }
}

/**
 * Determines the appropriate file extension based on the programming language name.
 * 
 * @param {string} lang - The programming language name (e.g., 'python3', 'cpp').
 * @returns {string} The file extension (e.g., 'py', 'cpp').
 */
export function getFileExtension(lang) {
  if (!lang || typeof lang !== 'string') return 'txt';
  const l = lang.toLowerCase().trim();
  if (!l) return 'txt';

  // Python & data science variants
  if (l.includes('python') || l === 'py' || l === 'pandas' || l === 'pythondata') return 'py';

  // JavaScript / TypeScript (check before Java)
  if (l.includes('typescript') || l === 'ts') return 'ts';
  if (l.includes('javascript') || l === 'js') return 'js';
  if (l.includes('java')) return 'java';

  // C / C++ / C#
  if (l.includes('c++') || l === 'cpp' || l === 'cxx' || l === 'cc') return 'cpp';
  if (l === 'c#' || l === 'csharp' || l === 'cs') return 'cs';
  if (l === 'c') return 'c';

  // SQL dialects (MySQL, MSSQL, Oracle SQL, PostgreSQL, SQLite, PL/SQL, T-SQL)
  if (
    l.includes('sql') ||
    l === 'mysql' ||
    l === 'mssql' ||
    l === 'oracle' ||
    l === 'postgres' ||
    l === 'postgresql' ||
    l === 'sqlite'
  ) {
    return 'sql';
  }

  // Shell scripts
  if (l === 'bash' || l === 'sh' || l === 'shell' || l === 'zsh') return 'sh';

  // Other supported languages
  if (l === 'ruby' || l === 'rb') return 'rb';
  if (l === 'swift') return 'swift';
  if (l === 'go' || l === 'golang') return 'go';
  if (l === 'kotlin' || l === 'kt') return 'kt';
  if (l === 'rust' || l === 'rs') return 'rs';
  if (l === 'php') return 'php';
  if (l === 'scala' || l === 'sc') return 'scala';
  if (l === 'dart') return 'dart';
  if (l === 'elixir' || l === 'ex') return 'ex';
  if (l === 'erlang' || l === 'erl') return 'erl';
  if (l === 'perl' || l === 'pl') return 'pl';
  if (l === 'racket' || l === 'rkt') return 'rkt';
  if (l === 'lua') return 'lua';
  if (l === 'haskell' || l === 'hs') return 'hs';
  if (l === 'clojure' || l === 'clj') return 'clj';
  if (l === 'f#' || l === 'fsharp' || l === 'fs') return 'fs';
  if (l === 'ocaml' || l === 'ml') return 'ml';
  if (l === 'groovy') return 'groovy';
  if (l === 'r') return 'r';
  if (l === 'objective-c' || l === 'objectivec' || l === 'objc') return 'm';

  return 'txt';
}

/**
 * Determines the appropriate folder category based on platform and difficulty.
 * 
 * @param {string} platform - The platform ('LeetCode' or 'GFG').
 * @param {string} difficulty - The raw difficulty level.
 * @returns {string} The normalized subfolder name (e.g., 'Basic', 'Easy', 'Medium', 'Hard').
 */
export function getFolderCategory(platform, difficulty) {
  if (!difficulty) return 'Medium';
  const diffNormalized = difficulty.trim().toLowerCase();
  const platformNormalized = platform.toLowerCase();
  
  if (platformNormalized === 'leetcode') {
    if (diffNormalized.includes('easy')) return 'Easy';
    if (diffNormalized.includes('hard')) return 'Hard';
    return 'Medium';
  } else if (platformNormalized === 'gfg') {
    if (diffNormalized.includes('school') || diffNormalized.includes('basic')) return 'Basic';
    if (diffNormalized.includes('easy')) return 'Easy';
    if (diffNormalized.includes('hard')) return 'Hard';
    return 'Medium';
  }
  return 'Medium';
}

/**
 * Generates the clean target repository path for a solved challenge.
 * 
 * @param {string} platform - The platform name.
 * @param {string} difficulty - Problem difficulty.
 * @param {string} title - Problem title.
 * @param {string} lang - Programming language.
 * @param {string} [slug] - Optional fallback slug if title sanitizes to empty.
 * @returns {string} Formatted relative repository file path.
 */
export function getSyncPath(platform, difficulty, title, lang, slug = '') {
  let problemNumber = '0';
  let cleanTitle = (title || '').trim();
  const numMatch = cleanTitle.match(/^(\d+)[\.\s]+(.*)$/);
  if (numMatch) {
    problemNumber = numMatch[1];
    cleanTitle = numMatch[2];
  }

  // Convert clean title to PascalCase / CamelCase (no underscores or special characters)
  let camelCaseTitle = cleanTitle
    .replace(/[^a-zA-Z0-9\s-_]/g, '')
    .split(/[\s-_]+/)
    .filter(Boolean)
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join('');

  if (!camelCaseTitle && slug) {
    camelCaseTitle = slug
      .replace(/[^a-zA-Z0-9\s-_]/g, '')
      .split(/[\s-_]+/)
      .filter(Boolean)
      .map(word => word.charAt(0).toUpperCase() + word.slice(1))
      .join('');
  }
  if (!camelCaseTitle) {
    camelCaseTitle = 'Solution';
  }

  const extension = getFileExtension(lang);
  const filename = `${problemNumber}_${camelCaseTitle}.${extension}`;
  const category = getFolderCategory(platform, difficulty);
  
  // Normalize platform casing for path consistency
  const platformFolder = (platform || '').toLowerCase() === 'leetcode' ? 'LeetCode' : 'GFG';
  
  return `${platformFolder}/${category}/${filename}`;
}

/**
 * Resolves the effective repository path for a SolvedProblem payload.
 *
 * @param {import('../models/types.js').SolvedProblem} solvedProblem
 * @returns {string}
 */
export function resolveItemRepoPath(solvedProblem) {
  if (!solvedProblem) return '';
  return (
    sanitizeRepoFilePath(solvedProblem.customPath) ||
    getSyncPath(
      solvedProblem.platform,
      solvedProblem.difficulty,
      solvedProblem.title,
      solvedProblem.language,
      solvedProblem.slug
    )
  );
}

/**
 * Checks whether a target destination path collides with a different problem already in the sync queue.
 *
 * @param {Array<import('../models/types.js').QueueItem>} syncQueue
 * @param {string} targetPath
 * @param {string} currentItemId
 * @returns {import('../models/types.js').QueueItem | null} The conflicting queue item, or null if none.
 */
export function findDestinationPathConflict(syncQueue, targetPath, currentItemId) {
  const normalizedTarget = sanitizeRepoFilePath(targetPath).toLowerCase();
  if (!normalizedTarget || !Array.isArray(syncQueue)) return null;

  for (const item of syncQueue) {
    if (!item || !item.payload || item.id === currentItemId) continue;
    const existingPath = resolveItemRepoPath(item.payload).toLowerCase();
    if (existingPath && existingPath === normalizedTarget) {
      return item;
    }
  }
  return null;
}

/**
 * Appends a sanitized problem slug to a repository file path before the extension
 * to avoid overwriting a different problem at the same destination path.
 *
 * @param {string} filePath
 * @param {string} slug
 * @returns {string}
 */
export function disambiguateRepoFilePath(filePath, slug) {
  const safePath = sanitizeRepoFilePath(filePath);
  if (!safePath) return '';

  const safeSlug = (slug || '')
    .trim()
    .replace(/[^a-zA-Z0-9-_]/g, '')
    .slice(0, 60) || 'alt';

  const lastSlash = safePath.lastIndexOf('/');
  const dir = lastSlash !== -1 ? safePath.slice(0, lastSlash + 1) : '';
  const filename = lastSlash !== -1 ? safePath.slice(lastSlash + 1) : safePath;
  const lastDot = filename.lastIndexOf('.');

  if (lastDot > 0) {
    const base = filename.slice(0, lastDot);
    const ext = filename.slice(lastDot);
    if (base.toLowerCase().endsWith(`_${safeSlug.toLowerCase()}`)) {
      return safePath;
    }
    return `${dir}${base}_${safeSlug}${ext}`;
  }

  if (filename.toLowerCase().endsWith(`_${safeSlug.toLowerCase()}`)) {
    return safePath;
  }
  return `${dir}${filename}_${safeSlug}`;
}

/**
 * Repeatedly generates candidate disambiguated repository file paths until
 * one is found that does not collide with any other item in the sync queue.
 *
 * @param {Array<import('../models/types.js').QueueItem>} syncQueue
 * @param {string} basePath
 * @param {string} slug
 * @param {string} currentItemId
 * @returns {string}
 */
export function findUniqueRepoFilePath(syncQueue, basePath, slug, currentItemId) {
  const safeBase = sanitizeRepoFilePath(basePath);
  if (!safeBase) return '';

  const firstCandidate = disambiguateRepoFilePath(safeBase, slug);
  if (firstCandidate && !findDestinationPathConflict(syncQueue, firstCandidate, currentItemId)) {
    return firstCandidate;
  }

  const rootPath = firstCandidate || safeBase;
  const lastSlash = rootPath.lastIndexOf('/');
  const dir = lastSlash !== -1 ? rootPath.slice(0, lastSlash + 1) : '';
  const filename = lastSlash !== -1 ? rootPath.slice(lastSlash + 1) : rootPath;
  const lastDot = filename.lastIndexOf('.');
  const baseName = lastDot > 0 ? filename.slice(0, lastDot) : filename;
  const ext = lastDot > 0 ? filename.slice(lastDot) : '';

  for (let counter = 2; counter <= 1000; counter++) {
    const suffix = `_${counter}`;
    const maxBaseLen = Math.max(1, 255 - dir.length - ext.length - suffix.length);
    const trimmedBase = baseName.slice(0, maxBaseLen);
    const candidate = `${dir}${trimmedBase}${suffix}${ext}`;
    if (sanitizeRepoFilePath(candidate) && !findDestinationPathConflict(syncQueue, candidate, currentItemId)) {
      return candidate;
    }
  }

  return firstCandidate || safeBase;
}

/**
 * Sanitizes a user-provided relative repository file path.
 * Strips leading/trailing slashes, backslashes, rejects path traversal ('..'),
 * hidden/dot-prefixed segments (e.g. '.github', '.git', '.env'), reserved chars, and control chars.
 *
 * @param {string} rawPath - Raw path string.
 * @returns {string} Clean relative path, or empty string if invalid.
 */
export function sanitizeRepoFilePath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  if (/[\x00-\x1f\x7f<>:"|?*]/.test(rawPath)) return '';
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalized || normalized.length > 255) return '';
  const segments = normalized.split('/').filter(Boolean);
  if (
    segments.length === 0 ||
    segments.some(seg => seg === '.' || seg === '..' || seg.startsWith('.') || seg.length > 180)
  ) {
    return '';
  }
  return segments.join('/');
}

/**
 * Encodes each segment of a relative repository path for safe use in URLs and Markdown links.
 *
 * @param {string} filePath - Clean relative repository path.
 * @returns {string} URL-safe encoded path preserving '/' separators.
 */
export function encodeRepoFilePath(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  return filePath
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

/**
 * Resolves the active date string based on the platform.
 * LeetCode resets at midnight UTC, while GFG resets at midnight IST (UTC+5:30).
 * 
 * @param {string} [platform] - The platform name ('leetcode' or 'gfg').
 * @returns {string} The active date string (yyyy-mm-dd).
 */
export function getActiveDateString(platform = 'leetcode') {
  const d = new Date();
  if (platform.toLowerCase() === 'leetcode') {
    return d.toISOString().split('T')[0];
  } else {
    const utcTime = d.getTime() + (d.getTimezoneOffset() * 60000);
    const istTime = new Date(utcTime + (330 * 60000));
    const yyyy = istTime.getFullYear();
    const mm = String(istTime.getMonth() + 1).padStart(2, '0');
    const dd = String(istTime.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }
}

