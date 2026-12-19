---
name: day-recap
description: Reads every Claude Code chat of a day (default today) and writes a complete, topic-grouped recap of work done, plans and pending decisions, in the user's language. Accepts a date (2026-12-08, yesterday) or a range.
disable-model-invocation: true
---

# Gün özeti

Amaç: kullanıcı günün sonunda tek dosyaya bakıp bütün işleri, sonuçları ve bekleyen kararları görebilsin. Kaynak yalnız sohbet kayıtlarıdır; tahmin yazılmaz.

## 1. Sohbetleri çıkar (`scripts/` bu skill'in klasöründedir)

```bash
python -X utf8 -I scripts/cikar.py "<SCRATCHPAD>/gun" --date YYYY-MM-DD [--to YYYY-MM-DD] --exclude <BU_OTURUMUN_ID'si>
```

- Tarih verilmezse bugün kullanılır. "dün" gibi ifadeleri tarihe sen çevir.
- Bu oturumun kimliğini `~/.claude/projects/<proje>/` altındaki en yeni jsonl dosyasından bul ve `--exclude` ile dışarıda bırak.
- Betik her sohbet için bir md dosyası yazar (`U` = kullanıcı, `A` = turun son yanıtı) ve `_index.md` dosyasını üretir.
- `_index.md` içinde `KOPYA` işaretli dosyalar (fork ya da side chat) okunmaz.

## 2. Her sohbeti tam oku

- `_index.md` içindeki bütün benzersiz dosyalar okunur; hiçbiri atlanmaz.
- 10 KB'tan büyük dosyaları parça parça oku (Read offset/limit ya da `head -c` / `tail -c`). Dosya sonundaki `Handoff state` bölümü kararları (K-nn) ve açık işleri taşır; o bölümü mutlaka oku.
- Toplam boyut ~150 KB'ı geçerse dosyaları zaman sırasıyla 3–5 gruba böl ve her grubu bir alt ajana ver. Dış alt ajan komutu varsa salt okunur kipte o, yoksa Agent aracı kullanılır. Her alt ajan aşağıdaki "Madde biçimi"yle konu başlıklı madde listesi döndürür. Alt ajan reddedilirse dosyaları kendin oku.
- Bağlam dolma riskine karşı her 8–10 dosyadan sonra taslağı diske yaz. Dosyanın sonunda "Henüz işlenmeyen sohbetler" listesi tut; iş bitince bu listeyi sil.

## 3. Birleştir

- Konuya göre grupla, sohbete göre değil. Aynı serinin parçaları (`_04`, `_05`, devir zinciri) tek başlık altında, zaman sırasıyla yer alır.
- Başlık sırası: en çok iş yapılan proje en üstte, sonra öteki projeler, en sonda "Diğer".
- Aynı konuda bir karar sonradan değiştiyse yalnız son hali yazılır, gerekiyorsa "(K-73'ün yerini aldı)" diye not düşülür. Gün içinde kapanan açık işler "açık" olarak kalmaz.
- Sayılar, commit kimlikleri, karar numaraları ve dosya yolları kayıttaki haliyle aktarılır. Kayıtta olmayan bilgi "doğrulanmadı" diye işaretlenir.

### Madde biçimi
- Bir madde bir olgu taşır: ne yapıldı, sonuç (sayı), kanıt (commit, dosya) ve durum (main'de / yerelde, push yok / canlıda / sürüyor).
- Kullanıcının verdiği kararlar `K-nn:` önekiyle yazılır.
- Her başlığın son maddesi `Açık:` ile başlar ve o konuda kalan işi söyler.

## 4. Dosyayı yaz

Yol: çalışma klasöründe `day_recap_YYYYMMDD.md` (aralık için `day_recap_YYYYMMDD-YYYYMMDD.md`). Dosya varsa üzerine yazılmaz, güncellenir.

```
# DD.MM.YYYY — Günün tüm işleri (N sohbetin tamamı işlendi; HH:MM'e kadar)
Kaynak ve saat dilimi satırı

## A. <Proje — konu>
- ...
## ... 
## <Son harf>. Bekleyen kararlar / kullanıcıdan beklenenler
1. <karar ya da iş> — <hangi konudan, neden bekliyor>
Kapananlar: <gün içinde çözülen bekleyen kararlar>
```

## 5. Kullanıcıya yanıt

- En fazla 8 satır: her ana başlıktan bir satır, bekleyen karar sayısı ve en acili, ardından dosya bağlantısı.
- Dosyayı ve yanıtı kullanıcının dilinde yaz.
