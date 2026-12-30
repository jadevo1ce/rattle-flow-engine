import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { build } from 'vite';

const root = fileURLToPath(new URL('.', import.meta.url));
// Distributors often copy only dist/. Carry the full license texts through
// the build, including notices for the upstream runtime inside the Wasm.
const texts = ['LICENSE', 'NOTICE.md', 'notices/Apache-2.0.txt',
  'notices/rattle-wasm.txt',
  'notices/rattle-project.txt',
  'notices/rattle.txt',
  'notices/rattle-library.txt'];
const notices = texts.map(file => {
  const text = readFileSync(join(root, file), 'utf8');
  if (!text.trim() || (file === 'LICENSE' && !text.startsWith('MIT License\n'))) {
    throw new Error('Missing or incorrect engine notice: ' + file);
  }
  return '===== ' + file + ' =====\n\n' + text;
}).join('\n');
const entry = join(root, 'src/public.ts');
const program = ts.createProgram([entry], {
  rootDir: join(root, 'src'), outDir: join(root, 'dist'), stripInternal: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, types: [], skipLibCheck: true,
  verbatimModuleSyntax: true, declaration: true, emitDeclarationOnly: true,
});
const types = new Map();
const diagnostics = ts.getPreEmitDiagnostics(program);
if (diagnostics.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
  getCurrentDirectory: () => root, getCanonicalFileName: s => s, getNewLine: () => '\n',
}));
// Emit the complete type closure, including type-only dependencies. Resolve
// relative specifiers as ES modules for both Bundler and NodeNext consumers.
const result = program.emit(undefined, (path, source) => {
  const text = source.replace(/((?:from\s+|import\()['"])(\.{1,2}\/[^'"]+)(['"])/g,
    (_, before, name, after) => before + name + (name.endsWith('.js') ? '' : '.js') + after);
  types.set(relative(join(root, 'dist'), path), text);
});
if (result.emitSkipped || !types.has('public.d.ts')) throw new Error('Cannot emit engine types');
await build({
  root, configFile: false, envFile: false, publicDir: false,
  define: {
    'import.meta.env.VITE_RATTLE_ONLY': JSON.stringify('1'),
    'import.meta.env.VITE_RATTLE_KERNEL': JSON.stringify('1'),
  },
  build: {
    target: 'es2022', lib: { entry, formats: ['es'], fileName: () => 'engine.js' },
    rollupOptions: { onwarn(warning, warn) {
      if (warning.code === 'UNRESOLVED_IMPORT') throw new Error(warning.message);
      if (warning.code !== 'CIRCULAR_DEPENDENCY') warn(warning);
    } },
  },
  plugins: [{
    name: 'closed-engine',
    generateBundle(_, bundle) {
      const files = Object.values(bundle);
      const main = files[0];
      if (files.length !== 1 || main.type !== 'chunk' || main.imports.length || main.dynamicImports.length ||
          !['solve','solveProperties','runPropertyModel','advanceFeedback','solveComponent','solveFlowGraph','createFlowRuntime'].every(name => main.exports.includes(name))
          || main.exports.some(name => /^(inspectFlowCaches|setNative|evaluateComponent|validateRequest|legacy|solveInt)/.test(name))) {
        throw new Error('Expected a self-contained ES module with only the published API');
      }
    },
  }],
});
const emitted = new Set();
function declaration(name) {
  if (emitted.has(name)) return;
  const text = types.get(name);
  if (text == null) throw new Error('Missing declaration ' + name);
  emitted.add(name);
  const file = join(root, 'dist', name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  for (const [, dependency] of text.matchAll(/(?:from\s+|import\()['"](\.{1,2}\/[^'"]+)\.js['"]/g)) {
    declaration(join(dirname(name), dependency + '.d.ts'));
  }
}
declaration('public.d.ts');
writeFileSync(join(root, 'dist/NOTICE.txt'), notices);
