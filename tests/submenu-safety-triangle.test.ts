import assert from 'node:assert/strict';
import test from 'node:test';
import { isPointInSafetyTriangle } from '../src/renderer/app/submenu-safety-triangle';

test('isPointInSafetyTriangle keeps submenu open along diagonal trajectory toward submenu edge', () => {
  const departure = { x: 180, y: 100 };
  const subTop = { x: 220, y: 60 };
  const subBottom = { x: 220, y: 200 };

  // Point on direct diagonal toward lower submenu item stays inside the triangle.
  assert.equal(isPointInSafetyTriangle({ x: 200, y: 130 }, departure, subTop, subBottom), true);
  // Point on direct diagonal toward upper submenu item stays inside the triangle.
  assert.equal(isPointInSafetyTriangle({ x: 205, y: 85 }, departure, subTop, subBottom), true);
  // Point moving straight down onto a sibling item outside the triangle exits cleanly.
  assert.equal(isPointInSafetyTriangle({ x: 180, y: 145 }, departure, subTop, subBottom), false);
  // Point moving backward away from submenu exits cleanly.
  assert.equal(isPointInSafetyTriangle({ x: 150, y: 100 }, departure, subTop, subBottom), false);
});

test('isPointInSafetyTriangle works symmetrically when submenu flips to the left side', () => {
  const departure = { x: 220, y: 100 };
  const subTop = { x: 180, y: 60 };
  const subBottom = { x: 180, y: 200 };

  assert.equal(isPointInSafetyTriangle({ x: 195, y: 135 }, departure, subTop, subBottom), true);
  assert.equal(isPointInSafetyTriangle({ x: 220, y: 160 }, departure, subTop, subBottom), false);
});
