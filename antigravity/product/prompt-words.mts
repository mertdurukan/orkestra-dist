// What the user's own words ask for in a turn: work, a question, a fault report, a settings change.
import {approvalWord} from './state.mts';
import {AUTOMATED} from './handoff.mts';

// A question turn ends with "?" and carries no explicit work request. A request counts only in a
// sentence that is not itself a question ("Bunu düzeltelim mi?" stays a question): an approval word,
// a Turkish "let's" form (-alım/-elim, not negative, not a think/look verb) or a write imperative.
const NOT_WORK = /^(diye|deye|bak|gör|düşün|konuş|tartış|anla|incele|bekle|sora|araştır|okuya|öğren|hesapla|kontrol)/;
const IMPERATIVES = new Set(['düzelt','ekle','kur','sil','uygula','güncelle','değiştir','başla','oluştur','kaldır','taşı',
  'düzeltin','ekleyin','uygulayın','güncelleyin','değiştirin','başlayın','oluşturun','kaldırın','fix','implement','add','update',
  'kaydet','yaz','çıkar','özetle','kaydedin','yazın','çıkarın','özetleyin','save','write']);
function workRequest(sentence: string) {
  if (approvalWord(sentence)) return true;
  const lower = sentence.toLocaleLowerCase('tr');
  if (/\b(let'?s|go ahead|do it)\b/.test(lower)) return true;
  return lower.split(/[^\p{L}]+/u).some(word => IMPERATIVES.has(word)
    || (/^\p{L}{2,}(y?alım|y?elim)$/u.test(word) && !/m[ae]y?(alım|elim)$/u.test(word) && !NOT_WORK.test(word)));
}
// A Turkish polite request is phrased as a question: an aorist or ability verb and the second-person
// question particle ("Bunu bir çıkarır mısın?", "yazabilir misiniz?"). A talk or think verb stays a
// question ("anlatır mısın?"), and so does the progressive ("yapıyor musun?"). Wrong deny, 27.11.2026.
const TALK = /^(anlat|açıkla|söyle|bil|hatırla|yorumla|değerlendir|öner|sor)/;
function politeRequest(sentence: string) {
  const words = sentence.toLocaleLowerCase('tr').split(/[^\p{L}]+/u).filter(Boolean);
  return words.some((word, at) => at > 0 && /^m[ıiuü]s[ıiuü]n([ıiuü]z)?$/u.test(word)
    && /^\p{L}{2,}([ae]bilir|[aeıiuü]?r)$/u.test(words[at - 1]) && !/yor$/u.test(words[at - 1])
    && !NOT_WORK.test(words[at - 1]) && !TALK.test(words[at - 1]));
}
const sentences = (prompt: string) => prompt.split(/(?<=[.!?\n])/).filter(part => part.trim());
export function isQuestion(prompt: unknown) {
  if (typeof prompt !== 'string' || !/\?\s*$/.test(prompt.trim())) return false;
  const parts = sentences(prompt);
  return !parts.filter(part => !/\?\s*$/.test(part.trim())).some(workRequest) && !parts.some(politeRequest);
}
// Root cause first (ADR-0381): the user's prompt reports a fault (a symptom, an error, "why").
// Stems with Turkish suffixes; "hatasız", "sorunsuz" are no report; "kök neden" is the noun "root cause".
// English words end at a word boundary: "Bugün" (today) is no "bug" (ADR-0407).
const PROBLEM = /(?<![\p{L}])(?:hata(?!s[ıi]z)|sorun(?!suz)|bozu[kl]|çalışm[ıi]yor|çalışmad[ıi]|çök|patl[aı]|takıl|olmuyor|olmad[ıi]|gelmiyor|açılmıyor|beklenmedik|(?<!kök\s+)neden|niye|(?:errors?|bugs?|fail(?:s|ed|ing|ure|ures)?|broken|crash(?:es|ed|ing)?|exceptions?|not working|doesn'?t work|why)(?![\p{L}]))/iu;
// A fault word in a hypothetical frame reports nothing (ADR-0407): "birisi sorun yaşadığında", "hata
// olursa", "sorun yaşanmaması için", "hataları önlemek", "çöktüğünde", "when the request fails",
// "error handling". A demonstrative ("bu hata olduğunda") keeps it a report about a known fault.
const OCCUR = '(?:yaşa|ol|çık|al|ver|oluş|gel|karşılaş)';
const WHEN = '(?:[dt][ıiuü]ğ[ıiuü](?:m[ıiuü]z|n[ıiuü]z|m)?n?d[ae]|[ıiuü]?nc[ae]|(?:[aeıiuü]?r|m[ae]z)?s[ae])(?![\\p{L}])';
const GENERIC = new RegExp([
  `(?<![\\p{L}])(?<!(?:^|[^\\p{L}])(?:bu|şu|o)\\s+)(?:hata|sorun)(?!y?s[ae])\\p{L}*\\s+(?:\\p{L}+\\s+)?(?:${OCCUR}\\p{L}*?(?:${WHEN}|m[ae]m[ae]s|m[ae]s[ıi]n(?![\\p{L}])|m[ae]y[ae]c[ae]k)|önle|engelle|önüne\\s+geç|kaçın|durumunda|halinde|yönetim)`,
  `(?<![\\p{L}])(?<!(?:^|[^\\p{L}])(?:bu|şu|o)\\s+)(?:çök|patla|takıl|çalışma)\\p{L}*?${WHEN}`,
  `\\b(?:when|if|whenever|in\\s+case)\\s+(?:\\S+\\s+){0,3}?(?:fails?|errors?|crash(?:es)?|breaks?)\\b`,
  `\\b(?:error|exception)[\\s-]+handling\\b|\\b(?:error|bug)[\\s-]free\\b|\\b(?:prevent|avoid|handl[ei])(?:ng)?\\s+(?:\\S+\\s+)?(?:bugs|errors|failures|crashes)\\b`,
].join('|'), 'giu');
export function problemReport(prompt: unknown) {
  return typeof prompt === 'string' && PROBLEM.test(prompt.replace(GENERIC, ' '));
}
// The lock guards the fix, not the user's notes: a turn whose request is to record or write up
// something ("Bunu hafızaya kaydedelim", "özet çıkarır mısın?") is no fault report when it asks for no
// fix, even if problems are its subject (wrong deny, 27.11.2026). A fix verb anywhere keeps the lock.
const RECORD = /(?<![\p{L}])(?:kaydet|kayded|hafıza|belgele|özetle|özet|raporla|listele|çıkar|not\s+al|yaz(?!ılım)|write\s+(?:up|down)|save|record|note\s+down|remember)/iu;
const FIX = /(?<![\p{L}])(?:düzelt|çöz|onar|gider|değiştir|güncelle|uygula|kaldır|sil|fix|repair|patch|resolve|change)/iu;
export function diagnosisTurn(prompt: unknown) {
  if (!problemReport(prompt)) return false;
  const text = prompt as string;
  if (FIX.test(text)) return true;
  return !sentences(text).some(part => RECORD.test(part) && (workRequest(part) || politeRequest(part)));
}
// The user explicitly asks for a settings change in this turn.
export function settingsRequest(prompt: unknown) {
  return typeof prompt === 'string' && /(^|[^\p{L}])(ayar|settings?|profil|izin|configur|yapılandır|workspace|proje\s+klasör)/iu.test(prompt);
}
// Messages the platform sends as a prompt without the user (a background task finished, another
// session wrote): they open a turn but carry no user decision.
// Claude Code puts <system-reminder> blocks (worktree path, linked sessions) before the user's words and
// may wrap a notification in one (ADR-0466).
const REMINDERS = /^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>)+\s*/;
const userWords = (prompt: string) => prompt.trim().replace(REMINDERS, '');
export const automated = (prompt: string) => AUTOMATED.test(prompt.trim().replace(/^<system-reminder>\s*(?=<)/, '')) || AUTOMATED.test(userWords(prompt));
