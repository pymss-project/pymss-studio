import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  clampResultDetailPage, firstResultMatch, resultDetailItems, resultDetailPage,
} from '../src/features/tasks/resultDetails.ts'

function batch(count: number) {
  return {
    id: 'job', model: 'Model A', output: 'D:/mix',
    items: Array.from({ length: count }, (_, i) => ({
      id: `task-${i}`, input: `C:\\source\\Song-${i}.wav`, output: `D:/mix/${i}`,
      outputs: [{ stem: `Voice-${i}`, path: `D:/mix/${i}/Audio.wav` }],
    })),
  }
}

test('2,000 files stay in original order, with 25 details per page', () => {
  const { items } = batch(2000)
  assert.equal(resultDetailPage(24), 1)
  assert.equal(resultDetailPage(25), 2)
  assert.equal(resultDetailPage(1999), 80)
  assert.equal(resultDetailItems(items, 1).length, 25)
  assert.equal(resultDetailItems(items, 80)[0], items[1975])
  assert.equal(items.length, 2000)
})

test('deletion clamps the last page and keeps pages still in range', () => {
  const { items } = batch(51)
  assert.deepEqual(resultDetailItems(items, 3), [items[50]])
  items.pop()
  assert.equal(clampResultDetailPage(3, items.length), 2)
  assert.equal(clampResultDetailPage(2, items.length), 2)
  assert.equal(clampResultDetailPage(2, 25), 1)
  assert.equal(clampResultDetailPage(2, 0), 1)
})

test('search locates the first matching file across inputs, output directories, stems and paths', () => {
  const group = batch(80)
  for (const keyword of ['song-51.wav', 'd:/mix/51', 'voice-51', '51/audio.wav']) {
    const index = firstResultMatch(group, keyword)
    assert.equal(index, 51)
    assert.equal(resultDetailPage(index), 3)
  }
  group.items[26].outputs[0].stem = 'Voice-51'
  assert.equal(firstResultMatch(group, 'voice-51'), 26)
  assert.equal(firstResultMatch(group, 'source'), -1)
})

test('matching the whole job does not highlight its first file', () => {
  const group = batch(80)
  for (const keyword of ['', 'job', 'model a', 'd:/mix', 'job model a d:/mix']) {
    assert.equal(firstResultMatch(group, keyword), null)
  }
  assert.equal(firstResultMatch(group, 'song-0.wav'), 0)
})

test('phrases retain the original field boundaries and locate the file where the match starts', () => {
  const group = batch(51)
  assert.equal(firstResultMatch(group, 'song-49.wav song-50.wav'), 49)
  assert.equal(firstResultMatch(group, 'song-50.wav d:/mix/0'), 50)
  assert.equal(firstResultMatch(group, 'voice-50 d:/mix/0/audio.wav'), 50)
  assert.equal(firstResultMatch(group, 'voice-50 missing'), -1)
})

test('detail controls stay inside the collapse, apart from bulk actions and the outer pager', () => {
  const view = readFileSync(new URL('../src/views/ResultsView.vue', import.meta.url), 'utf8')
  const details = view.slice(view.indexOf('<n-collapse-transition'), view.indexOf('</n-collapse-transition>'))
  assert.match(details, /@click\.stop @pointerdown\.stop/)
  assert.match(details, /detailPages\.set\(item.id, \$event\)/)
  assert.match(details, /resultDetailItems\(item.items, detailPage\(item\)\)/)
  assert.match(details, /:title="result.id"/)
  assert.match(details, /openInEditor\(result\)/)
  assert.match(details, /task.revealPath\(result.outputs\[0\]\?\.path \|\| result.output\)/)
  assert.match(view, /groups.flatMap\(groupTaskIds\)/)
  assert.match(view, /:item-count="filteredResults.length"/)
})
