/**
 * The file name a downloaded lesson document gets — LIV-09 / S2-15.
 *
 * The PDF support used to download under its storage object name, an internal
 * code that tells the learner nothing. It is now named after the lesson it
 * belongs to.
 *
 * Safe on every system: path separators, characters Windows forbids, control
 * characters, emoji and punctuation are dropped; words are joined by hyphens.
 * Letters keep their accents, because Storage sends the name both as
 * `filename` and as an RFC 5987 `filename*` in UTF-8, which every current
 * browser honours. Dependency-free and pure, so it can be tested alone.
 */
const MAX_BASE_LENGTH = 80
const FALLBACK = 'support-xp-client-academy'

export function pdfDownloadName(title: string | null | undefined): string {
  const base = (title ?? '')
    .normalize('NFC')
    .toLocaleLowerCase('fr-FR')
    // Anything that is not a letter or a digit separates words: spaces,
    // apostrophes, slashes, colons, quotes, emoji, « », &…
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_BASE_LENGTH)
    .replace(/-+$/g, '')

  return `${base || FALLBACK}.pdf`
}
