# Orkestra 1.1.0 · claude-code

Kalıcı kurulum: `claude plugin marketplace add "<paket>"`, ardından `claude plugin install orkestra@orkestra`; hook'lar terminalde ve IDE eklentisinde her oturumda çalışır. Paketi `--replace` ile yeniden kurduktan sonra `claude plugin marketplace update orkestra` ve `claude plugin update orkestra@orkestra` çalıştırıp oturumu yeniden açın. Claude masaüstü uygulamasında devri yürüten `orkestra-devir` eklentisi bağımlılık olarak aynı kapsamda kendiliğinden kurulur (ADR-0457); eski bir kurulum onu `claude plugin update orkestra@orkestra` ile alır (proje kapsamındaki kurulumda komut proje klasöründe çalıştırılır). Tek oturumluk deneme: `claude --plugin-dir "<paket>"`. Yardım için `node launcher.mjs --surface cli help`.

Paket yerel görev girişini, ayar araçlarını ve sürüme ait kılavuzları içerir. Çevrimdışı yardım için paket kökünde `node launcher.mjs --surface cli help`.
