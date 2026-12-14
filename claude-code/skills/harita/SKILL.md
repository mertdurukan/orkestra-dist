---
name: harita
description: İsteğe bağlı. Projenin bilgi haritasını kurar ya da yeniler (konu kartları, tipli kenar listesi, INDEX). Yalnız kullanıcı "projeyi haritala", "bilgi grafiği kur" ya da "harita eski, yenile" dediğinde kullan; otomatik tetikleme.
disable-model-invocation: true
---
# harita (isteğe bağlı)

Amaç: "bu istek neyle ilgili, nerelere dokunur" sorusu haritadan yanıtlansın. Her şey projenin dosyalarından türer; projeye özgü ad varsayma.

Dizin: `bilgi_grafigi/` altında `kartlar/*.md`, `kenarlar.jsonl`, `INDEX.md`. Konumu kullanıcıyla netleştir; yoksa depo kökünde `docs/harita/`.

1. **Statik kenarlar.** Betik ya da arama araçlarıyla import, yol ve ad atıflarını çıkar; git geçmişinden birlikte değişen dosya çiftlerini ekle. Satır: `{"kaynak","hedef","tur","koken":"statik|gecmis|llm","guven":"yuksek|orta|dusuk","kanit":"dosya:satır"}`. Şemaya uymayan kenarı at.
2. **Konu adayları.** Kenar yoğunluğu yüksek dosya kümelerini ve belge başlıklarını (README, docs, arayüz listeleri) oku. Konu başına en az bir dosya kümesi.
3. **Kart** (`kartlar/<konu>.md`); bölümler boş bırakılmaz:
   - `## Amaç`: tek cümle.
   - `## Eşanlamlılar`: isteklerde geçebilecek sözcükler (TR ve EN, kök biçimleri).
   - `## Yüzeyler`: konu değişince birlikte bakılacak dosya ya da desenler; `ad (yol): neden`; var olmayan yol yazma.
   - `## Değişmezler`: her zaman doğru kalması gereken kural.
4. **LLM kenarı** yalnız statik kenarın kaçırdığı anlam bağı için; `kanit: dosya:satır` zorunlu, kanıtsızsa `guven: dusuk`. Statik kanıtsız kenar orta ya da yüksek olamaz.
5. **INDEX.** Kart başına bir satır `- [konu](kartlar/konu.md) - amaç` ve kenar sayısı özeti.
6. **Rapor.** Kenar sayısı köken ve güven bazında; `dusuk` oranı yüksekse tek cümleyle söyle.

Sınırlar: sır değeri karta yazılmaz, yalnız yeri anılır; kaynak dosyadan doğrulanamayan içerik yazılmaz.
