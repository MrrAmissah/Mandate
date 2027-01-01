import test from 'node:test';
import assert from 'node:assert/strict';
import { actionContext, sameContext } from '../src/domain/action-context.js';

test('reviewed context has stable object ordering and enforces exact values', () => {
  assert.equal(sameContext(undefined, {}), true);
  assert.equal(sameContext({ a: 2, b: true }, { b: true, a: 2 }), true);
  assert.equal(sameContext({ a: 2 }, { a: '2' }), false);
  assert.equal(sameContext({ a: [1,2] }, { a: [2,1] }), false);
  assert.equal(sameContext({ a: 2 }, { a: 2, b: null }), false);
  const initial = { props: ['a'] };
  const reviewed = actionContext(initial);
  initial.props[0] = 'b';
  assert.equal(reviewed.props[0], 'a');
});

test('context has a bounded canonical form with unambiguous JSON values', () => {
  const exact = { a: 'x'.repeat(8184) };
  assert.deepEqual(actionContext(exact), exact);
  const nested = { n: [[[[[[[1]]]]]]] };
  assert.deepEqual(actionContext(nested), nested);
  for (const context of [null, [], { nested }, { x: Infinity }, { x: '\u0000' }, { x: '\ud800' },
    { x: 3.14 }, { x: 2 ** 53 }, { a: 'x'.repeat(8185) }]) {
    assert.throws(() => actionContext(context), { code: 'INVALID_REQUEST' });
  }
});
