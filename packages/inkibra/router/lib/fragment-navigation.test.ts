import { afterEach, describe, expect, mock, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { scheduleFragmentScroll } from './fragment-navigation';
import { appendRouterFragment, brandRouterHref } from './router-href';

afterEach(async () => {
  await GlobalRegistrator.unregister().catch(() => undefined);
});

describe('fragment navigation', () => {
  test('scrolls to raw DOM ids after the route commits', () => {
    GlobalRegistrator.register({ url: 'https://example.com/page' });
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };

    for (const id of ['chapter', 'chapter one', 'progress%done']) {
      document.body.innerHTML = `<section id="${id}"></section>`;
      const target = document.getElementById(id);
      if (!target) throw new Error('Fragment target did not render');
      const scrollIntoView = mock(() => undefined);
      target.scrollIntoView = scrollIntoView;

      scheduleFragmentScroll(id);

      expect(scrollIntoView).toHaveBeenCalledTimes(1);
    }
  });

  test('encodes a raw fragment exactly once for the URL', () => {
    expect(
      appendRouterFragment(brandRouterHref('/page'), 'chapter one%complete'),
    ).toBe('/page#chapter%20one%25complete');
  });
});
