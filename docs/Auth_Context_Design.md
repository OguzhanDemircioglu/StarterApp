# Auth Context Tasarımı — Mezunkart

> **Durum:** Taslak v2 — 2026-12-17. Geliştirmeye 2026-12-18'de mezunkart projesinde başlanacak.
> Bu doküman StarterApp'in kimlik doğrulama altyapısının (Backend_Architecture.md §8–9) **üzerine** kurulacak
> kullanıcı bağlamını (AuthContext) ve mevcut yapıda tespit edilen sorunların çözümünü anlatır.
> Token biçimi, refresh rotation ve cookie kuralları korunur; değişen her şey bu dokümanda açıkça belirtilir.

---

## 1. Amaç

1. **İsteklerdeki parametreleri azaltmak:** Kullanıcıya ait kimlik ve kapsam bilgileri (userId, mezun id, birim, yetkiler)
   istemciden alınmaz; login anında bir kez kurulur ve her istekte sunucuda hazır bulunur.
2. **Performans:** Bu bilgiler her istekte DB'den okunmaz. Refresh ve sayfa açılışı da ucuzlar.
3. **Güvenlik:** İstemci başkasına ait bir id gönderse bile sonuç değişmez. Oturum iptali ve yetki değişikliği
   **anında** etkili olur. Hiçbir oturum sonsuza kadar yaşamaz.

---

## 2. Mevcut yapı (StarterApp)

### 2.1 Nasıl çalışıyor

| Parça | Yer |
|---|---|
| Tek üretim noktası | `AuthServiceImpl.buildSessionInfo` — login, devLogin, refresh ve 30 sn penceresi aynı objeyi döner |
| Tek tüketim noktası | `session.state.ts` — `loginSucceeded` ve `refreshed` aynı reducer'dan geçer |
| Sessiz giriş | `token-refresher.ts` `restore()` — `provideAppInitializer` ile uygulama açılmadan refresh yapılır; token localStorage'a yazılmaz |
| Kimlik | `CurrentUser` — `id`, `role`, `sid` JWT'den okunur, DB'ye gidilmez |
| Yetki | `role` claim'i `ROLE_*` authority'ye çevrilir (`SecurityConfig.jwtAuthenticationConverter`); `/api/admin/**` ve `/api/portal/**` yol kuralları |
| Audit | `JpaAuditingConfig` → `currentUser.findId()`; frontend `createdBy/updatedBy` göndermez |
| Refresh | Tek uçuşlu (`TokenRefresher`, `shareReplay`); guard'lar istek atmaz, store sinyali okur |

`CurrentUser` bugün yalnızca üç yerde kullanılıyor: `changePassword`, `requireSuperadmin` (`UserServiceImpl`) ve auditing.
Portal modülleri henüz yazılmadığı için **yapıyı değiştirmenin en ucuz zamanı şimdi.**

### 2.2 Korunacak güçlü yönler

- Refresh token rotation; DB'de sadece SHA-256 hash. Rotation atomik `UPDATE … WHERE current_token_hash = :old`
  ile yapılıyor; iki eşzamanlı istekten yalnızca biri kazanıyor.
- Çok sekmeli yarış için 30 sn pencere; pencere dışındaki eski token çalınma sayılıp oturum iptal ediliyor.
- Cookie `HttpOnly` + `SameSite=Strict` + `Path=/api/auth`: refresh ve logout başka siteden tetiklenemiyor.
- Kullanıcı keşfine karşı önlem: kayıtsız e-postada sahte hash ile kontrol; yanlış yüzeydeki rol, yanlış şifreyle aynı cevabı alıyor.
- `bearerTokenResolver` public auth yollarında `Authorization` başlığını yok sayıyor; süresi dolmuş token refresh'i bozmuyor.
- Access token sadece bellekte; RS256, `kid` ile anahtar değişimi.

### 2.3 Tespit edilen sorunlar

Önem: **Y** yüksek, **O** orta, **D** düşük, **B** bilgi (bilinçli tercih).

