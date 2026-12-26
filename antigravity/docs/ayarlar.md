# Ayarlar

İlk kurulumda paket kökünden `node launcher.mjs --surface cli init`
çalıştırın. Ayarlar kullanıcı klasöründeki
`.orkestra/config/orchestrator.yaml` dosyasında saklanır
(Windows `%USERPROFILE%`, macOS ve Linux `~`). `settings` tam konumu gösterir.

**Ayar sayfası.** Kurulumdan sonraki ilk oturumda masaüstüne `Orkestra Ayarları`
kısayolu konur (Windows `.cmd`, macOS `.command`, Linux `.desktop`). Çift tıklayınca
tarayıcıda tek sayfa açılır: bütün ayar dosyaları düz metin olarak görünür, Kaydet
dosyayı ürünün kurallarıyla kontrol eder (hatalıysa satırı söyler, yazmaz) ve ardından
`doctor` sonucunu gösterir; `doctor` bulduğu eksikleri onarır (ADR-0576). Sayfa yalnız bu bilgisayardan (`127.0.0.1`) ve açılış
bağlantısındaki tek kullanımlık anahtarla açılır; sayfa ya da pencere kapanınca servis
durur. Aynı sayfa `settings --open` (paket) ya da `node cli.mts settings-ui` ile açılır.
Kısayolu silerseniz geri gelmez; yeniden oluşturmak için `settings-ui --shortcut`.

**Ayar klasörünün yeri.** Varsayılan `.orkestra` kullanıcı klasöründedir.
Başka bir klasör ayar sayfasındaki "Ayar klasörü" bölümünden ya da
`settings-location KLASÖR` (önce dener) / `settings-location KLASÖR --apply` ile seçilir.
Ayarlar ve görev kayıtları kopyalanır (açık SQLite veritabanları tutarlı kopyalanır),
eski klasör silinmez. Varsayılan klasörde yalnız `location.json` kalır ve yeni yeri
gösterir; ortam değişkeni değil dosya, çünkü Dock'tan ya da Başlat menüsünden açılan
uygulamalar kabuk ortam değişkenlerini görmez. Yeni klasör bir git deposunun ya da
`device.yaml`'daki bir çalışma klasörünün içinde olamaz, onları içeremez. Varsayılana
dönmek için aynı komut varsayılan klasörle çalıştırılır.
Örnek ayar ve JSON Schema paket kökündeki `examples` ve `schemas` dizinlerindedir.

Yerel çalışma alanı ve bağlantı eşlemeleri komşu `device.yaml` dosyasına aittir.
Bir projenin bu bilgisayardaki klasörü `orkestra workspace set PROJE KLASÖR` ile ya da ayar
sayfasının "Bu bilgisayar" bölümündeki formla yazılır (ADR-0509): klasör var olmalı, proje
`orchestrator.yaml`'da tanımlı olmalı; dosya tek düzende (blok girinti, yorumlar korunur) atomik yazılır.
Eksik dosya ya da alan yerleşik varsayılan profile düşer (dış yazma kapalı).
Kimlik değerleri yapılandırmaya yazılmaz; yapılandırmada yalnız cihazda tanımlı
bağlantı referansı bulunur. Değer kullanıcı dizinindeki `~/.orkestra/credentials`
klasöründe ya da Windows Kimlik Bilgisi Yöneticisi'nde durur.

Yeni projeler `control` modda başlar (varsayılan). Profilde isteğe bağlı
`allowed_models` modelleri sınırlar (listede olmayan model hiçbir araç çalıştıramaz; Cursor'un
`[context=…]` eki yok sayılır). `models` platform başına varsayılan modeli verir (ADR-0403):
`claude-code` için `model`, `effort` (low…max; aynı zamanda ana ajan ve alt ajanların tavanı) ve
`subagent_model`, `cursor` ve `antigravity` için `model`. `defaults` altındaki Claude Code değerleri
oturum açılırken kullanıcının Claude `settings.json` dosyasına yazılır (sonraki oturumdan geçerli);
Cursor ve Antigravity'deki farkı `doctor` gösterir; `language: tr|en` (varsayılan `tr`) çıktı
dilidir: ajanın yanıtları (yerleşik teknik terimler İngilizce kalabilir) ve hook
uyarı metinleri bu dilde yazılır. Genel değer `defaults.language` alanındadır
(ayar sayfasında "Çıktı dili"); projenin kendi alanı onu geçersiz kılar. Tek alanı değiştirmek için
`node product/cli.mts settings-set PROJE.ALAN DEĞER` kullanılır (doğrulamalı, atomik).
Kaldırılmış bir bölüme (`local`, `integration`) yazma hata verir, hiçbir şey yazılmaz.
`settings-remove PROJE[.ALAN]` bir projeyi ya da alanı siler.
Ajan ayar komutlarını (`settings-import`, `settings-location`, `settings-ui`, `workspace set` dahil)
`monitor` modunda onaysız çalıştırır; `control` modunda o turda ayar istemediysen sana sorulur
(Cursor'da reddedilir). Karar defteri ve devir belgelerini silmek de aynı kurala bağlıdır (ADR-0575).
Ajan ayar dosyalarına, görev durumuna ve `location.json` dosyasına doğrudan yazamaz. Dosyayı kullanıcı elle
düzenleyebilir. Etkin profili ve hedefleri görevden önce çekirdekten okuyun.
Paket güncellemesi kullanıcı ayar dizininden ayrıdır.
