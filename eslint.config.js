// Run by `npm run lint:undef` (and before `npm test`). Two parts, no style rules:
// 1. Undefined names: used but never defined or imported, which throw a
//    ReferenceError only when that code path runs.
// 2. Code rules (codeRules below), formerly prose in AGENTS.md.
// A wrong name in a static import needs no rule: ES modules refuse to load,
// so the server fails at start-up.
import globals from 'globals';
import * as constants from './config/constants.js';

// Code rules that used to be prose in AGENTS.md. Violations that already
// existed are listed in eslint-suppressions.json, so only new ones fail.
// After fixing old ones, run `npx eslint . --prune-suppressions` to shrink the list.
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const statusValues = [
  ...new Set(
    Object.entries(constants)
      // 'rejected' is skipped: Promise.allSettled results use the same word.
      .filter(([name, value]) => /^(ROOM_)?STATUS_/.test(name) && typeof value === 'string' && value !== 'rejected')
      .map(([, value]) => escape(value))
  )
].join('|');
const statusLiteral = `Literal[value=/^(${statusValues})$/]`;
const appCode = ['models/**/*.js', 'controllers/**/*.js', 'helpers/**/*.js', 'utils/**/*.js', 'services/**/*.js', 'middleware/**/*.js', 'routes/**/*.js', 'cron.js'];

const codeRules = [
  {
    files: appCode,
    ignores: ['models/associations.js'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: `BinaryExpression[operator=/^[!=]==?$/] > ${statusLiteral}`,
          message: 'Compare against the STATUS_* constant in config/constants.js, not a string.'
        },
        {
          selector: `SwitchCase > ${statusLiteral}.test`,
          message: 'Use the STATUS_* constant in config/constants.js as the case label.'
        },
        {
          selector: 'CallExpression[callee.property.name=/^(hasMany|hasOne|belongsTo|belongsToMany)$/]',
          message: 'Define model associations only in models/associations.js.'
        }
      ]
    }
  },
  {
    // Room prices live in controllers and helpers; elsewhere 700/1100 are usually delays.
    files: ['controllers/**/*.js', 'helpers/**/*.js'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: `BinaryExpression[operator=/^[!=]==?$/] > ${statusLiteral}`,
          message: 'Compare against the STATUS_* constant in config/constants.js, not a string.'
        },
        {
          selector: `SwitchCase > ${statusLiteral}.test`,
          message: 'Use the STATUS_* constant in config/constants.js as the case label.'
        },
        {
          selector: 'Literal[value=700], Literal[value=1100]',
          message: 'Use the room price constants in config/constants.js. If this number is not a room price, add // eslint-disable-next-line no-restricted-syntax with a reason.'
        },
        {
          selector: 'CallExpression[callee.property.name=/^(hasMany|hasOne|belongsTo|belongsToMany)$/]',
          message: 'Define model associations only in models/associations.js.'
        }
      ]
    }
  },
  {
    files: ['controllers/**/*.js'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/config/logger.js'],
              message: 'Controllers log with req.log, so the line carries the request and user context.'
            }
          ]
        }
      ]
    }
  }
];

export default [
  {
    // ESLint does not read .gitignore, so mirror the parts that hold JS.
    ignores: [
      '**/node_modules/**',
      'logs/**',
      'coverage/**',
      'uploads/**',
      '.superpowers/**',
      '.claude/*',
      '!.claude/skills/'
    ]
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      // ES modules: no require/module/exports/__dirname/__filename.
      globals: { ...globals.nodeBuiltin, ...globals.es2024 }
    },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    rules: { 'no-undef': 'error' }
  },
  {
    files: ['**/*.cjs', 'migrations/**/*.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: { ...globals.node, ...globals.es2024 }
    },
    rules: { 'no-undef': 'error' }
  },
  {
    // Jest runs these through Babel, so CommonJS names are also available.
    files: ['tests/**', 'jest/**'],
    languageOptions: {
      globals: { ...globals.node, ...globals.es2024, ...globals.jest }
    }
  },
  ...codeRules
];
