---
name: metin-sablonlari
description: Kullanıcının kayıtlı şablonuyla sabit biçimli iş metni üretir (PR metni, Jira task, Jira yorumu, issue, e-posta, rapor gibi). Böyle bir metin istendiğinde, şablon adı geçmese de kullan; görev metni kendi biçimini veriyorsa kullanma.
---
# Metin şablonları

Şablonlar kullanıcının Orkestra ayar klasöründe: `~/.orkestra/config/sablonlar/*.md` (`~/.orkestra/location.json` başka bir kök gösteriyorsa `<kök>/config/sablonlar/`). Bu klasör `orkestra sync` ile kullanıcının bütün cihazlarına gider.

1. Klasördeki dosyaların yalnız ilk satırını (`Kullanım: …`) oku; istenen metne uyan tek şablonu seç ve yalnız onu bütünüyle oku.
2. Başlıkları, sırayı, boş satırları ve madde işaretlerini şablondaki gibi koru; başlık ekleme ya da çıkarma. Kullanıcı metni doğrudan Jira'ya ya da PR'a yapıştırır.
3. İçeriği konuşmadaki ve koddaki kanıttan yaz; bilinmeyen alanı uydurma, `?` bırakıp yanıtta söyle.
4. Metni tek bir kod bloğunda ver.

Uyan şablon yoksa ya da klasör yoksa metni olağan biçimde yaz ve yeni şablonun o klasöre `Kullanım:` satırıyla başlayan bir `.md` dosyası olarak eklenebileceğini bir satırda söyle. Görevin kendi metni (zamanlanmış görev, kullanıcının o an verdiği biçim) başka bir biçim istiyorsa o geçerli.
