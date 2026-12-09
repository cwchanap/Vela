// Ruby/rt layout policy for the review card. WebKit cannot fragment rt across
// wrapped base lines the way Chromium does: a wrapped ruby keeps one rt box
// above the first base fragment (leaving the rest unannotated), and an
// unbreakable rt wider than the line overflows the card. rubyNeedsFallback
// detects those defective layouts after render so the page can swap in plain
// text plus a reading line. It stays DOM-pure and dependency-free.

export function rubyNeedsFallback(region: HTMLElement | null): boolean {
  const ruby = region?.querySelector('ruby');
  if (region == null || ruby == null) return false;

  // An unbreakable rt (or base) wider than the line forces the ruby run past
  // the container in WebKit.
  if (region.scrollWidth > region.clientWidth + 1) return true;

  const rt = ruby.querySelector('rt');
  const fragments = ruby.getClientRects().length;
  if (fragments === 0) return false;
  if (fragments > 1) {
    // Wrapped base: Chromium fragments rt alongside each base fragment, WebKit
    // keeps a single rt box above the first fragment.
    const rtFragments = rt?.getClientRects().length ?? 0;
    return rtFragments < fragments;
  }

  // Single base line: a very long breakable reading can still wrap into a
  // multi-line rt stack above the word in WebKit. Count the rt text's own
  // line boxes; more than one means the annotation is detached from the base.
  if (rt == null) return false;
  const range = document.createRange();
  // jsdom implements Range without getClientRects; there is no layout to
  // measure anyway, so treat it like the fragments === 0 case.
  if (typeof range.getClientRects !== 'function') return false;
  range.selectNodeContents(rt);
  return range.getClientRects().length > 1;
}
