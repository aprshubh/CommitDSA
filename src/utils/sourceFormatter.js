// @ts-check

import { getFileExtension, sanitizePlatformUrl } from './path.js';

/**
 * @fileoverview Pure source code formatter to generate solution files with comments and metadata header.
 */

/**
 * Sanitizes metadata values before embedding in source file comment headers.
 * Strips newlines, control chars, and comment-closing delimiters ('*\/', '"""').
 *
 * @param {string} value
 * @returns {string}
 */
function sanitizeHeaderValue(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
    .replace(/\*\//g, '* /')
    .replace(/\*\)/g, '* )')
    .replace(/"""/g, '" " "')
    .trim();
}

/**
 * Generates the clean formatted code string with standard banner header.
 * 
 * @param {import('../models/types.js').SolvedProblem} solvedProblem - The solved problem payload.
 * @returns {string} Fully formatted solution code content.
 */
export function formatSourceCode(solvedProblem) {
  const { platform, slug, difficulty, code, language, url } = solvedProblem;
  const extension = getFileExtension(language);

  const safePlatform = sanitizeHeaderValue(platform);
  const safeDifficulty = sanitizeHeaderValue(difficulty);
  const fallbackUrl = (platform || '').toLowerCase() === 'leetcode'
    ? `https://leetcode.com/problems/${encodeURIComponent(slug || '')}/`
    : `https://practice.geeksforgeeks.org/problems/${encodeURIComponent(slug || '')}/1`;

  const problemUrl = sanitizeHeaderValue(sanitizePlatformUrl(url, platform) || fallbackUrl);

  if (extension === 'py') {
    return `"""\nProblem Link : ${problemUrl}\nPlatform     : ${safePlatform}\nDifficulty   : ${safeDifficulty}\n"""\n\n${code}\n`;
  }

  if (['rb', 'sh', 'pl', 'ex', 'r'].includes(extension)) {
    const hashHeader = `# Problem Link : ${problemUrl}\n# Platform     : ${safePlatform}\n# Difficulty   : ${safeDifficulty}`;
    return `${hashHeader}\n\n${code}\n`;
  }

  if (['sql', 'lua', 'hs'].includes(extension)) {
    const dashHeader = `-- Problem Link : ${problemUrl}\n-- Platform     : ${safePlatform}\n-- Difficulty   : ${safeDifficulty}`;
    return `${dashHeader}\n\n${code}\n`;
  }

  if (extension === 'erl') {
    const percentHeader = `% Problem Link : ${problemUrl}\n% Platform     : ${safePlatform}\n% Difficulty   : ${safeDifficulty}`;
    return `${percentHeader}\n\n${code}\n`;
  }

  if (['rkt', 'clj'].includes(extension)) {
    const semiHeader = `; Problem Link : ${problemUrl}\n; Platform     : ${safePlatform}\n; Difficulty   : ${safeDifficulty}`;
    return `${semiHeader}\n\n${code}\n`;
  }

  if (extension === 'fs') {
    const fsharpHeader = `// Problem Link : ${problemUrl}\n// Platform     : ${safePlatform}\n// Difficulty   : ${safeDifficulty}`;
    return `${fsharpHeader}\n\n${code}\n`;
  }

  if (extension === 'ml') {
    const ocamlHeader = `(*\n * Problem Link : ${problemUrl}\n * Platform     : ${safePlatform}\n * Difficulty   : ${safeDifficulty}\n *)`;
    return `${ocamlHeader}\n\n${code}\n`;
  }

  if (extension === 'txt') {
    const plainHeader = `Problem Link : ${problemUrl}\nPlatform     : ${safePlatform}\nDifficulty   : ${safeDifficulty}`;
    return `${plainHeader}\n\n${code}\n`;
  }

  const commentBlock = `/**\n * Problem Link : ${problemUrl}\n * Platform     : ${safePlatform}\n * Difficulty   : ${safeDifficulty}\n */`;

  if (extension === 'php' && code.trimStart().startsWith('<?php')) {
    const trimmed = code.trimStart();
    const afterOpenTag = trimmed.slice('<?php'.length).replace(/^\r?\n/, '');
    return `<?php\n${commentBlock}\n\n${afterOpenTag}\n`;
  }

  if (extension === 'cpp') {
    // Add default C++ boilerplate if not already present in the user code
    const hasHeader = code.includes('#include');
    if (!hasHeader) {
      return `${commentBlock}\n\n#include <bits/stdc++.h>\nusing namespace std;\n\n${code}\n`;
    }
  }

  return `${commentBlock}\n\n${code}\n`;
}

/**
 * Generates a standard commit message for the sync commit.
 * 
 * @param {import('../models/types.js').SolvedProblem} solvedProblem
 * @returns {string} Commit message string.
 */
export function formatCommitMessage(solvedProblem) {
  const safePlatform = sanitizeHeaderValue(solvedProblem.platform);
  const safeTitle = sanitizeHeaderValue(solvedProblem.title);
  const safeDifficulty = sanitizeHeaderValue(solvedProblem.difficulty);
  return `Sync ${safePlatform} - ${safeTitle} (${safeDifficulty})`;
}
