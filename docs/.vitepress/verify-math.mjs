import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createMarkdownRenderer, resolveConfig } from 'vitepress'
import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'

function page(path) {
  return readFileSync(new URL('./dist/' + path + '.html', import.meta.url), 'utf8')
}

// Verify the production output, including Markdown parsing and Vue compilation.
const engine = page('03-0-engine-core')
assert.ok(engine.includes('>I_1 = 1\\text{ day}</annotation>'), 'SM-2 interval equation')
for (const path of [
  'adr/0001-supermemo-sm2-algorithm',
  'adr/0006-phase-1-concurrency-resilience-and-storage-isolation'
]) {
  assert.ok(page(path).includes('class="katex-display"'), path)
}

// Exercise edge cases through the site's Markdown and Vue renderers without publishing fixtures.
const root = fileURLToPath(new URL('../', import.meta.url))
const { markdown } = await resolveConfig(root, 'build')
const md = await createMarkdownRenderer(root, markdown)

for (const source of ['a $HOME and `$PATH` b', 'a $HOME and ``$PATH`` b']) {
  assert.equal(md.renderInline(source), 'a $HOME and <code>$PATH</code> b')
}

for (const tex of ['\\text{{a b}}', '\\frac{{a}}{{b}}', '\\text{a`b}']) {
  for (const delimiter of ['$', '$$']) {
    const template = md.renderInline(delimiter + tex + delimiter)
    const html = await renderToString(createSSRApp({ template }))
    assert.ok(html.includes('>' + tex + '</annotation>'), tex)
    assert.equal(html.includes('class="katex-display"'), delimiter === '$$')
  }
}
