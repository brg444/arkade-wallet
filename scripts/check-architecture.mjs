#!/usr/bin/env node
// Verifies architectural invariants across production src/ using TypeScript's AST:
// 1. Zero circular dependencies (strongly connected components > 1).
// 2. Clean layer boundaries (no new src/lib -> providers/screens/components imports,
//    no components -> screens imports, no cross-vertical borrow <-> predict <-> sovereign <-> usdc leaks).
// 3. Zero unreachable production source files from app/worker entry points.
// 4. Boot static-reachability guard: heavy lazy SDKs & contract modules must never be statically imported from src/index.tsx.
// 5. Every Docker runtime-substituted VITE_* env var is wrapped in fromRuntimeEnv(...).
// 6. Every vendored file:./vendor/*.tgz dependency matches its committed .sha256 digest.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

const ROOT = process.cwd()
const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.json', '/index.ts', '/index.tsx', '/index.js', '/index.jsx']
const ENTRY_POINTS = ['src/index.tsx', 'src/wallet-service-worker.ts']
// Loaded via vite.config.ts alias or generated at build time.
const ALLOWED_ORPHANS = new Set(['src/shims/node-crypto.ts', 'src/_gitCommit.ts'])

const parseDockerfileRuntimeEnvVars = () => {
  const dockerfilePath = path.join(ROOT, 'Dockerfile')
  if (!fs.existsSync(dockerfilePath)) return new Set()
  const vars = new Set()
  for (const line of fs.readFileSync(dockerfilePath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*ARG\s+(VITE_[A-Z0-9_]+)=__VITE_[A-Z0-9_]+__\s*$/)
    if (match) vars.add(match[1])
  }
  return vars
}

const DOCKER_RUNTIME_ENV_VARS = parseDockerfileRuntimeEnvVars()

const isImportMetaEnvRead = (node) => {
  if (!ts.isPropertyAccessExpression(node)) return null
  const parentExpr = node.expression
  if (!ts.isPropertyAccessExpression(parentExpr) || parentExpr.name.text !== 'env') return null
  if (!ts.isMetaProperty(parentExpr.expression) || parentExpr.expression.keywordToken !== ts.SyntaxKind.ImportKeyword) {
    return null
  }
  return node.name.text
}

