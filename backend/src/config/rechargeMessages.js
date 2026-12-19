/**
 * Predefined recharge messages.
 *
 * When a user's free message is used up, or their purchased wallet balance
 * runs out, the server replies instantly with one of these messages in the
 * user's saved language. No AI call is made, so these cost zero tokens.
 *
 * Every language has two variants:
 *   free    - "Your free message has been used. To continue using B0SS,
 *              please recharge your wallet. Thank you for choosing B0SS."
 *   balance - "Your wallet balance has been used. To continue using B0SS,
 *              please recharge your wallet. Thank you for choosing B0SS."
 *
 * Rules followed for every language:
 *   - The brand name "B0SS" (with a zero) is never translated.
 *   - Formal, polite, company-level tone, worded so it does not assume the
 *     reader's gender (respectful/plural "you" or passive forms).
 *   - The language's own script and punctuation, no emoji.
 *
 * Keys are ISO 639-1 codes where they exist, otherwise ISO 639-3, plus:
 *   'hinglish' (Hindi in Latin script), 'zh' (Simplified Chinese),
 *   'zh-Hant' (Traditional Chinese). 'pt' is Brazilian Portuguese and
 *   'sr' is Serbian in Cyrillic. Unknown codes should fall back to 'en'.
 */

/**
 * Builds one language entry. Each message is: lead sentence + shared tail.
 * `sep` is the space between the lead and the tail (empty for CJK).
 * `googleLead` is the optional third variant, for when a guest's free tokens
 * are used up: only English, Hindi and Hinglish carry it; every other
 * language falls back to the English Google text (see rechargeText.js).
 */
function entry(name, dir, freeLead, balanceLead, tail, sep = ' ', googleLead = null) {
  return {
    name,
    dir,
    free: `${freeLead}${sep}${tail}`,
    balance: `${balanceLead}${sep}${tail}`,
    google: googleLead ? `${googleLead}${sep}${tail}` : null,
  };
}

