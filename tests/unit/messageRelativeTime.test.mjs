import assert from 'node:assert/strict';
import test from 'node:test';
import { relativeMessageTime } from '../../cli/server/webchat/messageToolbar.js';

test('message age uses whole elapsed units and advances without resetting the send time', () => {
    const sent = 1700000000000;
    for (const [seconds, expected] of [[-5, 'just now'], [0, 'just now'], [59, 'just now'],
        [60, '1 minute ago'], [120, '2 minutes ago'], [3600, '1 hour ago'],
        [86400, '1 day ago'], [2592000, '1 month ago'], [31536000, '1 year ago']]) {
        assert.equal(relativeMessageTime(sent, sent + seconds * 1000), expected);
    }
});
