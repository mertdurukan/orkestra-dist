# Başka bir cihaza taşı

Karar defterleri, kişisel tercihler, Claude Code ayarları (`settings.json`,
`CLAUDE.md`, `agents/`, `rules/`, `skills/`) ve Orkestra politikası kendi özel
GitHub deponuzla eşitlenir (ADR-0503). Kimlik bilgileri, `device.yaml`, sohbet
geçmişi ve oturumlar depoya gitmez; gizli bilgi içeren dosya eşitlemeyi durdurur.
Bağlandıktan sonra eşitleme kendiliğinden çalışır: her oturum başında ve her
`decision add` sonrasında arka planda. Elle: `orkestra sync`.

## İlk cihaz (Windows, PowerShell)

Özel depoyu bir kez açın ve bağlayın:

```powershell
gh repo create orkestra-ayarlar --private
```

```powershell
orkestra setup --from https://github.com/KULLANICI/orkestra-ayarlar.git
```

## Yeni cihaz (macOS, zsh)

1. Araçları kurun ve GitHub'a girin:

   ```zsh
   brew install node git gh
   gh auth login
   gh auth setup-git
   ```

2. Claude Code'u ve Orkestra eklentisini kurun, `claude` ile bir oturum açıp
   kapatın; oturum `~/.local/bin/orkestra` komutunu yazar:

   ```zsh
   claude plugin marketplace add mertdurukan/orkestra-dist
   claude plugin install orkestra@orkestra
   ```

3. Ayarları çekin. `--map` eski cihazdaki klasörü bu cihazdakine eşler; git
   deposu olan projeler `origin` adresinden zaten eşleşir, eşleme git dışı
   klasörler içindir:

   ```zsh
   orkestra setup --from https://github.com/KULLANICI/orkestra-ayarlar.git --map "C:/Mert=$HOME/Mert"
   ```

4. Projeleri klonlayın. `device.yaml` cihaza aittir ve taşınmaz: proje
   profili kullanıyorsanız `~/.orkestra/config/device.yaml` içindeki
   `workspace` yollarını bu cihaz için yazın. Kimlik kasası (`wincred:`)
   yalnız Windows'tadır; macOS'ta bağlantı değerleri taşınmaz.

## Yalnız politika

Eşitleme deposu olmadan yalnız `orchestrator.yaml` politikasını taşımak için
paket kökünden:

```powershell
node launcher.mjs --surface cli settings-export "C:/secilen/orkestra.yaml"
node launcher.mjs --surface cli settings-import "C:/secilen/orkestra.yaml" --apply
```
