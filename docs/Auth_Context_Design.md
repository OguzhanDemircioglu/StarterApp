# Auth Context ve Güvenlik Sertleştirme Tasarımı — Mezunkart

> **Durum:** Taslak v4 — 2026-12-18. Geliştirmeye 2026-12-18'de mezunkart projesinde başlanacak.
> Bu doküman iki şeyi anlatır:
> 1. StarterApp'in kimlik doğrulama altyapısının (Backend_Architecture.md §8–9) **üzerine** kurulacak kullanıcı bağlamı (AuthContext).
> 2. Mevcut yapıda tespit edilen **bütün** açık ve zayıflıkların çözümü.
>
> **İlke:** Hiçbir bulgu "kabul edilebilir" sayılmaz. Her bulgunun bir çözümü, bir testi ve uygulama sırasında bir yeri vardır.
> Önem derecesi sadece **sırayı** belirler, yapılıp yapılmayacağını değil.

---

## 1. Amaç

1. **İsteklerdeki parametreleri azaltmak:** Kullanıcıya ait kimlik ve kapsam bilgileri istemciden alınmaz; login anında
   bir kez kurulur ve her istekte sunucuda hazır bulunur.
2. **Performans:** Bu bilgiler her istekte DB'den okunmaz; refresh ve sayfa açılışı da ucuzlar.
3. **Güvenlik:** İstemci başkasına ait bir id gönderse bile sonuç değişmez. Oturum iptali ve yetki değişikliği **anında**
   etkili olur. Hiçbir oturum sonsuza kadar yaşamaz. Kimlik doğrulama her yoldan brute-force'a kapalıdır. Token başka bir
   yüzeyde ya da başka bir amaçla kullanılamaz.

---

## 2. Mevcut yapı (StarterApp)

### 2.1 Nasıl çalışıyor

| Parça | Yer |
|---|---|
| Tek üretim noktası | `AuthServiceImpl.buildSessionInfo` — login, devLogin, refresh ve 30 sn penceresi aynı objeyi döner |
| Tek tüketim noktası | `session.state.ts` — `loginSucceeded` ve `refreshed` aynı reducer'dan geçer |
| Sessiz giriş | `token-refresher.ts` `restore()` — `provideAppInitializer` ile açılışta refresh; token localStorage'a yazılmaz |
| Kimlik | `CurrentUser` — `id`, `role`, `sid` JWT'den okunur, DB'ye gidilmez |
| Yetki | `role` claim'i `ROLE_*` authority'ye çevrilir; `/api/admin/**` ve `/api/portal/**` yol kuralları |
| Audit | `JpaAuditingConfig` → `currentUser.findId()` |
| Brute-force | `login_attempts`, anahtar `IP_email`; 5 deneme → 1 saat engel. Kayıt: `register_IP`, 10 deneme → 1 saat |
| Altyapı | İnternet ─TLS─► reverse proxy ─► client nginx ─► server; iki yüzey (public, internal) aynı DB'yi paylaşır |

`CurrentUser` bugün yalnızca üç yerde kullanılıyor: `changePassword`, `requireSuperadmin` (`UserServiceImpl`) ve auditing.
Portal modülleri henüz yazılmadığı için **yapıyı değiştirmenin en ucuz zamanı şimdi.**

### 2.2 Korunacak güçlü yönler

- Refresh token rotation; DB'de sadece SHA-256 hash; rotation atomik `UPDATE … WHERE current_token_hash = :old`.
- Çok sekmeli yarış için 30 sn pencere; pencere dışındaki eski token çalınma sayılıp oturum iptal ediliyor.
- Cookie `HttpOnly` + `SameSite=Strict` + `Path=/api/auth`.
- Kullanıcı keşfine karşı önlem: kayıtsız e-postada sahte hash; yanlış yüzeydeki rol yanlış şifreyle aynı cevabı alıyor.
- `bearerTokenResolver` public auth yollarında `Authorization`'ı yok sayıyor.
- Access token sadece bellekte; RS256; `kid` ile anahtar değişimi; CORS'ta açık origin listesi.
- Yüzey ayrımı iki katmanlı (nginx + server); admin şifre sıfırlama/pasife alma/silmede tüm oturumlar iptal ediliyor.

---

## 3. Bulgular

Önem: **K** kritik, **Y** yüksek, **O** orta, **D** düşük. Hepsi kapatılacak; önem sadece sırayı belirler (§16).

### 3.1 Oturum ve token