export const RECHARGE_MESSAGES = Object.assign(Object.create(null), {
  // ── English (fallback) ────────────────────────────────────────────────
  en: entry('English', 'ltr',
    'Your free message has been used.',
    'Your wallet balance has been used.',
    'To continue using B0SS, please recharge your wallet. Thank you for choosing B0SS.',
    ' ',
    'Your free tokens have been used. To continue, please sign up with Google.'),

  hinglish: entry('Hinglish', 'ltr',
    'Aapka free message use ho chuka hai.',
    'Aapke wallet ka balance khatam ho chuka hai.',
    'B0SS ka upyog jaari rakhne ke liye kripya apna wallet recharge karein. B0SS chunne ke liye dhanyavaad.',
    ' ',
    'Aapke free tokens khatam ho chuke hain. Aage badhne ke liye kripya Google se sign up karein.'),

  // ── 22 scheduled languages of India ──────────────────────────────────
  as: entry('Assamese', 'ltr',
    'আপোনাৰ বিনামূলীয়া বাৰ্তাটো ব্যৱহাৰ কৰা হৈছে।',
    'আপোনাৰ ৱালেটৰ বেলেন্স শেষ হৈছে।',
    'B0SS ব্যৱহাৰ অব্যাহত ৰাখিবলৈ অনুগ্ৰহ কৰি আপোনাৰ ৱালেট ৰিচাৰ্জ কৰক। B0SS বাছনি কৰাৰ বাবে ধন্যবাদ।'),

  bn: entry('Bengali', 'ltr',
    'আপনার বিনামূল্যের বার্তাটি ব্যবহার করা হয়ে গেছে।',
    'আপনার ওয়ালেটের ব্যালেন্স শেষ হয়ে গেছে।',
    'B0SS ব্যবহার চালিয়ে যেতে অনুগ্রহ করে আপনার ওয়ালেট রিচার্জ করুন। B0SS বেছে নেওয়ার জন্য ধন্যবাদ।'),

  // Bodo, Devanagari script.
  brx: entry('Bodo', 'ltr',
    'नोंथांनि फ्रि मेसेजआ बाहायनाय जाबाय।',
    'नोंथांनि वालेटनि बेलेन्सआ जोबबाय।',
    'B0SS बाहायनो थानो, अननानै नोंथांनि वालेटखौ रिचार्ज खालाम। B0SS सायखनायनि थाखाय साबायखर।'),

  // Dogri, Devanagari script.
  doi: entry('Dogri', 'ltr',
    'तुंʼदा मुफ्त संदेश बरती लैता गेदा ऐ।',
    'तुंʼदे वॉलेट दा बैलेंस मुकी गेदा ऐ।',
    'B0SS दा इस्तेमाल जारी रखने आस्तै किरपा करियै अपना वॉलेट रिचार्ज करो। B0SS चुनने आस्तै धन्नवाद।'),

  gu: entry('Gujarati', 'ltr',
    'આપનો નિઃશુલ્ક સંદેશ વપરાઈ ગયો છે.',
    'આપના વૉલેટનું બેલેન્સ પૂરું થઈ ગયું છે.',
    'B0SS નો ઉપયોગ ચાલુ રાખવા માટે કૃપા કરીને આપનું વૉલેટ રિચાર્જ કરો. B0SS પસંદ કરવા બદલ આભાર.'),

  hi: entry('Hindi', 'ltr',
    'आपका निःशुल्क संदेश उपयोग हो चुका है।',
    'आपके वॉलेट का बैलेंस समाप्त हो चुका है।',
    'B0SS का उपयोग जारी रखने के लिए कृपया अपना वॉलेट रिचार्ज करें। B0SS चुनने के लिए धन्यवाद।',
    ' ',
    'आपके निःशुल्क टोकन समाप्त हो चुके हैं। आगे बढ़ने के लिए कृपया Google से साइन अप करें।'),

  kn: entry('Kannada', 'ltr',
    'ನಿಮ್ಮ ಉಚಿತ ಸಂದೇಶವನ್ನು ಬಳಸಲಾಗಿದೆ.',
    'ನಿಮ್ಮ ವಾಲೆಟ್ ಬ್ಯಾಲೆನ್ಸ್ ಮುಗಿದಿದೆ.',
    'B0SS ಬಳಕೆಯನ್ನು ಮುಂದುವರಿಸಲು ದಯವಿಟ್ಟು ನಿಮ್ಮ ವಾಲೆಟ್ ಅನ್ನು ರೀಚಾರ್ಜ್ ಮಾಡಿ. B0SS ಅನ್ನು ಆಯ್ಕೆ ಮಾಡಿದ್ದಕ್ಕಾಗಿ ಧನ್ಯವಾದಗಳು.'),

  // Kashmiri, Perso-Arabic script.
  ks: entry('Kashmiri', 'rtl',
    'تُہٕنٛد مُفت پیغام چھُ اِستعمال گوٚمُت۔',
    'تُہٕنٛدِ والیٹُک بیلنس چھُ ختم گوٚمُت۔',
    'B0SS اِستعمال جاری تھاوَنہٕ خٲطرٕ کٔرِو مہربٲنی کٔرِتھ پنُن والیٹ ریچارج۔ B0SS ژارنہٕ خٲطرٕ شُکریہ۔'),

  // Konkani, Devanagari script.
  kok: entry('Konkani', 'ltr',
    'तुमचो फुकट संदेश वापरून जाला.',
    'तुमच्या वॉलेटांतलो बॅलन्स सोंपला.',
    'B0SS वापरप चालू दवरपाक, उपकार करून तुमचें वॉलेट रिचार्ज करात. B0SS वेंचून काडल्या खातीर देव बरें करूं.'),

  mai: entry('Maithili', 'ltr',
    'अहाँक निःशुल्क संदेशक उपयोग भ’ गेल अछि।',
    'अहाँक वॉलेटक बैलेंस समाप्त भ’ गेल अछि।',
    'B0SS क उपयोग जारी रखबाक लेल कृपया अपन वॉलेट रिचार्ज करू। B0SS चुनबाक लेल धन्यवाद।'),

  ml: entry('Malayalam', 'ltr',
    'നിങ്ങളുടെ സൗജന്യ സന്ദേശം ഉപയോഗിച്ചുകഴിഞ്ഞു.',
    'നിങ്ങളുടെ വാലറ്റ് ബാലൻസ് തീർന്നിരിക്കുന്നു.',
    'B0SS ഉപയോഗിക്കുന്നത് തുടരാൻ ദയവായി നിങ്ങളുടെ വാലറ്റ് റീചാർജ് ചെയ്യുക. B0SS തിരഞ്ഞെടുത്തതിന് നന്ദി.'),

  // Manipuri (Meitei), written in Bengali script (the most widely used
  // script on devices today; Meitei Mayek can be added later).
  mni: entry('Manipuri', 'ltr',
    'নহাক্কী ফ্রি মেসেজ অদু শিজিন্নখ্রে।',
    'নহাক্কী ৱালেটকী বেলেন্স লোইখ্রে।',
    'B0SS মখা চত্থবা শিজিন্নবগীদমক্তা চানবিদুনা নহাক্কী ৱালেট রিচার্জ তৌবিয়ু। B0SS খনবিবগীদমক্তা থাগৎচরি।'),

  mr: entry('Marathi', 'ltr',
    'आपला विनामूल्य संदेश वापरला गेला आहे.',
    'आपल्या वॉलेटमधील शिल्लक संपली आहे.',
    'B0SS वापरणे सुरू ठेवण्यासाठी कृपया आपले वॉलेट रिचार्ज करा. B0SS निवडल्याबद्दल धन्यवाद.'),

  ne: entry('Nepali', 'ltr',
    'तपाईंको निःशुल्क सन्देश प्रयोग भइसकेको छ।',
    'तपाईंको वालेटको ब्यालेन्स सकिएको छ।',
    'B0SS को प्रयोग जारी राख्न कृपया आफ्नो वालेट रिचार्ज गर्नुहोस्। B0SS रोज्नुभएकोमा धन्यवाद।'),

  or: entry('Odia', 'ltr',
    'ଆପଣଙ୍କ ମାଗଣା ବାର୍ତ୍ତା ବ୍ୟବହୃତ ହୋଇସାରିଛି।',
    'ଆପଣଙ୍କ ୱାଲେଟ୍ ବାଲାନ୍ସ ସରିଯାଇଛି।',
    'B0SS ବ୍ୟବହାର ଜାରି ରଖିବା ପାଇଁ ଦୟାକରି ଆପଣଙ୍କ ୱାଲେଟ୍ ରିଚାର୍ଜ କରନ୍ତୁ। B0SS ବାଛିଥିବାରୁ ଧନ୍ୟବାଦ।'),

  // Punjabi, Gurmukhi script.
  pa: entry('Punjabi', 'ltr',
    'ਤੁਹਾਡਾ ਮੁਫ਼ਤ ਸੁਨੇਹਾ ਵਰਤਿਆ ਜਾ ਚੁੱਕਾ ਹੈ।',
    'ਤੁਹਾਡੇ ਵਾਲਿਟ ਦਾ ਬਕਾਇਆ ਖ਼ਤਮ ਹੋ ਗਿਆ ਹੈ।',
    'B0SS ਦੀ ਵਰਤੋਂ ਜਾਰੀ ਰੱਖਣ ਲਈ ਕਿਰਪਾ ਕਰਕੇ ਆਪਣਾ ਵਾਲਿਟ ਰੀਚਾਰਜ ਕਰੋ। B0SS ਚੁਣਨ ਲਈ ਧੰਨਵਾਦ।'),

  sa: entry('Sanskrit', 'ltr',
    'निःशुल्कः सन्देशः उपयुक्तः अस्ति।',
    'वॉलेट्-शेषधनं समाप्तम् अस्ति।',
    'B0SS इत्यस्य उपयोगं निरन्तरं कर्तुं कृपया स्वकीयं वॉलेट् पुनः पूरयतु। B0SS इत्यस्य चयनाय धन्यवादाः।'),

  // Santali, Ol Chiki script.
  sat: entry('Santali', 'ltr',
    'ᱟᱢᱟᱜ ᱯᱷᱨᱤ ᱢᱮᱥᱮᱡᱽ ᱵᱮᱵᱷᱟᱨ ᱪᱟᱵᱟᱭᱮᱱᱟ᱾',
    'ᱟᱢᱟᱜ ᱣᱟᱞᱮᱴ ᱨᱮᱭᱟᱜ ᱵᱮᱞᱮᱱᱥ ᱪᱟᱵᱟᱭᱮᱱᱟ᱾',
    'B0SS ᱵᱮᱵᱷᱟᱨ ᱪᱟᱞᱟᱣ ᱞᱟᱹᱜᱤᱫ ᱫᱟᱭᱟ ᱠᱟᱛᱮ ᱟᱢᱟᱜ ᱣᱟᱞᱮᱴ ᱨᱤᱪᱟᱨᱡᱽ ᱢᱮ᱾ B0SS ᱵᱟᱪᱷᱟᱣ ᱞᱟᱹᱜᱤᱫ ᱥᱟᱨᱦᱟᱣ᱾'),

  // Sindhi, Perso-Arabic script.
  sd: entry('Sindhi', 'rtl',
    'توهان جو مفت پيغام استعمال ٿي چڪو آهي.',
    'توهان جي والٽ جو بيلنس ختم ٿي چڪو آهي.',
    'B0SS جو استعمال جاري رکڻ لاءِ مهرباني ڪري پنهنجو والٽ ريچارج ڪريو. B0SS چونڊڻ لاءِ توهان جو شڪريو.'),

  ta: entry('Tamil', 'ltr',
    'உங்கள் இலவச செய்தி பயன்படுத்தப்பட்டுவிட்டது.',
    'உங்கள் வாலட் இருப்பு தீர்ந்துவிட்டது.',
    'B0SS-ஐத் தொடர்ந்து பயன்படுத்த, தயவுசெய்து உங்கள் வாலட்டை ரீசார்ஜ் செய்யுங்கள். B0SS-ஐத் தேர்ந்தெடுத்தமைக்கு நன்றி.'),

  te: entry('Telugu', 'ltr',
    'మీ ఉచిత సందేశం ఉపయోగించబడింది.',
    'మీ వాలెట్ బ్యాలెన్స్ అయిపోయింది.',
    'B0SS ఉపయోగాన్ని కొనసాగించడానికి దయచేసి మీ వాలెట్‌ను రీఛార్జ్ చేయండి. B0SSను ఎంచుకున్నందుకు ధన్యవాదాలు.'),

  ur: entry('Urdu', 'rtl',
    'آپ کا مفت پیغام استعمال ہو چکا ہے۔',
    'آپ کے والیٹ کا بیلنس ختم ہو چکا ہے۔',
    'B0SS کا استعمال جاری رکھنے کے لیے براہِ کرم اپنا والیٹ ری چارج کریں۔ B0SS کا انتخاب کرنے کا شکریہ۔'),

  // Other widely spoken Indian language (not scheduled).
  bho: entry('Bhojpuri', 'ltr',
    'राउर फ्री मैसेज इस्तेमाल हो चुकल बा।',
    'राउर वॉलेट के बैलेंस खतम हो गइल बा।',
    'B0SS के इस्तेमाल जारी राखे खातिर कृपया आपन वॉलेट रिचार्ज करीं। B0SS चुने खातिर धन्यवाद।'),

  // ── East & Southeast Asia ─────────────────────────────────────────────
  zh: entry('Chinese (Simplified)', 'ltr',
    '您的免费消息已用完。',
    '您的钱包余额已用完。',
    '如需继续使用 B0SS，请为您的钱包充值。感谢您选择 B0SS。', ''),

  'zh-Hant': entry('Chinese (Traditional)', 'ltr',
    '您的免費訊息已用完。',
    '您的錢包餘額已用完。',
    '如需繼續使用 B0SS，請為您的錢包儲值。感謝您選擇 B0SS。', ''),

  ja: entry('Japanese', 'ltr',
    '無料メッセージはすでにご利用済みです。',
    'ウォレットの残高がなくなりました。',
    'B0SS を引き続きご利用いただくには、ウォレットへのチャージをお願いいたします。B0SS をお選びいただき、誠にありがとうございます。', ''),

  ko: entry('Korean', 'ltr',
    '무료 메시지를 모두 사용하셨습니다.',
    '지갑 잔액이 모두 소진되었습니다.',
    'B0SS를 계속 이용하시려면 지갑을 충전해 주시기 바랍니다. B0SS를 선택해 주셔서 감사합니다.'),

  mn: entry('Mongolian', 'ltr',
    'Таны үнэгүй мессеж ашиглагдсан байна.',
    'Таны түрийвчийн үлдэгдэл дууссан байна.',
    'B0SS-ийг үргэлжлүүлэн ашиглахын тулд түрийвчээ цэнэглэнэ үү. B0SS-ийг сонгосонд баярлалаа.'),

  vi: entry('Vietnamese', 'ltr',
    'Tin nhắn miễn phí của Quý khách đã được sử dụng.',
    'Số dư ví của Quý khách đã hết.',
    'Để tiếp tục sử dụng B0SS, vui lòng nạp tiền vào ví. Cảm ơn Quý khách đã lựa chọn B0SS.'),

  // Thai: no sentence-final full stop; sentences are separated by a space.
  // Gendered polite particles (ครับ/ค่ะ) are intentionally omitted.
  th: entry('Thai', 'ltr',
    'ข้อความฟรีของคุณถูกใช้ไปแล้ว',
    'ยอดเงินในวอลเล็ตของคุณหมดแล้ว',
    'หากต้องการใช้งาน B0SS ต่อ โปรดเติมเงินเข้าวอลเล็ตของคุณ ขอบคุณที่เลือกใช้ B0SS'),

  lo: entry('Lao', 'ltr',
    'ຂໍ້ຄວາມຟຣີຂອງທ່ານໄດ້ຖືກໃຊ້ແລ້ວ',
    'ຍອດເງິນໃນກະເປົາເງິນຂອງທ່ານໝົດແລ້ວ',
    'ເພື່ອສືບຕໍ່ໃຊ້ B0SS ກະລຸນາເຕີມເງິນເຂົ້າກະເປົາເງິນຂອງທ່ານ ຂໍຂອບໃຈທີ່ເລືອກໃຊ້ B0SS'),

  km: entry('Khmer', 'ltr',
    'សារឥតគិតថ្លៃរបស់អ្នកត្រូវបានប្រើប្រាស់រួចហើយ។',
    'សមតុល្យកាបូបរបស់អ្នកបានអស់ហើយ។',
    'ដើម្បីបន្តប្រើប្រាស់ B0SS សូមបញ្ចូលទឹកប្រាក់ទៅក្នុងកាបូបរបស់អ្នក។ សូមអរគុណសម្រាប់ការជ្រើសរើស B0SS។'),

  my: entry('Burmese', 'ltr',
    'သင်၏ အခမဲ့ မက်ဆေ့ချ်ကို အသုံးပြုပြီးဖြစ်ပါသည်။',
    'သင်၏ ပိုက်ဆံအိတ် လက်ကျန်ငွေ ကုန်သွားပါပြီ။',
    'B0SS ကို ဆက်လက်အသုံးပြုရန် သင်၏ ပိုက်ဆံအိတ်ကို ငွေဖြည့်ပေးပါ။ B0SS ကို ရွေးချယ်သည့်အတွက် ကျေးဇူးတင်ပါသည်။'),

  id: entry('Indonesian', 'ltr',
    'Pesan gratis Anda telah digunakan.',
    'Saldo dompet Anda telah habis.',
    'Untuk terus menggunakan B0SS, silakan isi ulang dompet Anda. Terima kasih telah memilih B0SS.'),

  ms: entry('Malay', 'ltr',
    'Mesej percuma anda telah digunakan.',
    'Baki dompet anda telah habis.',
    'Untuk terus menggunakan B0SS, sila tambah nilai dompet anda. Terima kasih kerana memilih B0SS.'),

  // Javanese, polite (krama) register.
  jv: entry('Javanese', 'ltr',
    'Pesen gratis panjenengan sampun dipunginakaken.',
    'Saldo dompet panjenengan sampun telas.',
    'Kangge nglajengaken ngginakaken B0SS, nyuwun panjenengan ngisi ulang dompet. Matur nuwun sampun milih B0SS.'),

  su: entry('Sundanese', 'ltr',
    'Pesen gratis anjeun parantos dianggo.',
    'Saldo dompét anjeun parantos béak.',
    'Pikeun terus ngagunakeun B0SS, mangga eusian deui dompét anjeun. Hatur nuhun parantos milih B0SS.'),

  tl: entry('Filipino', 'ltr',
    'Nagamit na po ang inyong libreng mensahe.',
    'Naubos na po ang balanse ng inyong wallet.',
    'Upang patuloy na magamit ang B0SS, mangyaring i-recharge ang inyong wallet. Salamat po sa pagpili sa B0SS.'),

  ceb: entry('Cebuano', 'ltr',
    'Nagamit na ang inyong libreng mensahe.',
    'Nahurot na ang balanse sa inyong wallet.',
    'Aron padayon nga magamit ang B0SS, palihug i-recharge ang inyong wallet. Salamat sa pagpili sa B0SS.'),

  // ── South Asia (outside India) ────────────────────────────────────────
  si: entry('Sinhala', 'ltr',
    'ඔබගේ නොමිලේ ලැබෙන පණිවිඩය භාවිත කර ඇත.',
    'ඔබගේ පසුම්බියේ ශේෂය අවසන් වී ඇත.',
    'B0SS දිගටම භාවිත කිරීමට, කරුණාකර ඔබගේ පසුම්බිය රීචාජ් කරන්න. B0SS තෝරා ගැනීම ගැන ස්තූතියි.'),

  // ── Middle East & Central Asia ────────────────────────────────────────
  ar: entry('Arabic', 'rtl',
    'لقد تم استخدام رسالتك المجانية.',
    'لقد نفد رصيد محفظتك.',
    'للاستمرار في استخدام B0SS، يُرجى إعادة شحن محفظتك. شكرًا لاختيارك B0SS.'),

  fa: entry('Persian', 'rtl',
    'پیام رایگان شما استفاده شده است.',
    'موجودی کیف پول شما به پایان رسیده است.',
    'برای ادامهٔ استفاده از B0SS، لطفاً کیف پول خود را شارژ کنید. از اینکه B0SS را انتخاب کردید، سپاسگزاریم.'),

  he: entry('Hebrew', 'rtl',
    'ההודעה החינמית שלך נוצלה.',
    'יתרת הארנק שלך נוצלה במלואה.',
    'כדי להמשיך להשתמש ב-B0SS, יש לטעון את הארנק. תודה שבחרת ב-B0SS.'),

  ps: entry('Pashto', 'rtl',
    'ستاسو وړیا پیغام کارول شوی دی.',
    'ستاسو د والټ بیلانس پای ته رسېدلی دی.',
    'د B0SS کارولو ته د دوام لپاره، مهرباني وکړئ خپل والټ ریچارج کړئ. د B0SS د غوره کولو له امله مننه.'),

  // Kurdish (Kurmanji), Latin script.
  ku: entry('Kurdish (Kurmanji)', 'ltr',
    'Peyama we ya belaş hate bikaranîn.',
    'Bakiyeya cuzdana we qediya.',
    'Ji bo berdewamkirina bikaranîna B0SS, ji kerema xwe cuzdana xwe dagirin. Spas ji bo ku we B0SS hilbijart.'),

  // Kurdish (Sorani), Arabic script.
  ckb: entry('Kurdish (Sorani)', 'rtl',
    'پەیامە بێبەرامبەرەکەتان بەکارهێنراوە.',
    'باڵانسی جزدانەکەتان تەواو بووە.',
    'بۆ بەردەوامبوون لە بەکارهێنانی B0SS، تکایە جزدانەکەتان پڕ بکەنەوە. سوپاس بۆ هەڵبژاردنی B0SS.'),

  tr: entry('Turkish', 'ltr',
    'Ücretsiz mesajınız kullanılmıştır.',
    'Cüzdan bakiyeniz tükenmiştir.',
    "B0SS'u kullanmaya devam etmek için lütfen cüzdanınıza yükleme yapın. B0SS'u tercih ettiğiniz için teşekkür ederiz."),

  az: entry('Azerbaijani', 'ltr',
    'Pulsuz mesajınız artıq istifadə olunub.',
    'Cüzdanınızın balansı bitib.',
    'B0SS-dən istifadəyə davam etmək üçün zəhmət olmasa cüzdanınızın balansını artırın. B0SS-i seçdiyiniz üçün təşəkkür edirik.'),

  uz: entry('Uzbek', 'ltr',
    'Bepul xabaringiz ishlatib boʻlindi.',
    'Hamyoningiz balansi tugadi.',
    'B0SS’dan foydalanishni davom ettirish uchun, iltimos, hamyoningizni toʻldiring. B0SS’ni tanlaganingiz uchun rahmat.'),

  kk: entry('Kazakh', 'ltr',
    'Тегін хабарламаңыз пайдаланылды.',
    'Әмияныңыздың балансы таусылды.',
    'B0SS қызметін пайдалануды жалғастыру үшін әмияныңызды толтыруыңызды сұраймыз. B0SS-ті таңдағаныңыз үшін алғыс білдіреміз.'),

  ug: entry('Uyghur', 'rtl',
    'ھەقسىز ئۇچۇرىڭىز ئىشلىتىلىپ بولدى.',
    'ھەميانىڭىزدىكى قالدۇق سومما تۈگىدى.',
    'B0SS نى داۋاملىق ئىشلىتىش ئۈچۈن، ھەميانىڭىزنى تولۇقلاڭ. B0SS نى تاللىغىنىڭىزغا رەھمەت.'),

  ka: entry('Georgian', 'ltr',
    'თქვენი უფასო შეტყობინება უკვე გამოყენებულია.',
    'თქვენი საფულის ბალანსი ამოიწურა.',
    'B0SS-ის გამოყენების გასაგრძელებლად, გთხოვთ, შეავსოთ საფულე. გმადლობთ, რომ აირჩიეთ B0SS.'),

  hy: entry('Armenian', 'ltr',
    'Ձեր անվճար հաղորդագրությունն արդեն օգտագործվել է։',
    'Ձեր դրամապանակի մնացորդը սպառվել է։',
    'B0SS-ից օգտվելը շարունակելու համար խնդրում ենք համալրել Ձեր դրամապանակը։ Շնորհակալություն B0SS-ն ընտրելու համար։'),

  // ── Europe ────────────────────────────────────────────────────────────
  es: entry('Spanish', 'ltr',
    'Su mensaje gratuito ya ha sido utilizado.',
    'El saldo de su billetera se ha agotado.',
    'Para seguir usando B0SS, le rogamos que recargue su billetera. Gracias por elegir B0SS.'),

  pt: entry('Portuguese (Brazil)', 'ltr',
    'Sua mensagem gratuita já foi utilizada.',
    'O saldo da sua carteira acabou.',
    'Para continuar usando o B0SS, recarregue sua carteira. Agradecemos por escolher o B0SS.'),

  fr: entry('French', 'ltr',
    'Votre message gratuit a été utilisé.',
    'Le solde de votre portefeuille est épuisé.',
    'Pour continuer à utiliser B0SS, veuillez recharger votre portefeuille. Merci d’avoir choisi B0SS.'),

  it: entry('Italian', 'ltr',
    'Il messaggio gratuito è stato utilizzato.',
    'Il saldo del portafoglio è esaurito.',
    'Per continuare a usare B0SS, la invitiamo a ricaricare il portafoglio. Grazie per aver scelto B0SS.'),

  ca: entry('Catalan', 'ltr',
    'El vostre missatge gratuït ja s’ha utilitzat.',
    'El saldo del vostre moneder s’ha esgotat.',
    'Per continuar utilitzant B0SS, us demanem que recarregueu el moneder. Gràcies per triar B0SS.'),

  ro: entry('Romanian', 'ltr',
    'Mesajul gratuit a fost deja utilizat.',
    'Soldul portofelului s-a epuizat.',
    'Pentru a continua să utilizați B0SS, vă rugăm să vă reîncărcați portofelul. Vă mulțumim că ați ales B0SS.'),

  de: entry('German', 'ltr',
    'Ihre kostenlose Nachricht wurde bereits verwendet.',
    'Ihr Wallet-Guthaben ist aufgebraucht.',
    'Um B0SS weiterhin zu nutzen, laden Sie bitte Ihr Wallet auf. Vielen Dank, dass Sie sich für B0SS entschieden haben.'),

  nl: entry('Dutch', 'ltr',
    'Uw gratis bericht is gebruikt.',
    'Het saldo van uw wallet is op.',
    'Om B0SS te blijven gebruiken, verzoeken wij u uw wallet op te waarderen. Bedankt dat u voor B0SS hebt gekozen.'),

  af: entry('Afrikaans', 'ltr',
    'U gratis boodskap is reeds gebruik.',
    'U beursiebalans is uitgeput.',
    'Om B0SS te bly gebruik, herlaai asseblief u beursie. Dankie dat u B0SS gekies het.'),

  sv: entry('Swedish', 'ltr',
    'Ditt kostnadsfria meddelande har använts.',
    'Saldot i din plånbok är slut.',
    'För att fortsätta använda B0SS, vänligen fyll på din plånbok. Tack för att du valde B0SS.'),

  // Norwegian Bokmål.
  no: entry('Norwegian', 'ltr',
    'Den gratis meldingen din er brukt.',
    'Saldoen i lommeboken din er brukt opp.',
    'For å fortsette å bruke B0SS, vennligst fyll på lommeboken din. Takk for at du valgte B0SS.'),

  da: entry('Danish', 'ltr',
    'Din gratis besked er blevet brugt.',
    'Saldoen i din tegnebog er opbrugt.',
    'For at fortsætte med at bruge B0SS skal du venligst genopfylde din tegnebog. Tak, fordi du valgte B0SS.'),

  fi: entry('Finnish', 'ltr',
    'Ilmainen viestisi on käytetty.',
    'Lompakkosi saldo on käytetty loppuun.',
    'Jatkaaksesi B0SS:n käyttöä lataa lompakkoosi lisää saldoa. Kiitos, että valitsit B0SS:n.'),

  et: entry('Estonian', 'ltr',
    'Teie tasuta sõnum on kasutatud.',
    'Teie rahakoti saldo on otsas.',
    'B0SS-i kasutamise jätkamiseks palun laadige oma rahakotti raha. Täname, et valisite B0SS-i.'),

  lv: entry('Latvian', 'ltr',
    'Jūsu bezmaksas ziņojums ir izmantots.',
    'Jūsu maka atlikums ir izsmelts.',
    'Lai turpinātu lietot B0SS, lūdzu, papildiniet savu maku. Paldies, ka izvēlējāties B0SS.'),

  lt: entry('Lithuanian', 'ltr',
    'Jūsų nemokama žinutė jau panaudota.',
    'Jūsų piniginės likutis išnaudotas.',
    'Kad galėtumėte toliau naudotis B0SS, prašome papildyti piniginę. Dėkojame, kad pasirinkote B0SS.'),

  pl: entry('Polish', 'ltr',
    'Darmowa wiadomość została już wykorzystana.',
    'Saldo portfela zostało wyczerpane.',
    'Aby nadal korzystać z B0SS, prosimy o doładowanie portfela. Dziękujemy za wybór B0SS.'),

  cs: entry('Czech', 'ltr',
    'Vaše bezplatná zpráva již byla využita.',
    'Zůstatek ve vaší peněžence byl vyčerpán.',
    'Chcete-li B0SS nadále používat, dobijte si prosím peněženku. Děkujeme za výběr B0SS.'),

  sk: entry('Slovak', 'ltr',
    'Vaša bezplatná správa už bola využitá.',
    'Zostatok vo vašej peňaženke sa minul.',
    'Ak chcete B0SS naďalej používať, dobite si, prosím, peňaženku. Ďakujeme za výber B0SS.'),

  hu: entry('Hungarian', 'ltr',
    'Az ingyenes üzenetét már felhasználta.',
    'A tárcája egyenlege elfogyott.',
    'A B0SS további használatához kérjük, töltse fel a tárcáját. Köszönjük, hogy a B0SS-t választotta.'),

  sl: entry('Slovenian', 'ltr',
    'Vaše brezplačno sporočilo je bilo porabljeno.',
    'Dobroimetje v vaši denarnici je porabljeno.',
    'Če želite še naprej uporabljati B0SS, napolnite svojo denarnico. Hvala, ker ste izbrali B0SS.'),

  hr: entry('Croatian', 'ltr',
    'Vaša besplatna poruka je iskorištena.',
    'Stanje u vašem novčaniku je potrošeno.',
    'Kako biste nastavili koristiti B0SS, nadopunite svoj novčanik. Zahvaljujemo što ste odabrali B0SS.'),

  bs: entry('Bosnian', 'ltr',
    'Vaša besplatna poruka je iskorištena.',
    'Stanje u vašem novčaniku je potrošeno.',
    'Da biste nastavili koristiti B0SS, molimo vas da dopunite svoj novčanik. Hvala što ste odabrali B0SS.'),

  // Serbian, Cyrillic script.
  sr: entry('Serbian', 'ltr',
    'Ваша бесплатна порука је искоришћена.',
    'Стање у вашем новчанику је потрошено.',
    'Да бисте наставили да користите B0SS, допуните свој новчаник. Захваљујемо што сте изабрали B0SS.'),

  mk: entry('Macedonian', 'ltr',
    'Вашата бесплатна порака е искористена.',
    'Салдото во вашиот паричник е потрошено.',
    'За да продолжите да го користите B0SS, ве молиме дополнете го паричникот. Ви благодариме што го избравте B0SS.'),

  bg: entry('Bulgarian', 'ltr',
    'Безплатното ви съобщение вече е използвано.',
    'Наличността в портфейла ви е изчерпана.',
    'За да продължите да използвате B0SS, моля, заредете портфейла си. Благодарим ви, че избрахте B0SS.'),

  sq: entry('Albanian', 'ltr',
    'Mesazhi juaj falas është përdorur.',
    'Bilanci i portofolit tuaj ka mbaruar.',
    'Për të vazhduar përdorimin e B0SS, ju lutemi rimbushni portofolin tuaj. Faleminderit që zgjodhët B0SS.'),

  el: entry('Greek', 'ltr',
    'Το δωρεάν μήνυμά σας έχει ήδη χρησιμοποιηθεί.',
    'Το υπόλοιπο του πορτοφολιού σας έχει εξαντληθεί.',
    'Για να συνεχίσετε να χρησιμοποιείτε το B0SS, παρακαλούμε επαναφορτίστε το πορτοφόλι σας. Σας ευχαριστούμε που επιλέξατε το B0SS.'),

  ru: entry('Russian', 'ltr',
    'Ваше бесплатное сообщение использовано.',
    'Баланс вашего кошелька исчерпан.',
    'Чтобы продолжить пользоваться B0SS, пожалуйста, пополните кошелёк. Благодарим за выбор B0SS.'),

  uk: entry('Ukrainian', 'ltr',
    'Ваше безкоштовне повідомлення використано.',
    'Баланс вашого гаманця вичерпано.',
    'Щоб і надалі користуватися B0SS, будь ласка, поповніть гаманець. Дякуємо, що обрали B0SS.'),

  be: entry('Belarusian', 'ltr',
    'Ваша бясплатнае паведамленне выкарыстана.',
    'Баланс вашага кашалька вычарпаны.',
    'Каб і далей карыстацца B0SS, калі ласка, папоўніце кашалёк. Дзякуем, што выбралі B0SS.'),

  yi: entry('Yiddish', 'rtl',
    'אײַער פֿרײַער מעסעדזש איז שוין באַניצט געוואָרן.',
    'די באַלאַנס אין אײַער בײַטל איז אויסגעשעפּט.',
    'כּדי ווײַטער צו ניצן B0SS, ביטע פֿילט אָן אײַער בײַטל. אַ דאַנק פֿאַר אויסקלײַבן B0SS.'),

  // ── Africa ────────────────────────────────────────────────────────────
  sw: entry('Swahili', 'ltr',
    'Ujumbe wako wa bure umeshatumika.',
    'Salio la pochi yako limekwisha.',
    'Ili kuendelea kutumia B0SS, tafadhali ongeza salio kwenye pochi yako. Asante kwa kuchagua B0SS.'),

  am: entry('Amharic', 'ltr',
    'ነፃ መልዕክትዎ ጥቅም ላይ ውሏል።',
    'የዋሌትዎ ቀሪ ሂሳብ አልቋል።',
    'B0SSን መጠቀም ለመቀጠል እባክዎ ዋሌትዎን ይሙሉ። B0SSን ስለመረጡ እናመሰግናለን።'),

  ti: entry('Tigrinya', 'ltr',
    'ናጻ መልእኽቲ ተጠቒሙሉ ኣሎ።',
    'ናይ ዋሌት ተረፍ ገንዘብ ተወዲኡ ኣሎ።',
    'B0SS ምጥቃም ንምቕጻል፣ በጃኹም ዋሌትኩም ኣመልኡ። B0SS ስለ ዝመረጽኩም ነመስግን።'),

  om: entry('Oromo', 'ltr',
    'Ergaan keessan kan bilisaa fayyadamameera.',
    'Haftee boorsaa maallaqaa keessanii xumurameera.',
    'B0SS fayyadamuu itti fufuuf, maaloo boorsaa maallaqaa keessan guutaa. B0SS filachuu keessaniif galatoomaa.'),

  so: entry('Somali', 'ltr',
    'Fariintaada bilaashka ah waa la isticmaalay.',
    'Haraaga boorsadaada lacagta waa dhammaaday.',
    'Si aad u sii isticmaasho B0SS, fadlan dib u buuxi boorsadaada lacagta. Waad ku mahadsan tahay doorashada B0SS.'),

  ha: entry('Hausa', 'ltr',
    'An riga an yi amfani da saƙonku na kyauta.',
    'Kuɗin da ke cikin walat ɗinku sun ƙare.',
    'Don ci gaba da amfani da B0SS, da fatan za a sake cika walat ɗinku. Mun gode da zaɓar B0SS.'),

  yo: entry('Yoruba', 'ltr',
    'A ti lo ìfiránṣẹ́ ọ̀fẹ́ yín.',
    'Owó inú àpamọ́wọ́ yín ti tán.',
    'Láti máa lo B0SS nìṣó, ẹ jọ̀wọ́ ẹ fi owó kún àpamọ́wọ́ yín. A dúpẹ́ pé ẹ yan B0SS.'),

  ig: entry('Igbo', 'ltr',
    'E jirila ozi efu gị.',
    'Ego dị n’akpa ego gị agwụla.',
    'Iji gaa n’ihu na-eji B0SS, biko tinye ego n’akpa ego gị. Daalụ maka ịhọrọ B0SS.'),

  zu: entry('Zulu', 'ltr',
    'Umlayezo wakho wamahhala usuwusetshenzisiwe.',
    'Ibhalansi yesikhwama sakho iphelile.',
    'Ukuze uqhubeke usebenzisa i-B0SS, sicela ugcwalise isikhwama sakho. Siyabonga ngokukhetha i-B0SS.'),

  xh: entry('Xhosa', 'ltr',
    'Umyalezo wakho wasimahla sele usetyenzisiwe.',
    'Ibhalansi yesipaji sakho iphelile.',
    'Ukuze uqhubeke usebenzisa i-B0SS, nceda ugcwalise isipaji sakho. Enkosi ngokukhetha i-B0SS.'),

  rw: entry('Kinyarwanda', 'ltr',
    'Ubutumwa bwanyu bw’ubuntu bwamaze gukoreshwa.',
    'Amafaranga ari mu gikapu cyanyu yashize.',
    'Kugira ngo mukomeze gukoresha B0SS, turabasaba kongera amafaranga mu gikapu cyanyu. Murakoze guhitamo B0SS.'),

  mg: entry('Malagasy', 'ltr',
    'Efa nampiasaina ny hafatrao maimaimpoana.',
    'Lany ny vola ao amin’ny kitaponao.',
    'Mba hanohizana ny fampiasana ny B0SS, azafady, fenoy indray ny kitaponao. Misaotra anao nisafidy ny B0SS.'),

  // ── Americas ──────────────────────────────────────────────────────────
  ht: entry('Haitian Creole', 'ltr',
    'Mesaj gratis ou a deja itilize.',
    'Balans bous ou a fini.',
    'Pou w kontinye itilize B0SS, tanpri rechaje bous ou. Mèsi paske ou chwazi B0SS.'),
});

/** Language codes whose script is written right to left. */
export const RTL_LANGUAGES = new Set(['ar', 'ur', 'fa', 'he', 'ps', 'sd', 'ks', 'ckb', 'ug', 'yi']);
