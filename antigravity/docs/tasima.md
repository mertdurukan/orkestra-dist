# Ayarları taşı

Windows PowerShell'de paket kökünden çalıştırın. İlk komut yeni bir dosyaya
taşınabilir politikayı yazar. İkinci komut diğer cihazda önizleme yapar.
Son komut çakışmayan projeleri `control` modda ekler.

```powershell
node launcher.mjs --surface cli settings-export "C:/secilen/orkestra.yaml"
node launcher.mjs --surface cli settings-import "C:/secilen/orkestra.yaml"
node launcher.mjs --surface cli settings-import "C:/secilen/orkestra.yaml" --apply
```

Aygıt eşlemelerini ve bağlantı referanslarını yeni cihazda doğrulayın. Taşıma
işlemi yalnız proje politikasını içerir. Görev, oturum, kimlik bilgisi ve
arşivleri kendi platform ve cihazlarında tutun.
