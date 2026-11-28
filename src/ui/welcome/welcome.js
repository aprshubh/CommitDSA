'use strict';

/**
 * @fileoverview Logic for the Welcome Page (Setup Guide).
 * Syncs theme selection, reflects live GitHub setup progress, and supports inline quick-setup.
 */

function cleanRepoInput(raw) {
  return (raw || '').trim()
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\.git$/i, '')
    .replace(/\/$/, '');
}

function isValidRepoPath(repo) {
  if (!repo || typeof repo !== 'string') return false;
  const parts = repo.split('/');
  if (parts.length !== 2) return false;
  const [owner, name] = parts;
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(owner)) return false;
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(name)) return false;
  if (name === '.' || name === '..') return false;
  return true;
}

document.addEventListener('DOMContentLoaded', () => {
  const themeToggle = document.getElementById('theme-toggle');
  const flowSvg     = document.getElementById('flow-diagram-svg');
  const hasChromeStorage = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;

  // Pause SMIL <animateMotion> when user prefers reduced motion
  const motionQuery = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
  const syncSvgMotion = () => {
    if (!flowSvg || typeof flowSvg.pauseAnimations !== 'function') return;
    if (motionQuery && motionQuery.matches) {
      flowSvg.pauseAnimations();
    } else if (typeof flowSvg.unpauseAnimations === 'function') {
      flowSvg.unpauseAnimations();
    }
  };
  syncSvgMotion();
  if (motionQuery && typeof motionQuery.addEventListener === 'function') {
    motionQuery.addEventListener('change', syncSvgMotion);
  }

  // ── Theme sync
  function applyTheme(theme) {
    const isDark = theme === 'dark';
    document.body.classList.toggle('theme-dark', isDark);
    document.body.classList.toggle('theme-light', !isDark);
    if (themeToggle) {
      themeToggle.classList.toggle('dark-active', isDark);
      themeToggle.setAttribute('aria-pressed', String(isDark));
    }
  }

  if (hasChromeStorage) {
    chrome.storage.local.get(['theme'], ({ theme }) => {
      applyTheme(theme || 'light');
    });
  } else {
    applyTheme('light');
  }

  if (themeToggle) {
    themeToggle.addEventListener('click', () => {
      const nextTheme = document.body.classList.contains('theme-dark') ? 'light' : 'dark';
      applyTheme(nextTheme);
      if (hasChromeStorage) {
        chrome.storage.local.set({ theme: nextTheme });
      }
    });
  }

  // ── Live Setup Checklist + Inline Quick Setup
  const tokenInput  = document.getElementById('qs-token');
  const repoInput   = document.getElementById('qs-repo');
  const setupForm   = document.getElementById('quick-setup-form');
  const feedbackEl  = document.getElementById('qs-feedback');
  const overallPill = document.getElementById('setup-overall-pill');

  const stepTokenItem   = document.getElementById('step-token-item');
  const stepTokenBadge  = document.getElementById('step-token-badge');
  const stepTokenStatus = document.getElementById('step-token-status');

  const stepRepoItem    = document.getElementById('step-repo-item');
  const stepRepoBadge   = document.getElementById('step-repo-badge');
  const stepRepoStatus  = document.getElementById('step-repo-status');

  function renderSetupStatus(githubToken, githubRepo) {
    const hasToken = !!(githubToken && githubToken.trim().length > 0);
    const hasRepo  = !!(githubRepo && cleanRepoInput(githubRepo).length > 0);
    const readyCount = (hasToken ? 1 : 0) + (hasRepo ? 1 : 0);

    if (stepTokenItem)   stepTokenItem.classList.toggle('done', hasToken);
    if (stepTokenBadge)  stepTokenBadge.textContent  = hasToken ? '✓' : '1';
    if (stepTokenStatus) stepTokenStatus.textContent = hasToken ? 'Configured' : 'Pending';

    if (stepRepoItem)    stepRepoItem.classList.toggle('done', hasRepo);
    if (stepRepoBadge)   stepRepoBadge.textContent   = hasRepo ? '✓' : '2';
    if (stepRepoStatus)  stepRepoStatus.textContent  = hasRepo ? 'Configured' : 'Pending';

    if (overallPill) {
      overallPill.textContent = readyCount === 2 ? 'Ready to Sync ✓' : `${readyCount} / 2 Ready`;
      overallPill.className   = `setup-pill ${readyCount === 2 ? 'ready' : 'pending'}`;
    }
  }

  let hasStoredToken = false;

  function loadSetupState() {
    if (!hasChromeStorage) return;
    chrome.storage.local.get(['githubToken', 'githubRepo'], ({ githubToken, githubRepo }) => {
      hasStoredToken = !!(githubToken && githubToken.trim().length > 0);
      if (tokenInput && document.activeElement !== tokenInput) {
        tokenInput.value = '';
        tokenInput.placeholder = hasStoredToken
          ? '•••••••• (Saved — paste new to replace)'
          : 'github_pat_...';
      }
      if (repoInput && document.activeElement !== repoInput) {
        repoInput.value = githubRepo || '';
      }
      renderSetupStatus(githubToken, githubRepo);
    });
  }

  loadSetupState();

  if (hasChromeStorage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.theme) applyTheme(changes.theme.newValue || 'light');
      if (changes.githubToken || changes.githubRepo) loadSetupState();
    });
  }

  if (setupForm) {
    setupForm.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!feedbackEl) return;

      const token = (tokenInput?.value || '').trim();
      const repo  = cleanRepoInput(repoInput?.value || '');
      if (repoInput) repoInput.value = repo;

      if ((!token && !hasStoredToken) || !repo) {
        feedbackEl.textContent = 'Enter both a GitHub token and owner/repo.';
        feedbackEl.className   = 'qs-feedback error';
        return;
      }

      if (token && !/^(ghp_|github_pat_|gho_|ghu_|ghs_)[A-Za-z0-9_]+$/.test(token)) {
        feedbackEl.textContent = 'Token should start with github_pat_ or ghp_.';
        feedbackEl.className   = 'qs-feedback error';
        return;
      }

      if (!isValidRepoPath(repo)) {
        feedbackEl.textContent = 'Repository must be in valid owner/repo format.';
        feedbackEl.className   = 'qs-feedback error';
        return;
      }

      if (!hasChromeStorage) {
        renderSetupStatus(token || 'configured', repo);
        feedbackEl.textContent = 'Preview mode: looks valid!';
        feedbackEl.className   = 'qs-feedback success';
        return;
      }

      const updates = {
        githubRepo:    repo,
        syncMode:      'manual',
        githubEnabled: true
      };
      if (token) {
        updates.githubToken = token;
      }

      chrome.storage.local.set(updates, () => {
        if (chrome.runtime && chrome.runtime.lastError) {
          feedbackEl.textContent = `Failed to save settings: ${chrome.runtime.lastError.message}`;
          feedbackEl.className   = 'qs-feedback error';
          return;
        }
        if (token) {
          hasStoredToken = true;
          if (tokenInput) {
            tokenInput.value = '';
            tokenInput.placeholder = '•••••••• (Saved — paste new to replace)';
          }
        }
        renderSetupStatus('configured', repo);
        feedbackEl.textContent = 'Connected! GitHub Push is now active.';
        feedbackEl.className   = 'qs-feedback success';

        if (chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
          chrome.runtime.sendMessage({ type: 'FORCE_RUN_QUEUE' }, () => {
            void chrome.runtime.lastError;
          });
        }
      });
    });
  }
});
