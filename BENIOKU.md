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

Robot, ayrı bir "Robot yatırım hesabı" (1.000.000 ₺ sanal sermaye, aylık hedef +%10) ile en çok işlem gören 300 BIST hissesinde gerçek bir trader gibi
alım-satım yapar. **Kararları yapay zekâ verir:** robot verileri toplar (`api_robot_trader_market.php`: getiriler, SMA, RSI,
oynaklık, 52 hafta konumu, hacim, F/K; XU100; portföy ve geçmiş işlemler), sitenin yalnızca robota açık `api_robot_trader_ai.php` uç
noktası üzerinden Gemini'ye sorar; Gemini yanıt vermezse veya bozuk yanıt verirse Groq devreye girer.

- **Amaç (2026-12-23):** iyi hisseyi bulup alış nedeni sürdükçe taşımak; bir gün de olabilir aylar da. Hisse, tutar, süre
  ve satış kararı yapay zekânındır, tek hisseye bütün parayı koyabilir ya da nakitte bekleyebilir.
- **Ritim:** seansta ~2 saatte bir yapay zekâ kararı (emir hemen gerçekleşir), 5 dakikada bir stop/hedef
  kontrolü, ~17:35 kapanış kararı. Akşam analizi ertesi açılış için emir (EMİR) verir.
- **İşlemsiz deneme:** `ROBOT_TRADER_DENEME=1` ile not, işlem ve grafik kaydı yapılmaz, yalnızca konsola yazılır.
- **Haftalık:** cuma akşamı / hafta sonu kendi sonuçlarına bakar, "Strateji defteri (robot)" notunu yeniden yazar.
- **Ana amaç (2026-12-29):** yükseliş başlamadan hisseyi bulmak. Hisseyi hangi işarete göre seçeceğini yapay zekâ belirler; robot ön eleme yapmaz,
  en çok işlem gören 300 hisseyi gönderir; `tara` borsadaki bütün hisselere ulaşır.
- **Alım felsefesi (ozgur-v10, 2026-12-29):** ucuz kalmış ya da yükselmiş ama önünde hâlâ yer olan sağlam şirketi bul, hedefe kadar bekle. Alım-satım sınırı
  yok: hangi hisse (borsadaki hepsi), kaç hisse, ne kadar para, stop koyup koymamak, zararda ekleme (ortalama düşürme) ve satış yapay zekânın kararı.
  Trader 2026-12-29 17:56'da sıfır hisseyle yeniden başlatıldı; `FRESH_FROM` öncesindeki emir ve kayıtlar kullanılmaz.
- **Açılış emirleri:** asıl karar seans kapalıyken verilir (akşam 18:15 sonrası, 8 araştırma adımına kadar). Emir "en fazla 51 TL" gibi bir üst fiyat taşıyabilir;
  açılış fiyatı uygunsa oradan, üstünde açılırsa yapay zekâya hemen sorulur: o fiyattan alır, bekler ya da vazgeçer. Üst fiyat yazmak zorunlu değildir. 09:00 turunda gece çıkan habere göre emir
  değiştirilir ya da iptal edilir (`EMİR İPTAL`).
- **Ekran başında:** seansta canlı fiyatlar 30 saniyede bir izlenir; yapay zekâ ekrana kısa bir bakış atar ("Canlı izleme (robot)" notu), bekler ya da harekete geçer.
  Ne zaman döneceğini kendisi söyler (`tekrar_bak`; 0 = bugünlük bitti). Yokken stop, hedef, bekleyen emir ve kurduğu `ALARM` fiyatları çalışır; alarm gelince hemen sorulur. Almayı düşündüğü hissenin araştırması önceden bitirilip saklanır (tez notunda `HAZIR`); fiyat gelince yalnız yeni bir gelişme var mı diye bakılır.
- **Kalan korumalar (sınır değil, hata önleme):** yalnız eldeki nakit; dosyası okunmamış, KAP'ına bakılmamış ya da nedeni yazılmamış hisse alınmaz; uydurma sayı
  kabul edilmez; defter okunamazsa işlem yapılmaz.
