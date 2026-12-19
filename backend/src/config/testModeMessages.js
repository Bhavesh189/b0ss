/**
 * Predefined "test mode" notices (zero AI tokens).
 *
 * While the platform is in TEST mode (Admin panel), every non-admin account
 * gets a few test messages (default 10). After that the server answers
 * instantly with this notice in the user's saved language:
 *
 *   "B0SS is in testing right now. Your test messages have been used; more
 *    messages will open at launch. Thank you for trying B0SS."
 *
 * Same rules as rechargeMessages.js: "B0SS" is never translated, formal and
 * polite, gender-neutral wording, the language's own script, no emoji.
 * Keys match RECHARGE_MESSAGES; anything missing falls back to English.
 */
const ltr = (text) => ({ dir: 'ltr', text });
const rtl = (text) => ({ dir: 'rtl', text });

export const TEST_MODE_MESSAGES = Object.assign(Object.create(null), {
  en: ltr('B0SS is in testing right now. Your test messages have been used; more messages will open at launch. Thank you for trying B0SS.'),
  hinglish: ltr('B0SS abhi testing mein hai. Aapke test messages use ho chuke hain; launch par aur messages khul jayenge. B0SS try karne ke liye dhanyavaad.'),
  hi: ltr('B0SS अभी परीक्षण (टेस्टिंग) में है। आपके टेस्ट संदेश उपयोग हो चुके हैं; लॉन्च पर और संदेश खुल जाएंगे। B0SS आज़माने के लिए धन्यवाद।'),
  bn: ltr('B0SS এখন পরীক্ষামূলক পর্যায়ে আছে। আপনার পরীক্ষামূলক বার্তাটি ব্যবহার হয়ে গেছে; লঞ্চের সময় আরও বার্তা খুলে যাবে। B0SS ব্যবহার করে দেখার জন্য ধন্যবাদ।'),
  mr: ltr('B0SS सध्या चाचणी टप्प्यात आहे. आपला चाचणी संदेश वापरला गेला आहे; लॉन्चच्या वेळी अधिक संदेश सुरू होतील. B0SS वापरून पाहिल्याबद्दल धन्यवाद.'),
  gu: ltr('B0SS હાલમાં પરીક્ષણ હેઠળ છે. આપનો પરીક્ષણ સંદેશ વપરાઈ ગયો છે; લૉન્ચ સમયે વધુ સંદેશા ખુલશે. B0SS અજમાવવા બદલ આભાર.'),
  pa: ltr('B0SS ਇਸ ਸਮੇਂ ਟੈਸਟਿੰਗ ਵਿੱਚ ਹੈ। ਤੁਹਾਡਾ ਟੈਸਟ ਸੁਨੇਹਾ ਵਰਤਿਆ ਜਾ ਚੁੱਕਾ ਹੈ; ਲਾਂਚ ਵੇਲੇ ਹੋਰ ਸੁਨੇਹੇ ਖੁੱਲ੍ਹ ਜਾਣਗੇ। B0SS ਅਜ਼ਮਾਉਣ ਲਈ ਧੰਨਵਾਦ।'),
  ta: ltr('B0SS தற்போது சோதனையில் உள்ளது. உங்கள் சோதனைச் செய்தி பயன்படுத்தப்பட்டுவிட்டது; அறிமுகத்தின்போது மேலும் செய்திகள் திறக்கப்படும். B0SS-ஐ முயற்சித்ததற்கு நன்றி.'),
  te: ltr('B0SS ప్రస్తుతం పరీక్ష దశలో ఉంది. మీ పరీక్ష సందేశం ఉపయోగించబడింది; లాంచ్ సమయంలో మరిన్ని సందేశాలు అందుబాటులోకి వస్తాయి. B0SS ను ప్రయత్నించినందుకు ధన్యవాదాలు.'),
  kn: ltr('B0SS ಪ್ರಸ್ತುತ ಪರೀಕ್ಷೆಯಲ್ಲಿದೆ. ನಿಮ್ಮ ಪರೀಕ್ಷಾ ಸಂದೇಶವನ್ನು ಬಳಸಲಾಗಿದೆ; ಬಿಡುಗಡೆಯ ಸಮಯದಲ್ಲಿ ಹೆಚ್ಚಿನ ಸಂದೇಶಗಳು ತೆರೆಯುತ್ತವೆ. B0SS ಪ್ರಯತ್ನಿಸಿದ್ದಕ್ಕಾಗಿ ಧನ್ಯವಾದಗಳು.'),
  ml: ltr('B0SS ഇപ്പോൾ പരീക്ഷണ ഘട്ടത്തിലാണ്. നിങ്ങളുടെ പരീക്ഷണ സന്ദേശം ഉപയോഗിച്ചുകഴിഞ്ഞു; ലോഞ്ചിൽ കൂടുതൽ സന്ദേശങ്ങൾ ലഭ്യമാകും. B0SS പരീക്ഷിച്ചതിന് നന്ദി.'),
  ur: rtl('B0SS اس وقت آزمائشی مرحلے میں ہے۔ آپ کا آزمائشی پیغام استعمال ہو چکا ہے؛ لانچ پر مزید پیغامات کھل جائیں گے۔ B0SS آزمانے کا شکریہ۔'),
  ar: rtl('B0SS قيد الاختبار حاليًا. تم استخدام رسالتكم التجريبية؛ ستتاح رسائل إضافية عند الإطلاق. شكرًا لتجربتكم B0SS.'),
  fa: rtl('B0SS در حال حاضر در مرحله آزمایشی است. پیام آزمایشی شما استفاده شده است؛ پیام‌های بیشتر هنگام راه‌اندازی فعال می‌شوند. از اینکه B0SS را امتحان کردید سپاسگزاریم.'),
  es: ltr('B0SS está en fase de pruebas. Su mensaje de prueba ya se ha utilizado; habrá más mensajes disponibles en el lanzamiento. Gracias por probar B0SS.'),
  fr: ltr('B0SS est actuellement en phase de test. Votre message de test a été utilisé ; d’autres messages seront disponibles au lancement. Merci d’avoir essayé B0SS.'),
  de: ltr('B0SS befindet sich derzeit in der Testphase. Ihre Testnachricht wurde verwendet; weitere Nachrichten werden zum Start freigeschaltet. Vielen Dank, dass Sie B0SS ausprobieren.'),
  pt: ltr('O B0SS está em fase de testes. Sua mensagem de teste já foi usada; mais mensagens serão liberadas no lançamento. Obrigado por experimentar o B0SS.'),
  it: ltr('B0SS è attualmente in fase di test. Il messaggio di prova è stato utilizzato; altri messaggi saranno disponibili al lancio. Grazie per aver provato B0SS.'),
  ru: ltr('B0SS сейчас находится на этапе тестирования. Ваше тестовое сообщение уже использовано; больше сообщений станет доступно при запуске. Спасибо, что попробовали B0SS.'),
  tr: ltr('B0SS şu anda test aşamasındadır. Test mesajınız kullanıldı; lansmanda daha fazla mesaj açılacaktır. B0SS’i denediğiniz için teşekkür ederiz.'),
  id: ltr('B0SS saat ini sedang dalam tahap uji coba. Pesan uji coba Anda sudah digunakan; lebih banyak pesan akan dibuka saat peluncuran. Terima kasih telah mencoba B0SS.'),
  vi: ltr('B0SS hiện đang trong giai đoạn thử nghiệm. Tin nhắn thử nghiệm của quý vị đã được sử dụng; sẽ có thêm tin nhắn khi ra mắt. Cảm ơn quý vị đã dùng thử B0SS.'),
  ja: ltr('B0SSは現在テスト中です。テストメッセージはすでに使用されました。正式公開時にさらにメッセージをご利用いただけます。B0SSをお試しいただきありがとうございます。'),
  ko: ltr('B0SS는 현재 테스트 중입니다. 테스트 메시지를 이미 사용하셨습니다. 정식 출시 시 더 많은 메시지를 이용하실 수 있습니다. B0SS를 이용해 주셔서 감사합니다.'),
  zh: ltr('B0SS 目前正在测试中。您的测试消息已使用；正式上线时将开放更多消息。感谢您试用 B0SS。'),
  'zh-Hant': ltr('B0SS 目前正在測試中。您的測試訊息已使用；正式上線時將開放更多訊息。感謝您試用 B0SS。'),
  ne: ltr('B0SS अहिले परीक्षणमा छ। तपाईंको परीक्षण सन्देश प्रयोग भइसकेको छ; सुरुवातमा थप सन्देशहरू खुल्नेछन्। B0SS प्रयोग गरेर हेर्नुभएकोमा धन्यवाद।'),
});

/** { language, dir, text } for the user's saved language, English when unknown. */
export function testModeMessage(language) {
  const key = TEST_MODE_MESSAGES[language] ? language : 'en';
  return { language: key, ...TEST_MODE_MESSAGES[key] };
}
