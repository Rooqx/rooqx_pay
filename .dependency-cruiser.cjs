const src = '^packages/core/src/';
const layers = ['foundation', 'infra', 'domain', 'orchestration', 'interfaces'];

module.exports = {
  forbidden: [
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
    { name: 'no-unresolved', severity: 'error', from: {}, to: { couldNotResolve: true } },
    ...layers.slice(0, -1).map((layer, i) => ({
      name: `no-upward-from-${layer}`,
      severity: 'error',
      from: { path: `${src}${layer}/` },
      to: { path: `${src}(?:${layers.slice(i + 1).join('|')}|index\\.ts)$|${src}(?:${layers.slice(i + 1).join('|')})/` }
    })),
    {
      name: 'no-framework-in-core-layers-1-to-3', severity: 'error',
      from: { path: src + '(?:foundation|infra|domain|orchestration)/' },
      to: { path: '(?:^|node_modules/)(?:express|next|react|react-dom|@nestjs/[^/]+)(?:/|$)' }
    },
    {
      name: 'core-independent-of-dashboard', severity: 'error',
      from: { path: src },
      to: { path: '(?:^packages/dashboard/|(?:^|node_modules/)@rooqx-pay/dashboard(?:/|$))' }
    },
    {
      name: 'dashboard-core-types-only', severity: 'error',
      from: { path: '^packages/dashboard/src/' },
      to: {
        path: '(?:^packages/core/|(?:^|node_modules/)@rooqx-pay/core/)',
        pathNot: '(?:^packages/core/(?:src|dist)/types\\.(?:ts|js|cjs|d\\.ts|d\\.cts)$|/core/types$)'
      }
    },
    {
      name: 'types-zero-dependencies', severity: 'error',
      from: { path: src + 'types\\.ts$' }, to: {}
    },
    {
      name: 'settlement-write-boundary', severity: 'error',
      from: { pathNot: src + 'domain/settlement/' },
      to: { path: src + 'domain/settlement/(?!index\\.ts$)' }
    }
  ],
  options: {
    tsConfig: { fileName: 'tsconfig.base.json' },
    tsPreCompilationDeps: true,
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(node_modules|dist|\\.next|\\.turbo|coverage)(/|$)' },
    enhancedResolveOptions: { exportsFields: ['exports'], conditionNames: ['types', 'import', 'node', 'default'] }
  }
};
