# Parapil test robotu

Robot, ayrı bir test hesabıyla (Parapil Bot) siteye bir kullanıcı gibi girer:

- günde bir kez gelir/gider kaydı ekler (bugünkü kayıt varsa atlar),
- haftada bir kez nakit varlık ekler (son 7 günde eklenmişse atlar),
- her çalışmada Dashboard, Varlıklar, Piyasalar, Raporlar, Takvim, Bekleyenler, Hedefler ve Notlar sayfalarını gezer,
- Piyasalar'da sembol ve zaman aralığı değiştirir, Göstergeler penceresinin tüm sekmelerini açar, RSI ekleyip kaldırır, menüleri açıp kapatır.

Bunu Firefox ve Edge (Chrome motoru) ile yapar. Ödeme, abonelik, paylaşım, e-posta ve bildirim ayarlarına dokunmaz.

**Sonuçlar:** Parapil admin → Operasyon → **Hız ve hata izleme**

- **Robot çalışmaları** tablosu: her çalışmanın zamanı, kaç adımın geçtiği, takılan adım.
- **Kaynak: Robot** seçilince robotun ölçtüğü yavaş tıklamalar, sayfa hataları ve açılış süreleri.

## GitHub'da çalıştırma (önerilen: bilgisayar kapalıyken de çalışır)

Hepsi github.com sitesinden yapılır, komut satırı gerekmez.

1. **github.com** adresinde oturum açın (hesabınız yoksa ücretsiz açın).
2. Sağ üstte **+ → New repository**. Ad: `parapil-robot`, **Private** seçin, **Create repository**.
3. Açılan sayfada **uploading an existing file** bağlantısına tıklayın. Bu klasördeki şu dosyaları sürükleyin:
   `driver.js`, `scenarios.js`, `run.js`, `BENIOKU.md`, `config.example.json`
   → **Commit changes**.
   ⚠️ `config.json` dosyasını **yüklemeyin**, içinde şifre var.
4. **Add file → Create new file**. Dosya adı kutusuna tam olarak `.github/workflows/robot.yml` yazın.
   Bu klasördeki `.github\workflows\robot.yml` dosyasını Not Defteri ile açıp içeriğini kopyalayın, yapıştırın → **Commit changes**.
5. **Settings → Secrets and variables → Actions → New repository secret** ile iki gizli ayar ekleyin:
   - `ROBOT_EMAIL` → test hesabının e-postası
   - `ROBOT_PASSWORD` → test hesabının şifresi
6. **Actions** sekmesi → **Parapil robotu** → **Run workflow**. Birkaç dakika sonra sonuç hem GitHub'da hem admin panelde görünür.
7. Sonrasında robot **4 saatte bir** kendiliğinden çalışır. Bilgisayardaki zamanlanmış görevi kaldırın:

   ```powershell
   powershell -ExecutionPolicy Bypass -File robot\zamanla.ps1 -Kaldir
   ```

Kod değiştiğinde (ben robotu güncellediğimde) değişen dosyayı aynı şekilde GitHub'a yeniden yüklemeniz yeterli.

## Bilgisayarda çalıştırma

- İzlemek için (pencere açılır): `node robot\run.js firefox --goster`
- Saatte bir arka planda: `powershell -ExecutionPolicy Bypass -File robot\zamanla.ps1` (kaldırmak için sonuna `-Kaldir`)
- Bilgisayarda test hesabı bilgisi `robot\config.json` dosyasındadır (git'e eklenmez, sunucuya yüklenmez).

## Önemli

- `robot` klasörünü **FTP ile Parapil sunucusuna yüklemeyin**. Yanlışlıkla yüklenirse içindeki `.htaccess` erişimi engeller.
- Test hesabında zamanla "Robot günlük kayıt …" ve "Robot nakit …" kayıtları birikir; bu beklenen davranıştır.
