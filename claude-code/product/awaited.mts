// What a final answer leaves to the user (ADR-0411): the status band's rule (ADR-0391), shared with the
// turn-end integration, which takes work onto its target only when the answer leaves nothing open.

// ---- shared: awaited (ADR-0411) ----
// The same block is in `awaited.mts` (the turn-end integration reads it) and in the desktop mod's
// `register.ts` (the status band); hooks.test keeps the two copies identical. Change both or neither.
// Phrases that hand the user a step, an approval or a decision (Turkish and English).
const ASKS = [
  /\bsenden\b(?!\s+(önce|sonra))/iu, /\bsenin yapman\b/iu, /\byapman gerek(?!m[eiı])/iu, /\bonay\p{L}*\s+(bekl|ver|gerek(?!m[eiı]))/iu,
  /\bkarar\p{L}*\s+(senin|sende|bekl)/iu, /\bsen(in)?\s+(karar|seçim|onay)\p{L}*/iu, /\b(bekliyorum|bekleniyor)\b/iu,
  // The formal "siz" forms (live 29.11.2026: "Giriş adımı size kalıyor" showed archivable).
  /\bsizden\b(?!\s+(önce|sonra))/iu, /\b(sana|size)\s+kal\p{L}*/iu, /\byapmanız gerek(?!m[eiı])/iu,
  /\bkarar\p{L}*\s+(sizin|sizde)/iu, /\bsizin\s+(karar|seçim|onay)\p{L}*/iu,
  /\byou('ll| will)? need to\b/i, /\byou have to\b/i, /\b(steps?|actions?) (required|for you|left to you|on your (side|end))\b/i,
  /\b(waiting|awaiting) (for )?(you|your)\b/i, /\byour (approval|decision|confirmation|go-ahead|call)\b/i,
  /\b(up|over) to you\b/i, /\bon your (side|end)\b/i, /\byazman yeterli\b/iu,
  // Live 29.11.2026: "Yapıştırmadan önce senin teyidin gerekenler" and "izin vermen gerekiyor" showed archivable.
  /\b(teyid|teyit)\p{L}*\s+gerek(?!m[eiı])/iu, /\p{L}(m[ae]n|m[ae]n[ıi]z)\s+gerek(?!m[eiı])/iu,
  // An offer awaits its yes (live 30.11.2026: "İstersen bu iki kontrolü şimdi yapayım." showed archivable).
  /(?<!\p{L})[İIiı]sterse(n|niz)(?!\p{L})/u, /(?<!\p{L})[İIiı]ster mis(in|iniz)(?!\p{L})/u, /\p{L}(ayım|eyim)\s+m[ıi](?!\p{L})/iu,
  /\b(shall|should) I\b/i, /\b(want|would you like) me to\b/i,
]
// An option line marked as the recommendation ("Önerim:", "(önerilen)", "Recommended").
const RECOMMEND = /(?<!\p{L})(önerim|önerilen|tavsiyem)(?!\p{L})\s*[:)*]|\(\s*recommended\s*\)|\brecommended\s*:|\brecommendation\s*:/iu

// The header of the user's steps block: `**Senden:**`, `Senden:`, `### Your part:`.
const SENDEN = /^[\s>#*_-]*(senden|your part)[\s*_]*:[\s*_]*/iu

const plain = (line: string) => line.replace(/^[\s>#*_-]*(\d+[.)]\s*)?/, '').replace(/[\s*_:.]*$/, '').replace(/[*_]/g, '').slice(0, 80)

// What the answer leaves to the user, or null. A last line `Açık: <what is awaited>` counts; the rules
// no longer ask for it (the band already shows the state). An answer that ends with the user's steps,
// approval or decision counts too: its closing two paragraphs (code left out) are read for those phrases, and a last line
// that asks a question awaits its answer. Live 27.11.2026: "Senden iki adım: 1. … 2. …" with no
// `Açık:` line showed the chat archivable.
function awaited(answer: string): string | null {
  const lines = answer.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '').trim().split('\n')
  const open = /^[\s>*_]*Açık:[\s*_]*(.+?)[\s*_.]*$/.exec(lines.at(-1) ?? '')
  if (open) return open[1].slice(0, 80)
  // The rules' closing block (KURALLAR.md 4, ADR-0428): a `Senden:` (English replies: `Your part:`) line,
  // then the user's steps. It awaits them wherever it stands; the label is its first step.
  const block = lines.findLastIndex(line => SENDEN.test(line))
  if (block >= 0) return plain([lines[block].replace(SENDEN, ''), ...lines.slice(block + 1)].find(line => plain(line)) ?? '') || 'senden adım bekliyor'
  // The rules' decision format: numbered options, one of them (or a line after them) marking the
  // recommendation. It awaits a choice wherever it stands. Live 27.11.2026 the options sat above an
  // out-of-scope note, outside the closing paragraphs, and the band said archivable. The line after the
  // options may name the option by number ("Önerim 1: …", "Recommendation (2): …"); live 27.11.2026 the
  // number before the colon hid it and the band said archivable. Bulleted options count once one
  // bullet marks the recommendation (live 29.11.2026: "- **Tarayıcı (önerim):** …" showed archivable).
  const bullets = lines.filter(line => /^\s{0,1}[-*•]\s/.test(line))
  if (bullets.length >= 2 && bullets.some(line => RECOMMEND.test(line))) return 'karar bekliyor'
  const first = lines.findIndex(line => /^\s{0,1}1[.)]\s/.test(line))
  const options = first < 0 ? [] : lines.slice(first).filter(line => /^\s{0,1}\d+[.)]\s/.test(line))
  if (options.length >= 2 && (options.some(line => RECOMMEND.test(line))
    || lines.slice(first).some(line => /^[\s>*_]*(önerim|recommendation)\p{L}*[\s*_]*(\(?\s*\d+\s*[.)]?[\s*_]*)?:/iu.test(line)))) return 'karar bekliyor'
  const tail = lines.join('\n').split(/\n\s*\n/).slice(-2).join('\n').split('\n').filter(line => line.trim())
  const ask = tail.find(line => ASKS.some(re => re.test(line)))
  if (ask) return plain(ask) || 'yanıt senden adım bekliyor'
  const last = tail.at(-1) ?? ''
  return /\?[\s*_]*$/.test(last) ? plain(last) || 'yanıt cevap bekliyor' : null
}
// ---- end shared: awaited ----

export {awaited, SENDEN};