- **KAP kontrolü:** site son 1 yılın bildirimlerinde sorun arar (`kap_sorun_taramasi_1_yil`); "ÖNEMLİ" işaretlileri tarihiyle değerlendirmeyen alım uygulanmaz.
- **Maliyetinin %10'dan çok altındaki hisse:** her kararda ekle / tut / sat nedeni istenir.
- **Alım günlüğü (robot) notu:** her alımın kararı, hedefi, bekleme süresi, neden batmayacağı, resmî bilanço rakamları, baktığı araçlar ve
  değerlendirip almadığı hisseler; satışlar da buraya düşer.
- **Aday listesi:** beğenip almadığı hisseler deftere "ADAY" satırıyla yazılır, sonraki kararda önce onlara bakar.
- **Araştırma (`araclar.js`):** yapay zekâ kararından önce en çok 5 adımda sitenin araçlarını kullanır: kendi taraması (`tara`), hisse dosyası
  (`incele`: teknik analiz `teknik.js`, KAP raporu, değerleme, haberler), mumlar (`grafik`, 15 dakikadan aylığa), Piyasalar'ın 49 göstergesi
  (`gosterge`), kurum hareketleri (`kurumlar`, `kurum_tarama`: `api_robot_trader_tool.php`) ve `adil_deger`. Günün ilk kararında ve akşam analizinde
  kendi taraması ve elinde olmayan en az 3 hissenin incelemesi şarttır. Alınacak hissenin dosyasına, grafiğine ve kurum hareketine bakılmadıysa
  robot bunları açıp kararı yeniden sorar. Adımlar deftere "ARAMA" satırıyla yazılır.
- **Uydurma sayı denetimi:** hedef hesabındaki hisse başı kâr bugünkünün 3 katını geçerse alım yapılmaz (`profitGap`).
- **Yatırım tezi:** her alımın nedeni, neden şimdi yükseleceği, hedef fiyatı, vadesi, hedef hesabı ve tezi bozacak olay "Yatırım tezleri (robot)" notuna
  yazılır, sonraki kararlarda karşısına çıkar. Tez güçlenirse eldeki hisseye ekleme yapılabilir.
- **Satış şartı:** vadesi dolmamış hisse, alıştan sonra o hissede neyin değiştiği yeni bir sayıyla yazılmadan satılmaz; ona bağlı alım da
  yapılmaz (`saleGap`). Stop ve hedef satışları bu şarta bağlı değildir. Geçerli değişiklik deftere "DEĞİŞEN" satırıyla yazılır.
- **Çizimler:** incelenen her hissenin destek/direnç bölgeleri, trend çizgileri ve formasyonu Piyasalar grafiğine çizilir ve saklanır;
  yalnız yeniden incelenen hissenin eski analizi yenilenir (en çok 400 çizim).
- **İşlem:** borsadaki bütün hisseler, yalnız nakit; stop isteğe bağlı, yükseltilir, indirilir ya da kaldırılır;
  defter okunamazsa işlem yapılmaz. Hedefe ya da kendi koyduğu stopa gelen hisse satılır. İşlemde %0,2 komisyon.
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
| Hafta içi 09:45–13:55 | Canlı izleme, öğleden önce (sanal trader: akşam emirleri açılışta, ~2 saatte bir yapay zekâ kararı, 5 dk'da bir stop/hedef) | Firefox |
| Hafta içi 14:00–kapanış | Canlı izleme, öğleden sonra (aynı trader akışı + ~17:35 kapanış kararı) | Firefox |
| Hafta içi 09:00 | Kapalı piyasa turu | Firefox + Edge |
| Hafta sonu 11:00, 17:00 | Kapalı piyasa turu | Firefox + Edge |

Gece çalışmaz (2026-12-17): Alastyr güvenlik duvarı GitHub IP'lerini geceleri daha sık engelliyor. Trader akşam
analizini öğleden sonraki izlemenin sonunda (18:15 sonrası) yapar.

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
