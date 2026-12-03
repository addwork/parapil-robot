# Parapil test robotu

Robot, ayrı bir test hesabıyla (Parapil Bot) siteyi bir kullanıcı gibi kullanır ve sonuçları yalnızca Parapil admin
paneline yazar: **Admin → Operasyon → Hız ve hata izleme → Robot çalışmaları** (ayrıntılar için "Kaynak: Robot").

GitHub'da (`addwork/parapil-robot`) kendiliğinden çalışır; bilgisayarınızın açık olması gerekmez.

## Ne yapar

Her turda:

- günlük gider kaydı ekler (ödenmedi, fiş dosyası ekli), kaydı düzenler, Bekleyenler'den öder,
- not oluşturur, düzenler, siler; kategori ekler, adını değiştirir, siler,
- aylık bütçeyi günceller; hedef oluşturur ve siler; otomatik işlem (abonelik takibi) ekler ve siler,
- raporlarda filtre değiştirir, takvimi gezer, arama yapar,
- Piyasalar'da sembol ve zaman aralığı değiştirir, Göstergeler penceresini gezer, RSI ekleyip kaldırır.

Yukarıdaki deneme öğelerini siler; yarım kalan turlardan kalan robot kayıtlarını bir sonraki turda temizler.

### Kalıcı hayat (`life.js`)

Hesap gerçek bir üye gibi veri biriktirir. Her adım sitede ne olduğuna bakar ve bir turda en fazla bir şey ekler:

- **Portföy:** vadesiz hesap, kredi kartı, altın, dolar, THYAO, ASELS, TTE fonu, vadeli mevduat, BTC (9 varlık; ilk bir iki
  günde tamamlanır).
- **Aylık otomatik işlemler:** Maaş (1'i), Kira (5'i), Dijital üyelik (12'si), Spor salonu (20'si). Sitenin cron'u
  bunlardan her ay kayıt üretir.
- **Günlük harcama:** günde 2–4 kayıt (market, kahve, akaryakıt…), kartla ya da vadesiz hesaptan; bazıları fişli,
  bazıları ödenmemiş.
- **Taksitli alışveriş:** ayda bir, kredi kartıyla 3/6/9 taksit.
- **Vadesi gelenleri öde:** robotun vadesi bugüne kadar gelmiş bekleyen ödemelerinden en fazla 3'ünü öder.
- **Kalıcı notlar ve hedefler:** 3 not, 2 hedef.

### Sanal trader (`trader.js`)

Robot, ayrı bir "Robot yatırım hesabı" (250.000 ₺ sanal sermaye) ile BIST 100 hisselerinde gerçek bir trader gibi
alım-satım yapar. **Kararları yapay zekâ verir:** robot verileri toplar (BIST 100 + XU100, getiriler, SMA, RSI, MACD,
ATR, 52 hafta konumu, hacim; portföy ve geçmiş işlemler), sitenin yalnızca robota açık `api_robot_trader_ai.php` uç
noktası üzerinden Gemini'ye sorar; Gemini yanıt vermezse veya bozuk yanıt verirse Groq devreye girer.

- **09:40–09:57 açılış seansı:** dünkü kapanışlarla karar → deftere "EMİR"; seans açılınca açılış fiyatından gerçekleşir.
- **Seans içi:** 5 dakikada bir yapay zekânın koyduğu stop/hedef kontrolü; saatte bir yeni yapay zekâ değerlendirmesi
  (takip ettiği ve elindeki hisselerin 15 dakikalık gün içi verisiyle).
- **Anlık tetik:** takip edilen bir hisse robotun çizdiği destek/direnci kırarsa veya son değerlendirmeden beri %3
  oynarsa saati beklemeden yapay zekâya sorulur (en az 15 dk arayla, günde en fazla 10).
- **Kapanış (17:46–17:55):** pozisyonları yarına taşıma ya da kapatma kararı.
- **Haftalık:** cuma akşamı / hafta sonu kendi sonuçlarına bakar, "Strateji defteri (robot)" notunu yeniden yazar.
- **Değişmeyen sınırlar:** yalnız nakit (kaldıraç/açığa satış yok), en fazla 8 pozisyon, pozisyon başına özsermayenin
  en fazla %25'i, kararda en fazla 4 emir, günde en fazla 6 alım. Aşan emirler uygulanmaz, deftere not düşülür.
- Defter: "Trader defteri (robot)" notu (her işlem ve gerekçesi). Uç noktada günlük 80 çağrı sınırı vardır.
- **Piyasalar sayfası:** yapay zekânın takip ettiği hisseler "Trader takip (robot)" izleme listesinde; destek (yeşil) ve
  direnç (kırmızı) çizgilerini ve her pozisyon için giriş/hedef/stop kutusunu grafiğe çizer. Robot yalnızca kendi
  listesini ve kimliği `d-robot-` ile başlayan çizimlerini değiştirir.

Robotun öğeleri "Robot …" başlığından ya da "(robot)" / "· robot" ekinden tanınır. Eski verileri budama henüz yok;
günlük harcamalar ayda yaklaşık 90 kayıt biriktirir.

Dokunmadıkları: yapay zekâ ile fiş tarama (ücretli API; `ROBOT_FIS_TARA=1` ile açılır), hatırlatmalı notlar (mesaj
gönderir), ayarlar, dışa aktarma/yazdırma, Parapil ödeme sayfaları.

## Zamanlama (Türkiye saati)

Robotu Parapil sunucusu başlatır: `cron_robot` görevi 5 dakikada bir takvime bakar ve GitHub'da bu iş akışını
çalıştırır (takvim: Parapil projesinde `includes/robot_dispatch.php`). GitHub'ın kendi zamanlayıcısı bu depoda
tetiklenmediği için kullanılmıyor. BIST tatilinde canlı izleme yerine kapalı piyasa turu yapılır; yarım günde öğle
izlemesi atlanır.

| Ne zaman | Mod | Tarayıcı |
|---|---|---|
| Hafta içi 09:38–13:00 | Canlı izleme (açılış seansı dahil; sanal trader, saat başı tüm site turu) | Firefox |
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
