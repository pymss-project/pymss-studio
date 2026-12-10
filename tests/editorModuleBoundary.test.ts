import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { parse } from 'vue/compiler-sfc'

const src = fileURLToPath(new URL('../src/', import.meta.url))
const editor = 'features/editor'
const publicModules = new Set([editor, editor + '/index', editor + '/bootstrap'])

function* externalSources(dir = ''): Generator<string> {
  for (const entry of readdirSync(path.join(src, dir), { withFileTypes: true })) {
    const file = path.posix.join(dir, entry.name)
    if (file === editor) continue
    if (entry.isDirectory()) yield* externalSources(file)
    else if (/\.(ts|js|vue)$/.test(file)) yield file
  }
}

function resolveImport(file: string, specifier: string) {
  const [name] = specifier.split(/[?#]/)
  if (name.startsWith('@/')) return path.posix.normalize(name.slice(2))
  if (name.startsWith('.')) return path.posix.join(path.posix.dirname(file), name)
}

test('production sources use the public editor entry points', () => {
  const violations: string[] = []
  for (const file of externalSources()) {
    function inspect(specifier: string, dynamic = false) {
      const target = resolveImport(file, specifier)?.replace(/\.[tj]s$/, '')
      if (!target || publicModules.has(target)) return
      // The editor page must stay lazily loaded.
      if (dynamic && target === editor + '/EditorView.vue') return
      if (target.startsWith(editor + '/')) {
        violations.push(file + ' -> ' + specifier)
      }
    }

    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) inspect(node.moduleSpecifier.text)
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const [argument] = node.arguments
        if (argument && ts.isStringLiteralLike(argument)) inspect(argument.text, true)
      }
      ts.forEachChild(node, visit)
    }

    const source = readFileSync(path.join(src, file), 'utf8')
    if (file.endsWith('.vue')) {
      const { descriptor } = parse(source, { filename: file })
      for (const script of [descriptor.script, descriptor.scriptSetup]) {
        if (script) visit(ts.createSourceFile(file, script.content, ts.ScriptTarget.Latest))
      }
    } else {
      visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest))
    }
  }
  assert.deepEqual(violations, [], `Import the editor through @/features/editor or @/features/editor/bootstrap:\n${violations.join('\n')}`)
})

test('editor entry points contain only re-exports', () => {
  for (const entry of ['index.ts', 'bootstrap.ts']) {
    const file = editor + '/' + entry
    const source = ts.createSourceFile(file, readFileSync(path.join(src, file), 'utf8'), ts.ScriptTarget.Latest)
    assert.ok(source.statements.length > 0, file)
    for (const statement of source.statements) {
      assert.ok(ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier),
        file + ': ' + statement.getText(source))
    }
  }
})
