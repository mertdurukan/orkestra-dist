# Orkestra paketleri

Bu depo otomatik üretilir (ADR-0406); elle değiştirmeyin. Kaynak gizli depodadır, her `main` push'unda
paketler yeniden derlenir ve `update/latest.json` imzalanır. Kurulu paketler kendilerini saatte bir denetler
ve yeni sürümü arka planda indirir; değişiklik bir sonraki hook çalışmasında devreye girer.

## Yeni cihaz (tek satır)

Eksik araçları, Claude Code eklentisini, GitHub girişini ve ayar eşitlemesini kurar (ADR-0504).

macOS:

```sh
curl -fsSL https://raw.githubusercontent.com/mertdurukan/orkestra-dist/main/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/mertdurukan/orkestra-dist/main/install.ps1 | iex
```

## Claude Code

```powershell
claude plugin marketplace add mertdurukan/orkestra-dist
claude plugin install orkestra@orkestra
```

Ürün kendini günceller; hook dosyalarının da güncel kalması için `/plugin` > Marketplaces > orkestra altında otomatik güncellemeyi açın.

## Cursor

Depoyu indirip `cursor` klasörünü `%USERPROFILE%\.cursor\plugins\local\orkestra` olarak kopyalayın, pencereyi yeniden yükleyin.

## Antigravity

Depoyu indirip `agy plugin install <depo>\antigravity` çalıştırın.

Güncellemeyi kapatmak için `ORKESTRA_UPDATE=off`. Durum: `node cli.mts doctor` içinde `guncelleme` satırı.
