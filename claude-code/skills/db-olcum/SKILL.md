---
name: db-olcum
description: İsteğe bağlı. Veritabanında salt okuma ölçümü yapar (hipotez, sorgu betiği, CSV, saatli bulgu raporu). Yalnız kullanıcı "DB'de ölç", "şu tabloya bak", "kaç satır var" dediğinde kullan; otomatik tetikleme.
disable-model-invocation: true
---
# db-olcum (isteğe bağlı)

Bir soruyu ya da hipotezi projenin veritabanında tekrar çalıştırılabilir betikle ölç; ham çıktı CSV, yorum kanıt dereceli.

## Kapılar (biri kalırsa dur, kullanıcıya söyle)
- Sunucu adresi, port ve yasak saat aralıkları projenin ayarındadır; yoksa kullanıcıya sor, uydurma.
- Ağ: ana makine adı çözülüyor ve port açık mı (VPN gerekebilir). Çözülmüyorsa o ana kadarki çıktıyı yaz, VPN iste.
- Kimlik: bağlantı bilgisini kullanıcı verir; dosyası proje dışında durur. İçeriğini okuma, yazdırma, projeye kopyalama; şifre ve bağlantı dizesini komut satırına, dosyaya ya da hafızaya yazma.
- Üretim ortamında ilk sorgudan önce kullanıcıdan açık onay al. Yasak saatte sorgu çalıştırma.
- Bir veritabanı aracı (MCP) varsa tek seferlik şema/satır sorusu için onu kullan; aynı kurallar geçerli.

## Adımlar
1. Soru çok parçalıysa (2'den fazla bağımsız hipotez) parçalara böl; her parça ayrı betik.
2. Önceki ölçümleri ara (Grep); aynı ölçüm varsa yeniden yazma, yeniden çalıştır.
3. Hipotez, doğrulama/çürütme ölçütü, tablolar ve SQL'i yaz. Yalnız `SELECT`, `EXPLAIN` ve katalog (`information_schema`, `pg_get_functiondef`, `pg_class`). Büyük tabloda sayım `reltuples` ile, tarama `LIMIT` ya da tarih aralığıyla; "boş" kararı küçük tabloda `count(*)` ile; ağır sorgudan önce `EXPLAIN`; tek sorgu en çok 3-10 dk. Fonksiyon/prosedür çalıştırma, gövdesini oku.
4. Betiği yaz: bağlantıyı salt okuma moduna al ve şu seçeneklerle aç: `lock_timeout=5s`, `statement_timeout` sorgu bütçesi kadar, `idle_in_transaction_session_timeout=60s`, `application_name=db-olcum`; her sorgudan sonra transaction'ı kapat (autocommit ya da sorgu başına rollback), açık transaction'la bekleme. Ortamı ve saati doğrula, SQL'i betiğe koy (`python -c` ile çok satırlı SQL yok), her CSV'nin ilk sütunu `sorgu_saati` olsun, bir koşu günlüğü yaz.
5. Kilit ön kontrolü: ölçümden hemen önce `select a.pid, now()-a.query_start as yas, left(a.query,120) as sorgu, pg_blocking_pids(a.pid) as engelleyenler from pg_stat_activity a where cardinality(pg_blocking_pids(a.pid))>0` çalıştır. Hedef tablolarda bekleyen bir ACCESS EXCLUSIVE (TRUNCATE, ALTER) varsa o tabloya sorgu atma: bekleyeni ve engelleyenleri (rol adı yerine `biz`/`sync`/`diger_N`) rapora yaz, kimseyi iptal etme, kullanıcıya diğer ortamı ya da tabloya dokunmayan vakaları öner. Sorgu `55P03` ile düşerse "yavaş sorgu" deme, "kilitli" de ve bu kontrolü çalıştır.
6. Çalıştırmadan önce SQL'de yazma/DDL (`INSERT, UPDATE, DELETE, DROP, ALTER, CREATE, TRUNCATE, CALL, REFRESH, VACUUM`) ve kişisel/sır sütunu kalıbı ara; varsa düzelt.
7. Çalıştır, `RAPOR.md` yaz: Soru, Yöntem (betik adları), Bulgular (tablo; her sayı ortam ve sorgu saatiyle), iş diliyle yorum, Açık sorular, Kanıt derecesi (`kesin`/`güçlü`/`hipotez`). Kopya sonucuna "bu kopyaya göre", üretim sonucuna "üretim, <tarih saat>" yaz. Sayılar CSV'den alınır.
8. Ayrı bir inceleyici ajan betiği yeniden okur ve rapordaki sayıları CSV ile eşler; en çok 2 düzeltme turu.
9. Arşivle: betikler, `ciktilar/*.csv`, koşu günlüğü, `RAPOR.md` tek klasörde; çıktıda şifre, kişi adı, e-posta, sır sütunu yok.

## Yasaklar
DML, DDL, `CALL`, `REFRESH`, `VACUUM`, `LOCK`, `SELECT … FOR UPDATE/SHARE`; başkasının oturumunu iptal etmek (`pg_cancel_backend`, `pg_terminate_backend`); `default_transaction_read_only` kapatmak; sır sütununu okumak (yalnız yeriyle an: şema.tablo.kolon); kişi adı ya da rol adı yazmak.
