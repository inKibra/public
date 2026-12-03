import { describe, expect, test } from 'bun:test';
import { environmentFrameAddress, environmentRequestTarget } from './workspace';

// A package worker listens on a private port of the machine running
// Storybook. Whoever opens the catalog by hostname can't reach that port, so
// preview frames load through the catalog's own host.
describe('workspace preview frames', () => {
  const id = 'packages/inkibra/recordless.ui';
  const frame = environmentFrameAddress(id);

  test('a frame address is a path on the catalog host, not a worker origin', () => {
    expect(frame).toBe('/__sb/env/packages~inkibra~recordless.ui/');
    expect(URL.canParse(frame)).toBe(false);
    expect(
      new URL(frame, 'https://storybook.example.dev/?story=a').origin,
    ).toBe('https://storybook.example.dev');
  });

  test('requests under the mount go to that package without the mount', () => {
    expect(environmentRequestTarget(frame, null)).toEqual({
      slug: 'packages~inkibra~recordless.ui',
      path: '/',
    });
    expect(environmentRequestTarget(`${frame}__sb/iframe.html`, null)).toEqual({
      slug: 'packages~inkibra~recordless.ui',
      path: '/__sb/iframe.html',
    });
  });

  test('a root-path asset goes to the package whose frame asked for it', () => {
    expect(
      environmentRequestTarget(
        '/fonts/sans.woff2',
        `https://storybook.example.dev${frame}__sb/css/0.css`,
      ),
    ).toEqual({
      slug: 'packages~inkibra~recordless.ui',
      path: '/fonts/sans.woff2',
    });
  });

  test('other catalog requests are not sent to a package', () => {
    expect(environmentRequestTarget('/fonts/sans.woff2', null)).toBeUndefined();
    expect(
      environmentRequestTarget(
        '/missing',
        'https://storybook.example.dev/?story=a',
      ),
    ).toBeUndefined();
  });
});
