import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: ['dist/', 'node_modules/', 'coverage/'],
  },
  {
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  {
    rules: {
      // Spec 7.3: no string-built SQL anywhere in the connector. Parameterised
      // queries only. Flag template concatenation into .query calls.
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "CallExpression[callee.property.name='query'] > TemplateLiteral[expressions.length>0]",
          message:
            'Do not interpolate values into SQL template strings. Use parameterised queries ($1, $2). Static clause strings from allowlists are the only permitted exception — build them with an allowlist lookup, never from input.',
        },
      ],
    },
  },
  {
    // Spec 2.5 layer 2: tool code may only touch data through the DAL. Raw
    // pool access and direct key/partner table access from tool modules fails
    // the build in CI.
    files: ['src/tools/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              // Type-only imports (pg.PoolClient in handler signatures) are
              // fine; value imports are banned.
              allowTypeImports: true,
              group: ['**/db/pool', '**/db/pool.js', '**/db/keys', '**/db/keys.js', 'pg'],
              message:
                'Tool code must go through the DAL (client passed to the handler plus db/refs, db/executor helpers). Raw pool, key-store and pg imports are banned in tool modules (spec 2.5 layer 2).',
            },
          ],
        },
      ],
    },
  },
);
