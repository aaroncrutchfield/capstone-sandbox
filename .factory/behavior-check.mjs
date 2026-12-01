// The behavior-ID check (REPO-059, 060, 102), with no dependencies: core scans a repo's tests
// with it for `factory doctor --offline`, and `factory init` writes a copy into the repo as
// .factory/behavior-check.mjs for the repo's CI to run on every PR (REPO-101). `factory doctor`
// fails a copy that differs from the CLI's (REPO-103): change it here, never in a repo's copy.
//
// Run as a script from a repo's root, it fails on a test naming an ID no behaviors file defines
// and lists the defined IDs no test claims, which never fails.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const BEHAVIORS_DIR = join('docs', 'behaviors')

/** A behavior is defined in docs/behaviors/*.md as a bold ID, e.g. `**SEAT-001**`. */
export const DEFINED = /\*\*([A-Z][A-Z0-9]*-\d{3})\*\*/g
/** A test claims a behavior when its name (or an enclosing describe's) starts with an ID; several may lead, e.g. `SEAT-002 SEAT-019 ...`. */
const CLAIMED = /^(?:[A-Z][A-Z0-9]*-\d{3}\b[\s,]*)+/
const ID = /[A-Z][A-Z0-9]*-\d{3}/g

export function definedIds(markdown) {
  return [...markdown.matchAll(DEFINED)].map((m) => m[1] ?? '')
}

export const behaviorFiles = (behaviorsDir) => readdirSync(behaviorsDir).filter((f) => f.endsWith('.md')).sort()

export function readDefinedIds(behaviorsDir) {
  const ids = new Set()
  for (const file of behaviorFiles(behaviorsDir)) {
    for (const id of definedIds(readFileSync(join(behaviorsDir, file), 'utf8'))) ids.add(id)
  }
  return ids
}

export function checkBehaviorIds(defined, claims) {
  const claimed = new Set(claims.map((c) => c.id))
  return {
    unknown: claims.filter((c) => !defined.has(c.id)),
    untested: [...defined].filter((id) => !claimed.has(id)).sort(),
    covered: [...defined].filter((id) => claimed.has(id)).sort(),
  }
}

export function formatReport(r) {
  const lines = [`behavior IDs: ${String(r.covered.length + r.untested.length)} defined, ${String(r.covered.length)} with tests`]
  if (r.untested.length > 0) lines.push(`no test yet (report only): ${r.untested.join(', ')}`)
  for (const u of r.unknown) lines.push(`FAIL unknown behavior ID ${u.id} in test "${u.test}" (${u.file})`)
  return lines.join('\n')
}

/** Folders never searched for tests: dependencies, build output and tool caches. Any dot-folder is skipped too. */
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'target', 'out', 'coverage', 'vendor', 'Pods', 'venv', '__pycache__'])
/** Folders whose source files are tests by where they live. */
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'integration_test', 'androidTest', 'testFixtures'])
const SOURCE = /\.(?:[cm]?[jt]sx?|dart|kts?|rs|sh|bash|bats)$/
/** Test files by name: `x.test.ts`, `x.spec.js`, `x_test.dart`, `XTest.kt`, `x_test.rs`, `test_x.sh`, `x.bats`. */
const TEST_NAME = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|_test\.(?:dart|rs|sh|bash)|(?:Test|Tests|Spec)\.kts?|\.bats)$|^tests?[_-].*\.(?:sh|bash)$/

/** Whether a file, by its path in the repo, is one the behavior check reads for test names. Rust tests sit beside the code, so every `.rs` file is read. */
export function isTestFile(path) {
  const parts = path.split(/[\\/]/)
  const name = parts[parts.length - 1] ?? ''
  if (!SOURCE.test(name)) return false
  return TEST_NAME.test(name) || name.endsWith('.rs') || parts.slice(0, -1).some((p) => TEST_DIRS.has(p))
}

/** Every test file under the repo, as paths relative to it, skipping dependency, build and dot-folders. */
export function findTestFiles(repoDir) {
  const out = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return // an unreadable or vanished folder holds no tests the check can read
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !SKIPPED_DIRS.has(entry.name)) walk(abs)
      } else if (entry.isFile() && isTestFile(relative(repoDir, abs))) {
        out.push(relative(repoDir, abs))
      }
    }
  }
  walk(repoDir)
  return out.sort()
}

