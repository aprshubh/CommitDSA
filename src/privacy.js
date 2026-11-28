'use strict';

document.addEventListener('DOMContentLoaded', () => {
  const themeToggle = document.getElementById('theme-toggle');

  function applyTheme(theme) {
    if (theme === 'dark') {
      document.body.classList.remove('theme-light');
      document.body.classList.add('theme-dark');
      if (themeToggle) themeToggle.classList.add('dark-active');
    } else {
      document.body.classList.remove('theme-dark');
      document.body.classList.add('theme-light');
      if (themeToggle) themeToggle.classList.remove('dark-active');
    }
  }

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get(['theme'], (res) => {
      if (chrome.runtime && chrome.runtime.lastError) {
        applyTheme('light');
        return;
      }
      applyTheme((res && res.theme) || 'light');
    });
  } else {
    applyTheme(localStorage.getItem('theme') || 'light');
  }

  if (themeToggle) {
    themeToggle.addEventListener('click', () => {
      const nextTheme = document.body.classList.contains('theme-dark') ? 'light' : 'dark';
      applyTheme(nextTheme);

      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({ theme: nextTheme }, () => {
          void (chrome.runtime && chrome.runtime.lastError);
        });
      } else {
        localStorage.setItem('theme', nextTheme);
      }
    });
  }
});
