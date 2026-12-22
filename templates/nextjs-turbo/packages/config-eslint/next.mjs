import next from '@next/eslint-plugin-next';
import base from './index.mjs';

/** Config for Next.js apps: the base plus the @next/next rules. */
export default [
  ...base,
  {
    files: ['**/*.{ts,tsx}'],
    plugins: { '@next/next': next },
    rules: { ...next.configs.recommended.rules },
  },
];
