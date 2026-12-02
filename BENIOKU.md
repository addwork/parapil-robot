# Parapil test robotu

Robot, ayrı bir test hesabıyla (Parapil Bot) siteyi bir kullanıcı gibi kullanır ve sonuçları yalnızca Parapil admin
paneline yazar: **Admin → Operasyon → Hız ve hata izleme → Robot çalışmaları** (ayrıntılar için "Kaynak: Robot").

GitHub'da (`addwork/parapil-robot`) kendiliğinden çalışır; bilgisayarınızın açık olması gerekmez.

## Ne yapar

Her turda:

- günlük gider kaydı ekler (ödenmedi, fiş dosyası ekli), kaydı düzenler, Bekleyenler'den öder,
- not oluşturur, düzenler, siler; kategori ekler, adını değiştirir, siler,
- aylık bütçeyi günceller; hedef oluşturur ve siler; otomatik işlem (abonelik takibi) ekler ve siler,
- raporlarda filtre değiştirir, takvimi gezer, arama yapar, haftada bir nakit varlık ekler,
- Piyasalar'da sembol ve zaman aralığı değiştirir, Göstergeler penceresini gezer, RSI ekleyip kaldırır.

Kendi oluşturduklarını siler; yarım kalan turlardan kalan robot kayıtlarını bir sonraki turda temizler.

Dokunmadıkları: yapay zekâ ile fiş tarama (ücretli API; `ROBOT_FIS_TARA=1` ile açılır), hatırlatmalı notlar (mesaj
gönderir), ayarlar, dışa aktarma/yazdırma, Parapil ödeme sayfaları.

## Zamanlama (Türkiye saati)

Robotu Parapil sunucusu başlatır: `cron_robot` görevi 5 dakikada bir takvime bakar ve GitHub'da bu iş akışını
çalıştırır (takvim: Parapil projesinde `includes/robot_dispatch.php`). GitHub'ın kendi zamanlayıcısı bu depoda
tetiklenmediği için kullanılmıyor. BIST tatilinde canlı izleme yerine kapalı piyasa turu yapılır; yarım günde öğle
izlemesi atlanır.

| Ne zaman | Mod | Tarayıcı |
|---|---|---|
| Hafta içi 10:05–13:00 | Canlı izleme (seans boyunca Piyasalar açık; saat başı tüm site turu) | Firefox |
| Hafta içi 13:05–kapanış+10 dk | Canlı izleme | Edge |
| Hafta içi 18:30 ve 22:00 | Kapalı piyasa turu | Firefox + Edge |
| Her gün 05:30 | Kapalı piyasa turu (gece veri işlerinden sonra) | Firefox |
| Hafta sonu 11:00, 17:00, 22:00 | Kapalı piyasa turu | Firefox + Edge |

Canlı izleme; seans saatinde fiyatlar 10 dakika değişmezse, sayfa "kapalı/bağlantı bekleniyor" gösterirse ya da bellek
ve öğe sayısı anormal büyürse admin'e uyarı yazar.

Elle başlatmak için: GitHub → `parapil-robot` → **Actions → Parapil robotu → Run workflow** (mod, tarayıcı ve bitiş
saati seçilebilir).

## Bilgisayarda izlemek

```powershell
node robot\run.js firefox --goster
node robot\run.js firefox --goster --mod=izleme --bitis=18:10
```

Bilgisayardaki test hesabı bilgisi `robot\config.json` dosyasındadır (git'e eklenmez, hiçbir yere yüklenmez).

## Önemli

- `robot` klasörünü **FTP ile Parapil sunucusuna yüklemeyin**; yanlışlıkla yüklenirse içindeki `.htaccess` erişimi engeller.
- Site başlatıcısının durumu: admin → Sistem sağlığı → "Test robotu başlatıcı". Anahtar `.env` içinde
  `ROBOT_GITHUB_TOKEN` (yalnız bu depo, Actions: Read and write).
