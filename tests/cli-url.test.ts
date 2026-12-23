import { it, expect } from 'vitest';
import { buildCliRequest } from '../src/cli/chute';

it('CLI는 CHUTE_URL 없이는 요청을 만들지 않는다', () => {
  expect(() => buildCliRequest(['agents'], {})).toThrow('CHUTE_URL required');
  expect(() => buildCliRequest(['agents'], { CHUTE_URL: '' })).toThrow('CHUTE_URL required');
});

it('CLI는 https 주소만 받는다', () => {
  expect(() => buildCliRequest(['agents'], { CHUTE_URL: 'http://chute.example' })).toThrow('HTTPS required');
  const req = buildCliRequest(['agents'], { CHUTE_URL: 'https://chute.example' });
  expect(new URL(req.url).origin).toBe('https://chute.example');
});
