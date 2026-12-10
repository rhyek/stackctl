import { expect, test } from 'vitest';
import { pathnameOf } from './request-path';

test('takes the path of an origin-form or absolute-form target, without its query', () => {
  expect(pathnameOf('/docs?x=1')).toBe('/docs');
  expect(pathnameOf('/docs#top')).toBe('/docs');
  expect(pathnameOf('http://example.localhost/docs/x?y')).toBe('/docs/x');
  expect(pathnameOf(undefined)).toBe('/');
  expect(pathnameOf('*')).toBe('/');
});

test('never throws on a target that is no URL', () => {
  expect(pathnameOf('//[')).toBe('//[');
  expect(pathnameOf('http://[')).toBe('/');
});
