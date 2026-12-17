import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { catalog, render } from './catalog.mjs';

test('the directory and previews cover each repository once', () => {
  assert.equal(readFileSync('README.md', 'utf8'), render(catalog));
  assert.throws(() => render([...catalog, catalog[0]]));
  assert.throws(() => render(catalog.slice(1)));
  const titles = new Set();
  for (const { repo, title, guide, topics, description } of catalog) {
    assert.match(repo, /^[a-z0-9-]+$/);
    assert.match(guide, /^[a-z0-9-]+(#[a-z0-9-]+)?$/);
    assert.ok(!titles.has(title) && title.length > 0);
    titles.add(title);
    assert.ok(description.length > 0 && description.length <= 350);
    assert.ok(topics.length > 0 && topics.length <= 20);
    assert.equal(topics.length, new Set(topics).size);
    for (const topic of topics) assert.match(topic, /^[a-z0-9][a-z0-9-]{0,49}$/);
    const image = readFileSync('previews/' + repo + '.png');
    assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(image.readUInt32BE(16), 320);
    assert.equal(image.readUInt32BE(20), 192);
  }
});
