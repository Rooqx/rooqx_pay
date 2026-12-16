import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/.turbo/**', '**/coverage/**', '**/next-env.d.ts'] },
  { files: ['**/*.{ts,tsx,mts,cts}'], extends: [tseslint.configs.recommended] }
);
