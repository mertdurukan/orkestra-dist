---
name: sade-excel
description: CSV/JSON tabloyu sade Excel dosyasına çevirir (Özet sayfası + en çok 2 veri sayfası, donmuş başlık, filtre). "sade excel", "xlsx olarak ver" isteklerinde kullan.
disable-model-invocation: true
---
# sade-excel

Biçim `scripts/sade_excel.py` içinde sabittir; elle openpyxl biçimlemesi yapma. Gereksinim: Python `openpyxl`.

## Adımlar
1. Girdi dosyalarının varlığını ve ilk 5 satırını doğrula. Girdi yolu ya da başlık yoksa üretme, eksiği söyle. Veri sayfası en çok 2; 3. tablo için birleştirme ya da ayrı dosya öner.
2. Sütunlar: kullanıcı verdiyse aynen; yoksa en çok 8 seç: kimlik, ad/başlık, karar veren sütunlar (durum, öncelik, sayı), tek açıklama sütunu. URL, ham JSON, iç kod, tekrar eden ve boş sütunları alma. Seçilen ve bırakılan sütunları raporla. Başlık düzeltmek için `kaynak=Yeni Ad`.
3. Özet metni yalnız kullanıcı bulgu verdiyse yaz (`## ANA BULGULAR` en çok 5 madde, `## NASIL OKUNUR`); bulgu uydurma.
4. Çıktı adı `<konu>_<YYYYMMDD>.xlsx`; aynı ad varsa `_v2`. Kaynak dosyayı değiştirme.
5. Çalıştır (`scripts/` bu skill'in klasöründedir):
   ```
   python -X utf8 -I scripts/sade_excel.py --cikti <xlsx> --baslik "<başlık>" --alt-baslik "<tarih · kaynak · kapsam>" --veri <a.csv> --sayfa <Ad> --sutunlar "a,b=Yeni" [--veri <b.csv> --sayfa <Ad2>] [--ozet ozet.md] [--dondur-sutun 1] [--masaustu]
   ```
6. Çıkış kodu: 0 ve `TUTARLI` satırı = tamam; 1 girdi hatası; 2 geri okunan sayılar tutmuyor, dosyayı teslim etme; 3 sır kalıbı, dosya yazılmadı (hücre adresini söyle, değeri yazma).

## Çıktı
Dosya yolu, sayfa başına satır × sütun, seçilen/bırakılan sütunlar, betiğin son satırı. 5-8 satır.

## Yasaklar
3+ veri sayfası, renk boyama, birleştirilmiş hücre, grafik. Sır, şifre, bağlantı dizesi hücreye girmez.
