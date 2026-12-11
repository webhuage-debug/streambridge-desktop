'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { releasePage, toUpdateInfo } = require('../src/updates.cjs');

const release = (tag, extra) => ({ tag_name: tag, draft: false, prerelease: false, ...extra });

test('version checks compare numeric components, rejecting drafts, prereleases and invalid tags', () => {
  assert.equal(toUpdateInfo('0.3.2', release('v0.10.0')).status, 'available');
  assert.equal(toUpdateInfo('0.3.2', release('v0.3.2')).status, 'current');
  assert.equal(toUpdateInfo('0.3.2', release('v0.3.1')).status, 'current');
  assert.equal(toUpdateInfo('0.3.2', release('v1.0.0', { draft: true })).status, 'unavailable');
  assert.equal(toUpdateInfo('0.3.2', release('v1.0.0-beta.1', { prerelease: true })).status, 'unavailable');
  assert.equal(toUpdateInfo('0.3.2', release('v1.0.0\n')).status, 'unavailable');
});

test('release buttons accept only version tags on the project repository', () => {
  const base = 'https://github.com/webhuage-debug/streambridge-desktop/releases';
  assert.equal(releasePage(), base);
  assert.equal(releasePage('https://example.invalid'), base);
  assert.equal(releasePage('v0.4.0'), base + '/tag/v0.4.0');
});
