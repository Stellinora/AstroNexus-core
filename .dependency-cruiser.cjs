/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-dsh-outside-dsh-host',
      severity: 'error',
      comment:
        'DSH 的 import 只允许出现在 services/dsh/**（插件入口与 DSH 适配层，见 docs/15 §3 与 ADR 0005）。domain 内核、packages、冻结的 plugins/ 与 mcp/ 配置必须保持运行时无关。',
      from: { path: '^(packages|plugins|mcp)/|(^|/)domain/' },
      to: { path: '@deepseek-ai' },
    },
    {
      name: 'sqlite-only-in-domain',
      severity: 'error',
      comment:
        'Only domain store implementations may import node:sqlite; plugins must use the domain interfaces (docs/15, ADR 0002).',
      from: { pathNot: '^(services/dsh/bundle/src/domain|packages/domain)/' },
      to: { path: 'node:sqlite' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: 'node_modules' },
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
    },
    reporterOptions: {
      text: { highlightFocused: true },
    },
  },
};