const isWrappedInFromRuntimeEnv = (node) => {
  let cur = node
  while (cur && cur.parent) {
    const parent = cur.parent
    if (ts.isCallExpression(parent) && parent.arguments.some((arg) => arg === cur)) {
      if (ts.isIdentifier(parent.expression) && parent.expression.text === 'fromRuntimeEnv') {
        return true
      }
      // Allow chained string normalization like import.meta.env.VITE_FOO?.trim() inside fromRuntimeEnv(...)
      if (ts.isPropertyAccessExpression(parent.expression) && parent.expression.expression === cur) {
        cur = parent
        continue
      }
      return false
    }
    if (
      (ts.isPropertyAccessExpression(parent) && parent.expression === cur) ||
      (ts.isCallExpression(parent) && parent.expression === cur) ||
      ts.isParenthesizedExpression(parent) ||
      ts.isNonNullExpression(parent) ||
      ts.isAsExpression(parent)
    ) {
      cur = parent
      continue
    }
    return false
  }
  return false
}
// Legacy upstream origin/master lib -> providers edges (do not grow this list).
const LEGACY_LIB_TO_PROVIDER = new Set([
  'src/lib/contacts.ts->src/providers/flow.tsx',
  'src/lib/receive/lnurlRail.ts->src/providers/language.tsx',
  'src/lib/receive/lnurlTokenRails.ts->src/providers/fiat.tsx',
  'src/lib/receive/swapRail.ts->src/providers/operator.tsx',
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

const FORBIDDEN_BOOT_PACKAGES = new Set([
  'viem',
  '@zerodev/sdk',
  '@zerodev/ecdsa-validator',
  '@lendasat/lendaswap-sdk-pure',
  '@arkade-os/sovereign-client',
  '@arkade-os/derivatives-pricing',
])

const FORBIDDEN_BOOT_FILES = new Set([
  'src/lib/borrow/ncl.ts',
  'src/lib/borrow/live.ts',
  'src/lib/predict/contracts.ts',
  'src/lib/predict/marketFeed.ts',
  'src/lib/usdc/satora.ts',
  'src/lib/usdc/satoraVerify.ts',
  'src/lib/usdc/send.ts',
])

const adj = new Map()
const staticLocalAdj = new Map()
const staticBareDeps = new Map()
const violations = []

const barePackageName = (spec) => {
  if (spec.startsWith('@')) return spec.split('/').slice(0, 2).join('/')
  return spec.split('/')[0]
}

const isTypeOnlyImport = (node) => {
  if (!node.importClause) return false
  if (node.importClause.isTypeOnly) return true
  const nb = node.importClause.namedBindings
  if (
    nb &&
    ts.isNamedImports(nb) &&
    !node.importClause.name &&
    nb.elements.length > 0 &&
    nb.elements.every((el) => el.isTypeOnly)
  ) {
    return true
  }
  return false
}

for (const file of prodFiles) {
  const sf = ts.createSourceFile(file, fs.readFileSync(path.join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true)
  const deps = new Set()
  const staticLocal = new Set()
  const staticBare = new Set()
  const record = (spec, isStaticValue) => {
    if (
      (spec === '@arkade-os/sovereign-client' || spec.startsWith('@arkade-os/sovereign-client/')) &&
      !file.startsWith('src/lib/sovereign/')
    ) {
      violations.push(`bare-specifier violation (sovereign client confined to src/lib/sovereign/): ${file} -> ${spec}`)
    }
    if (
      (spec === '@arkade-os/derivatives-pricing' || spec.startsWith('@arkade-os/derivatives-pricing/')) &&
      !file.startsWith('src/lib/borrow/')
    ) {
      violations.push(`bare-specifier violation (derivatives pricing confined to src/lib/borrow/): ${file} -> ${spec}`)
    }
    const target = resolveLocal(file, spec)
    if (!target) {
      if (isStaticValue && !spec.endsWith('.css')) staticBare.add(barePackageName(spec))
      return
    }
    deps.add(target)
    if (isStaticValue) staticLocal.add(target)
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
    if (file.startsWith('src/lib/sovereign/') && (target.startsWith('src/lib/predict/') || target.startsWith('src/lib/usdc/') || target.startsWith('src/lib/borrow/'))) {
      violations.push(`cross-vertical leak (sovereign -> other vertical): ${file} -> ${target}`)
    }
    if ((file.startsWith('src/lib/predict/') || file.startsWith('src/lib/usdc/') || file.startsWith('src/lib/borrow/')) && target.startsWith('src/lib/sovereign/')) {
      violations.push(`cross-vertical leak (other vertical -> sovereign): ${file} -> ${target}`)
    }
    if (file.startsWith('src/lib/borrow/') && (target.startsWith('src/lib/predict/') || target.startsWith('src/lib/usdc/'))) {
      violations.push(`cross-vertical leak (borrow -> other vertical): ${file} -> ${target}`)
    }
    if ((file.startsWith('src/lib/predict/') || file.startsWith('src/lib/usdc/')) && target.startsWith('src/lib/borrow/')) {
      violations.push(`cross-vertical leak (other vertical -> borrow): ${file} -> ${target}`)
    }
  }
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node.moduleSpecifier.text, !isTypeOnlyImport(node))
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node.moduleSpecifier.text, !node.isTypeOnly)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      record(node.arguments[0].text, false)
    } else {
      const envVar = isImportMetaEnvRead(node)
      if (envVar && DOCKER_RUNTIME_ENV_VARS.has(envVar) && !isWrappedInFromRuntimeEnv(node)) {
        violations.push(`unwrapped Docker runtime env var (${envVar}): ${file} (wrap with fromRuntimeEnv(...))`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  adj.set(file, [...deps])
  staticLocalAdj.set(file, [...staticLocal])
  staticBareDeps.set(file, [...staticBare])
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

// Static boot-reachability guard from src/index.tsx (ignores type-only and dynamic imports).
const bootVisited = new Set()
const bootParent = new Map()
const bootQueue = ['src/index.tsx']
const traceBoot = (target) => {
  const chain = [target]
  let cur = target
  while (bootParent.has(cur)) {
    cur = bootParent.get(cur)
    chain.unshift(cur)
  }
  return chain.join(' -> ')
}
while (bootQueue.length > 0) {
  const cur = bootQueue.shift()
  if (bootVisited.has(cur)) continue
  bootVisited.add(cur)
  if (FORBIDDEN_BOOT_FILES.has(cur)) {
    violations.push(`boot-bundle leak (must be lazy-loaded): ${traceBoot(cur)}`)
  }
  for (const pkg of staticBareDeps.get(cur) || []) {
    if (FORBIDDEN_BOOT_PACKAGES.has(pkg)) {
      violations.push(`boot-bundle leak (${pkg} must stay lazy): ${traceBoot(cur)} -> ${pkg}`)
    }
  }
  for (const next of staticLocalAdj.get(cur) || []) {
    if (!bootVisited.has(next) && !bootParent.has(next)) {
      bootParent.set(next, cur)
      bootQueue.push(next)
    }
  }
}

// Verify ALL vendored file:./vendor/*.tgz tarballs (and require pinned local archives for internal packages).
const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const REQUIRED_VENDORED_PKGS = new Set(['@arkade-os/sovereign-client', '@arkade-os/derivatives-pricing'])
const allDeps = { ...(pkgJson.dependencies ?? {}), ...(pkgJson.devDependencies ?? {}) }
for (const [depName, depSpec] of Object.entries(allDeps)) {
  if (typeof depSpec !== 'string') continue
  const isRequiredVendored = REQUIRED_VENDORED_PKGS.has(depName)
  if (!isRequiredVendored && !depSpec.startsWith('file:')) continue
  if (!depSpec.startsWith('file:./vendor/') || !depSpec.endsWith('.tgz')) {
    violations.push(`unpinned vendored dependency (${depName}): expected file:./vendor/*.tgz, got ${depSpec}`)
    continue
  }
  const tgzPath = path.join(ROOT, depSpec.slice('file:'.length))
  const shaPath = `${tgzPath}.sha256`
  if (!fs.existsSync(tgzPath)) {
    violations.push(`missing vendored tarball (${depName}): ${depSpec}`)
  } else if (!fs.existsSync(shaPath)) {
    violations.push(`missing SHA-256 checksum file for vendored tarball (${depName}): ${path.relative(ROOT, shaPath)}`)
  } else {
    const expectedSha = fs.readFileSync(shaPath, 'utf8').trim().split(/\s+/)[0]?.toLowerCase()
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(tgzPath)).digest('hex')
    if (actualSha !== expectedSha) {
      violations.push(`SHA-256 mismatch for ${depName} (${depSpec}): expected ${expectedSha}, got ${actualSha}`)
    }
  }
}

if (violations.length > 0) {
  console.error('check-architecture: failed with', violations.length, 'issue(s):')
  for (const issue of violations) console.error(' -', issue)
  process.exit(1)
}
