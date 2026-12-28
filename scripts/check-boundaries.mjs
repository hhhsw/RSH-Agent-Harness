// Check local import edges (including relative imports) before compiling.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const roots = ['packages', 'apps', 'examples'].filter(root => fs.existsSync(root));
const graph = new Map();
const packages = new Map();
for (const root of roots) {
  for (const file of fs.readdirSync(root, { recursive: true })) {
    if (!file.endsWith('package.json') || /(^|\/)(dist|node_modules)\//.test(file)) continue;
    const dir = path.resolve(root, path.dirname(file));
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json')));
    packages.set(manifest.name, { dir, manifest });
    graph.set(manifest.name, new Set());
  }
}
function check(ok, message) { if (!ok) throw new Error(message); }
for (const [name, { dir, manifest }] of packages) {
  const edges = graph.get(name);
  for (const dep of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
    if (!dep.startsWith('@ah/')) continue;
    check(packages.has(dep), name + ' declares a missing workspace dependency: ' + dep);
    edges.add(dep);
  }
  const src = path.join(dir, 'src');
  if (!fs.existsSync(src)) continue;
  for (const file of fs.readdirSync(src, { recursive: true }).filter(f => !f.startsWith('generated/') && /\.(tsx?|mjs)$/.test(f))) {
    const filename = path.join(src, file);
    const imports = ts.preProcessFile(fs.readFileSync(filename, 'utf8')).importedFiles;
    for (const { fileName: spec } of imports) {
      if (spec.startsWith('@ah/')) {
        check(edges.has(spec), name + ' must declare a dependency on a public workspace entry: ' + spec);
      }
      if (spec.startsWith('.')) {
        const target = path.resolve(path.dirname(filename), spec);
        check(target.startsWith(dir + path.sep), 'Cross-package relative import: ' + filename);
        if (file.startsWith('domain/')) check(target.startsWith(src + '/domain/'), 'Invalid domain dependency: ' + filename);
        if (file.startsWith('application/')) check(!/\/src\/(interfaces|infrastructure)\//.test(target), 'Invalid application dependency: ' + filename);
      }
    }
  }
}
check(graph.get('@ah/core')?.size === 0, 'Core must not depend on other workspace packages');
const complete = new Set();
function visit(name, stack) {
  check(!stack.has(name), 'Workspace dependency cycle: ' + [...stack, name].join(' → '));
  if (complete.has(name)) return;
  for (const dep of graph.get(name)) visit(dep, new Set([...stack, name]));
  complete.add(name);
}
for (const name of graph.keys()) visit(name, new Set());
console.log(`boundaries ok: ${packages.size} packages`);
