// Validate display resources and the delivered file set without a browser.
import { readFileSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const assert = (condition, message) => { if (!condition) throw new Error(message) }

for (const locale of ['en', 'zh']) {
  const data = JSON.parse(readFileSync(join(root, `locale/${locale}.json`), 'utf8'))
  assert(typeof data.meta?.title === 'string' && data.meta.title !== '', `${locale}: title`)
  assert(typeof data.meta?.description === 'string' && data.meta.description.length > 40, `${locale}: description`)
  assert(data.meta?.detail === 'docs/DETAIL.md', `${locale}: detail path`)
}
const detail = readFileSync(join(root, 'docs/DETAIL.md'), 'utf8').trim()
assert(/^!\[[^\]]+\]\(preview\.svg\)$/.test(detail), 'DETAIL.md must be exactly one image line')

for (const [file, limit] of [['icon.svg', 256 * 1024], ['docs/preview.svg', 5 * 1024 * 1024]]) {
  const bytes = statSync(join(root, file)).size
  assert(bytes > 0 && bytes < limit, `${file}: size ${bytes}`)
  const svg = readFileSync(join(root, file), 'utf8')
  assert(svg.includes('<svg') && svg.includes('viewBox='), `${file}: svg root`)
  for (const forbidden of ['<text', '<style', '<script', 'foreignObject', '<image', 'onload=']) {
    assert(!svg.includes(forbidden), `${file}: forbidden ${forbidden}`)
  }
}
const icon = readFileSync(join(root, 'icon.svg'), 'utf8')
assert(icon.includes('width="36"') && icon.includes('height="36"') && icon.includes('viewBox="0 0 36 36"'), 'icon dimensions')
const preview = readFileSync(join(root, 'docs/preview.svg'), 'utf8')
assert(preview.includes('width="640"') && preview.includes('height="300"') && preview.includes('viewBox="0 0 640 300"'), 'preview dimensions')

assert(existsSync(join(root, 'entry.js')), 'entry.js')
assert(existsSync(join(root, 'cordis.patch.yml')), 'patch')
assert(pkg.exports['./locale/*.json'] === './locale/*.json', 'locale export')
assert(pkg.exports['./icon'] === './icon.svg', 'icon export')
for (const entry of pkg.files) {
  assert(entry === 'docs' || existsSync(join(root, entry.replace('*', 'en'))), `files entry: ${entry}`)
}

console.log('display resources: ok')
