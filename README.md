# pdr6out — نسخة جاهزة للرفع على Render

pdr6: واجهة ويب تثبّت ملفات PKG على PS4 مباشرة من متصفح الجهاز دون حاجة لأدوات خارجية.
الـ payload يُسَلَّم من الصفحة نفسها إلى GoldHEN BinLoader على `127.0.0.1:9090` (loopback داخل الجهاز).

## النشر على Render

1. أنشئ حساباً على https://render.com واربط مستودعاً (GitHub/GitLab) أو استخدم **Blueprint**.
2. Blueprint (موصى به): ارفع المجلد في مستودع، ثم Render → New → Blueprint، واختر `render.yaml`.
   - أو يدوياً: **New Web Service** → اسم المشروع `pdr6` → Root Directory = جذر المجلد.
   - Environment = **Node**، Build Command فارغة، **Start Command**: `node Server/server.js`.
   - Free plan يكفي.
3. بعد النشر ستحصل على رابط مثل `https://pdr6.onrender.com`.
4. افتح هذا الرابط من **متصفح PS4** واضغط Install.

الخادم يستمع تلقائياً على المنفذ الذي تعطيه Render عبر متغير البيئة `PORT` (مع دعم `PDR6_PORT` وافتراضي 3000 محلياً).

## متغيرات البيئة الاختيارية

| المتغير | الوصف |
| --- | --- |
| `PDR6_PAYLOAD` | مسار بديل لقالب `payload.bin` إن لم يكن في `../Payload/payload.bin` |

## تنبيهات مهمة عند العمل على الشبكة الخارجية

- **Mixed content:** الصفحة على Render تُقدَّم عبر **HTTPS**، بينما تسليم الـ payload يتم عبر `http://127.0.0.1:9090` (loopback على الجهاز). متصفح PS4 الحديث يسمح بـ loopback على صفحات HTTPS، لكن إن لم يبدأ التثبيت فيرجى الاختبار على FW أحدث أو الاستضافة محلياً على HTTP.
- **Auto-detect عن بُعد:** الاستخراج التلقائي للـ id/name/size (عبر `pkginfo.js`) يقوم بـ GET من خوادم Render إلى خادم الـ PKG. بعض خوادم التحميل قد تحجب عناوين IP الخاصة بمراكز البيانات. في هذه الحالة ستظهر رسالة في الصفحة؛ **املأ الحقول يدوياً** (id، name، size، pkg_type) — إن تُركت فارغة سيفشل BGFT على PS4.
- **تحقق `0x80990033`:** الرابط يجب أن ينتهي بـ `.pkg` وإلا رُفض مبكراً.
- **التحقق من الرابط قبل التثبيت:** أي صفحة تعرض الرابط أعلاه من الشبكة العامة، فيتأكد المستخدم من ثقته بها قبل الضغط على Install.

## المحتوى

```
pdr6out/
├── render.yaml          # Blueprint لنشر Render
├── package.json         # نقطة دخول Render (node Server/server.js)
├── Server/
│   ├── server.js        # خادم HTTP + API /api/payload + auto-detect
│   ├── pkginfo.js       # استخراج id/name/size من PKG عبر HTTP Range (يتبع التوجيه)
│   ├── patcher.js       # دمج الـ JSON داخل payload.bin
│   ├── package.json
│   └── public/index.html
└── Payload/
    └── payload.bin      # القالب المُجمَّع (يُحقَن بالـ config عند الطلب)
```

لا توجد أي اعتماديات npm — كل شيء بوحدات Node المدمجة.
