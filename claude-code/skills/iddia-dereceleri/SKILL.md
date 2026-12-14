---
name: iddia-dereceleri
description: İsteğe bağlı. İddia ya da eksiklik listesini madde madde kanıtla doğrular; her maddeye karar ve kanıt derecesi verir. Yalnız kullanıcı "bu listeyi doğrula", "iddialar doğru mu" dediğinde kullan; otomatik tetikleme.
disable-model-invocation: true
---
# iddia-dereceleri (isteğe bağlı)

Her iddiaya kanıta dayalı tek karar; gerekirse düzeltilmiş metin.

## Adımlar
1. **Liste.** Her iddiaya kimlik ver (kaynakta varsa onu kullan, yoksa `I01, I02…`). İddia metni kaynaktaki gibi kalır, özetlenmez.
2. **Kanıt türü.** İddia başına: kod, veri, iş takip kaydı ya da önceki belge. Önce var olan kanıta Grep ile bak.
3. **Kanıt toplama.** Aynı kaynağı paylaşan 3-5 iddiayı grupla; grup başına bir salt-okur araştırma ajanı, paralel. Görev: iddiayı hem desteklemeye hem çürütmeye çalış; kanıtı `dosya:satır`, sorgu + saat + ortam ya da CSV yolu olarak ver; bulamadığını "bulunamadı" yaz. Kod kanıtına deponun son commit tarihini ekle. Veritabanı ölçümü gerekirse `db-olcum` skill'ini kullan; araştırmacı DB'ye kendi başına bağlanmaz.
4. **Karar.**
   - `DOĞRULANDI`: metin olduğu gibi doğru (gerekirse "(+) nüans").
   - `KISMEN`: özü doğru, metin yanlış ya da eksik; yeni metin zorunlu.
   - `ÇÜRÜTÜLDÜ`: kanıt tersini gösteriyor; yeni metin zorunlu.
   - `TEYİT`: kopyadaki bulgu üretimde de aynı (yalnız üretim teyidi bağlamında).
   - `BELİRSİZ`: kanıt yetersiz ya da erişim yok; neyin eksik olduğu ve kime sorulacağı yazılır.
5. **Kanıt derecesi.** Her bulguya `kesin` / `güçlü` / `hipotez`. Kopyadan gelen sonuca "bu kopyaya göre" yaz. Kanıt yoksa tahminle karar verme; `BELİRSİZ`.
6. **Rapor.** Başlık bilgisi (tarih, kaynaklar, kapsam), özet tablo `| KID | Karar | Önerilen yeni metin |`, `## Kanıtlar` altında `### KID - konu`, `## Açık kalanlar`. Yeni metin kısa, kullanıcının dilinde, kaynağa yapıştırılabilir. Kontrol: her kimlik raporda mı, KISMEN/ÇÜRÜTÜLDÜ'de yeni metin var mı, yer tutucu, sır ve e-posta yok mu.
7. **Denetim.** Raporu kararı vermeyen ayrı bir inceleyici ajan denetler: ÇÜRÜTÜLDÜ ve KISMEN kanıtlarını kaynağında açar, DOĞRULANDI'ların en az %20'sini örnekler, karar ile derece tutarsızsa reddeder (örnek: "kesin" ama tek kanıt hipotez). En çok 2 düzeltme turu.

## Yasaklar
Kanıtsız karar; iddia metnini sessizce değiştirmek (değişiklik yalnız "Önerilen yeni metin" sütununda); kararı veren ajanın kendi raporunu onaylaması; kaynak belgenin üstüne yazmak (yeni tarihli dosya yaz); rapora sır, şifre, kişi adı, e-posta yazmak.
