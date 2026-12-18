# Kurulum

Windows’ta Node.js 24 veya üzerini ve platformun kendi kurulumunu
hazırlayın. Paketi güvenilen, çalışma deposundan ayrı bir konuma çıkarın.
Aşağıdaki komutları paket kökünde çalıştırın.

- Yardım: `node launcher.mjs --surface cli help`
- Yetenek durumu: `node launcher.mjs --surface cli probe`
- Ayarları aç: `node launcher.mjs --surface cli settings --open`
- Ayarları taşı: `node launcher.mjs --surface cli transfer`
- Kurulum denetimi: `node product/cli.mts doctor`. Node sürümünü, yapılandırmayı,
  proje profilini ve üç platformun hook kurulumunu denetler. Cursor veya Antigravity
  kuruluysa ve imzalı paket kopyası varsa eksik eklentiyi kurar. `--repair` boş
  yapılandırmayı oluşturur, eşitlemeyi ve bu cihazdaki yol eşlemesini tamamlar.
- Terminal komutu: Claude Code oturumu her açılışta `~/.local/bin` altına
  `orkestra` komutunu yazar (Windows'ta `orkestra.cmd` de). Paket kökü
  gerekmeden `orkestra settings-path`, `orkestra doctor` gibi çekirdek
  komutları çalıştırır; güncellemeyle paket yer değiştirince komut yenilenir.

IDE terminalinden çalıştırdığınızda `--surface ide` seçin. Çevrimdışı yardım
için `node launcher.mjs --surface cli help` çalıştırın. Model platforma bağlı
değildir; model seçiciden istediğiniz modeli seçin (profilde `allowed_models`
varsa o listeden). Platformun bildirdiği fiilî modeli hook görevin `models`
alanına yazar; model adı beyanı tek başına sağlayıcı kanıtı sayılmaz.

```powershell
node launcher.mjs --surface cli task --project demo profile
node launcher.mjs --surface cli task --project demo --model "<gözlenen model>" start --title "Ayrıştırıcıyı düzelt" --criterion "Yinelenen anahtar reddedilir"
node launcher.mjs --surface cli task --project demo status "<görev kimliği>"
node launcher.mjs --surface cli task --project demo handoff "<görev kimliği>"
```

Görev kimliği olarak `I-nnn` ya da iç UUID kullanılır. `control` modda görev
analiz aşamasında başlar; yazma ve commit için kullanıcının plan onayı
("onay", "yap", "devam", "plan sağlam") gerekir.

İş bitince `close` çalıştırın. Kanıt, inceleme ve özet şartı yoktur (ADR-0369).
Çalışma özeti (`summary --field istek|teshis|sonuc|kalan|kararlar`) isteğe
bağlıdır; devir belgesi onu okur.

Aynı platformda yeni bir sohbet açın ve devir özetini orada kullanın.
Yetki kapsamı orkestratör işlemleriyle sınırlıdır. Platformun kendi kabuk,
eklenti ve kimlik bilgisi erişimi platform ayarlarına bağlıdır.

Birden fazla proje içeren dosyada yalnız seçilen yeni projeleri önizlemek için
`node launcher.mjs --surface cli settings-import "<dosya>" --select demo`
kullanın. Birden çok proje için `--select` seçeneğini yineleyin. Uygulamak için
aynı seçime `--apply` ekleyin.

## claude-code

Kalıcı kurulum: `claude plugin marketplace add "<paket>"`, ardından `claude plugin install orkestra@orkestra`; hook'lar terminalde ve IDE eklentisinde her oturumda çalışır. Paketi `--replace` ile yeniden kurduktan sonra `claude plugin marketplace update orkestra` ve `claude plugin update orkestra@orkestra` çalıştırıp oturumu yeniden açın. Claude masaüstü uygulamasında devri yürüten `orkestra-devir` eklentisi bağımlılık olarak aynı kapsamda kendiliğinden kurulur (ADR-0457); eski bir kurulum onu `claude plugin update orkestra@orkestra` ile alır (proje kapsamındaki kurulumda komut proje klasöründe çalıştırılır). Tek oturumluk deneme: `claude --plugin-dir "<paket>"`. Yardım için `node launcher.mjs --surface cli help`.
