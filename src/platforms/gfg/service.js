// @ts-check

import { StorageService } from '../../services/StorageService.js';
import { getActiveDateString, sanitizePlatformUrl } from '../../utils/path.js';
import { Logger } from '../../utils/Logger.js';

const log = Logger.prototype.child ? new Logger().child('GfgService') : new Logger('GfgService');

export const GfgService = {
  storagePrefix: 'gfg',

  /**
   * Fetches GFG Problem of the Day challenge.
   * 
   * @returns {Promise<{ dailyQuestion: Object|null, completedDates: Array<string> }>}
   */
  async fetchDailyChallenge() {
    try {
      const res = await fetch('https://practiceapi.geeksforgeeks.org/api/v1/problems-of-day/problem/today/');
      if (res.ok) {
        const data = await res.json();
        if (data && data.problem_name) {
          let titleSlug = 'practice';
          try {
            const parts = data.problem_url.split('/problems/');
            if (parts.length > 1) {
              titleSlug = parts[1].split('/')[0];
            } else {
              titleSlug = data.problem_name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-');
            }
          } catch (e) {}

          const safeLink = sanitizePlatformUrl(data.problem_url, 'gfg');
          const todayQuestion = {
            date: getActiveDateString('gfg'),
            title: data.problem_name,
            titleSlug: titleSlug,
            difficulty: data.difficulty || 'Medium',
            link: safeLink || `https://www.geeksforgeeks.org/problems/${encodeURIComponent(titleSlug)}/1`
          };

          const storageData = await StorageService.get(['gfg_completedDates']);
          const completedDates = storageData.gfg_completedDates || [];
          
          await StorageService.set({ gfg_dailyQuestion: todayQuestion });

          log.info('GFG POTD synced successfully.');
          return {
            dailyQuestion: todayQuestion,
            completedDates
          };
        }
      }
    } catch (e) {
      log.warn('Error fetching GFG POTD:', e);
    }
    
    const storageData = await StorageService.get(['gfg_completedDates', 'gfg_dailyQuestion']);
    return {
      dailyQuestion: storageData.gfg_dailyQuestion || null,
      completedDates: storageData.gfg_completedDates || []
    };
  },

  /**
   * Scrapes profile and queries submissions API to parse user stats.
   * 
   * @param {string} [username] - GFG user handle (optional if already cached in storage)
   * @returns {Promise<Object|null>} Solved statistics object or null.
   */
  async fetchUserStats(username) {
    try {
      const existingData = await StorageService.get(['gfg_solvedStats', 'gfg_username']);
      const local = existingData.gfg_solvedStats || {};
      const activeUsername = (username || existingData.gfg_username || local.username || '').trim();

      if (!activeUsername || !/^[a-zA-Z0-9._-]{1,64}$/.test(activeUsername)) {
        log.warn('GFG Username not found or invalid. Please configure a valid handle in Settings.');
        return null;
      }

      let easy = local.easy || 0;
      let medium = local.medium || 0;
      let hard = local.hard || 0;
      let basic = local.basic || 0;
      let totalSolved = local.total || 0;
      let score = local.score || 0;
      let rank = local.rank || 0;
      let profileSuccess = false;
      let submissionsApiSuccess = false;
      /** @type {string[] | null} */
      let authoritativeSlugs = null;

      // 1. Scraping profile for score and rank
      try {
        const profileRes = await fetch(`https://www.geeksforgeeks.org/profile/${encodeURIComponent(activeUsername)}?tab=activity`);
        if (profileRes.ok) {
          const html = await profileRes.text();
          
          const scoreMatch = html.match(/\\?"score\\?"\s*:\s*(\d+)/);
          if (scoreMatch && scoreMatch[1]) {
            score = parseInt(scoreMatch[1], 10);
            profileSuccess = true;
          }
          
          const rankMatch = html.match(/\\?"pod_solved_global_rank\\?"\s*:\s*(\d+)/) || 
                            html.match(/\\?"rank\\?"\s*:\s*(\d+)/);
          if (rankMatch && rankMatch[1]) {
            rank = parseInt(rankMatch[1], 10);
          }
        }
      } catch (e) {
        log.warn('Error scraping GFG profile html:', e);
      }

      // 2. Fetch difficulty breakdown from submissions API
      try {
        const res = await fetch('https://practiceapi.geeksforgeeks.org/api/v1/user/problems/submissions/', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          },
          body: JSON.stringify({ handle: activeUsername })
        });

        if (res.ok) {
          const data = await res.json();
          if (data && data.result) {
            totalSolved = data.count || 0;
            easy = data.result.Easy ? Object.keys(data.result.Easy).length : 0;
            medium = data.result.Medium ? Object.keys(data.result.Medium).length : 0;
            hard = data.result.Hard ? Object.keys(data.result.Hard).length : 0;
            basic = (data.result.School ? Object.keys(data.result.School).length : 0) + 
                    (data.result.Basic ? Object.keys(data.result.Basic).length : 0);
            submissionsApiSuccess = true;

            const slugSet = new Set();
            for (const bucket of ['School', 'Basic', 'Easy', 'Medium', 'Hard']) {
              const group = data.result[bucket];
              if (group && typeof group === 'object') {
                for (const entry of Object.values(group)) {
                  if (entry && typeof entry === 'object' && typeof entry.slug === 'string' && entry.slug.trim()) {
                    slugSet.add(entry.slug.trim());
                  }
                }
              }
            }
            if (slugSet.size > 0) {
              authoritativeSlugs = Array.from(slugSet);
            }
          }
        }
      } catch (e) {
        log.warn('Error fetching GFG stats from submissions API:', e);
      }

      if (!profileSuccess && !submissionsApiSuccess) return null; // Fallback to cached data if both calls fail

      const gfgStats = {
        username: activeUsername,
        total: totalSolved,
        easy,
        medium,
        hard,
        basic,
        rank,
        score,
        isEstimate: submissionsApiSuccess ? false : Boolean(local.isEstimate),
        ...(submissionsApiSuccess
          ? { lastAuthoritativeSync: Date.now() }
          : (local.lastAuthoritativeSync ? { lastAuthoritativeSync: local.lastAuthoritativeSync } : {})),
        lastUpdated: Date.now()
      };
      
      const storageUpdates = { gfg_solvedStats: gfgStats };
      if (authoritativeSlugs) {
        const prevSlugsData = await StorageService.get('gfg_solvedSlugs');
        const merged = new Set([
          ...(Array.isArray(prevSlugsData.gfg_solvedSlugs) ? prevSlugsData.gfg_solvedSlugs : []),
          ...authoritativeSlugs
        ]);
        storageUpdates.gfg_solvedSlugs = Array.from(merged);
      }
      await StorageService.set(storageUpdates);
      log.info('GFG stats merged:', gfgStats);
      return gfgStats;
      
    } catch (e) {
      log.warn('Error in fetchUserStats:', e);
    }
    return null;
  },

  /**
   * Validates an accepted GeeksforGeeks submission before auto-syncing.
   * Requires exact submission-ID correlation and cross-checks against GFG's user submissions API when reachable.
   *
   * @param {import('../../models/types.js').SolvedProblem} solvedProblem
   * @returns {Promise<{ verified: boolean, reason?: string, code?: string }>}
   */
  async verifyAcceptedSubmission(solvedProblem) {
    const meta = solvedProblem?.metadata || {};
    const rawId = meta.submissionId;
    const submissionId = rawId !== undefined && rawId !== null ? String(rawId).trim() : '';

    if (!submissionId || !/^[A-Za-z0-9_-]{1,80}$/.test(submissionId)) {
      return { verified: false, reason: 'Missing or invalid GFG submission ID.' };
    }
    if (meta.sourceVerified !== true) {
      return { verified: false, reason: 'GFG submission source could not be strictly correlated.' };
    }

    try {
      const url = `https://practiceapi.geeksforgeeks.org/api/latest/problems/${encodeURIComponent(solvedProblem.slug)}/submissions/user/`;
      const res = await fetch(url, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        credentials: 'include'
      });

      if (res.ok) {
        const data = await res.json();
        const list = Array.isArray(data?.results?.submissions)
          ? data.results.submissions
          : (Array.isArray(data?.results) ? data.results : (Array.isArray(data?.submissions) ? data.submissions : null));

        if (Array.isArray(list)) {
          const match = list.find((entry) => {
            const id = entry?.sub_id ?? entry?.submission_id ?? entry?.id;
            return id !== undefined && id !== null && String(id) === submissionId;
          });

          if (!match) {
            return { verified: false, reason: 'Submission ID not found in GFG user submissions.' };
          }

          const statusRaw = String(match.status ?? match.sub_status ?? match.verdict ?? match.view_mode ?? '').toLowerCase();
          if (statusRaw && /\b(wrong|error|tle|failed|incorrect|compilation)\b/.test(statusRaw)) {
            return { verified: false, reason: 'GFG submission is not marked accepted on server.' };
          }

          const serverCode = typeof match.user_code === 'string' && match.user_code.trim()
            ? match.user_code
            : (typeof match.source_code === 'string' && match.source_code.trim() ? match.source_code : undefined);

          return { verified: true, ...(serverCode ? { code: serverCode } : {}) };
        }
      } else if (res.status === 401 || res.status === 403) {
        return { verified: false, reason: 'Not authenticated on GeeksforGeeks.' };
      }
    } catch (e) {
      log.warn('GFG submission endpoint check unavailable, relying on correlated submission token:', e);
    }

    return { verified: true };
  }
};
