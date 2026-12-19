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
);