/** A test or group call taking its name as the first string: vitest/jest, Dart's test/group/testWidgets, JUnit's @DisplayName. */
const NAMED_CALL = /(?<![.\w])(?:describe|context|suite|it|test|testWidgets|group|DisplayName)(?:\.\w+)*\s*\(\s*(?:name\s*=\s*)?['"`]/g
/** Kotlin: a backticked function name, or a Kotest string block `"..." {`. */
const KOTLIN_NAME = /\bfun\s+`|(?<![\w"])"(?=[A-Z][A-Z0-9]*-\d{3}\b[^"\n]*"\s*(?:-\s*)?\{)/g
/** Rust: a function under a test attribute (`#[test]`, `#[tokio::test]`), or a `#[cfg(test)]` module. */
const RUST_NAME = /#\[[^\]]*test[^\]]*\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|mod)\s+(\w+)/g
/** Rust names can't hold a dash: `repo_059_fails` claims REPO-059. */
const RUST_CLAIMED = /^(?:[a-z][a-z0-9]*_\d{3}(?:_|$))+/i
/** Shell: a label after a test command at the start of a line: bats' `@test "..."`, or `test`, `run_test`, `test_case`, `it` or `describe`. */
const SHELL_LABEL = /^[ \t]*(?:@test|test|run_test|test_case|it|describe)[ \t]+['"]/gm
/** A whole-line comment: `//`, `#` (not a Rust or Kotlin `#[`/`#!`), `*` inside a block, or `--`. */
const COMMENT_LINE = /^[ \t]*(?:\/\/|#(?![[!])|\*|--).*$/gm

/**
 * What a test file claims: each test or group name that starts with behavior IDs, with its line.
 * Commented-out lines claim nothing. A Rust name claims only IDs whose prefix is in `prefixes`
 * (those some behaviors file defines), since `http_404_...` is an ordinary Rust test name.
 */
export function claimsInFile(source, file, prefixes = new Set()) {
  const text = source.replace(COMMENT_LINE, (line) => line.replace(/[^\n]/g, ' '))
  const claims = []
  const lineAt = (i) => text.slice(0, i).split('\n').length
  const claim = (ids, name, at) => {
    for (const id of ids) claims.push({ id, test: `${name.trim()} (line ${String(lineAt(at))})`, file })
  }
  const fromText = (re) => {
    for (const m of text.matchAll(re)) {
      const at = m.index + m[0].length
      const name = text.slice(at, at + 200).split(/['"`\n]/)[0] ?? ''
      claim([...(CLAIMED.exec(name)?.[0] ?? '').matchAll(ID)].map((x) => x[0]), name, at)
    }
  }
  if (file.endsWith('.rs')) {
    for (const m of text.matchAll(RUST_NAME)) {
      const name = m[1] ?? ''
      const lead = RUST_CLAIMED.exec(name)?.[0] ?? ''
      const found = [...lead.matchAll(/([a-z][a-z0-9]*)_(\d{3})/gi)].map((x) => ({ prefix: (x[1] ?? '').toUpperCase(), n: x[2] ?? '' }))
      if (found.length > 0 && found.every((f) => prefixes.has(f.prefix))) claim(found.map((f) => `${f.prefix}-${f.n}`), name, m.index)
    }
  } else if (/\.(?:sh|bash|bats)$/.test(file)) {
    fromText(SHELL_LABEL)
  } else {
    fromText(NAMED_CALL)
    if (/\.kts?$/.test(file)) fromText(KOTLIN_NAME)
  }
  return claims
}

/** Every claim in the repo's test files (REPO-060). */
export function readClaims(repoDir, defined = new Set()) {
  const prefixes = new Set([...defined].map((id) => id.replace(/-\d{3}$/, '')))
  return findTestFiles(repoDir).flatMap((f) => {
    let text
    try {
      text = readFileSync(join(repoDir, f), 'utf8')
    } catch {
      return [] // an unreadable or vanished file holds no tests the check can read
    }
    return claimsInFile(text, f, prefixes)
  })
}

/** The ID check of a repo's behaviors against its tests; undefined when the repo has no docs/behaviors (REPO-059). */
export function behaviorIdCheck(repoDir) {
  const dir = join(repoDir, BEHAVIORS_DIR)
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return undefined
  const defined = readDefinedIds(dir)
  return checkBehaviorIds(defined, readClaims(repoDir, defined))
}

/** CI: fails on a test naming an ID no behaviors file defines, in the repo the workflow checked out (REPO-102). */
function main() {
  const say = (s) => { process.stdout.write(`${s}\n`) }
  const check = behaviorIdCheck(process.cwd())
  if (check === undefined) { say(`no ${BEHAVIORS_DIR} here: nothing to check`); return }
  say(formatReport(check))
  if (check.unknown.length === 0) return
  say(`\n${String(check.unknown.length)} problem(s): define each ID as a bold list entry in a file in ${BEHAVIORS_DIR}, or rename the test to start with an ID that is defined, then push again.`)
  process.exitCode = 1
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main()
