---
name: toplu-etiketle
description: Yüzlerce satırı kurala göre etiketler ya da taksonomiye eşler (paralel alt ajanlar, betikle sayım, örneklem denetimi). "hepsini etiketle", "sınıflandır", "eşle" isteklerinde, satır sayısı ~50'yi aşınca ve kurallar yazılabilirken kullan. 20 satırın altını doğrudan yap.
disable-model-invocation: true
---
# toplu-etiketle

Akış: kural yaz, parçala, paralel etiketle, birleştir ve say, örnekle denetle.

1. **Kurallar.** `kurallar.md`: numaralı kurallar (K1, K2…), her biri "sinyal -> etiket"; çakışmada öncelik; çok işlevli satırda ilk ve baskın işlev; hiçbir kurala uymayanda en yakın etiket + `guven=Düşük`. `etiketler.txt`: satır başına `etiket - kısa tanım`. Etiket kümesi yeni bir ürün kararıysa kullanıcıya 3-8 satırla göster, onay al.
2. **Parçala.** Kalıcı bir çalışma klasörüne yaz (geçici dizin değil). Her satırda kimlik zorunlu; kimliksiz ya da tekrar eden kimlik varsa dur, veriyi düzelt. İşçiye yalnız karar için gereken alanları ver (URL, uzun kanıt, kişisel alan, sır verme). Parça boyutu: kısa satırda 200-250, uzun satırda 80-120; parça sayısı en çok 8. Basit bir Python betiği yeterli.
3. **Paralel etiketle.** Parça başına bir alt ajan (ucuz model), hepsi aynı mesajda, arka planda. Her ajan yalnız kendi `etiket_NN.csv`'sini yazar. Biçim: UTF-8, başlık tam `id,etiket,guven,gerekce`; parçadaki her kimlik bir kez; `etiket` yalnız listeden; `guven` yalnız `Yüksek|Orta|Düşük`; `gerekce` en çok 15 kelime + kural no.
4. **Birleştir ve say (betikle, model değil).** Kaynak sırasında `birlesik.csv`. Doğrula: toplam satır = kaynak satır; eksik, fazla, tekrar kimlik yok; izinsiz etiket yok. Tutmuyorsa dosyayı elle düzeltme ya da tahminle doldurma; yalnız bozuk parçayı yeniden koştur. Etiket dağılımını ve Düşük güven oranını hesapla.
5. **Örneklem denetimi.** Kuralları bilen ayrı bir inceleyici ajan, tabakalı en az 30 satırı kurallara karşı tek tek kontrol eder. Yanlış oranı en çok %5. Aşarsa ve yanlışlar bir kurala yığılıyorsa kuralı netleştir, yalnız etkilenen parçaları yeniden koştur.
6. **Teslim.** Kaynak sütunlar + `etiket, guven, gerekce`. Liste gerekirse `sade-excel` skill'i. Son mesaj: etiket dağılımı, Düşük güven oranı (%30 üstü kural boşluğudur, söyle), örneklem sonucu, yeniden koşulan parçalar.

## Yasaklar
Ana ajan parça etiketlemez; işçi kendi parçasını denetlemez. Listede olmayan etiket uydurulmaz. Paralel ajanların yazma alanları kesişmez. Parçalara sır, şifre, çalışan adı, e-posta konmaz.
