import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { transformWithOxc } from 'vite'

const EXTENSIONS = ['.ts', '.tsx', '/index.ts', '/index.tsx', '.js', '.mjs']

export async function resolve(specifier, context, nextResolve) {
  if (
    (specifier.startsWith('./') || specifier.startsWith('../')) &&
    context.parentURL &&
    context.parentURL.startsWith('file:')
  ) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL))
    const basePath = path.resolve(parentDir, specifier)
    if (!fs.existsSync(basePath) || fs.statSync(basePath).isDirectory()) {
      for (const ext of EXTENSIONS) {
        const candidate = basePath + ext
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return {
            shortCircuit: true,
            url: pathToFileURL(candidate).href,
          }
        }
      }
    }
  }
  return nextResolve(specifier, context)
}

export async function load(url, context, nextLoad) {
  if (url.startsWith('file:') && (url.endsWith('.ts') || url.endsWith('.tsx'))) {
    const filePath = fileURLToPath(url)
    const raw = fs.readFileSync(filePath, 'utf8')
    const transformed = await transformWithOxc(raw, filePath, {
      jsx: { runtime: 'automatic' },
    })
    return {
      format: 'module',
      shortCircuit: true,
      source: transformed.code,
    }
  }
  return nextLoad(url, context)
}
