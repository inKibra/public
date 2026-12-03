export function scheduleFragmentScroll(fragment: string | undefined): void {
  if (!fragment || typeof document === 'undefined') return;

  let attempts = 0;
  const scroll = () => {
    const target =
      document.getElementById(fragment) ??
      document.getElementsByName(fragment)[0];
    if (target) {
      target.scrollIntoView();
      return;
    }
    attempts += 1;
    if (attempts < 4) requestAnimationFrame(scroll);
  };

  requestAnimationFrame(scroll);
}
