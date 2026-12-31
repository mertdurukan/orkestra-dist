# Başka bir cihaza taşı

Karar defterleri, kişisel tercihler, Claude Code ayarları (`settings.json`,
`CLAUDE.md`, `agents/`, `rules/`, `skills/`) ve Orkestra politikası kendi özel
GitHub deponuzla eşitlenir (ADR-0503), devir belgeleri de (ADR-0505). Kimlik bilgileri, `device.yaml`, sohbet
geçmişi ve oturumlar depoya gitmez; gizli bilgi içeren dosya eşitlemeyi durdurur.
Bağlandıktan sonra eşitleme kendiliğinden çalışır: her oturum başında ve her
`decision add` sonrasında arka planda. Elle: `orkestra sync`.

Ayar klasörü kaybolduysa ya da eşitlenen dosyaların en az yarısı birden silindiyse eşitleme durur
(ADR-0596); `orkestra doctor` nedeni gösterir. `orkestra sync --deletions restore` dosyaları depodan
geri getirir, `--deletions send` silmeyi öbür cihazlara gönderir. Başka cihazdan gelen silme önce
`sync-backup/` altına kopyalanır.

Aynı satır iki cihazda da değiştiyse eşitleme çakışmayla durur (ADR-0604). `orkestra sync --conflicts local`
bu cihazdakini, `--conflicts repository` depodakini tutar; ikincisinde yerel dosya önce `sync-backup/` altına
kopyalanır.

## Tek satır (ADR-0504)

İlk cihazda da yeni cihazda da aynı satır. Eksik araçları (`node` 24+, `git`,
`gh`; macOS'ta Homebrew, Windows'ta winget ile) ve Claude Code'u kurar, GitHub
girişi için tarayıcıyı açar, Orkestra eklentisini kurar ve `orkestra setup`
çalıştırır. `setup` eşitleme deposunu GitHub girişinizin kullanıcısından bulur
(`KULLANICI/orkestra-ayarlar`; yoksa özel olarak açar), ayarları çeker, eski
cihazdaki klasörleri ev klasörünüzde aynı göreli yolda bulup eşler
(`C:\Mert\x` → `~/Mert/x`) ve `orkestra` komutunu yazar. Size kalanlar:
tarayıcıda GitHub onayı, Claude Code'a giriş ve `setup`'ın sonunda listelenenler.

macOS (Terminal):

```zsh
curl -fsSL https://raw.githubusercontent.com/mertdurukan/orkestra-dist/main/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/mertdurukan/orkestra-dist/main/install.ps1 | iex
```

macOS'ta Homebrew yoksa betik kurulum komutunu yazıp durur (yönetici parolası
ister); onu çalıştırıp satırı yeniden çalıştırın.

## Sohbeti öbür cihazda sürdürmek (ADR-0505)

Devir belgeleri de eşitlenir (son 30 gün). Öbür cihazda aynı proje klasöründe
yeni sohbet açın ve `/devam` yazın: o klasörün en yeni devri
devralınır; Claude önce kısa bir özet verir (iş nerede, kararlar, son
yapılanlar, açık kalanlar), sonra kaldığı yerden sürer. Varsa öteki devirler
anahtarlarıyla listelenir. Belirli bir devir için
`Devir anahtarı: <anahtar>` satırını yapıştırın. Bekleyenleri
`orkestra doctor` `devirler` satırında gösterir. Devirden sonra eski cihazda
eşitleme bir oturum açılınca kendiliğinden olur; hemen göndermek için
`orkestra sync`.

## Denetim ve onarım

`orkestra doctor` taşınma durumunu gösterir: `eşitleme deposu`, `eşitleme`
(depoya gitmemiş defter ve Claude ayarı sayısı, son hata), `yol eşlemesi`
(bu cihazda karşılığı olmayan defter klasörleri, bilgi olarak; klasörü olmayan eşlemeler),
`proje klasörleri` (bu cihazda klasörü bilinmeyen profil), `github girişi` ve
`github hesabı` (depo etkin hesapta mı, başka hesapta ikinci depo var mı; ADR-0506).
`orkestra doctor` ve ayar sayfası eksikleri kendisi tamamlar: bağlı değilse ve depo varsa
bağlar, gönderilmemişi gönderir, bulunabilen yolları eşler, klasörü olmayan
eşlemeyi siler, projelerin tek klonunu `device.yaml`'a yazar.

`gh`'de birden çok hesap girişliyse kurulum yeni depo açmaz; depo etkin olmayan
hesaptaysa `gh auth switch -u HESAP` ister. Başka bir depoya geçmek için
`orkestra setup --from URL` yeter: eski klon `sync-backup/` altına alınır.

## Elle

Bulunamayan bir klasörü eşlemek ya da başka bir depo kullanmak için:

```zsh
orkestra setup --from https://github.com/KULLANICI/orkestra-ayarlar.git --map "C:/Mert=$HOME/Mert"
```

Eşleme hedefi bu cihazda olmalıdır; `--map "FROM="` eşlemeyi siler.

Projeleri klonlayın. `device.yaml` cihaza aittir ve taşınmaz; kurulum, Claude
Code'da açılmış tek klonu kendisi yazar. Birden çok klon varsa:
`orkestra setup --workspace "PROJE=KLASOR"`. Kimlik kasası (`wincred:`) yalnız Windows'tadır; macOS'ta
bağlantı değerleri taşınmaz.

## Yalnız politika

Eşitleme deposu olmadan yalnız `orchestrator.yaml` politikasını taşımak için
paket kökünden:

```powershell
node launcher.mjs --surface cli settings-export "C:/secilen/orkestra.yaml"
node launcher.mjs --surface cli settings-import "C:/secilen/orkestra.yaml" --apply
```
