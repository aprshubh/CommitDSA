import { describe, it, expect } from 'vitest';
import { formatSourceCode, formatCommitMessage } from '../../src/utils/sourceFormatter.js';

describe('sourceFormatter.js utility tests', () => {
  describe('formatSourceCode', () => {
    it('should format Python code with triple quotes banner', () => {
      /** @type {import('../../src/models/types.js').SolvedProblem} */
      const problem = {
        id: 'leetcode-two-sum-py',
        title: 'Two Sum',
        slug: 'two-sum',
        platform: 'LeetCode',
        language: 'python3',
        difficulty: 'Easy',
        topics: [],
        code: 'print("hello")',
        url: 'https://leetcode.com/problems/two-sum/',
        solvedAt: 12345
      };

      const result = formatSourceCode(problem);
      expect(result).toContain('"""');
      expect(result).toContain('Problem Link : https://leetcode.com/problems/two-sum/');
      expect(result).toContain('Platform     : LeetCode');
      expect(result).toContain('Difficulty   : Easy');
      expect(result).toContain('print("hello")');
    });

    it('should format CPP code with slash star banner and boilerplate inclusion', () => {
      /** @type {import('../../src/models/types.js').SolvedProblem} */
      const problem = {
        id: 'leetcode-two-sum-cpp',
        title: 'Two Sum',
        slug: 'two-sum',
        platform: 'LeetCode',
        language: 'cpp',
        difficulty: 'Easy',
        topics: [],
        code: 'int main() {}',
        url: 'https://leetcode.com/problems/two-sum/',
        solvedAt: 12345
      };

      const result = formatSourceCode(problem);
      expect(result).toContain('/**');
      expect(result).toContain('Problem Link : https://leetcode.com/problems/two-sum/');
      expect(result).toContain('#include <bits/stdc++.h>');
      expect(result).toContain('using namespace std;');
      expect(result).toContain('int main() {}');
    });

    it('should not add duplicate CPP header if already present in code', () => {
      /** @type {import('../../src/models/types.js').SolvedProblem} */
      const problem = {
        id: 'leetcode-two-sum-cpp',
        title: 'Two Sum',
        slug: 'two-sum',
        platform: 'LeetCode',
        language: 'cpp',
        difficulty: 'Easy',
        topics: [],
        code: '#include <iostream>\nint main() {}',
        url: 'https://leetcode.com/problems/two-sum/',
        solvedAt: 12345
      };

      const result = formatSourceCode(problem);
      // count occurrences of '#include' in result
      const count = (result.match(/#include/g) || []).length;
      expect(count).toBe(1);
    });

    it('should NOT inject C++ boilerplate into C files', () => {
      const problem = {
        id: 'leetcode-two-sum-c',
        title: 'Two Sum',
        slug: 'two-sum',
        platform: 'LeetCode',
        language: 'c',
        difficulty: 'Easy',
        topics: [],
        code: 'int main() { return 0; }',
        url: 'https://leetcode.com/problems/two-sum/',
        solvedAt: 12345
      };

      const result = formatSourceCode(problem);
      expect(result).not.toContain('bits/stdc++.h');
      expect(result).not.toContain('using namespace std;');
    });

    it('should use language-appropriate comment headers for Ruby, SQL, and PHP', () => {
      const base = {
        id: 'test-1',
        title: 'Test',
        slug: 'test',
        platform: 'LeetCode',
        difficulty: 'Easy',
        topics: [],
        url: 'https://leetcode.com/problems/test/',
        solvedAt: 12345
      };

      const rb = formatSourceCode({ ...base, language: 'ruby', code: 'puts 1' });
      expect(rb).toMatch(/^# Problem Link/);

      const sql = formatSourceCode({ ...base, language: 'sql', code: 'SELECT 1;' });
      expect(sql).toMatch(/^-- Problem Link/);

      const php = formatSourceCode({ ...base, language: 'php', code: '<?php\necho 1;' });
      expect(php).toMatch(/^<\?php\n\/\*\*/);

      const bash = formatSourceCode({ ...base, language: 'Bash', code: 'echo hi' });
      expect(bash).toMatch(/^# Problem Link/);
      expect(bash).not.toContain('bits/stdc++.h');

      const mysql = formatSourceCode({ ...base, language: 'MySQL', code: 'SELECT 1;' });
      expect(mysql).toMatch(/^-- Problem Link/);
      expect(mysql).not.toContain('bits/stdc++.h');

      const unknown = formatSourceCode({ ...base, language: 'SomeNewLang', code: 'fn main() {}' });
      expect(unknown).not.toContain('bits/stdc++.h');
      expect(unknown).not.toContain('using namespace std;');

      const fsharp = formatSourceCode({ ...base, language: 'fsharp', code: 'let x = 1' });
      expect(fsharp).toMatch(/^\/\/ Problem Link/);
      expect(fsharp).not.toContain('/**');

      const ocaml = formatSourceCode({ ...base, language: 'ocaml', code: 'let x = 1;;' });
      expect(ocaml).toMatch(/^\(\*\n \* Problem Link/);
      expect(ocaml).toContain(' *)');
      expect(ocaml).not.toContain('/**');
    });

    it('should sanitize comment-closing sequences and newlines in header metadata', () => {
      const problem = {
        id: 'test-2',
        title: 'Test\nInjected',
        slug: 'test',
        platform: 'LeetCode */ evil()',
        difficulty: 'Easy """\nprint(1)',
        language: 'cpp',
        topics: [],
        code: 'int main() {}',
        url: 'https://evil.example/problems/test/',
        solvedAt: 12345
      };

      const cppResult = formatSourceCode(problem);
      // Untrusted URL falls back to canonical platform URL
      expect(cppResult).not.toContain('evil.example');
      // Comment-closing delimiter is neutralized inside header
      const headerEnd = cppResult.indexOf(' */');
      const headerBody = cppResult.slice(0, headerEnd);
      expect(headerBody).not.toContain('*/');

      const pyResult = formatSourceCode({ ...problem, language: 'python3', code: 'pass' });
      const pyHeaderBody = pyResult.slice(3, pyResult.indexOf('\n"""'));
      expect(pyHeaderBody).not.toContain('"""');
    });
  });

  describe('formatCommitMessage', () => {
    it('should generate standard formatted commit messages', () => {
      /** @type {import('../../src/models/types.js').SolvedProblem} */
      const problem = {
        id: 'leetcode-two-sum-cpp',
        title: 'Two Sum',
        slug: 'two-sum',
        platform: 'LeetCode',
        language: 'cpp',
        difficulty: 'Easy',
        topics: [],
        code: 'int main() {}',
        url: 'https://leetcode.com/problems/two-sum/',
        solvedAt: 12345
      };

      const msg = formatCommitMessage(problem);
      expect(msg).toBe('Sync LeetCode - Two Sum (Easy)');
    });
  });
});