| # | Önem | Sorun | Kanıt | Çözüm |
|---|---|---|---|---|
| S1 | **O–Y** güvenlik | **Oturumun mutlak üst sınırı yok.** Her rotation `expiresAt`'ı 90 gün öteliyor; düzenli kullanılan (ya da çalınıp düzenli yenilenen) bir oturum sonsuza kadar yaşıyor | `AuthServiceImpl.refresh` → `rotate(..., now.plus(refreshTokenTtl))` | §7: `absolute_expires_at` |
| S2 | **O** güvenlik | **Rol, aktiflik ve iptal ~15 dk gecikmeli.** Yetki JWT'deki `role` claim'inden geliyor; logout ya da pasife alınan kullanıcının access token'ı 15 dk daha geçerli. `requireSuperadmin` bu claim'e dayanıyor | §8.5 "Bilinen sınır" | §6: yetkiler ve oturum geçerliliği `AuthContext`'ten; evict ile anında |
| S3 | **O** performans | **Refresh pahalı ve sık.** Her refresh: oturum araması + `users.findById` + rotate `UPDATE` + menü sorgusu (4 sorgu). Her sekme kendi zamanlayıcısıyla ~14 dk'da bir ve her F5'te refresh yapıyor | `buildSessionInfo` → `menuService.getMenuTree`; `session.effects.ts` `scheduleRefresh$` | §8: bağlam ve menü önbellekten; §10: sekmeler arası tek refresh |
| S4 | **O** tasarım | **`SessionInfo` kuralı sınırsız.** "Kullanıcıya bağlı yeni değer → buraya alan ekle" kuralı uygulanırsa her refresh cevabı şişer | `SessionInfo.java` javadoc | §9: içerik kuralı |
| S5 | **D–O** güvenlik | **Sekmeler arası logout yok.** Bir sekmede çıkış yapılınca diğerleri bellekteki access token ile 15 dk daha çalışıyor | `session.effects.ts` (BroadcastChannel/storage yok) | §10 + S2 çözümü (anında 401) |
| S6 | **D** | **`CurrentUser.sessionId()` claim yoksa NPE.** Bugün tüm token'ları `AccessTokenIssuer` ürettiği için sorun yok; servis token'ı gibi ikinci bir kaynak eklenirse patlar | `CurrentUser.sessionId()` | §6: converter `sub`/`sid` yoksa 401 |
| S7 | **D** | **Yanıltıcı uyarı logu.** Logout ile refresh aynı anda olursa `rotate` 0 döner, akış `reuseWithinGracePeriod`'a düşer ve "Refresh token reuse detected" yazılır; gerçek çalınma değil | `AuthServiceImpl.reuseWithinGracePeriod` | §7.3 |
| S8 | **D** | **`last_used_at` adı yanıltıcı.** Sadece rotation'da güncelleniyor; grace yolunda ve API isteklerinde güncellenmiyor. Gerçekte "son yenileme zamanı" | `UserSessionRepository.rotate` | §7.4 |
| S9 | **D** geçiş riski | **`CurrentUser` authentication tipine bağlı.** `findJwt()` `instanceof JwtAuthenticationToken` yapıyor; converter değişirse `findId()` sessizce boş döner, audit alanları dolmaz | `CurrentUser.findJwt()` | §5.2 |
| S10 | **B** | **Kullanıcı başına oturum sayısı sınırsız.** Her login yeni satır açıyor; `AuthCleanupJob` sadece süresi dolmuş/iptal satırları siliyor | `AuthServiceImpl.openSession` | §7.5 (isteğe bağlı) |

---

## 3. PSC'den (WebBackend) alınan dersler

PSC zengin kullanıcı bilgisini `HttpSession`'da tutuyor. Fikir (login'de bir kez kur, her yerde kullan) doğru;
uygulamadaki şu hatalar **tekrarlanmayacak**:

- Aynı nesneyi birden fazla login yolunda elle doldurmak (mobil login'de `userType`, `projectIds` boş kaldı, filtreler atlandı).
- Değiştirilebilir oturum nesnesi (başka bir kullanıcının yetkileri, işlemi yapanın oturumuna yazıldı).
- İstemciden gelen id listesine güvenmek (`getagentgroups` içindeki `projectIds`).
- Oturumda şifre tutmak; kontrolsüz cast; varsayılanı "izin ver" olan yetkiler.
- Sunucu belleğinde `Serializable` olmayan session: yeniden başlatmada herkes düşüyor, yatay ölçeklenmiyor.
- Login'de session ID'nin yenilenmemesi (bu tasarımda `HttpSession` olmadığı için risk yok).

---

## 4. Kararlar

| # | Karar | Gerekçe / çözdüğü sorun |
|---|---|---|
| K1 | JWT biçimi, RS256, refresh rotation, cookie kuralları **aynen kalır** | §2.2 |
| K2 | Zengin bilgi **JWT'ye konmaz** | İstemcide okunabilir, iptal edilemez, header'ı büyütür |
| K3 | `HttpSession` **kullanılmaz** | Stateless kalır; yeniden başlatmada kimse düşmez |
| K4 | Bağlam `sid` anahtarıyla **Caffeine** önbellekte tutulur; doğruluk kaynağı DB'dir | Monolith, tek replika; Redis gereksiz |
| K5 | Önbellek `AuthContextCache` arayüzü arkasındadır | Replika artarsa sadece bu sınıf değişir (§12) |
| K6 | `AuthContext` değişmez `record`; **tek** `AuthContextFactory` kurar | PSC'deki eksik alan / yanlış oturuma yazma |
| K7 | **Yetki kararları JWT claim'inden değil `AuthContext`'ten** verilir | S2 |
| K8 | Oturum geçerliliği her istekte bağlam üzerinden kontrol edilir (önbellekte yoksa DB) | S2, S5: logout/pasife alma anında 401 |
| K9 | Oturumların **mutlak ömrü** vardır (`absolute_expires_at`) | S1 |
| K10 | Refresh, bağlamı ve menüyü önbellekten alır; DB'ye sadece oturum için gider | S3 |
| K11 | `SessionInfo`'ya sadece **küçük, seyrek değişen, her ekranda gereken** veri girer | S4 |
| K12 | Frontend'de sekmeler arası **tek refresh** ve **ortak logout** | S3, S5 |
| K13 | Bağlamda **sır ve büyük veri yok** (şifre, token, menü ağacı) | Bellek küçük, sızıntı yok |
| K14 | Yetkiler `enum` (`Permission`); varsayılan **reddet** | Yazım hatası derlemede yakalanır |
| K15 | Kullanıcının kendi verisi `/me` uçlarından, kapsamla sorgulanır; kimlik id'si istemciden alınmaz | Parametre azalır, IDOR yapısal olarak engellenir |
| K16 | Değişiklikte **commit sonrası** açık evict + kısa TTL emniyet kemeri | Tek replikada yeterli; `auth_version` şimdilik gerekmez (§12) |

---

## 5. Mimari

```
İstek (Authorization: Bearer <JWT>)
  │
  ▼
BearerTokenAuthenticationFilter ── JWT doğrulama: RS256, exp, iss (değişmiyor)
  │
  ▼
AuthContextJwtConverter  (JwtAuthenticationConverter'ın yerine)
  │   sub ve sid zorunlu → yoksa 401                                   (S6)
  ├── AuthContextCache.get(sid) ──► var ve ctx.userId == sub ──► kullan   (DB yok)
  │
  └── yoksa ─► AuthContextFactory.build(sid)
                 ├─ user_sessions: var mı, revoked_at boş mu,
                 │   expires_at ve absolute_expires_at geçmemiş mi → değilse 401   (S1, S2)
                 ├─ users: aktif mi, bu yüzeyde (APP_SURFACE) girebilir mi → değilse 401
                 ├─ domain bilgileri (mezun, birim, yetkiler) → 1–2 sorgu
                 └─ AuthContextCache.put(sid, ctx)
  │
  ▼
AuthContextAuthentication(principal = AuthContext, authorities = ROLE_<ctx.role>)   (S2: claim değil ctx)
  │
  ▼
Controller: @AuthenticationPrincipal AuthContext ctx   ya da   CurrentUser.context()
```

### 5.1 Bileşenler

| Sınıf | Paket | Görevi |
|---|---|---|
| `AuthContext` | `security` | Değişmez kullanıcı bağlamı (`record`) |
| `AuthContextFactory` | `modules/auth` | Bağlamı DB'den kuran **tek** yer. Login, refresh (önbellekte yoksa) ve istek sırasında önbellek kaçırma bunu kullanır |
| `AuthContextCache` | `security` | Arayüz: `get`, `put`, `evictSession(sid)`, `evictUser(userId)`, `evictAll()` |
| `CaffeineAuthContextCache` | `security` | Tek replika uygulaması |
| `AuthContextJwtConverter` | `security` | JWT → `AuthContextAuthentication`; `SecurityConfig.jwtAuthenticationConverter()` yerine geçer |
| `AuthContextAuthentication` | `security` | `AbstractAuthenticationToken`; principal `AuthContext`, credentials `Jwt` |
| `AuthContextEvictor` | `modules/auth` | Değişiklik olaylarını commit sonrası dinleyip önbelleği temizler (§7.2) |
| `MenuCache` | `modules/menu` | Rol başına menü ağacı; menü değişince temizlenir (S3) |
| `CurrentUser` | `security` | Facade korunur; değerler `AuthContext`'ten okunur, `context()` eklenir |

### 5.2 `CurrentUser` geçişi (S6, S9)

```java
@Component
public class CurrentUser {
    public AuthContext context() { return find().orElseThrow(() -> new IllegalStateException("No authenticated user")); }
    public long id()             { return context().userId(); }
    public Role role()           { return context().role(); }
    public long sessionId()      { return context().sessionId(); }   // primitive: NPE olamaz
    public Optional<Long> findId() { return find().map(AuthContext::userId); }   // auditing

    private static Optional<AuthContext> find() {
        Authentication a = SecurityContextHolder.getContext().getAuthentication();
        return a != null && a.getPrincipal() instanceof AuthContext ctx ? Optional.of(ctx) : Optional.empty();
    }
}
```

- Metot imzaları aynı kaldığı için `changePassword`, `requireSuperadmin` ve auditing kod değişikliği istemez.
- **Geçiş testi zorunlu:** auditing ile kaydedilen bir kayıtta `createdBy` dolu olmalı (§14).

---

## 6. AuthContext ve istek akışı

### 6.1 İçerik

```java
public record AuthContext(
        // --- çekirdek (kesin) ---
        long userId,
        long sessionId,
        Role role,
        String email,
        String fullName,
        Instant builtAt,
        // --- mezunkart alanları (2026-12-18'de netleşecek, §15) ---
        Long graduateId,              // örnek: USER rolü için mezun kaydı
        Set<Permission> permissions,  // örnek: yönetim tarafı ince yetkiler
        Set<Long> scopeUnitIds        // örnek: yöneticinin sorumlu olduğu birimler
) {
    public AuthContext {
        permissions = Set.copyOf(permissions);     // dışarıdan değiştirilemez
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

**Bir alanın bağlama girme kuralı** (dördü birden): birçok istekte kullanılıyor; kimlik, kapsam ya da yetki belirliyor;
küçük (skaler ya da kısa liste); sır değil.

**Girmeyecekler:** şifre/hash, token'lar, menü ağacı, tek ekranda kullanılan profil detayları, sık değişen sayaçlar.

### 6.2 Akış

- **Login:** `openSession` → `AuthContextFactory.build(user, session)` → önbelleğe `put`. `SessionInfo` **bu bağlamdan** üretilir.
- **Normal istek:** Converter önbellekten okur; DB'ye gidilmez. `ctx.userId() != sub` ise bağlam atılır, 401.
- **Önbellek kaçırma** (yeniden başlatma, TTL, evict): Factory oturumu ve kullanıcıyı DB'den doğrular; iptal, süre dolması,
  pasiflik ya da yüzey uyumsuzluğunda **401**. Access token'ın kalan süresi önemsizleşir (S2).
- **Yetki:** Authority'ler `ctx.role()`'den üretilir; JWT'deki `role` claim'i karar için **kullanılmaz** (S2). Claim, geriye
  uyumluluk için token'da kalabilir.
- **Hata:** Converter `InvalidBearerTokenException` fırlatır; mevcut `RestAuthenticationEntryPoint` 401
  `auth_session_expired` döner *(doğrulanacak, §16)*.

---

## 7. Oturum yaşam döngüsü (değişiklikler)

### 7.1 Mutlak ömür (S1)

- `user_sessions`'a `absolute_expires_at` kolonu: `created_at + app.session.max-lifetime`.
- Rotation: `expires_at = min(now + refreshTokenTtl, absolute_expires_at)`.
- `UserSession.isUsable(now)`: `revoked_at == null && expires_at > now && absolute_expires_at > now`.
- Mevcut satırlar için data migration: `absolute_expires_at = created_at + max-lifetime`.
- Önerilen değerler (yüzeye göre ayrı ayar):

  | Yüzey | Kayan süre (`refresh-token-ttl`) | Mutlak ömür (`max-lifetime`) |
  |---|---|---|
  | public (mezun) | 30 gün | 90 gün |
  | internal (yönetim) | 12 saat | 7 gün |

  *Değerler yarın ekiple netleşecek.* Süre dolunca kullanıcı bir kez yeniden şifre girer.

### 7.2 Geçersiz kılma (evict) olayları (S2, S5)

| Olay | Nerede | Çağrı |
|---|---|---|
| Logout | `AuthServiceImpl.logout` | `evictSession(sid)` |
| Şifre değişikliği (diğer oturumlar kapanır) | `changePassword` | `evictUser(userId)`, sonra kendi oturumu için yeniden `build` |
| Refresh token çalınma tespiti | `reuseWithinGracePeriod` | `evictSession(sid)` |
| Admin: şifre sıfırlama, pasife alma, silme | `UserServiceImpl` | `evictUser(userId)` |
| Rol, yetki ya da kapsam değişikliği | ilgili servisler | `evictUser(userId)` |
| Birim/yetki tanımı toplu değişiklik | ilgili servis | `evictAll()` |
| Menü değişikliği | `MenuService` | `MenuCache.evictAll()` |

- Evict **commit'ten sonra** yapılır: servis bir olay yayınlar, `AuthContextEvictor` `@TransactionalEventListener(phase = AFTER_COMMIT)`
  ile dinler. Aksi halde commit'ten önce gelen bir istek eski veriyi yeniden önbelleğe yazabilir; rollback'te de gereksiz evict olur.
- `evictUser`, `asMap().values().removeIf(ctx -> ctx.userId() == userId)` ile yapılır; monolith ölçeğinde yeterli.
- **Emniyet kemeri:** `expireAfterWrite = 10 dk`.

### 7.3 Log gürültüsü (S7)

`reuseWithinGracePeriod` iki durumu ayırır:
- `session.revokedAt != null` → oturum zaten kapalı (logout ile yarış): **debug** log, 401, uyarı yok.
- `revokedAt == null` ve eski token pencere dışında → gerçek çalınma şüphesi: **warn** log, oturum iptali, 401.

### 7.4 `last_used_at` (S8)

- Kolonun anlamı dokümanda ve javadoc'ta "son yenileme zamanı" olarak düzeltilir. Ad değişikliği şimdi yapılmaz
  (`ddl-auto=update` yeniden adlandırmayı desteklemez; ayrı migration gerekir).
- "Aktif oturumlarım" ekranı yapılırsa: ayrı `last_seen_at` kolonu, converter'da oturum başına **en fazla 5 dakikada bir**
  ve asenkron güncellenir. O zamana kadar eklenmez.

### 7.5 Oturum sayısı sınırı (S10, isteğe bağlı)

Karar bekliyor. Öneri: kullanıcı başına en fazla 10 aktif oturum; yeni login'de en eskisi iptal edilir (`evictSession` ile).

---

## 8. Refresh maliyeti (S3)

| Adım | Şu an | Yeni |
|---|---|---|
| Oturum araması | DB | DB (zorunlu: hash kontrolü) |
| Kullanıcı (`findById`) | DB | Önbellekteki bağlam; yoksa Factory |
| Rotation `UPDATE` | DB | DB (zorunlu) |
| Menü ağacı | DB | `MenuCache` (rol başına) |
| **Toplam** | **4 sorgu** | **2 sorgu** (önbellek isabetinde) |

- Pasife alma, rol değişikliği ve silme `evictUser` yaptığı için önbellekteki bağlam güncel kabul edilir. Önbellekte yoksa
  Factory zaten kullanıcıyı DB'den doğrular; güvenlik kaybı yoktur.
- Sekme başına ayrı refresh sorunu frontend'de çözülür (§10).

---

## 9. `SessionInfo` içerik kuralı (S4)

`SessionInfo.java` javadoc'u ve Backend_Architecture.md §8.6 şu kurala göre güncellenir:

- **Girer:** küçük, seyrek değişen ve **her ekranda** gereken veri: kullanıcı özeti, rol, menü, yetki listesi, mezun özeti
  (ad, kart durumu gibi birkaç alan).
- **Girmez:** listeler, sayfalı veri, bildirim sayaçları, profil detayı, tek ekranda kullanılan her şey. Bunlar kendi
  endpoint'inde kalır.
- `SessionInfo`'daki kullanıcıya ait alanlar `AuthContext`'ten türetilir; ikisi ayrı kaynaktan doldurulmaz.

---

## 10. Frontend değişiklikleri (S3, S5)

- **Sekmeler arası ortak logout:** `BroadcastChannel('auth')`. Bir sekme `cleared` olduğunda `{type: 'logout'}` yayınlar;
  diğer sekmeler API çağırmadan `cleared` dispatch eder ve login'e gider. Sunucu tarafında da eski access token zaten 401
  alır (S2 çözümü); kanal sadece arayüzü hemen senkronlar.
- **Tek refresh:** Refresh `navigator.locks.request('auth-refresh', ...)` (Web Locks API) içinde yapılır. Refresh yapan sekme
  sonucu `{type: 'refreshed', info}` olarak yayınlar; diğer sekmeler yeni `SessionInfo`'yu alır ve zamanlayıcılarını
  baştan kurar. Böylece N sekme için N değil **1** refresh olur ve 30 sn penceresine düşme ihtimali azalır.
- Kanal mesajlarında access token taşınır; kanal aynı origin'le sınırlı olduğu için bu kabul edilebilir. Mesaj
  localStorage'a **yazılmaz**.
- İstemci servislerinden `userId`/`graduateId` parametreleri kaldırılır; `/me` uçları kullanılır.
- Menü ya da buton görünürlüğü güvenlik değildir; asıl kontrol sunucudadır.

---

## 11. API sözleşmesi: parametre azaltma kuralları

1. **Kendi verisi `/me` altındadır.** `/api/portal/me/**` uçları kimlik id'si almaz.
   ```java
   // ESKİ — istemci kimin profili olduğunu söylüyor
   @GetMapping("/api/portal/profile/{graduateId}")
   public ApiResponse<ProfileDto> get(@PathVariable Long graduateId) { ... }

   // YENİ — kim olduğunu sunucu biliyor
   @GetMapping("/api/portal/me/profile")
   public ApiResponse<ProfileDto> get(@AuthenticationPrincipal AuthContext ctx) {
       return ApiResponse.success(profileService.get(ctx.graduateId()));
   }
   ```
2. **Id'li kaynaklar her zaman kapsamla sorgulanır.** Başkasına ait id gelirse 404 döner (varlığı da sızmaz).
   ```java
   Experience e = experienceRepository.findByIdAndGraduateId(id, ctx.graduateId())
           .orElseThrow(() -> new NotFoundException(GlobalMessages.RECORD_NOT_FOUND));
   ```
3. **Filtre listeleri kapsamla kesiştirilir:** `ctx.restrictToScope(request.unitIds())`.
4. **Request DTO'larında yasak alanlar:** `userId`, `graduateId`, `createdBy`, `role` ve kapsam belirleyen her alan.
5. **Servis katmanı `ctx` parametresi alır**, `CurrentUser`'ı kendisi çağırmaz: test edilebilir ve kimin adına çalıştığı
   imzadan görünür. (`CurrentUser` controller'da, auditing'de ve geçiş sürecinde kullanılır.)
6. **İnce yetkiler:**
   ```java
   @Component("perm")
   public class PermissionChecks {
       public boolean can(String permission) { /* currentUser.context().can(Permission.valueOf(permission)) */ }
   }

   @PreAuthorize("@perm.can('CARD_ISSUE')")
   ```
   Yol kuralları ve `RoleHierarchy` aynen kalır.

---

## 12. Swarm ve replika notu

- Şu an Swarm'da **tek replika**, uygulama monolith. Caffeine yeterli ve doğru.
- Konteyner yeniden başlarsa önbellek boşalır; bağlam ilk istekte DB'den kurulur. **Kimse oturumdan düşmez.**
- Swarm kaldırılırsa bu tasarımda hiçbir şey değişmez.
- Replika sayısı artarsa: ya TTL 30–60 sn'ye düşürülür (basit), ya `AuthContextCache`'in Redis uygulaması + pub/sub ile
  evict yapılır (doğru). Karar o zaman verilir.

---

## 13. Performans ve yapılandırma

| Ayar | Değer | Not |
|---|---|---|
| `app.auth-context.ttl` | 10 dk | Emniyet kemeri; asıl tazeleme evict ile |
| `app.auth-context.max-size` | 50.000 | Eşzamanlı oturum sayısına göre |
| `app.session.max-lifetime` | §7.1 | Yüzeye göre |
| Caffeine `recordStats()` | açık | Actuator ile isabet oranı izlenir |

- Normal istek: RSA imza doğrulama + bellekten okuma; DB yok.
- Önbellek kaçırma: 2–3 basit sorgu.
- Refresh: 4 yerine 2 sorgu; sekme sayısından bağımsız tek refresh.
- Bağımlılık: `com.github.ben-manes.caffeine:caffeine` (sürümünü Spring Boot yönetiyor olmalı; doğrulanacak).

---

## 14. Test planı

| Senaryo | Beklenen | Sorun |
|---|---|---|
| Login sonrası istek | Bağlam önbellekten; DB sorgusu yok | — |
| Logout sonrası eski access token ile istek | 401, 15 dk beklemeden | S2 |
| Admin kullanıcıyı pasife aldıktan sonra kullanıcının isteği | 401 | S2 |
| Rol düşürüldükten sonra `/api/admin/**` isteği | 403 | S2 |
| `absolute_expires_at` geçmiş oturumla refresh | 401, rotation ömrü uzatmaz | S1 |
| Rotation `expires_at`'ı mutlak ömrün ötesine taşımaz | `expires_at <= absolute_expires_at` | S1 |
| `sid` claim'i olmayan token | 401, NPE yok | S6 |
| Auditing ile kaydedilen kayıt | `createdBy` dolu | S9 |
| Logout ile refresh yarışı | 401, **warn logu yok** | S7 |
| Refresh başına sorgu sayısı (önbellek isabeti) | 2 | S3 |
| Menü değişikliğinden sonraki refresh | Yeni menü | S3 |
| İki sekme açıkken zamanlayıcı | Tek `/refresh` isteği (frontend testi) | S3 |
| Bir sekmede logout | Diğer sekme login'e düşer (frontend testi) | S5 |
| Başkasının kaynak id'si ile istek | 404 | K15 |
| Kapsam dışı filtre id'leri | Sonuçta yer almaz | K15 |
| Uygulama yeniden başladıktan sonra istek | Bağlam DB'den kurulur, kullanıcı oturumda kalır | K3 |
| Rollback olan transaction içinde evict | Önbellek değişmez | K16 |
| `AuthContext` üzerinde değiştirme denemesi | `UnsupportedOperationException` | K6 |

---

## 15. Yarın (2026-12-18) mezunkart'ta yapılacaklar

**A. Hangi alanlar bağlama girecek — analiz**
1. Request DTO'larında ve `@PathVariable`/`@RequestParam`'larda kullanıcıya ait id'leri listele
   (`userId`, `graduateId`, `memberId`, `cardId`, `unitId`, `facultyId`…).
2. Servislerde `currentUser.id()` ile başlayıp hemen ardından yapılan sorguları listele
   (ör. `graduateRepository.findByUserId(currentUser.id())`). Bunlar en güçlü adaylar.
3. Her istekte tekrarlanan yetki/kapsam kontrollerini listele.
4. Listeyi §6.1'deki kurala göre ele; `AuthContext`'in son halini yaz.

**B. Uygulama sırası** (her adım kendi testleriyle)
1. **Güvenlik düzeltmeleri, bağlamdan bağımsız:** `absolute_expires_at` + migration (S1), log ayrımı (S7),
   `last_used_at` javadoc'u (S8).
2. `AuthContext`, `AuthContextCache`, `CaffeineAuthContextCache`, `AuthContextFactory`.
3. `AuthContextJwtConverter` + `AuthContextAuthentication`; `SecurityConfig` bağlantısı; `CurrentUser` geçişi (S2, S6, S9).
   Auditing testi bu adımda geçmeli.
4. `AuthContextEvictor` ve §7.2'deki olaylar; `MenuCache` (S3).
5. Login/refresh'in `SessionInfo`'yu bağlamdan üretmesi; `SessionInfo` kuralının dokümana yazılması (S4).
6. Frontend: BroadcastChannel + Web Locks (S3, S5); servislerden id parametrelerinin kaldırılması.
7. Endpoint'lerin §11 kurallarına tek tek geçirilmesi.
8. `Backend_Architecture.md` §8.5 (bilinen sınır kalkıyor), §8.6 ve §8.7'nin güncellenmesi.

---

## 16. Doğrulanacak teknik varsayımlar

Bu doküman hazırlanırken kütüphane dokümanlarına erişilemedi; Spring Boot 4.1.1 / Spring Security 7 ile kontrol edilecek:
- `oauth2ResourceServer().jwt().jwtAuthenticationConverter(...)`'a verilen özel `Converter<Jwt, AbstractAuthenticationToken>`
  sonucunun principal'ı `@AuthenticationPrincipal AuthContext` ile alınabiliyor mu?
- Converter içinden fırlatılan `InvalidBearerTokenException` mevcut `RestAuthenticationEntryPoint`'e 401 olarak düşüyor mu?
- `RoleHierarchy` özel `AbstractAuthenticationToken` ile de uygulanıyor mu (authority adlarına göre çalıştığı için beklenen: evet)?
- Caffeine sürümü Spring Boot bağımlılık yönetiminde var mı?
- Hedef tarayıcılarda `BroadcastChannel` ve Web Locks API desteği (güncel Chrome/Edge/Firefox/Safari'de var; eski
  tarayıcılarda `storage` event'ine geri düşülür).

---

## 17. Açık sorular

- §7.1'deki kayan süre ve mutlak ömür değerleri (özellikle public yüzey için 30 gün / 90 gün uygun mu?).
- Kullanıcı başına oturum sayısı sınırı konacak mı (§7.5)?
- Yönetim tarafında rol dışında ince yetki ihtiyacı var mı, yoksa `Role` yeterli mi?
- Kapsam kavramı var mı (ör. yönetici sadece kendi fakültesinin mezunlarını görür)?
- Swarm'ın neden kullanıldığı ve replika artırma planı (§12'deki kararı etkiler). Ayrı gündem maddesi olarak §18'de.

---

## 18. Gündem: Swarm kullanımı ve gerekliliği (2026-12-18'de konuşulacak)

**Bugünkü durum:** Swarm'da tek replika; uygulama monolith; proje henüz canlıda değil. Neden Swarm seçildiği bilinmiyor.

**Konuşulacaklar:**
- Swarm neden seçildi: rolling update, secret yönetimi (`JWT` anahtarları Docker secret olarak veriliyor,
  Backend_Architecture.md §8.2), healthcheck ile yeniden başlatma, ileride replika artırma planı mı?
- Tek replikada Swarm'ın sağladığı ile düz Docker Compose'un sağladığı arasındaki fark ne? Compose'a geçilirse secret'lar
  ve sıfır kesintili güncelleme nasıl karşılanır?
- Yakın vadede replika artırma ihtiyacı var mı? Varsa §12'deki önbellek kararı (kısa TTL ya da Redis) şimdiden netleşmeli.
- Kapalı ağ (internal) ve dışarıya açık (public) sunucuların her biri için ayrı karar mı verilecek?

**Bu tasarıma etkisi:** Swarm kalsa da kaldırılsa da tek replikada auth tasarımı değişmez. Sadece replika sayısı 1'den
büyük olursa §12 devreye girer.
