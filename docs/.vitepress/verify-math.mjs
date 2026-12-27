import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

function page(path) {
  return readFileSync(new URL('./dist/' + path + '.html', import.meta.url), 'utf8')
}

// Verify the production output, including Markdown parsing and Vue compilation.
const engine = page('03-0-engine-core')
assert.match(engine, /<math [^>]*>(?:(?!<\/math>).)*I_1 = 1\\text\{ day\}<\/annotation>/)
assert.doesNotMatch(engine, /class="katex-display"/)
for (const path of [
  'adr/0001-supermemo-sm2-algorithm',
  'adr/0006-phase-1-concurrency-resilience-and-storage-isolation'
]) {
  assert.match(page(path), /class="katex-display"><span class="katex">/, path)
}
