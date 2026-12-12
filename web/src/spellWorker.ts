// Runs in a Web Worker (a background thread), so loading the 550 KB English
// dictionary and checking words never makes typing stutter.
//
// Messages in: { id, words: string[] }
// Messages out: { id, results: (string[] | null)[] }, null meaning the word
// is spelled correctly, otherwise up to three suggestions.
import nspell from 'nspell'

// dictionary-en ships Hunspell files (the format LibreOffice and Firefox use).
// Referenced with new URL(...) so the build copies them in with fingerprinted
// names, and browsers can cache them for good.
const affUrl = new URL('../../node_modules/dictionary-en/index.aff', import.meta.url)
const dicUrl = new URL('../../node_modules/dictionary-en/index.dic', import.meta.url)

let speller: Promise<ReturnType<typeof nspell>> | null = null

function load() {
  speller ??= Promise.all([fetch(affUrl).then((r) => r.text()), fetch(dicUrl).then((r) => r.text())]).then(
    ([aff, dic]) => nspell(aff, dic),
  )
  return speller
}

self.onmessage = async (event: MessageEvent<{ id: number; words: string[] }>) => {
  const { id, words } = event.data
  const spell = await load()
  const results = words.map((word) => {
    if (spell.correct(word)) return null
    // Suggestions are slow for long words; they are rarely useful there anyway.
    return word.length <= 20 ? spell.suggest(word).slice(0, 3) : []
  })
  self.postMessage({ id, results })
}
