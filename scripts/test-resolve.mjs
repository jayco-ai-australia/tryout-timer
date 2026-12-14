// `npm test` loads TypeScript straight from src/. Two things Node cannot do on its own:
//   - resolve an import with no extension ('./supabaseRead') or through the '@/' alias, as Next does;
//   - load TypeScript it can only strip, not transform (a constructor's `public readonly x`).
// So .ts files are compiled here with the project's own TypeScript (transpile only, no type check:
// `npm run build` does that), and a test can load a module that imports others (lib/operationTimes)
// instead of only the import-free ones. Test-only: the app never runs through it.
import { registerHooks, createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const ts = createRequire(import.meta.url)('typescript')
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')

registerHooks({
  resolve(specifier, context, next) {
    let base = null
    if (specifier.startsWith('@/')) base = path.join(SRC, specifier.slice(2))
    // Only imports made FROM TypeScript: a package's own require('./x') (CommonJS in
    // node_modules) must reach Node untouched, or it is handed a URL it cannot load.
    else if ((specifier.startsWith('./') || specifier.startsWith('../')) && /^file:.*\.tsx?$/.test(context.parentURL ?? ''))
      base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier)
    if (base && !path.extname(base)) {
      for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
        if (existsSync(candidate)) return next(pathToFileURL(candidate).href, context)
      }
    }
    if (base) return next(pathToFileURL(base).href, context)
    return next(specifier, context)
  },
  load(url, context, next) {
    if (!url.startsWith('file:') || !/\.tsx?$/.test(url)) return next(url, context)
    const file = fileURLToPath(url)
    const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
      fileName: file,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, verbatimModuleSyntax: false },
    })
    return { format: 'module', source: outputText, shortCircuit: true }
  },
})
