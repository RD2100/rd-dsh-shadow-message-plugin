import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'

const shim = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'define-tool-shim.mjs')).href

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/dsh-tools') return { url: shim, shortCircuit: true }
  return nextResolve(specifier, context)
}
