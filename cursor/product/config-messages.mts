// Turkish wording of configuration errors for people (settings page, settings commands). The core
// keeps its English messages: tests, logs and hook reasons match on them. A message may carry the
// field after `: ` and the project in a trailing `[name]`; both are kept in the Turkish text.
import { EFFORTS, LIMIT_GATES } from './policy.mts';

const RULES = 'allow (izin ver), deny (engelle) ya da require_approval (onay iste)';
const TEXT: [RegExp, (detail: string, more: string) => string][] = [
  [/^invalid YAML 1\.2 configuration(?: \(line (\S+)\))?$/, line => `YAML yazım hatası${line ? ` (satır ${line})` : ''}. Girintileri (boşluk, sekme değil), "alan: değer" biçimini ve açılıp kapanmayan parantez ya da tırnakları kontrol et.`],
  [/^configuration too large$/, () => 'Dosya çok büyük (en fazla 1 MB).'],
  [/^invalid configuration mapping$/, () => 'Bir bölüm "alan: değer" satırlarından oluşmalı; boş bırakılmış ya da liste (- ile) olarak yazılmış bir bölüm var.'],
  [/^unknown or invalid setting: (.+)$/, key => `Tanınmayan alan: "${key}". Yazımını kontrol et; geçerli alanlar örnek dosyada ve platforms/docs/ayarlar.md'de.`],
  [/^unsupported config schema version$/, () => 'İlk satır "schema_version: 1" olmalı.'],
  [/^unsupported device schema$/, () => 'İlk satır "schema_version: 1" olmalı.'],
  [/^invalid identifier$/, () => 'Proje adı yalnız küçük harf, rakam, "-" ve "_" içerebilir, harf ya da rakamla başlamalı (en fazla 64 karakter).'],
  [/^invalid mode$/, () => 'mode yalnız control (önce plan ve onay) ya da monitor (sonuna kadar çalışır) olabilir.'],
  [/^invalid language$/, () => 'language yalnız tr ya da en olabilir.'],
  [/^invalid allowed models$/, () => 'allowed_models model adlarından oluşan bir liste olmalı, ör. [claude-opus-5-6].'],
  [/^invalid model setting: models\.([\w-]+)\.effort$/, platform => `models.${platform}.effort yalnız ${EFFORTS.join(', ')} olabilir.`],
  [/^invalid model setting: (.+)$/, key => `${key} bir model adı olmalı, ör. claude-opus-5-6.`],
  [/^invalid limit gate$/, () => `limits.enforce yalnız şunları içerebilir: ${LIMIT_GATES.join(', ')}.`],
  [/^invalid limit value$/, () => 'limits değerleri 0 ya da pozitif tam sayı olmalı (0 o sınırı kapatır).'],
  [/^invalid action rule: (\w+)\.actions\.(\w+)$/, (service, action) => `${service}.actions.${action} yalnız ${RULES} olabilir.`],
  [/^invalid action rule$/, () => `İşlem kuralı yalnız ${RULES} olabilir.`],
  [/^invalid branch patterns(?:: .+)?$/, () => 'allowed_push_branches dal adlarından bir liste olmalı, ör. [main, "feature/*"]; boş ad ve ".." olamaz.'],
  [/^invalid protected branches$/, () => 'protected_branches dal adlarından bir liste olmalı, ör. [main, dev]; boş ad, "*" ve ".." olamaz. [] hiçbir dalı korumaz.'],
  [/^invalid operation target: (.+)$/, key => `${key} boş olmayan bir metin olmalı.`],
  [/^invalid github repository$/, () => 'github.repository "sahip/depo" biçiminde olmalı, ör. mertdurukan/orkestra.'],
  [/^invalid Jira host$/, () => 'jira.site bir alan adı olmalı, ör. firma.atlassian.net (https:// ve / olmadan).'],
  [/^invalid Jira project key$/, () => 'jira.project_key büyük harfle başlamalı, yalnız büyük harf ve rakam içermeli, ör. CT.'],
  [/^workspace requires an absolute path$/, () => 'workspace tam bir klasör yolu olmalı, ör. C:\\Mert\\proje ya da /Users/ad/proje.'],
  [/^invalid credential reference$/, () => 'connections değerleri bir bağlantı adı olmalı (harf, rakam ve . _ : -); şifre buraya yazılmaz.'],
  [/^configuration and workspace must be separate$/, () => 'Ayar klasörü ile proje klasörü ayrı olmalı; biri ötekinin içinde olamaz.'],
  [/^unreadable location file: (.+)$/, file => `Ayar klasörünü gösteren dosya okunamadı: ${file}. Dosyayı silersen varsayılan klasöre dönülür.`],
  [/^location file needs an absolute root: (.+)$/, file => `${file} içindeki "root" tam bir klasör yolu olmalı.`],
  [/^removed setting: (.+)$/, key => `"${key}" bölümü kaldırıldı; yazılsa da yok sayılırdı, bu yüzden kaydedilmedi. Kaldırılan bölümler: local (ADR-0371), integration (ADR-0485: commit ve merge projenin kurallarına göre ajanın işi).`],
  [/^workspace folder required$/, () => 'Proje klasörünü yaz, ör. /Users/ad/proje ya da C:\\Mert\\proje.'],
  [/^workspace folder not found: (.+)$/, folder => `Klasör bu bilgisayarda yok: ${folder}. Yolu kontrol et.`],
  [/^project not in orchestrator\.yaml: (.+)$/, name => `"${name}" projesi Kurallar'da (orchestrator.yaml) tanımlı değil; önce orada ekle.`],
  [/^setting key must be PROJECT\.FIELD\[\.FIELD\]$/, () => 'Alan adı PROJE.ALAN biçiminde olmalı, ör. orkestra.github.actions.push.'],
  [/^setting not found: (.+)$/, key => `"${key}" ayarı yok; hiçbir şey silinmedi.`],
  [/^settings changed during import$/, () => 'İçe aktarma sırasında ayar dosyası değişti; yeniden dene.'],
  [/^settings import in progress$/, () => 'Başka bir içe aktarma sürüyor; bitince yeniden dene.'],
  [/^absolute USERPROFILE or HOME required$/, () => 'Kullanıcı klasörü bulunamadı (USERPROFILE ya da HOME).'],
];

export function turkish(message: string): string {
  const project = /^(.*) \[([^\]]+)\]$/.exec(message);
  const base = project ? project[1] : message;
  const where = project ? ` (proje: ${project[2]})` : '';
  for (const [pattern, text] of TEXT) {
    const match = pattern.exec(base);
    if (match) return text(match[1] ?? '', match[2] ?? '') + where;
  }
  return base + where;
}
