# İstenen Durum: tespit yöntemi (D0-D7)

Karar: ADR-0362. Spesifikasyon: `docs/spesifikasyon-v1.1.md` §3.3.

**Amaç:** Kabul kriteri yazılmadan önce kullanıcının gerçekte ne istediğini kanıtla tespit etmek. Kriterler geçip kullanıcı "bunu istemedim" derse işin değeri kalmaz.

**Ne zaman:** Her görevde. D0 ve D3 çekirdektir; görev başlatılırken her modda yazılır. D1, D2, D4-D7 control modda aşama 1'de, monitor modda görev başlatılırken kısa biçimde yazılır.

**Dayandığı yöntemler:**

- A3 problem çözme: mevcut koşul → hedef koşul → kök neden → karşı önlem; hedef koşul mevcut duruma göre ve sayısal.
- Kök neden kaydı (spesifikasyon §3.2): aday, beklenen gözlem, çürütebilecek kontrol.
- ISO/IEC/IEEE 29148 gereksinim nitelikleri: tekil, doğrulanabilir, izlenebilir, muğlak olmayan.
- Pre-mortem: başarısızlığı önceden varsayıp nedenini aramak.

## D0 Alıntı ve yeniden ifade

- Kullanıcının sözü birebir alıntılanır; özetlenmez, düzeltilmez.
- İstek kendi sözünle yeniden ifade edilir. Önceki analize, plana ya da önerine çıpalanılmaz.
- İsteğin etkilediği karar tek cümleyle yazılır: bu iş bitince kullanıcı neye karar verecek ya da ne yapabilecek?
- Durma: yeniden ifade alıntıyla çelişmiyor ve etkilenen karar adlandırılmış.

## D1 Amaç zinciri

- "Neden isteniyor?" sorusu tekrarlanır: istek → ihtiyaç → kullanıcının kararı ya da sonucu.
- Her halka kaynak etiketi taşır: `kullanıcı sözü`, `kayıt` (görev, belge, kod, veri; yol ya da kimlik) ya da `varsayım`.
- `varsayım` halkası onu sınayacak kontrolü yazar.
- Durma: kullanıcının etkilenen kararına varıldı ya da sonraki halka için kanıt yok. Kanıtsız halka uydurulmaz; zincir orada açık kalır.

## D2 Rakip yorumlar

- En az iki yorum yazılır. Biri her zaman şudur: istenen çözüm, D1'deki ihtiyacın tek ya da en iyi yolu değil.
- Her yorum: ne istendiği, doğruysa beklenen gözlem, yorumları ayıran kontrol.
- Kontrol önce en ucuz kaynaktan yapılır: kayıt, kod, veri, önceki karar.
- Kullanıcıya soru yalnız iki koşul birlikteyse sorulur: kanıt yorumları ayıramıyor ve yorumlar farklı sonuç üretiyor. Soru başına tek karar, önerilen seçenek ilk.
- Durma: tek yorum kaldı ya da kalan yorumlar aynı hedef koşulu üretiyor.

## D3 Hedef koşul

- Metrik: neyin değiştiği ölçülür.
- Eşik: sayı, komut çıktısı ya da dosya:satır.
- Ölçüm yöntemi: hangi komut, sorgu ya da gözlem.
- Örneklem: kaç vaka ya da deneme, neden yeterli. Davranış iddiasında güven aralığı ya da gerekçe yazılır; varlık kontrolü davranış ölçümü sayılmaz.
- Hedef mevcut duruma göre yazılır: "mevcut X, hedef Y".

## D4 Kapsam ve kısıtlar

- Kapsam içi: bu işin değiştireceği şey.
- Kapsam dışı: bilerek yapılmayan her şey ve nedeni.
- Kısıtlar: kural, ADR, yetki, süre ya da bütçe; her biri kaynağıyla.

## D5 Kabul kriterleri

Her kriter şu dört sınavı geçer:

- Tekil: tek bir şey ister; "ve" ile bağlanan iki istek ikiye bölünür.
- Doğrulanabilir: kriterin karşılandığı bir komutla ya da gözlenebilir bir sonuçla anlaşılır. Ürün ölçüt başına kanıt istemez (ADR-0369).
- İzlenebilir: bir hedef koşula (H) ya da gap'e (G) bağlıdır. Bağı olmayan kriter ya kapsam dışıdır ya da eksik bir hedefi gösterir.
- Muğlak değil: "uygun", "gerekirse", "kullanıcı dostu", "hızlı", "iyi", "mümkün olduğunca" gibi ölçüsüz sözcük yok.

## D6 Gap ve gap kökü

- Her gap: `G<n>: hedef (H) → mevcut (olgu) → fark`.
- Her gap için "bu fark neden var?" sorusu §3.2 kök neden kaydıyla yanıtlanır: aday, beklenen gözlem, çürütme kontrolü.
- Karşı önlem farkın kaynağında yazılır; belirtiyi kapatan önlem kök neden kaydında reddedilen aday olarak kalır.
- Her gap en az bir kritere bağlıdır.

## D7 Pre-mortem

- Varsayım: bütün kriterler geçti, kullanıcı "bunu istemedim" dedi.
- En olası neden tek cümleyle yazılır.
- Bulunan açık ilgili adıma geri götürülür: yanlış ihtiyaç D1-D2'ye, ölçülemez hedef D3'e, kapsam kayması D4'e, yanlış kriter D5'e.
- Durma: geri götürülen açık kapandı ya da kapanamıyorsa açık hipotez olarak kayda yazıldı.

## Kayıt ve görünüm

- Kayıt görev veritabanındaki `desired` nesnesidir; `istenen_durum.md` ondan üretilir, elle düzenlenmez.
- Plan maddeleri ve todo satırları bağlı oldukları hedef ya da gap kimliğini gösterir.
- Kayıt kalitesini model çağırmayan denetçi sınar; denetçi önce gölge moddadır (ADR-0362).

## Kısa örnek

- D0 alıntı: "Rapor sayfası yavaş, önbellek ekleyelim."
- D1: istek önbellek → ihtiyaç sayfanın hızlı açılması (`kullanıcı sözü`) → karar: rapor toplantıda canlı gösterilebilir mi (`varsayım`; kontrol: toplantı notu).
- D2: yorum A önbellek gerekli; yorum B yavaşlık tek bir N+1 sorgusundan (kontrol: sorgu günlüğü). Günlük B'yi destekliyorsa önbellek kapsam dışına düşer.
- D3: mevcut p95 4,2 sn → hedef p95 ≤ 1 sn, 30 istekte, `bench rapor` komutuyla.
- D7: "Önbellek eklendi, veri bayat göründü" → D4'e kısıt: veri tazeliği ≤ 5 dk.
