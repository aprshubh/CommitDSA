import { describe, it, expect } from 'vitest';
import {
  cleanRepoPath,
  isValidRepoPath,
  sanitizePlatformUrl,
  getFileExtension,
  getFolderCategory,
  getSyncPath,
  getActiveDateString,
  sanitizeRepoFilePath,
  encodeRepoFilePath,
  findDestinationPathConflict,
  disambiguateRepoFilePath,
  findUniqueRepoFilePath
} from '../../src/utils/path.js';

describe('path.js utility tests', () => {
  describe('getActiveDateString', () => {
    it('should return UTC date for leetcode', () => {
      const todayUTC = new Date().toISOString().split('T')[0];
      expect(getActiveDateString('leetcode')).toBe(todayUTC);
    });

    it('should return IST date for gfg', () => {
      const d = new Date();
      const utcTime = d.getTime() + (d.getTimezoneOffset() * 60000);
      const istTime = new Date(utcTime + (330 * 60000));
      const yyyy = istTime.getFullYear();
      const mm = String(istTime.getMonth() + 1).padStart(2, '0');
      const dd = String(istTime.getDate()).padStart(2, '0');
      const expectedIST = `${yyyy}-${mm}-${dd}`;
      
      expect(getActiveDateString('gfg')).toBe(expectedIST);
    });
  });

  describe('cleanRepoPath', () => {
    it('should strip https prefix and trailing slashes', () => {
      expect(cleanRepoPath('https://github.com/user/repo/')).toBe('user/repo');
      expect(cleanRepoPath('http://github.com/user/repo')).toBe('user/repo');
    });

    it('should strip git ssh prefix and trailing slashes', () => {
      expect(cleanRepoPath('git@github.com:user/repo.git')).toBe('user/repo');
    });

    it('should pass through clean username/repo paths', () => {
      expect(cleanRepoPath('user/repo')).toBe('user/repo');
    });

    it('should return empty string for null/empty values', () => {
      expect(cleanRepoPath('')).toBe('');
      // @ts-ignore
      expect(cleanRepoPath(null)).toBe('');
    });
  });

  describe('getFileExtension', () => {
    it('should resolve extensions for common languages', () => {
      expect(getFileExtension('Python3')).toBe('py');
      expect(getFileExtension('C++')).toBe('cpp');
      expect(getFileExtension('Java')).toBe('java');
      expect(getFileExtension('JavaScript')).toBe('js');
      expect(getFileExtension('TypeScript')).toBe('ts');
      expect(getFileExtension('Go')).toBe('go');
      expect(getFileExtension('Rust')).toBe('rs');
    });

    it('should resolve extensions for SQL dialects, shell, and additional languages', () => {
      expect(getFileExtension('MySQL')).toBe('sql');
      expect(getFileExtension('MSSQL')).toBe('sql');
      expect(getFileExtension('Oracle SQL')).toBe('sql');
      expect(getFileExtension('PostgreSQL')).toBe('sql');
      expect(getFileExtension('Bash')).toBe('sh');
      expect(getFileExtension('Dart')).toBe('dart');
      expect(getFileExtension('Elixir')).toBe('ex');
      expect(getFileExtension('Erlang')).toBe('erl');
      expect(getFileExtension('Perl')).toBe('pl');
    });

    it('should fallback to txt for unknown languages instead of cpp', () => {
      expect(getFileExtension('Unknown')).toBe('txt');
      expect(getFileExtension('')).toBe('txt');
    });
  });

  describe('getFolderCategory', () => {
    it('should resolve LeetCode difficulty categories', () => {
      expect(getFolderCategory('LeetCode', 'Easy')).toBe('Easy');
      expect(getFolderCategory('LeetCode', 'Medium')).toBe('Medium');
      expect(getFolderCategory('leetcode', 'hard')).toBe('Hard');
    });

    it('should resolve GFG difficulty categories', () => {
      expect(getFolderCategory('GFG', 'school')).toBe('Basic');
      expect(getFolderCategory('GFG', 'Basic')).toBe('Basic');
      expect(getFolderCategory('GFG', 'Easy')).toBe('Easy');
      expect(getFolderCategory('GFG', 'Medium')).toBe('Medium');
      expect(getFolderCategory('gfg', 'Hard')).toBe('Hard');
    });
  });

  describe('getSyncPath', () => {
    it('should generate deterministic LeetCode sync path', () => {
      const path = getSyncPath('LeetCode', 'Easy', '1. Two Sum', 'python3');
      expect(path).toBe('LeetCode/Easy/1_TwoSum.py');
    });

    it('should generate deterministic GFG sync path', () => {
      const path = getSyncPath('GFG', 'Medium', 'Dijkstra Algorithm', 'java');
      expect(path).toBe('GFG/Medium/0_DijkstraAlgorithm.java');
    });
  });

  describe('sanitizeRepoFilePath & encodeRepoFilePath', () => {
    it('should strip leading/trailing slashes and normalize backslashes', () => {
      expect(sanitizeRepoFilePath('/LeetCode\\Easy//1_TwoSum.cpp/')).toBe('LeetCode/Easy/1_TwoSum.cpp');
    });

    it('should reject path traversal segments', () => {
      expect(sanitizeRepoFilePath('../../README.md')).toBe('');
      expect(sanitizeRepoFilePath('LeetCode/../secret.txt')).toBe('');
      expect(sanitizeRepoFilePath('./file.cpp')).toBe('');
    });

    it('should reject dot-prefixed hidden folders/files and control chars', () => {
      expect(sanitizeRepoFilePath('.github/workflows/ci.yml')).toBe('');
      expect(sanitizeRepoFilePath('.git/config')).toBe('');
      expect(sanitizeRepoFilePath('LeetCode/.env')).toBe('');
      expect(sanitizeRepoFilePath('LeetCode/Easy/1_TwoSum.cpp\n')).toBe('');
    });

    it('should URL-encode each path segment while preserving slashes', () => {
      expect(encodeRepoFilePath('LeetCode/Easy/1 Two Sum #1.cpp')).toBe('LeetCode/Easy/1%20Two%20Sum%20%231.cpp');
    });
  });

  describe('isValidRepoPath', () => {
    it('should accept valid GitHub owner/repo identifiers', () => {
      expect(isValidRepoPath('aprshubh/DSA')).toBe(true);
      expect(isValidRepoPath('my-org-1/algo_repo.js')).toBe(true);
    });

    it('should reject traversal, invalid owners, and extra slashes', () => {
      expect(isValidRepoPath('../user')).toBe(false);
      expect(isValidRepoPath('owner/..')).toBe(false);
      expect(isValidRepoPath('owner/.')).toBe(false);
      expect(isValidRepoPath('.owner/repo')).toBe(false);
      expect(isValidRepoPath('owner/repo/extra')).toBe(false);
      expect(isValidRepoPath('owner/repo?foo=bar')).toBe(false);
    });
  });

  describe('sanitizePlatformUrl', () => {
    it('should allow valid HTTPS URLs and relative paths for supported platforms', () => {
      expect(sanitizePlatformUrl('https://leetcode.com/problems/two-sum/', 'leetcode'))
        .toBe('https://leetcode.com/problems/two-sum/');
      expect(sanitizePlatformUrl('/problems/two-sum/', 'leetcode'))
        .toBe('https://leetcode.com/problems/two-sum/');
      expect(sanitizePlatformUrl('https://practice.geeksforgeeks.org/problems/test/1', 'gfg'))
        .toBe('https://practice.geeksforgeeks.org/problems/test/1');
    });

    it('should reject non-HTTPS, protocol-relative, and untrusted domains', () => {
      expect(sanitizePlatformUrl('http://leetcode.com/problems/two-sum/', 'leetcode')).toBe('');
      expect(sanitizePlatformUrl('javascript:alert(1)', 'leetcode')).toBe('');
      expect(sanitizePlatformUrl('https://evil.com/leetcode.com/problems/two-sum/', 'leetcode')).toBe('');
      expect(sanitizePlatformUrl('//evil.com/phish', 'gfg')).toBe('');
    });
    it('should reject untrusted subdomains on allowed platform domains', () => {
      expect(sanitizePlatformUrl('https://evil.leetcode.com/problems/two-sum/', 'leetcode')).toBe('');
      expect(sanitizePlatformUrl('https://phish.geeksforgeeks.org/problems/test/1', 'gfg')).toBe('');
      expect(sanitizePlatformUrl('https://www.leetcode.com/problems/two-sum/', 'leetcode'))
        .toBe('https://www.leetcode.com/problems/two-sum/');
    });
  });

  describe('findDestinationPathConflict, disambiguateRepoFilePath & findUniqueRepoFilePath', () => {
    it('should detect destination path conflicts with a different problem id', () => {
      const queue = [
        {
          id: 'gfg-prob-a-cpp',
          status: 'completed',
          retryCount: 0,
          createdAt: 1,
          lastAttempt: 1,
          retryable: true,
          error: null,
          payload: {
            id: 'gfg-prob-a-cpp',
            title: 'Two Sum',
            slug: 'prob-a',
            platform: 'GFG',
            language: 'cpp',
            difficulty: 'Medium',
            topics: [],
            code: 'int main() {}',
            url: 'https://practice.geeksforgeeks.org/problems/prob-a/1',
            solvedAt: 1
          }
        }
      ];

      const conflict = findDestinationPathConflict(queue, 'GFG/Medium/0_TwoSum.cpp', 'gfg-prob-b-cpp');
      expect(conflict).not.toBeNull();
      expect(conflict?.id).toBe('gfg-prob-a-cpp');

      // Same problem id is not a conflict
      const selfCheck = findDestinationPathConflict(queue, 'GFG/Medium/0_TwoSum.cpp', 'gfg-prob-a-cpp');
      expect(selfCheck).toBeNull();
    });

    it('should append sanitized slug before extension when disambiguating paths', () => {
      expect(disambiguateRepoFilePath('GFG/Medium/0_TwoSum.cpp', 'two-sum-ii'))
        .toBe('GFG/Medium/0_TwoSum_two-sum-ii.cpp');
      // Idempotent if already suffixed
      expect(disambiguateRepoFilePath('GFG/Medium/0_TwoSum_two-sum-ii.cpp', 'two-sum-ii'))
        .toBe('GFG/Medium/0_TwoSum_two-sum-ii.cpp');
    });

    it('should loop until a truly unique path is found when disambiguated paths also collide', () => {
      const queue = [
        { id: 'gfg-a-cpp', payload: { id: 'gfg-a-cpp', customPath: 'GFG/Medium/0_TwoSum.cpp' } },
        { id: 'gfg-b-cpp', payload: { id: 'gfg-b-cpp', customPath: 'GFG/Medium/0_TwoSum_two-sum-c.cpp' } },
        { id: 'gfg-c2-cpp', payload: { id: 'gfg-c2-cpp', customPath: 'GFG/Medium/0_TwoSum_two-sum-c_2.cpp' } }
      ];
      // @ts-ignore
      const unique = findUniqueRepoFilePath(queue, 'GFG/Medium/0_TwoSum.cpp', 'two-sum-c', 'gfg-c-cpp');
      expect(unique).toBe('GFG/Medium/0_TwoSum_two-sum-c_3.cpp');
    });

    it('should reject reserved filename characters in sanitizeRepoFilePath', () => {
      expect(sanitizeRepoFilePath('LeetCode/Easy/two:sum?.cpp')).toBe('');
      expect(sanitizeRepoFilePath('LeetCode/Easy/two*sum.cpp')).toBe('');
    });
  });
});
