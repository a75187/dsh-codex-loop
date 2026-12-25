import assert from 'node:assert/strict'
import test from 'node:test'
import { Config } from '../lib/config.js'
import { plainConfig } from '../lib/util.js'

test('review.maxRounds defaults to 3 and accepts positive integers', () => {
  assert.equal(plainConfig(Config({})).review.maxRounds, 3)
  for (const value of [1, 2, 17, 1000000]) {
    assert.equal(plainConfig(Config({ review: { maxRounds: value } })).review.maxRounds, value)
  }
})

test('review.maxRounds rejects zero, negatives, fractions and non-numbers', () => {
  for (const value of [0, -1, 1.5, NaN, Infinity, '1']) {
    assert.throws(() => Config({ review: { maxRounds: value } }))
  }
})

