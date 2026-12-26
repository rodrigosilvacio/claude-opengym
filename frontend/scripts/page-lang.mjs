// The few words outside the bundle, in the language a build is made for (VITE_DEFAULT_LANG): the
// page's lang, its description, the manifest, and the message of a start that failed (index.html).
// Without a translation here the page stays in English. A text that has changed fails the build.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const DESCRIPTION = 'Personal gym & body weight tracker'
export const PAGES = {
  'pt-BR': {
    description: 'Registro de treinos e peso corporal',
    html: [
      ['<html lang="en">', '<html lang="pt-BR">'],
      [": 'en');", ": 'pt-BR');"],
      ['Reloading often helps. If it keeps happening, please send us this:', 'Recarregar costuma resolver. Se continuar acontecendo, envie isto para nós:'],
      ['No error, it just never finished loading.', 'Sem erro, só não terminou de carregar.'],
      ["r.textContent = 'Reload'", "r.textContent = 'Recarregar'"],
      ['openGym could not start on this browser.', 'O openGym não conseguiu abrir neste navegador.'],
      ['openGym is taking too long to start.', 'O openGym está demorando demais para abrir.'],
      ["'Could not load ' + (t.src || 'a script')", "'Não carregou: ' + (t.src || 'um script')"]
    ]
  }
}

export function pageHtml(html, lang) {
  const p = PAGES[lang]
  if (!p) return html
  for (const [from, to] of [[`content="${DESCRIPTION}"`, `content="${p.description}"`], ...p.html]) {
    if (!html.includes(from)) throw new Error('page-lang: index.html no longer has: ' + from)
    html = html.replaceAll(from, to)
  }
  return html
}

export function pageManifest(dir, lang) {
  const p = PAGES[lang], file = join(dir, 'manifest.json')
  if (!p || !existsSync(file)) return
  const m = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ ...m, lang, description: p.description }, null, 2) + '\n')
}
