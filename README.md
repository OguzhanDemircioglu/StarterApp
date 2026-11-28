# StarterApp

Yeni projelere başlangıç noktası olan şablon repo: Spring Boot backend ve Angular frontend tek repoda.
Yeni bir projeye bu repo kopyalanarak başlanır.

| Klasör / dosya | İçerik |
|---|---|
| [server/](server/README.md) | Spring Boot 4.1, Java 25, PostgreSQL (yerelde H2). Kurulum ve çalıştırma: [server/README.md](server/README.md) |
| [client/](client/README.md) | Angular 22, NG-ZORRO, ECharts, NgRx. Kurulum ve çalıştırma: [client/README.md](client/README.md) |
| [docs/Backend_Architecture.md](docs/Backend_Architecture.md) | Backend'in bağlayıcı kuralları ve tasarım kararları |
| [docs/Frontend_Architecture.md](docs/Frontend_Architecture.md) | Frontend'in bağlayıcı kuralları ve tasarım kararları |
| [docs/Security_Roadmap.md](docs/Security_Roadmap.md) | Taslak: süperadmin rolü, audit, 2FA ve güvenlik sertleştirme yol haritası (henüz uygulanmadı) |
| [docker-compose.yml](docker-compose.yml) | Geliştirme ortamı: PostgreSQL 18 + server + client (Docker'da veritabanı her zaman PostgreSQL; IDE'den çalıştırınca H2) |
| [deploy/](deploy/README.md) | Prod kurulumu: tek sunucu, Docker Compose (PostgreSQL + server + client); isteğe bağlı log toplama (Loki + Grafana) |

## Hızlı başlangıç

1. **Server'ı hazırla:** JWT anahtarlarını üret ve `server/.env` dosyasını oluştur
   (server/README.md → "İlk kurulum"). Yerel geliştirme için veritabanı kurmak gerekmez: profilsiz çalıştırma H2 kullanır.
2. **Çalıştır:**
   - Geliştirirken: server'ı `server/` klasöründe profil vermeden (`./mvnw spring-boot:run`), client'ı `client/` klasöründe `npm start` ile başlat.
     Uygulama `http://localhost:4200` adresinden açılır.
   - Docker ile, repo kökünde:

     ```bash
     docker compose --profile app up -d   # PostgreSQL + server + client → http://localhost:4200
     docker compose --profile db up -d    # isteğe bağlı: sadece PostgreSQL 18 (localhost:5433)
     ```

     `--profile app` için `server/.env` ve `server/keys/` hazır olmalıdır. Server, admin bilgilerini `server/.env`'den
     alır; veritabanı her zaman compose'daki PostgreSQL'dir (`pgdata` volume'ü), `.env`'deki `DB_` satırları burada
     geçersizdir. IDE'den çalıştırmanın H2 verisi (`server/data/`) bundan ayrıdır.
3. **Sunucuya kur:** [deploy/README.md](deploy/README.md).

## Gereksinimler

- JDK 25
- Node.js 26 LTS (en az 22.22.3)
- Docker Desktop (compose ve entegrasyon testleri için; Docker yoksa backend entegrasyon testleri otomatik atlanır)
