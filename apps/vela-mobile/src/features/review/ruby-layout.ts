// Ruby/rt layout policy for the review card. WebKit cannot fragment rt across
// wrapped base lines the way Chromium does: a wrapped ruby keeps one rt box
// above the first base fragment (leaving the rest unannotated), and an
// unbreakable rt wider than the line overflows the card. rubyNeedsFallback
// detects those defective layouts after render so the page can swap in plain
// text plus a reading line. exceedsInlineRubyLimits covers text too long for
// ruby on any viewport. Both stay DOM-pure so the WebKit check script can run
// rubyNeedsFallback inside a real browser page.

// Beyond these lengths a ruby run cannot fit on one line even at the widest
// card (~632px of content): 20 CJK chars at text-h4 exceed it, and 40
// half-size rt chars do too.
export const REVIEW_RUBY_MAX_BASE_CHARS = 20;
export const REVIEW_RUBY_MAX_READING_CHARS = 40;

export function exceedsInlineRubyLimits(word: string, reading: string | null | undefined): boolean {
  return (
    Array.from(word).length > REVIEW_RUBY_MAX_BASE_CHARS ||
    (reading != null && Array.from(reading).length > REVIEW_RUBY_MAX_READING_CHARS)
  );
}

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
