import { beforeEach, describe, it, expect, vi } from 'vitest';
import { SyncService } from '../../src/services/SyncService.js';
import { InvalidTokenError, RateLimitError } from '../../src/utils/errors.js';

// Setup global mock for fetch
global.fetch = vi.fn();

describe('SyncService README update tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const platformStats = {
    leetcode: {
      username: 'shubh_lc',
      total: 150,
      easy: 60,
      medium: 75,
      hard: 15,
      ranking: 123456
    },
    gfg: {
      username: 'shubh_gfg',
      total: 80,
      easy: 30,
      medium: 35,
      hard: 5,
      basic: 10,
      score: 245
    }
  };

  const config = {
    githubToken: 'mock_token',
    githubRepo: 'testuser/testrepo',
    githubBranch: 'main'
  };

  it('should correctly generate clean stats markdown from real dashboard stats', () => {
    // @ts-ignore
    const md = SyncService._generatePortfolioMarkdown(platformStats);

    expect(md).toContain('<!-- COMMITDSA_START -->');
    expect(md).toContain('<!-- COMMITDSA_END -->');
    expect(md).toContain('# DSA Progress');
    expect(md).toContain('| [LeetCode](https://leetcode.com/u/shubh_lc/) | 150 | 60 | 75 | 15 | - | #123,456 |');
    expect(md).toContain('| [GeeksforGeeks](https://www.geeksforgeeks.org/profile/shubh_gfg) | 80 | 30 | 35 | 5 | 10 | Score: 245 |');
    expect(md).toContain('| **Total** | **230** | **90** | **110** | **20** | **10** | - |');
    expect(md).not.toContain('## Solved Problems');
  });

  it('should omit Basic/School column and Total row when only LeetCode stats exist', () => {
    // @ts-ignore
    const md = SyncService._generatePortfolioMarkdown({
      leetcode: platformStats.leetcode,
      gfg: null
    });

    expect(md).toContain('| Platform | Total Solved | Easy | Medium | Hard | Rank / Score |');
    expect(md).toContain('| [LeetCode](https://leetcode.com/u/shubh_lc/) | 150 | 60 | 75 | 15 | #123,456 |');
    expect(md).not.toContain('Basic/School');
    expect(md).not.toContain('**Total**');
    expect(md).not.toContain('GeeksforGeeks');
  });

  it('should skip README update when no platform stats are available', async () => {
    const success = await SyncService.updateReadme({ leetcode: null, gfg: null }, config);
    expect(success).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('should fetch README, update it within markers, and PUT it back', async () => {
    const existingReadme = "Some custom introduction here.\n<!-- COMMITDSA_START -->\nold portfolio\n<!-- COMMITDSA_END -->\nSome custom footer here.";
    
    // Mock GET response returning existing README
    // @ts-ignore
    fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        sha: 'abc123sha',
        content: btoa(unescape(encodeURIComponent(existingReadme)))
      })
    });

    // Mock PUT response success
    // @ts-ignore
    fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({})
    });

    const success = await SyncService.updateReadme(platformStats, config);
    expect(success).toBe(true);

    expect(fetch).toHaveBeenCalledTimes(2);
    
    // Verify GET arguments
    expect(fetch).toHaveBeenNthCalledWith(1, 
      'https://api.github.com/repos/testuser/testrepo/contents/README.md?ref=main',
      expect.objectContaining({
        headers: expect.objectContaining({
          'Authorization': 'token mock_token'
        })
      })
    );

    // Verify PUT arguments
    expect(fetch).toHaveBeenNthCalledWith(2,
      'https://api.github.com/repos/testuser/testrepo/contents/README.md',
      expect.objectContaining({
        method: 'PUT',
        body: expect.any(String)
      })
    );

    // Check that PUT body contains the updated content preserved within markers
    // @ts-ignore
    const putCallArgs = fetch.mock.calls[1];
    const requestBody = JSON.parse(putCallArgs[1].body);
    const updatedContent = decodeURIComponent(escape(atob(requestBody.content)));

    expect(updatedContent).toContain("Some custom introduction here.");
    expect(updatedContent).toContain("Some custom footer here.");
    expect(updatedContent).toContain("<!-- COMMITDSA_START -->");
    expect(updatedContent).toContain("<!-- COMMITDSA_END -->");
    expect(updatedContent).toContain("| [LeetCode](https://leetcode.com/u/shubh_lc/) | 150 | 60 | 75 | 15 | - | #123,456 |");
    expect(requestBody.sha).toBe('abc123sha');
    expect(requestBody.branch).toBe('main');
  });

  it('should create a new README if it does not exist (404)', async () => {
    // Mock GET response returning 404 Not Found
    // @ts-ignore
    fetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({ message: 'Not Found' })
    });

    // Mock PUT response success
    // @ts-ignore
    fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({})
    });

    const success = await SyncService.updateReadme(platformStats, config);
    expect(success).toBe(true);

    expect(fetch).toHaveBeenCalledTimes(2);

    // @ts-ignore
    const putCallArgs = fetch.mock.calls[1];
    const requestBody = JSON.parse(putCallArgs[1].body);
    const updatedContent = decodeURIComponent(escape(atob(requestBody.content)));

    expect(updatedContent).toContain("<!-- COMMITDSA_START -->");
    expect(updatedContent).toContain("<!-- COMMITDSA_END -->");
    expect(updatedContent).toContain("| [LeetCode](https://leetcode.com/u/shubh_lc/) | 150 | 60 | 75 | 15 | - | #123,456 |");
    expect(requestBody.sha).toBeUndefined(); // No SHA since file was created
  });

  it('should skip README update if encoding is none (>1MB file)', async () => {
    // @ts-ignore
    fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        sha: 'largesha',
        encoding: 'none',
        content: ''
      })
    });

    const success = await SyncService.updateReadme(platformStats, config);
    expect(success).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('should classify HTTP 403 with X-RateLimit-Remaining: 0 as RateLimitError', async () => {
    // @ts-ignore
    fetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      headers: new Headers({ 'X-RateLimit-Remaining': '0', 'Retry-After': '45' }),
      json: async () => ({ message: 'API rate limit exceeded' })
    });

    await expect(
      SyncService.pushToGitHub(
        { path: 'LeetCode/Easy/1_TwoSum.cpp', content: 'int main() {}', commitMessage: 'Sync' },
        config
      )
    ).rejects.toBeInstanceOf(RateLimitError);
  });

  it('should classify non-rate-limit HTTP 403 as InvalidTokenError', async () => {
    // @ts-ignore
    fetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      headers: new Headers({ 'X-RateLimit-Remaining': '4999' }),
      json: async () => ({ message: 'Resource not accessible by personal access token' })
    });

    await expect(
      SyncService.pushToGitHub(
        { path: 'LeetCode/Easy/1_TwoSum.cpp', content: 'int main() {}', commitMessage: 'Sync' },
        config
      )
    ).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('should sanitize and URL-encode custom paths in pushToGitHub', async () => {
    // @ts-ignore
    fetch.mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({}) });
    // @ts-ignore
    fetch.mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({}) });

    await SyncService.pushToGitHub(
      { path: '/My Folder/Two Sum #1.cpp', content: 'int main() {}', commitMessage: 'Sync' },
      config
    );

    expect(fetch).toHaveBeenNthCalledWith(
      1,
      'https://api.github.com/repos/testuser/testrepo/contents/My%20Folder/Two%20Sum%20%231.cpp?ref=main',
      expect.any(Object)
    );
  });

  it('should reject path traversal in pushToGitHub', async () => {
    await expect(
      SyncService.pushToGitHub(
        { path: '../../evil.cpp', content: 'int main() {}', commitMessage: 'Sync' },
        config
      )
    ).rejects.toThrow(/Invalid repository file path/);
  });

  it('should reject invalid githubRepo formats in pushToGitHub and updateReadme', async () => {
    await expect(
      SyncService.pushToGitHub(
        { path: 'LeetCode/Easy/1_TwoSum.cpp', content: 'int main() {}', commitMessage: 'Sync' },
        { ...config, githubRepo: '../user' }
      )
    ).rejects.toThrow(/Invalid GitHub repository format/);

    const readmeRes = await SyncService.updateReadme(platformStats, { ...config, githubRepo: 'owner/..' });
    expect(readmeRes).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('should ignore unsafe usernames to prevent Markdown injection in README', () => {
    // @ts-ignore
    const md = SyncService._generatePortfolioMarkdown({
      leetcode: {
        username: 'evil](https://evil.com) | <img src=x>',
        total: 10,
        easy: 5,
        medium: 4,
        hard: 1,
        ranking: 500
      },
      gfg: null
    });
    expect(md).not.toContain('https://evil.com');
    expect(md).not.toContain('<img');
    expect(md).toContain('| LeetCode | 10 | 5 | 4 | 1 | #500 |');
  });

  it('should not corrupt README when END marker appears before START marker', async () => {
    const invertedReadme = 'Header\n<!-- COMMITDSA_END -->\nMiddle\n<!-- COMMITDSA_START -->\nFooter';
    // @ts-ignore
    fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        sha: 'sha1',
        content: btoa(unescape(encodeURIComponent(invertedReadme)))
      })
    });
    // @ts-ignore
    fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });

    const success = await SyncService.updateReadme(platformStats, config);
    expect(success).toBe(true);
    // @ts-ignore
    const requestBody = JSON.parse(fetch.mock.calls[1][1].body);
    const updatedContent = decodeURIComponent(escape(atob(requestBody.content)));
    expect(updatedContent.startsWith(invertedReadme)).toBe(true);
  });
});
