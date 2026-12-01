#!/usr/bin/env node
// Verifies architectural invariants across production src/ using TypeScript's AST:
// 1. Zero circular dependencies (strongly connected components > 1).
// 2. Clean layer boundaries (no new src/lib -> providers/screens/components imports,
//    no components -> screens imports, no cross-vertical predict <-> usdc leaks).
// 3. Zero unreachable production source files from app/worker entry points.
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

const ROOT = process.cwd()
const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.json', '/index.ts', '/index.tsx', '/index.js', '/index.jsx']
const ENTRY_POINTS = ['src/index.tsx', 'src/wallet-service-worker.ts']
// Loaded via vite.config.ts alias or generated at build time.
const ALLOWED_ORPHANS = new Set(['src/shims/node-crypto.ts', 'src/_gitCommit.ts'])
// Legacy upstream origin/master lib -> providers edges (do not grow this list).
const LEGACY_LIB_TO_PROVIDER = new Set([
  'src/lib/contacts.ts->src/providers/flow.tsx',
  'src/lib/receive/lnurlRail.ts->src/providers/language.tsx',
  'src/lib/receive/lnurlTokenRails.ts->src/providers/fiat.tsx',
  'src/lib/receive/swapRail.ts->src/providers/asp.tsx',
  'src/lib/receive/swapRail.ts->src/providers/flow.tsx',
  'src/lib/receive/swapRail.ts->src/providers/swaps.tsx',
  'src/lib/receive/swapRail.ts->src/providers/wallet.tsx',
  'src/lib/sendRouter.ts->src/providers/flow.tsx',
])

const walk = (dir, out = []) => {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

const resolveLocal = (fromFile, spec) => {
  let base
  if (spec.startsWith('@/')) base = path.join(ROOT, 'src', spec.slice(2))
  else if (spec.startsWith('.')) base = path.resolve(path.dirname(path.join(ROOT, fromFile)), spec)
  else return null
  for (const ext of EXTENSIONS) {
    const candidate = base + ext
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return path.relative(ROOT, candidate).split(path.sep).join('/')
    }
  }
  return null
}

const prodFiles = walk(path.join(ROOT, 'src'))
  .filter((f) => /\.(ts|tsx|js|jsx)$/.test(f) && !f.endsWith('.d.ts'))
  .map((f) => path.relative(ROOT, f).split(path.sep).join('/'))
  .filter((f) => !f.startsWith('src/test/') && !/\.test\.(ts|tsx)$/.test(f))
  .sort()

const adj = new Map()
const violations = []

for (const file of prodFiles) {
  const sf = ts.createSourceFile(file, fs.readFileSync(path.join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, false)
  const deps = new Set()
  const record = (spec) => {
    const target = resolveLocal(file, spec)
    if (!target) return
    deps.add(target)
    if (
      file.startsWith('src/lib/') &&
      (target.startsWith('src/providers/') || target.startsWith('src/screens/') || target.startsWith('src/components/'))
    ) {
      if (!LEGACY_LIB_TO_PROVIDER.has(`${file}->${target}`)) {
        violations.push(`layer violation (lib -> upper): ${file} -> ${target}`)
      }
    }
    if (file.startsWith('src/components/') && target.startsWith('src/screens/')) {
      violations.push(`layer violation (components -> screens): ${file} -> ${target}`)
    }
    if (file.startsWith('src/lib/predict/') && target.startsWith('src/lib/usdc/')) {
      violations.push(`cross-vertical leak (predict -> usdc): ${file} -> ${target}`)
    }
    if (file.startsWith('src/lib/usdc/') && target.startsWith('src/lib/predict/')) {
      violations.push(`cross-vertical leak (usdc -> predict): ${file} -> ${target}`)
    }
  }
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node.moduleSpecifier.text)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      record(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  adj.set(file, [...deps])
}

// Tarjan strongly connected components to detect circular dependencies.
const prodSet = new Set(prodFiles)
let nextIndex = 0
const indexMap = new Map()
const lowlink = new Map()
const onStack = new Set()
const stack = []
const cycles = []

const strongconnect = (v) => {
  indexMap.set(v, nextIndex)
  lowlink.set(v, nextIndex)
  nextIndex++
  stack.push(v)
  onStack.add(v)
  for (const w of adj.get(v) || []) {
    if (!prodSet.has(w)) continue
    if (!indexMap.has(w)) {
      strongconnect(w)
      lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)))
    } else if (onStack.has(w)) {
      lowlink.set(v, Math.min(lowlink.get(v), indexMap.get(w)))
    }
  }
  if (lowlink.get(v) === indexMap.get(v)) {
    const comp = []
    while (true) {
      const w = stack.pop()
      onStack.delete(w)
      comp.push(w)
      if (w === v) break
    }
    if (comp.length > 1) cycles.push(comp.sort())
  }
}

for (const file of prodFiles) {
  if (!indexMap.has(file)) strongconnect(file)
}

for (const cycle of cycles) {
  violations.push(`circular dependency (${cycle.length} files): ${cycle.join(' -> ')}`)
}

// Reachability check from app + worker entry points.
const reachable = new Set()
const queue = [...ENTRY_POINTS]
while (queue.length > 0) {
  const cur = queue.shift()
  if (reachable.has(cur)) continue
  reachable.add(cur)
  for (const next of adj.get(cur) || []) {
    if (!reachable.has(next)) queue.push(next)
  }
}

for (const file of prodFiles) {
  if (!reachable.has(file) && !ALLOWED_ORPHANS.has(file)) {
    violations.push(`unreachable production file: ${file}`)
  }
}

if (violations.length > 0) {
  console.error('check-architecture: failed with', violations.length, 'issue(s):')
  for (const issue of violations) console.error(' -', issue)
  process.exit(1)
}
