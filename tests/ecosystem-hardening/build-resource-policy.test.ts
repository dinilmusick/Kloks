import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const rootPackage = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const buildScript = String(rootPackage.scripts?.build || '');

describe('Kloks monorepo build resource policy', () => {
  it('uses Bun workspace filtering for dependency-aware builds', () => {
    expect(rootPackage.packageManager).toBe('bun@1.2.15');
    expect(buildScript).toMatch(/bun\s+--filter\s+['"]\*['"]\s+build/);
  });

  it('keeps declaration normalization enabled', () => {
    expect(buildScript).toMatch(/normalize-package-declarations\.mjs/);
  });
});