| # | Önem | Bulgu | Kanıt | Çözüm |
|---|---|---|---|---|
| S1 | **Y** | **Oturumun mutlak üst sınırı yok.** Her rotation `expires_at`'ı 90 gün öteliyor; düzenli kullanılan (ya da çalınıp düzenli yenilenen) oturum sonsuza kadar yaşıyor | `AuthServiceImpl.refresh` → `rotate(..., now.plus(refreshTokenTtl))` | §8.1 |
| S2 | **Y** | **Rol, aktiflik ve iptal ~15 dk gecikmeli.** Yetki JWT'deki `role`'den geliyor; logout ya da pasife alınan kullanıcının access token'ı 15 dk daha geçerli. `requireSuperadmin` bu claim'e dayanıyor: yetkisi düşürülen süperadmin 15 dk daha personel hesabı yönetebilir | §8.5 "Bilinen sınır", `UserServiceImpl.requireSuperadmin` | §6, §8.2 |
| S3 | **Y** | **Yüzeyler arası token taşıma.** İki yüzey aynı anahtar ve `iss` ile imzalıyor (compose'da `./server/keys` paylaşılıyor); token'da yüzey bilgisi (`aud`) yok. Kapalı ağdan sızan bir ADMIN token'ı dışarıdaki sunucuda `anyRequest().authenticated()` yollarında (ör. `PUT /api/auth/password`) kabul edilir | `docker-compose.yml` keys volume; `AccessTokenIssuer` | §9.1 |
| S4 | **O** | **30 sn penceresi bağlamsız.** Pencere içinde önceki refresh token'ı getiren **herkes** yeni access token alır; tarayıcı/cihaz kontrolü yok | `reuseWithinGracePeriod` | §8.3 |
| S5 | **O** | **Şifre değişikliğinde mevcut oturumun token'ı yenilenmiyor.** Kurban kendi oturumundan şifre değiştirirse, aynı oturumun çalınmış refresh token'ı geçerli kalır | `changePassword` → `revokeAllByUserIdExcept(current)` | §8.4 |
| S6 | **O** | **Kullanıcı başına oturum sayısı sınırsız.** Unutulmuş/çalınmış oturumlar görünmez biçimde birikir; tablo sınırsız büyür | `openSession` | §8.5 |
| S7 | **O** | **JWT'de e-posta var.** Token istemcide okunabilir (kişisel veri), e-posta değişince 15 dk eski kalır | `AccessTokenIssuer` `email` claim'i | §9.2 |
| S8 | **D** | **`typ` başlığı yok.** Access token başka amaçla üretilmiş bir JWT'den ayırt edilemiyor (RFC 9068 `at+jwt`) | `AccessTokenIssuer` header | §9.2 |
| S9 | **D** | **Oturum id'si sıralı (`IDENTITY`) ve token'da açık.** Toplam oturum sayısı ve büyüme hızı dışarıdan okunabiliyor | `UserSession.id`, `sid` claim'i | §9.2 |

### 3.2 Kimlik doğrulama ve brute-force

| # | Önem | Bulgu | Kanıt | Çözüm |
|---|---|---|---|---|
| S10 | **K** | **Şifre değiştirmede deneme sınırı yok → hesap ele geçirme.** Çalınmış bir access token'la (15 dk) `PUT /api/auth/password` üzerinden mevcut şifre sınırsız denenebilir; tutturulunca şifre değişir ve kurbanın **diğer bütün oturumları kapanır** | `AuthServiceImpl.changePassword` (sayaç yok) | §10.1 |
| S11 | **Y** | **Kapalı ağda `X-Forwarded-For` taklidi → brute-force koruması atlatılır.** `forward-headers-strategy=native` Tomcat'in varsayılan güvenilir proxy listesini (özel IP aralıkları) kullanır. Kapalı ağdaki istemcilerin IP'si de özel aralıkta olduğu için zincirde güvenilir sayılır ve saldırganın yazdığı `X-Forwarded-For` değeri istemci IP'si olur. Her denemede IP değiştirilerek `IP_email` anahtarı sıfırlanır. Dış proxy `X-Forwarded-For` yazmıyorsa aynı durum dışarıda da oluşur | `application.yml` `forward-headers-strategy`; nginx `$proxy_add_x_forwarded_for` | §10.2 *(doğrulanacak, §18)* |
| S12 | **Y** | **Brute-force sadece `IP_email` anahtarlı.** (a) Tek hesaba farklı IP'lerden dağıtık saldırı sınırsız; (b) tek IP'den çok sayıda hesaba "password spraying" sınırsız | `AuthServiceImpl.login` `attemptKey` | §10.3 |
| S13 | **O** | **Engel kontrolü yarışa açık.** `ensureNotBlocked` → şifre kontrolü → `recordFailure` sırası "kontrol et, sonra yap"; aynı anda gönderilen N istek engel yazılmadan önce geçer, 5 deneme sınırı aşılır | `LoginAttemptServiceImpl` | §10.4 |
| S14 | **O** | **Login isteğinde uzunluk sınırı yok.** Çok uzun e-posta, `attempt_key` (300) sınırını aşar: `recordFailure` hata verir, istek 500 döner ve deneme **sayılmaz**. Çok uzun şifre gereksiz CPU ve log yükü üretir | `LoginRequest` (`@Size` yok) | §10.5 |
| S15 | **Y** | **Yönetim hesaplarında ikinci faktör yok.** SUPERADMIN tek şifreyle korunuyor | Security_Roadmap.md §4.3 (planlı, yapılmadı) | §10.6 |
| S16 | **O** | **Şifre politikası zayıf.** Sadece en az 8 karakter; yaygın/sızmış şifre kontrolü yok | `ChangePasswordRequest`, `UserCreateRequest` | §10.7 |

### 3.3 Altyapı ve tarayıcı güvenliği

| # | Önem | Bulgu | Kanıt | Çözüm |
|---|---|---|---|---|
| S17 | **Y** | **CSP yok.** Access token bellekte durduğu için XSS doğrudan oturum çalmak demek; ana savunma CSP ve şu an tanımlı değil | `client/nginx/*.conf.template` | §11.1 |
| S18 | **O** | **nginx güvenlik başlıkları bazı yanıtlarda düşüyor.** Bir `location` kendi `add_header`'ını tanımlarsa `server` seviyesindekiler miras alınmaz. `.js/.css` ve `/i18n/` yanıtlarında `nosniff`, `X-Frame-Options`, `Referrer-Policy` yok | `location ~* \.(?:js|css)$`, `location /i18n/` | §11.1 |
| S19 | **O** | **HSTS ve `Permissions-Policy` yok** (nginx seviyesinde) | nginx şablonları | §11.1 |
| S20 | **Y** | **Kapalı ağda HTTP'ye izin veriliyor.** `COOKIE_SECURE=false` ile yönetici şifresi ve refresh token yerel ağda düz metin gider | deploy/README.md "Kapalı ağda HTTPS yoksa…" | §11.2 |
| S21 | **O** | **Private key herkes tarafından okunabilir.** Kurulum `chmod 644 keys/*.pem` diyor; sunucudaki her kullanıcı/süreç imza anahtarını okuyabilir ve token üretebilir | deploy/README.md | §11.3 |
| S22 | **D** | **Swagger yolları prod config'inde `permitAll`.** Kapalılık sadece `springdoc.*.enabled=false`'a bağlı; bir ayar hatası API dokümanını herkese açar | `SecurityConfig` | §11.4 |
| S23 | **D** | **Dev-login loopback kontrolü proxy arkasında taklit edilebilir** (S11 ile aynı mekanizma, `X-Forwarded-For: 127.0.0.1`). Sadece dev profilinde ve nginx yolu kapatıyor | `DevLoginController` | §11.4 |

### 3.4 Performans ve frontend

| # | Önem | Bulgu | Kanıt | Çözüm |
|---|---|---|---|---|
| S24 | **O** | **Refresh pahalı.** Her refresh: oturum araması + `users.findById` + rotate `UPDATE` + menü sorgusu (4 sorgu) | `buildSessionInfo` → `menuService.getMenuTree` | §12 |
| S25 | **O** | **Her sekme ayrı refresh yapıyor.** Her sekmenin kendi zamanlayıcısı var (~14 dk) ve her F5'te refresh tekrarlanıyor; N sekme = N kat sorgu ve 30 sn penceresine düşme | `session.effects.ts` `scheduleRefresh$` | §14 |
| S26 | **O** | **`SessionInfo` kuralı sınırsız.** "Kullanıcıya bağlı yeni değer → buraya ekle" kuralı her refresh cevabını şişirir | `SessionInfo.java` javadoc | §13 |
| S27 | **O** | **Sekmeler arası logout yok.** Bir sekmede çıkış yapılınca diğerleri 15 dk daha çalışıyor | `session.effects.ts` | §14 + S2 çözümü |

### 3.5 Gözlemlenebilirlik ve kod sağlamlığı

| # | Önem | Bulgu | Kanıt | Çözüm |
|---|---|---|---|---|
| S28 | **O** | **Güvenlik olayları kaydı yok.** Login başarı/başarısızlık, engel, refresh çalınması, şifre değişikliği, oturum iptali kalıcı olarak kayda geçmiyor; sadece uygulama logu var | Security_Roadmap.md §4.2 (planlı) | §15.1 |
| S29 | **O** | **Yanıltıcı "reuse detected" uyarısı.** Logout ile refresh yarışında `rotate` 0 döner ve gerçek çalınma olmadığı halde uyarı yazılır. Gürültü, gerçek çalınma uyarılarını gizler | `reuseWithinGracePeriod` | §8.3 |
| S30 | **O** | **`CurrentUser.sessionId()` claim yoksa NPE.** İkinci bir token kaynağı eklenirse 500 döner | `CurrentUser.sessionId()` | §6.2 |
| S31 | **O** | **`CurrentUser` authentication tipine bağlı.** `findJwt()` `instanceof JwtAuthenticationToken` yapıyor; converter değişince `findId()` sessizce boş döner, **audit alanları uyarısız boş kalır** | `CurrentUser.findJwt()` | §6.2 |
| S32 | **D** | **`last_used_at` adı yanıltıcı.** Sadece rotation'da güncelleniyor; gerçekte "son yenileme zamanı" | `UserSessionRepository.rotate` | §8.6 |
| S33 | **D** | **401 cevabı sebebi ayırt etmiyor.** Entry point her durumda genel `unauthorized` döner; istemci "süre doldu" ile "oturum iptal edildi"yi ayıramaz, iptalde de gereksiz bir refresh denemesi yapar | `RestAuthenticationEntryPoint` | §6.2 |
| S34 | **D** | **Kişisel veri saklama süresi tanımsız.** `user_sessions` IP ve user-agent tutuyor (KVKK); aktif oturumda 90 gün+ saklanıyor, aydınlatma metninde yer alması gerekiyor | `UserSession` | §15.2 |

### 3.6 Önleyici kurallar (ilgili kod henüz yok)

Bu maddeler mevcut bir açık değil, mezunkart modülleri yazılırken **baştan** uyulacak kurallardır. Başka projelerde görülmüş
hatalardan çıkarıldılar; önem derecesi kural ihlal edilirse oluşacak açığın derecesidir.

| # | Önem | Risk | Kural |
|---|---|---|---|
| S35 | **K** | **Sıralama ve sayfalamadan SQL injection ve veri dökümü.** İstemcinin gönderdiği sıralama alanı ya da yönü SQL'e metin olarak eklenirse injection olur; sayfa boyutu sınırsızsa tek istekte tüm tablo çekilir | §7 kural 7 |
| S36 | **K** | **Loglarda şifre, token ve kişisel veri.** İstek/cevap gövdelerinin olduğu gibi loglanması login şifrelerini, token'ları ve kişisel veriyi log sistemine taşır | §15.3 |
| S37 | **Y** | **Rate limit'in kendisinin hizmet dışı bırakma aracına dönüşmesi.** Endpoint başına herkes için ortak sayaç ya da kurum başına sayaç, tek bir kişinin (giriş yapmamış biri dahil) bir ucu herkese kapatmasına izin verir; temizlenmeyen sayaç haritaları belleği tüketir | §10.8 |
| S38 | **Y** | **Sessizce devre dışı kalan güvenlik ayarları ve bellek taşması.** Bean ezmeye izin verilirse aynı adlı güvenlik bean'leri birbirini ezer ve kurallar uyarısız devreden çıkar; bütün istek/cevap gövdelerinin belleğe kopyalanması büyük dosyalarda bellek taşmasına yol açar | §11.5 |

---

## 4. PSC'den (WebBackend) alınan dersler

PSC zengin kullanıcı bilgisini `HttpSession`'da tutuyor. Fikir doğru; şu hatalar **tekrarlanmayacak**:

- Aynı nesneyi birden fazla login yolunda elle doldurmak (mobilde `userType`, `projectIds` boş kaldı, filtreler atlandı).
- Değiştirilebilir oturum nesnesi (başkasının yetkileri, işlemi yapanın oturumuna yazıldı).
- İstemciden gelen id listesine güvenmek (`getagentgroups` içindeki `projectIds`).
- Oturumda şifre tutmak; kontrolsüz cast; varsayılanı "izin ver" olan yetkiler.
- Bellekte, `Serializable` olmayan session: yeniden başlatmada herkes düşüyor, yatay ölçeklenmiyor.
- Login'de session ID'nin yenilenmemesi.

---

## 5. Kararlar

| # | Karar | Çözdüğü |
|---|---|---|
| K1 | JWT, RS256, refresh rotation ve cookie altyapısı korunur; aşağıdaki sertleştirmelerle | §2.2 |
| K2 | Zengin bilgi **JWT'ye konmaz**; JWT'de sadece `sub`, `sid`, `aud`, `iss`, `iat`, `exp` (+ geçiş için `role`) | S7 |
| K3 | `HttpSession` **kullanılmaz** | PSC dersleri |
| K4 | Bağlam `sid` anahtarıyla **Caffeine**'de tutulur; doğruluk kaynağı DB'dir | Performans |
| K5 | Önbellek `AuthContextCache` arayüzü arkasındadır | Replika artışı (§17) |
| K6 | `AuthContext` değişmez `record`; **tek** `AuthContextFactory` kurar | PSC dersleri |
| K7 | Yetki kararları JWT claim'inden değil **`AuthContext`'ten** verilir | S2 |
| K8 | Oturum geçerliliği her istekte bağlam üzerinden kontrol edilir; önbellekte yoksa DB | S2, S27 |
| K9 | Oturumların mutlak ömrü ve kullanıcı başına sayı sınırı vardır | S1, S6 |
| K10 | Token yüzeye bağlıdır (`aud`); her yüzeyin **ayrı anahtar çifti** vardır | S3 |
| K11 | Kimlik doğrulayan **her** uç (login, şifre değiştirme, ileride 2FA) aynı çok katmanlı deneme sınırını kullanır | S10, S12, S13 |
| K12 | İstemci IP'si sadece **açıkça tanımlanmış** güvenilir proxy'lerden alınır | S11, S23 |
| K13 | Her iki yüzeyde TLS zorunlu; prod'da `cookie-secure=false` ile uygulama açılmaz | S20 |
| K14 | CSP ve güvenlik başlıkları her yanıtta | S17–S19 |
| K15 | Bağlamda sır ve büyük veri yok; yetkiler `enum`, varsayılan **reddet** | PSC dersleri |
| K16 | Kullanıcının kendi verisi `/me` uçlarından, kapsamla sorgulanır; kimlik id'si istemciden alınmaz | IDOR |
| K17 | Değişiklikte **commit sonrası** evict + kısa TTL emniyet kemeri | S2 |
| K18 | Güvenlik olayları kalıcı tabloya yazılır | S28 |
| K19 | Sıralama alanları izin listesinden seçilir; sayfa boyutunun üst sınırı vardır; SQL'e istemci metni eklenmez | S35 |
| K20 | İstek/cevap gövdesi varsayılan olarak loglanmaz; loglanan her şey maskelenir; loglama istek thread'ini bekletmez | S36 |
| K21 | Genel rate limit kişi bazlıdır (kullanıcı ya da IP); herkes için ortak sayaç yoktur; sayaç haritaları boyut ve süre sınırlıdır | S37 |
| K22 | Bean ezme kapalı; her yüzeyde tek, adı benzersiz güvenlik zinciri; gövdeler belleğe kopyalanmaz, dosyalar akış olarak işlenir | S38 |

---

## 6. AuthContext

### 6.1 Mimari

```
İstek (Authorization: Bearer <JWT>)
  │
  ▼
BearerTokenAuthenticationFilter ── RS256, exp, iss, aud (= bu yüzey), typ = at+jwt          (S3, S8)
  │
  ▼
AuthContextJwtConverter  (JwtAuthenticationConverter'ın yerine)
  │   sub ve sid zorunlu → yoksa 401                                                        (S30)
  ├── AuthContextCache.get(sid) ──► var ve ctx.userId == sub ──► kullan                     (DB yok)
  │
  └── yoksa ─► AuthContextFactory.build(sid)
                 ├─ user_sessions: var mı, revoked_at boş mu, expires_at ve
                 │   absolute_expires_at geçmemiş mi → değilse 401                          (S1, S2)
                 ├─ users: aktif mi, bu yüzeyde girebilir mi → değilse 401                  (S3)
                 ├─ domain bilgileri (mezun, birim, yetkiler) → 1–2 sorgu
                 └─ AuthContextCache.put(sid, ctx)
  │
  ▼
AuthContextAuthentication(principal = AuthContext, authorities = ROLE_<ctx.role>)            (S2)
  │
  ▼
Controller: @AuthenticationPrincipal AuthContext ctx   ya da   CurrentUser.context()
```

| Sınıf | Paket | Görevi |
|---|---|---|
| `AuthContext` | `security` | Değişmez kullanıcı bağlamı (`record`) |
| `AuthContextFactory` | `modules/auth` | Bağlamı DB'den kuran **tek** yer |
| `AuthContextCache` / `CaffeineAuthContextCache` | `security` | `get`, `put`, `evictSession`, `evictUser`, `evictAll` |
| `AuthContextJwtConverter` | `security` | JWT → `AuthContextAuthentication` |
| `AuthContextAuthentication` | `security` | `AbstractAuthenticationToken`; principal `AuthContext`, credentials `Jwt` |
| `AuthContextEvictor` | `modules/auth` | Commit sonrası evict (§8.2) |
| `MenuCache` | `modules/menu` | Rol başına menü ağacı (S24) |
| `AuthAttemptGuard` | `modules/auth` | Çok katmanlı deneme sınırı (§10) |
| `SecurityEventService` | `modules/auth` | Güvenlik olayı kaydı (§15.1) |
| `CurrentUser` | `security` | Facade korunur; değerler `AuthContext`'ten |

### 6.2 İçerik ve `CurrentUser` geçişi

```java
public record AuthContext(
        // --- çekirdek (kesin) ---
        long userId,
        long sessionId,
        Role role,
        String email,
        String fullName,
        Instant builtAt,
        // --- mezunkart alanları (2026-12-18'de netleşecek, §16-A) ---
        Long graduateId,              // örnek: USER rolü için mezun kaydı
        Set<Permission> permissions,  // örnek: yönetim tarafı ince yetkiler
        Set<Long> scopeUnitIds        // örnek: yöneticinin sorumlu olduğu birimler
) {
    public AuthContext {
        permissions = Set.copyOf(permissions);
        scopeUnitIds = Set.copyOf(scopeUnitIds);
    }

    public boolean can(Permission p) { return permissions.contains(p); }

    public void require(Permission p) {
        if (!can(p)) throw new ForbiddenException(AuthMessages.ACCESS_DENIED);
    }

    /** İstemcinin gönderdiği filtre id'lerini kullanıcının kapsamıyla kesiştirir. Liste yoksa kapsamın tamamı döner. */
    public Set<Long> restrictToScope(Collection<Long> requested) {
        if (requested == null || requested.isEmpty()) return scopeUnitIds;
        return requested.stream().filter(scopeUnitIds::contains).collect(Collectors.toUnmodifiableSet());
    }
}
```

```java
@Component
public class CurrentUser {
    public AuthContext context()   { return find().orElseThrow(() -> new IllegalStateException("No authenticated user")); }
    public long id()               { return context().userId(); }
    public Role role()             { return context().role(); }
    public long sessionId()        { return context().sessionId(); }   // primitive: NPE olamaz (S30)
    public Optional<Long> findId() { return find().map(AuthContext::userId); }

    private static Optional<AuthContext> find() {
        Authentication a = SecurityContextHolder.getContext().getAuthentication();
        return a != null && a.getPrincipal() instanceof AuthContext ctx ? Optional.of(ctx) : Optional.empty();
    }
}
```

- Metot imzaları aynı; `changePassword`, `requireSuperadmin` ve auditing değişmez. `requireSuperadmin` artık güncel rolü okur (S2).
- **Geçiş testi zorunlu (S31):** auditing ile kaydedilen kayıtta `createdBy` dolu olmalı.
- **Bir alanın bağlama girme kuralı** (dördü birden): birçok istekte kullanılıyor; kimlik, kapsam ya da yetki belirliyor;
  küçük; sır değil. **Girmeyecekler:** şifre/hash, token'lar, menü ağacı, tek ekranda kullanılan veriler, sık değişen sayaçlar.
- **401 sebebi (S33):** Converter iptal/süre dolması için `auth_session_revoked`, kimlik doğrulama hatası için
  `auth_session_expired` mesaj anahtarı taşıyan bir `OAuth2AuthenticationException` fırlatır; `RestAuthenticationEntryPoint`
  bu anahtarı cevaba yazar. İstemci `auth_session_revoked`'ta refresh denemeden login'e gider.

### 6.3 Akış

- **Login:** `openSession` → `AuthContextFactory.build(user, session)` → önbelleğe `put`. `SessionInfo` bu bağlamdan üretilir.
- **Normal istek:** Önbellekten okunur, DB'ye gidilmez. `ctx.userId() != sub` ise bağlam atılır, 401.
- **Önbellek kaçırma:** Factory oturumu ve kullanıcıyı DB'den doğrular; iptal, süre, pasiflik ya da yüzey uyumsuzluğunda 401.
- **Yetki:** Authority'ler `ctx.role()`'den üretilir; JWT'deki `role` claim'i karar için kullanılmaz.

---

## 7. API sözleşmesi: parametre azaltma kuralları

1. **Kendi verisi `/me` altındadır.** `/api/portal/me/**` uçları kimlik id'si almaz.
   ```java
   // ESKİ
   @GetMapping("/api/portal/profile/{graduateId}")
   public ApiResponse<ProfileDto> get(@PathVariable Long graduateId) { ... }

   // YENİ
   @GetMapping("/api/portal/me/profile")
   public ApiResponse<ProfileDto> get(@AuthenticationPrincipal AuthContext ctx) {
       return ApiResponse.success(profileService.get(ctx.graduateId()));
   }
   ```
2. **Id'li kaynaklar her zaman kapsamla sorgulanır.** Başkasına ait id gelirse 404 (varlığı da sızmaz).
   ```java
   Experience e = experienceRepository.findByIdAndGraduateId(id, ctx.graduateId())
           .orElseThrow(() -> new NotFoundException(GlobalMessages.RECORD_NOT_FOUND));
   ```
3. **Filtre listeleri kapsamla kesiştirilir:** `ctx.restrictToScope(request.unitIds())`.
4. **Request DTO'larında yasak alanlar:** `userId`, `graduateId`, `createdBy`, `role` ve kapsam belirleyen her alan.
   Bir ArchUnit testi `modules/**/dto` altındaki request record'larında bu adları yakalar.
5. **Servis katmanı `ctx` parametresi alır**, `CurrentUser`'ı kendisi çağırmaz.
6. **İnce yetkiler:** `@PreAuthorize("@perm.can('CARD_ISSUE')")`; yol kuralları ve `RoleHierarchy` aynen kalır.
7. **Sıralama ve sayfalama (S35):**
   - Sıralanabilir alanlar her uç için bir izin listesinde tanımlanır (API alan adı → entity alanı). Listede olmayan alan ya da
     `asc`/`desc` dışında bir yön **400** döner; sessizce yok sayılmaz.
   - `spring.data.web.pageable.max-page-size: 100` (öneri). "Hepsini getir" anlamına gelen değer (`-1`, `0`) kabul edilmez;
     tam döküm gereken yerde ayrı, yetkili bir dışa aktarma ucu yazılır.
   - Sorgular JPA/Criteria ya da parametreli native sorgu ile kurulur. İstemciden gelen hiçbir metin SQL'e birleştirilmez:
     kolon adı, yön, tablo adı ve `SET` alanları dahil.
8. **Toplu güncellemede alan listesi (S35):** "Gönderilen alanları güncelle" tipi uçlarda alan adları istemci JSON'unun
   anahtarlarından değil, DTO'nun sabit alanlarından gelir.

---

## 8. Oturum yaşam döngüsü

### 8.1 Mutlak ömür (S1)

- `user_sessions.absolute_expires_at = created_at + max-lifetime`.
- Rotation: `expires_at = min(now + refreshTokenTtl, absolute_expires_at)`; cookie `Max-Age` da aynı değere göre.
- `isUsable(now)`: `revoked_at == null && expires_at > now && absolute_expires_at > now`.
- Mevcut satırlar için data migration: `absolute_expires_at = created_at + max-lifetime`.

  | Yüzey | Kayan süre | Mutlak ömür |
  |---|---|---|
  | public (mezun) | 30 gün | 90 gün |
  | internal (yönetim) | 12 saat | 7 gün |

  *Değerler yarın ekiple netleşecek.*

### 8.2 Geçersiz kılma (evict) olayları (S2, S27)

| Olay | Çağrı |
|---|---|
| Logout | `evictSession(sid)` |
| Şifre değişikliği | `evictUser(userId)`, sonra mevcut oturum için yeni token (§8.4) |
| Refresh token çalınma tespiti | `evictSession(sid)` |
| Admin: şifre sıfırlama, pasife alma, silme | `evictUser(userId)` |
| Rol, yetki ya da kapsam değişikliği | `evictUser(userId)` |
| Oturum sınırı nedeniyle en eski oturumun kapanması | `evictSession(sid)` |
| Birim/yetki tanımı toplu değişiklik | `evictAll()` |
| Menü değişikliği | `MenuCache.evictAll()` |

- Evict **commit'ten sonra**: servis olay yayınlar, `AuthContextEvictor` `@TransactionalEventListener(phase = AFTER_COMMIT)` dinler.
- Emniyet kemeri: `expireAfterWrite = 10 dk`.

### 8.3 Refresh penceresi ve çalınma tespiti (S4, S29)

- `user_sessions`'a `user_agent_hash` (SHA-256) eklenir. 30 sn penceresi sadece **aynı user-agent**'tan gelen istekte uygulanır;
  farklı user-agent pencere içinde bile çalınma sayılır.
- `reuseWithinGracePeriod` iki durumu ayırır:
  - `session.revokedAt != null` → oturum zaten kapalı (logout yarışı): **debug** log, 401, uyarı yok.
  - `revokedAt == null` ve pencere dışında ya da farklı user-agent → çalınma: **warn** log, oturum iptali,
    `REFRESH_REUSE` güvenlik olayı (§15.1), 401.

### 8.4 Şifre değişikliği (S5)

- Diğer oturumlar iptal edilir **ve** mevcut oturumun refresh token'ı yeniden üretilir (yeni cookie). Çalınmış eski kopya geçersiz olur.

### 8.5 Oturum sayısı sınırı (S6)

- Kullanıcı başına en fazla **10** aktif oturum (yüzeye göre ayar). Yeni login'de sınır aşılıyorsa en eski
  (`last_refreshed_at` en küçük) oturum iptal edilir ve evict edilir.

### 8.6 `last_used_at` (S32)

- Kolonun anlamı dokümanda ve javadoc'ta "son yenileme zamanı" olarak düzeltilir; ad değişikliği ayrı bir migration ile yapılır
  (`ddl-auto=update` yeniden adlandırmayı desteklemez).
- "Aktif oturumlarım" ekranı yapılırsa ayrı `last_seen_at` kolonu, oturum başına en fazla 5 dakikada bir, asenkron güncellenir.

---

## 9. Token sertleştirme

### 9.1 Yüzeye bağlı token (S3)

- `AccessTokenIssuer` `aud` claim'ine çalışan yüzeyi yazar (`starterapp-public` / `starterapp-internal`).
- `JwtDecoder` validator'ına `aud` kontrolü eklenir: sadece bu yüzeyin değeri kabul edilir.
- **Her yüzeyin ayrı anahtar çifti** olur (compose'da `keys/public/`, `keys/internal/`). Anahtarlar ayrıldığında, bir yüzeyin
  imza anahtarı ele geçirilse bile diğer yüzey için token üretilemez.
- `refresh`'teki yüzey kontrolü (`surfacePolicy.allowsLogin`) korunur.

### 9.2 Token içeriği (S7, S8, S9)

- `email` claim'i kaldırılır; e-posta `AuthContext`'ten okunur. Geçiş süresince `role` claim'i kalabilir ama karar için kullanılmaz;
  frontend token içini okumadığı için sonradan o da kaldırılır.
- Header'a `typ: at+jwt` yazılır; decoder sadece bu tipi kabul eder.
- `sid` olarak sıralı id yerine oturumun **rastgele dış kimliği** kullanılır (`user_sessions.public_id`, UUID). DB'deki `id` içeride kalır.

---

## 10. Kimlik doğrulama sertleştirme

### 10.1 Şifre değiştirmede deneme sınırı (S10)

- `changePassword` `AuthAttemptGuard`'ı kullanır; anahtar `pwchange_userId`. 5 yanlış denemede 1 saat engel **ve** yanlışlar
  hesap sayacına da eklenir (§10.3).
- Engel olduğunda mevcut oturum iptal edilir ve `PASSWORD_CHANGE_BLOCKED` olayı yazılır: çalınmış token'la deneme yapan
  saldırganın oturumu kapanır.
- Yönetim yüzeyinde şifre değişikliği 2FA ile "yeniden doğrulama" (step-up) ister (§10.6).

### 10.2 İstemci IP'si (S11, S23)

- `server.tomcat.remoteip.internal-proxies` **açıkça** sadece client nginx container'ının adresine (ya da Docker ağının alt ağına)
  ayarlanır. Varsayılan özel IP listesine güvenilmez.
- Dış (TLS) reverse proxy `X-Forwarded-For`'u **üzerine yazar** (gelen değeri eklemez): `X-Forwarded-For $remote_addr`.
- Client nginx kendisinden önceki proxy'yi `set_real_ip_from` ile tanır ve server'a `X-Forwarded-For $remote_addr` gönderir.
- Server container'ı sadece nginx ağından erişilebilir (port dışarı yayınlanmaz; şu an `127.0.0.1:8080`).
- Dev-login, `X-Forwarded-For` başlığı içeren istekleri reddeder.
- Bir entegrasyon testi, `X-Forwarded-For` taklidiyle brute-force sayacının sıfırlanamadığını kanıtlar.

### 10.3 Çok katmanlı deneme sınırı (S12)

`AuthAttemptGuard` her kimlik doğrulama denemesinde üç sayacı birden işletir:

| Katman | Anahtar | Sınır (öneri) | Amaç |
|---|---|---|---|
| IP + hesap | `IP_email` | 5 / 1 saat | Mevcut davranış |
| Hesap | `acct_email` | 10 → artan bekleme (1 dk, 5 dk, 15 dk, 1 saat) | Dağıtık saldırı. Kalıcı kilit **yok**; aksi halde saldırgan kurbanı hesabından kilitleyebilir |
| IP | `ip_IP` | 30 / 15 dk | Password spraying |

- Hesap sayacı kayıtlı olmayan e-postalar için de tutulur (kullanıcı keşfi engellenir).
- Hesap katmanı tetiklendiğinde kullanıcıya bilgilendirme e-postası gönderilir (e-posta altyapısı geldiğinde; Security_Roadmap §4.10).

### 10.4 Yarışsız sayım (S13)

- Sıra değişir: **önce sayaç atomik olarak artırılır ve sınır kontrolü aynı sorguda yapılır**, sonra şifre kontrol edilir.
  Başarılı girişte `IP_email` sayacı silinir. Böylece eşzamanlı N istek sınırı aşamaz.

### 10.5 Girdi sınırları (S14)

- `LoginRequest.email`: `@Size(max = 254)`; `password`: `@MaxBytes(72)` (mevcut şifreler zaten bu sınırda).
- `attempt_key` kolonu en uzun anahtarı (`acct_` + 254) taşıyacak şekilde ayarlanır.
- Deneme kaydı hata verirse istek **reddedilir** (deneme sayılmadan devam edilmez).

### 10.6 İkinci faktör (S15)

- ADMIN ve SUPERADMIN için TOTP zorunlu (Security_Roadmap §4.3). Login iki adımlı olur: şifre → kısa ömürlü "mfa pending"
  token → TOTP → oturum. TOTP denemeleri de `AuthAttemptGuard` kullanır.
- Kritik işlemler (personel hesabı yönetimi, şifre değişikliği) son 10 dakika içinde TOTP ile yeniden doğrulama ister (step-up).
- *Bu madde ayrı bir iş paketi; auth context'ten sonra ilk iş olarak planlanır (§16).*

### 10.7 Şifre politikası (S16)

- En az 12 karakter (yeni şifreler için), en fazla 72 byte.
- Yaygın/sızmış şifre listesine karşı kontrol (yerel liste, ağ çağrısı yok). E-posta ve ad soyadı içeren şifre reddedilir.
- Mevcut kullanıcılar bir sonraki şifre değişikliğinde yeni kurala tabi olur.

### 10.8 Genel istek sınırı (S37)

Kimlik doğrulama denemeleri (§10.3) dışında tüm API için ayrı bir genel sınır uygulanır:

| Katman | Anahtar | Ne zaman | Sınır (öneri) |
|---|---|---|---|
| Anonim | İstemci IP'si (§10.2) | Kimlik doğrulamadan **önce** | 120 / dk |
| Kullanıcı | `userId` (bağlamdan) | Kimlik doğrulamadan sonra | 300 / dk |
| Pahalı uç | `userId` + uç | `@RateLimited("export")` gibi işaretli uçlarda | Uca göre |

- **Herkes için ortak sayaç yoktur:** "bu uca dakikada en fazla N istek" ya da "bu kuruma dakikada en fazla N istek" gibi
  sınırlar konmaz. Tek bir kişi böyle bir sınırı doldurup ucu herkese kapatabilir.
- Sayaçlar Caffeine'de, **boyut sınırlı** (`maximumSize`) ve **süreli** (`expireAfterAccess`) tutulur; sahte IP'lerle bellek
  doldurulamaz.
- 429 cevabı sadece `Retry-After` içerir; eşik değerleri ve sayaç anahtarı istemciye **verilmez**.
- Replika artarsa sayaçlar Redis'e taşınır (§17).

---

## 11. Altyapı ve tarayıcı güvenliği

### 11.1 Güvenlik başlıkları (S17, S18, S19)

- Bütün başlıklar tek bir `security-headers.conf` dosyasında toplanır ve **her `location`'da** `include` edilir
  (nginx'in `add_header` miras kuralı nedeniyle).
- **CSP** (başlangıç önerisi; Angular build'ine göre doğrulanacak):
  `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self';
  connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`
  - Önce `Content-Security-Policy-Report-Only` ile bir süre izlenir, sonra zorunlu hale getirilir.
  - `style-src 'unsafe-inline'` NG-ZORRO ihtiyacına göre değerlendirilir; mümkünse nonce'a geçilir.
- `Strict-Transport-Security: max-age=31536000; includeSubDomains` (TLS sonlandıran proxy'de).
- `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`.
- `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy` tüm yanıtlarda.
- `Cross-Origin-Opener-Policy: same-origin`.

### 11.2 TLS her iki yüzeyde zorunlu (S20)

- Kapalı ağ dahil TLS zorunlu (iç sertifika otoritesi ya da kurum sertifikası).
- Prod profilinde `app.session.cookie-secure=false` ise uygulama açılmaz (`SurfacePolicy`'deki "all" kontrolü gibi).
- deploy/README.md'deki "Kapalı ağda HTTPS yoksa `COOKIE_SECURE=false`" seçeneği kaldırılır.

### 11.3 Anahtar dosyaları (S21)

- Private key izni `600` (ya da container kullanıcısına `400`); public key `644`.
- Swarm'da Docker secret olarak verilir; repoya ve imaja girmez (mevcut kural).
- Anahtar değişimi takvimi: yılda bir ya da sızıntı şüphesinde hemen (`previous-key` mekanizması mevcut).

### 11.4 Prod'da kapalı yollar (S22, S23)

- Swagger `requestMatchers(...).permitAll()` satırı sadece dev profilinde eklenir; prod'da bu yollar `denyAll`.
- Dev-login: §10.2.

### 11.5 Uygulama ayarları (S38)

- `spring.main.allow-bean-definition-overriding` **açılmaz** (Spring Boot varsayılanı kapalıdır). Aynı adlı iki bean
  uygulamanın açılmasını engeller; güvenlik kuralı sessizce devreden çıkmaz.
- Her yüzeyde tek `SecurityFilterChain`; bean adları benzersiz. Bir test, beklenen zincir sayısını ve her zincirin hangi
  yolları kapsadığını doğrular.
- Güvenlik filtreleri `@Component` olarak tanımlanmaz (Spring Boot onları otomatik olarak bütün yollara ikinci kez ekler);
  zincire `addFilterBefore/After` ile eklenir ya da `FilterRegistrationBean.setEnabled(false)` ile otomatik kayıt kapatılır.
- İstek/cevap gövdesini belleğe kopyalayan sarmalayıcılar (`ContentCaching*Wrapper`) global olarak kullanılmaz. Dosya yükleme
  ve indirme akış (stream) olarak işlenir; `spring.servlet.multipart.max-file-size` ve `max-request-size` iş ihtiyacına göre
  dar tutulur.

---

## 12. Refresh maliyeti (S24)

| Adım | Şu an | Yeni |
|---|---|---|
| Oturum araması | DB | DB (zorunlu) |
| Kullanıcı (`findById`) | DB | Önbellekteki bağlam; yoksa Factory |
| Rotation `UPDATE` | DB | DB (zorunlu) |
| Menü ağacı | DB | `MenuCache` |
| **Toplam** | **4 sorgu** | **2 sorgu** (önbellek isabetinde) |

Pasife alma, rol değişikliği ve silme `evictUser` yaptığı için önbellekteki bağlam güncel kabul edilir; önbellekte yoksa
Factory kullanıcıyı DB'den doğrular. Güvenlik kaybı yoktur.

---

## 13. `SessionInfo` içerik kuralı (S26)

`SessionInfo.java` javadoc'u ve Backend_Architecture.md §8.6 bu kurala göre güncellenir:

- **Girer:** küçük, seyrek değişen ve **her ekranda** gereken veri: kullanıcı özeti, rol, menü, yetki listesi, mezun özeti.
- **Girmez:** listeler, sayfalı veri, sayaçlar, profil detayı, tek ekranda kullanılan her şey.
- Kullanıcıya ait alanlar `AuthContext`'ten türetilir.

---

## 14. Frontend (S25, S27)

- **Ortak logout:** `BroadcastChannel('auth')`. `cleared` olan sekme `{type: 'logout'}` yayınlar; diğerleri API çağırmadan
  `cleared` dispatch eder. Sunucu tarafında eski token zaten 401 alır (S2).
- **Tek refresh:** Refresh `navigator.locks.request('auth-refresh', ...)` içinde yapılır. Refresh yapan sekme sonucu
  `{type: 'refreshed', info}` olarak yayınlar; diğerleri yeni `SessionInfo`'yu alıp zamanlayıcılarını baştan kurar.
- Kanal mesajında access token taşınır; kanal aynı origin'le sınırlı. Mesaj localStorage'a **yazılmaz**.
  Asıl XSS savunması CSP'dir (§11.1).
- `auth_session_revoked` cevabında refresh denenmez, doğrudan login'e gidilir (S33).
- İstemci servislerinden `userId`/`graduateId` parametreleri kaldırılır.
- Menü/buton görünürlüğü güvenlik değildir.

---

## 15. Gözlemlenebilirlik ve uyum

### 15.1 Güvenlik olayları (S28)

`security_events` tablosu (teknik tablo, soft delete yok):

| Kolon | Açıklama |
|---|---|
| `id`, `occurred_at` | |
| `type` | `LOGIN_SUCCESS`, `LOGIN_FAILURE`, `LOGIN_BLOCKED`, `REFRESH_REUSE`, `SESSION_REVOKED`, `PASSWORD_CHANGED`, `PASSWORD_CHANGE_BLOCKED`, `SESSION_LIMIT_EVICTED`, `MFA_*` |
| `user_id` (nullable), `session_id` (nullable) | |
| `ip`, `user_agent` | |
| `trace_id` | `TraceIdFilter` ile ilişkilendirme |
| `detail` | Kısa açıklama; şifre ya da token **asla** yazılmaz |

- Yazma işlemi ana transaction'dan bağımsızdır (`REQUIRES_NEW`): başarısız login'in kaydı, hemen ardından fırlatılan 401 ile geri alınmaz.
- Süperadmin metrik paneli (Security_Roadmap §4.9) bu tabloyu okur.

### 15.2 Kişisel veri (S34)

- `user_sessions` ve `security_events`'teki IP ve user-agent için saklama süresi: oturum bitişinden ya da olaydan sonra
  **180 gün** (öneri; hukuk ile netleşecek). `AuthCleanupJob` bu süreye göre siler.
- Aydınlatma metnine eklenir.

### 15.3 Log içeriği (S36)

- İstek ve cevap gövdeleri **varsayılan olarak loglanmaz.** İstek logu sadece yöntem, yol (sorgu parametreleri olmadan),
  durum kodu, süre, `trace_id` ve `userId` içerir.
- Gövde loglamak gereken bir uç varsa izin listesine eklenir ve alanlar maskelenir: `password`, `currentPassword`,
  `newPassword`, `token`, `accessToken`, `refreshToken`, `otp`, `Authorization` ve `Cookie` başlıkları ile TC kimlik no,
  telefon ve e-posta gibi kişisel veriler. Maskeleme tek bir yardımcıda yapılır ve test edilir.
- Token'lar hiçbir log satırına yazılmaz; hata loglarında bile en fazla token'ın SHA-256 hash'inin ilk 8 karakteri yazılır.
- Dış log sistemine gönderim **asenkron** ve sınırlı bir kuyruk üzerinden yapılır; kuyruk dolarsa log atılır, istek beklemez.
  Log istemcisi uygulama açılışında **bir kez** kurulur, istek başına kurulmaz.

---

## 16. Uygulama sırası (2026-12-18'den itibaren)

**A. Analiz: hangi alanlar bağlama girecek**
1. Request DTO'larında ve `@PathVariable`/`@RequestParam`'larda kullanıcıya ait id'leri listele.
2. Servislerde `currentUser.id()` ile başlayıp hemen ardından yapılan sorguları listele (en güçlü adaylar).
3. Her istekte tekrarlanan yetki/kapsam kontrollerini listele.
4. Listeyi §6.2'deki kurala göre ele; `AuthContext`'in son halini yaz.

**B. Faz 1: Kritik ve yüksek açıklar** (bağlamdan bağımsız, önce)
1. S10: şifre değiştirmede deneme sınırı.
2. S11, S23: güvenilir proxy ayarı ve `X-Forwarded-For` üzerine yazma; taklit testi.
3. S12, S13, S14: `AuthAttemptGuard` (çok katmanlı, yarışsız sayım, girdi sınırları).
4. S1, S5, S6: mutlak ömür, şifre değişikliğinde token yenileme, oturum sınırı.
5. S3, S7, S8, S9: `aud`, ayrı anahtar çiftleri, `typ`, e-postasız token, rastgele `sid`.
6. S17–S21: başlıklar, CSP (report-only ile başla), TLS zorunluluğu, anahtar izinleri.
7. S36, S37, S38: log maskeleme ve asenkron gönderim, genel istek sınırı, bean ezme kapalı ve zincir testi.
   (Bunlar altyapı; modüller yazılmaya başlamadan önce yerinde olmalı.)

**C. Faz 2: AuthContext**
1. `AuthContext`, `AuthContextCache`, `CaffeineAuthContextCache`, `AuthContextFactory`.
2. `AuthContextJwtConverter` + `AuthContextAuthentication`; `CurrentUser` geçişi; auditing testi (S2, S30, S31, S33).
3. `AuthContextEvictor` ve §8.2'deki olaylar; `MenuCache` (S24).
4. Login/refresh'in `SessionInfo`'yu bağlamdan üretmesi; `SessionInfo` kuralı (S26).
5. S4, S29: user-agent bağlı pencere ve log ayrımı.

**D. Faz 3: Frontend, gözlemlenebilirlik, endpoint'ler**
1. BroadcastChannel + Web Locks; `auth_session_revoked` davranışı (S25, S27).
2. `security_events` ve saklama süreleri (S28, S34); `last_used_at` düzeltmesi (S32); Swagger yolları (S22).
3. Endpoint'lerin §7 kurallarına geçirilmesi (sıralama izin listesi ve sayfa sınırı dahil, S35); ArchUnit testi.
4. Backend_Architecture.md §8.5 (bilinen sınır kalkıyor), §8.6, §8.7, §13 ve deploy/README.md'nin güncellenmesi.

**E. Faz 4: İkinci faktör ve şifre politikası** (S15, S16) — ayrı iş paketi, Faz 3'ün hemen ardından.

---

## 17. Swarm ve replika notu

- Şu an Swarm'da **tek replika**, uygulama monolith; Caffeine yeterli.
- Yeniden başlatmada önbellek boşalır, bağlam DB'den kurulur; **kimse oturumdan düşmez.**
- Replika artarsa: ya TTL 30–60 sn'ye düşer (basit), ya `AuthContextCache`'in Redis uygulaması + pub/sub ile evict (doğru).
  `AuthAttemptGuard` sayaçları zaten DB'de olduğu için replikadan bağımsızdır.

---

## 18. Test planı

| Senaryo | Beklenen | Bulgu |
|---|---|---|
| Çalınmış token'la şifre değiştirmede 6. yanlış deneme | 429, oturum iptal, `PASSWORD_CHANGE_BLOCKED` olayı | S10 |
| Her denemede farklı `X-Forwarded-For` ile login | Sayaç sıfırlanmaz; 6. denemede engel | S11 |
| 20 farklı IP'den tek hesaba yanlış deneme | Hesap katmanı artan bekleme uygular | S12 |
| Tek IP'den 40 farklı hesaba deneme | IP katmanı engeller | S12 |
| Aynı anda 20 paralel yanlış login | En fazla 5 deneme şifre kontrolüne ulaşır | S13 |
| 1000 karakterlik e-posta ile login | 400, 500 değil; deneme sayılır | S14 |
| `absolute_expires_at` geçmiş oturumla refresh | 401; rotation ömrü uzatmaz | S1 |
| Logout sonrası eski access token | 401, 15 dk beklemeden | S2 |
| Rolü düşürülen süperadminin personel işlemi | 403/422, hemen | S2 |
| Internal yüzeyin token'ı public yüzeyde | 401 (`aud` uyuşmaz) | S3 |
| Pencere içinde farklı user-agent ile eski refresh token | Çalınma: oturum iptal, 401 | S4 |
| Şifre değişikliğinden sonra mevcut oturumun eski refresh token'ı | 401 | S5 |
| 11. login | En eski oturum iptal | S6 |
| `typ` olmayan ya da `email` içeren eski biçim token | 401 (geçiş penceresi sonrası) | S7, S8 |
| CSP başlığı tüm yanıtlarda (index, js, css, i18n, api) | Var | S17, S18 |
| Prod profilinde `cookie-secure=false` | Uygulama açılmaz | S20 |
| `sid` claim'i olmayan token | 401, NPE yok | S30 |
| Auditing ile kaydedilen kayıt | `createdBy` dolu | S31 |
| Logout ile refresh yarışı | 401, warn logu yok | S29 |
| İptal edilmiş oturumla API isteği | 401 `auth_session_revoked`, istemci refresh denemez | S33 |
| Refresh başına sorgu sayısı (önbellek isabeti) | 2 | S24 |
| İki sekme açıkken zamanlayıcı | Tek `/refresh` | S25 |
| Bir sekmede logout | Diğer sekme login'e düşer | S27 |
| Her güvenlik olayı | `security_events`'te kayıt; şifre/token içermez | S28 |
| Başkasının kaynak id'si | 404 | K16 |
| Kapsam dışı filtre id'leri | Sonuçta yok | K16 |
| Request DTO'sunda `userId` alanı | ArchUnit testi kırılır | K16 |
| Yeniden başlatma sonrası istek | Bağlam DB'den kurulur, oturum devam eder | K3 |
| Rollback olan transaction içinde evict | Önbellek değişmez | K17 |
| Listede olmayan sıralama alanı ya da `asc`/`desc` dışı yön | 400; sorgu çalışmaz | S35 |
| `size=-1`, `size=0` ya da `size=100000` | 400 ya da üst sınıra çekilir; tüm tablo dönmez | S35 |
| Login ve şifre değiştirme sonrası log ve dış log sistemi | Şifre, token ve cookie hiçbir kayıtta yok | S36 |
| Dış log sistemi kapalıyken istek | Gecikme yok, istek başarılı, thread sayısı artmıyor | S36 |
| Tek kullanıcı ya da giriş yapmamış biri bir ucu sınır üstü çağırır | Sadece o kişi 429 alır; diğer kullanıcılar etkilenmez | S37 |
| Her istekte farklı sahte IP ile 1 milyon istek | Sayaç haritası boyut sınırını aşmaz | S37 |
| 429 cevabı | Eşik ve sayaç anahtarı içermez | S37 |
| Aynı adlı ikinci bir güvenlik bean'i eklenir | Uygulama açılmaz | S38 |
| Büyük dosya indirme/yükleme | Heap kullanımı dosya boyutuyla artmaz | S38 |

---

## 19. Doğrulanacak teknik varsayımlar

Bu doküman hazırlanırken kütüphane dokümanlarına erişilemedi; Spring Boot 4.1.1 / Spring Security 7 ile kontrol edilecek:
- Özel `Converter<Jwt, AbstractAuthenticationToken>` sonucunun principal'ı `@AuthenticationPrincipal AuthContext` ile alınabiliyor mu?
- Converter içinden fırlatılan `OAuth2AuthenticationException` `RestAuthenticationEntryPoint`'e ulaşıyor mu; mesaj anahtarı taşınabiliyor mu?
- `RoleHierarchy` özel `AbstractAuthenticationToken` ile çalışıyor mu (beklenen: evet)?
- Tomcat `RemoteIpValve`'in varsayılan `internal-proxies` listesi ve zincirdeki bütün IP'ler güvenilir olduğunda hangi IP'yi
  seçtiği (S11'in kanıtı entegrasyon testiyle alınacak).
- `NimbusJwtDecoder`'da `typ` başlığı kontrolünün nasıl ekleneceği (`JOSEObjectTypeVerifier`).
- `BCryptPasswordEncoder.matches`'in 72 byte üstü girdide davranışı.
- Caffeine sürümü Spring Boot bağımlılık yönetiminde var mı?
- Hedef tarayıcılarda `BroadcastChannel` ve Web Locks desteği (yoksa `storage` event'ine geri düşülür).
- `spring.data.web.pageable.max-page-size` özelliğinin adı ve davranışı (sınırı aşan değeri reddediyor mu, sınıra mı çekiyor?).
- `allow-bean-definition-overriding`'in Spring Boot 4.1.1'de varsayılan olarak kapalı olduğu.
- NG-ZORRO'nun CSP altında `style-src 'unsafe-inline'` olmadan çalışıp çalışmadığı.

---

## 20. Açık sorular

- §8.1 kayan süre / mutlak ömür değerleri.
- §8.5 oturum sınırı (10) ve §10.3 deneme sınırları uygun mu?
- §10.6 2FA'nın zamanlaması: Faz 4 mü, canlıya çıkıştan önce zorunlu mu? (Öneri: canlıdan önce.)
- §15.2 kişisel veri saklama süresi (hukuk ile).
- Yönetim tarafında rol dışında ince yetki ihtiyacı ve kapsam kavramı var mı?

---

## 21. Gündem: Swarm kullanımı ve gerekliliği (2026-12-18'de konuşulacak)

**Bugünkü durum:** Swarm'da tek replika; uygulama monolith; proje henüz canlıda değil. Neden Swarm seçildiği bilinmiyor.

**Konuşulacaklar:**
- Swarm neden seçildi: rolling update, secret yönetimi (JWT anahtarları Docker secret olarak veriliyor,
  Backend_Architecture.md §8.2), healthcheck ile yeniden başlatma, ileride replika artırma planı mı?
- Tek replikada Swarm'ın sağladığı ile düz Docker Compose'un sağladığı arasındaki fark ne? Compose'a geçilirse secret'lar
  (§11.3) ve sıfır kesintili güncelleme nasıl karşılanır?
- Yakın vadede replika artırma ihtiyacı var mı? Varsa §17'deki önbellek kararı şimdiden netleşmeli.
- Kapalı ağ ve dışarıya açık sunucuların her biri için ayrı karar mı verilecek?

**Bu tasarıma etkisi:** Tek replikada auth tasarımı Swarm'dan bağımsızdır. Sadece replika sayısı 1'den büyük olursa §17 devreye girer.
