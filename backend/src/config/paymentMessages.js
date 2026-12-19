/**
 * Predefined payment notices (manual UPI flow). Sent as in-app notifications
 * in the user's saved language (User.language, detected locally from their
 * own messages). No AI call is made, so these cost zero tokens.
 *
 *   submitted - after the user sends their UPI transaction id (UTR)
 *   approved  - after an admin confirms the payment; {tokens} is filled in
 *   rejected  - after an admin could not match the payment
 *
 * Payments are India-only for now, so Indian languages come first. Unknown
 * languages fall back to English. "B0SS" is never translated.
 */
export const PAYMENT_MESSAGES = {
  en: {
    submitted: 'Your payment will be verified within 24 hours and your service will start. Thanks for choosing our service.',
    approved: 'Your payment has been verified. {tokens} tokens have been added to your wallet. Thanks for choosing B0SS.',
    rejected: 'We could not verify your payment. If money was deducted from your account, please contact Support with your UPI transaction ID and we will help you.',
  },
  hi: {
    submitted: 'आपका भुगतान 24 घंटे के भीतर सत्यापित किया जाएगा और आपकी सेवा शुरू हो जाएगी। हमारी सेवा चुनने के लिए धन्यवाद।',
    approved: 'आपका भुगतान सत्यापित हो गया है। आपके वॉलेट में {tokens} टोकन जोड़ दिए गए हैं। B0SS चुनने के लिए धन्यवाद।',
    rejected: 'हम आपका भुगतान सत्यापित नहीं कर सके। यदि आपके खाते से राशि कट गई है, तो कृपया अपनी UPI ट्रांज़ैक्शन ID के साथ सपोर्ट से संपर्क करें, हम आपकी सहायता करेंगे।',
  },
  hinglish: {
    submitted: 'Aapka payment 24 ghante ke andar verify kiya jayega aur aapki service shuru ho jayegi. Hamari service chunne ke liye dhanyavaad.',
    approved: 'Aapka payment verify ho gaya hai. Aapke wallet mein {tokens} tokens jod diye gaye hain. B0SS chunne ke liye dhanyavaad.',
    rejected: 'Hum aapka payment verify nahi kar paaye. Agar aapke account se paise kat gaye hain, to kripya apni UPI transaction ID ke saath Support se sampark karein, hum aapki madad karenge.',
  },
  bn: {
    submitted: 'আপনার পেমেন্ট ২৪ ঘণ্টার মধ্যে যাচাই করা হবে এবং আপনার পরিষেবা শুরু হবে। আমাদের পরিষেবা বেছে নেওয়ার জন্য ধন্যবাদ।',
    approved: 'আপনার পেমেন্ট যাচাই হয়েছে। আপনার ওয়ালেটে {tokens} টোকেন যোগ করা হয়েছে। B0SS বেছে নেওয়ার জন্য ধন্যবাদ।',
    rejected: 'আমরা আপনার পেমেন্ট যাচাই করতে পারিনি। যদি আপনার অ্যাকাউন্ট থেকে টাকা কাটা হয়ে থাকে, অনুগ্রহ করে আপনার UPI লেনদেন আইডি সহ সাপোর্টে যোগাযোগ করুন।',
  },
  mr: {
    submitted: 'आपले पेमेंट २४ तासांच्या आत तपासले जाईल आणि आपली सेवा सुरू होईल. आमची सेवा निवडल्याबद्दल धन्यवाद.',
    approved: 'आपले पेमेंट तपासले गेले आहे. आपल्या वॉलेटमध्ये {tokens} टोकन जोडले गेले आहेत. B0SS निवडल्याबद्दल धन्यवाद.',
    rejected: 'आम्ही आपले पेमेंट तपासू शकलो नाही. आपल्या खात्यातून रक्कम कपात झाली असल्यास, कृपया आपल्या UPI व्यवहार आयडीसह सपोर्टशी संपर्क साधा.',
  },
  gu: {
    submitted: 'તમારી ચુકવણી 24 કલાકમાં ચકાસવામાં આવશે અને તમારી સેવા શરૂ થશે. અમારી સેવા પસંદ કરવા બદલ આભાર.',
    approved: 'તમારી ચુકવણી ચકાસાઈ ગઈ છે. તમારા વૉલેટમાં {tokens} ટોકન ઉમેરવામાં આવ્યા છે. B0SS પસંદ કરવા બદલ આભાર.',
    rejected: 'અમે તમારી ચુકવણી ચકાસી શક્યા નથી. જો તમારા ખાતામાંથી રકમ કપાઈ હોય, તો કૃપા કરીને તમારા UPI ટ્રાન્ઝેક્શન ID સાથે સપોર્ટનો સંપર્ક કરો.',
  },
  pa: {
    submitted: 'ਤੁਹਾਡੇ ਭੁਗਤਾਨ ਦੀ 24 ਘੰਟਿਆਂ ਵਿੱਚ ਪੁਸ਼ਟੀ ਕੀਤੀ ਜਾਵੇਗੀ ਅਤੇ ਤੁਹਾਡੀ ਸੇਵਾ ਸ਼ੁਰੂ ਹੋ ਜਾਵੇਗੀ। ਸਾਡੀ ਸੇਵਾ ਚੁਣਨ ਲਈ ਧੰਨਵਾਦ।',
    approved: 'ਤੁਹਾਡੇ ਭੁਗਤਾਨ ਦੀ ਪੁਸ਼ਟੀ ਹੋ ਗਈ ਹੈ। ਤੁਹਾਡੇ ਵਾਲਿਟ ਵਿੱਚ {tokens} ਟੋਕਨ ਜੋੜ ਦਿੱਤੇ ਗਏ ਹਨ। B0SS ਚੁਣਨ ਲਈ ਧੰਨਵਾਦ।',
    rejected: 'ਅਸੀਂ ਤੁਹਾਡੇ ਭੁਗਤਾਨ ਦੀ ਪੁਸ਼ਟੀ ਨਹੀਂ ਕਰ ਸਕੇ। ਜੇ ਤੁਹਾਡੇ ਖਾਤੇ ਵਿੱਚੋਂ ਰਕਮ ਕੱਟੀ ਗਈ ਹੈ, ਤਾਂ ਕਿਰਪਾ ਕਰਕੇ ਆਪਣੀ UPI ਟ੍ਰਾਂਜ਼ੈਕਸ਼ਨ ID ਨਾਲ ਸਪੋਰਟ ਨਾਲ ਸੰਪਰਕ ਕਰੋ।',
  },
  ta: {
    submitted: 'உங்கள் கட்டணம் 24 மணி நேரத்திற்குள் சரிபார்க்கப்பட்டு உங்கள் சேவை தொடங்கும். எங்கள் சேவையைத் தேர்ந்தெடுத்ததற்கு நன்றி.',
    approved: 'உங்கள் கட்டணம் சரிபார்க்கப்பட்டது. உங்கள் வாலட்டில் {tokens} டோக்கன்கள் சேர்க்கப்பட்டுள்ளன. B0SS-ஐத் தேர்ந்தெடுத்ததற்கு நன்றி.',
    rejected: 'உங்கள் கட்டணத்தை எங்களால் சரிபார்க்க முடியவில்லை. உங்கள் கணக்கிலிருந்து பணம் கழிக்கப்பட்டிருந்தால், உங்கள் UPI பரிவர்த்தனை ஐடியுடன் சப்போர்ட்டைத் தொடர்பு கொள்ளவும்.',
  },
  te: {
    submitted: 'మీ చెల్లింపు 24 గంటల్లో ధృవీకరించబడుతుంది మరియు మీ సేవ ప్రారంభమవుతుంది. మా సేవను ఎంచుకున్నందుకు ధన్యవాదాలు.',
    approved: 'మీ చెల్లింపు ధృవీకరించబడింది. మీ వాలెట్‌కు {tokens} టోకెన్లు జోడించబడ్డాయి. B0SS ను ఎంచుకున్నందుకు ధన్యవాదాలు.',
    rejected: 'మేము మీ చెల్లింపును ధృవీకరించలేకపోయాము. మీ ఖాతా నుండి డబ్బు కట్ అయి ఉంటే, దయచేసి మీ UPI లావాదేవీ IDతో సపోర్ట్‌ను సంప్రదించండి.',
  },
  kn: {
    submitted: 'ನಿಮ್ಮ ಪಾವತಿಯನ್ನು 24 ಗಂಟೆಗಳ ಒಳಗೆ ಪರಿಶೀಲಿಸಲಾಗುತ್ತದೆ ಮತ್ತು ನಿಮ್ಮ ಸೇವೆ ಪ್ರಾರಂಭವಾಗುತ್ತದೆ. ನಮ್ಮ ಸೇವೆಯನ್ನು ಆಯ್ಕೆ ಮಾಡಿದ್ದಕ್ಕೆ ಧನ್ಯವಾದಗಳು.',
    approved: 'ನಿಮ್ಮ ಪಾವತಿಯನ್ನು ಪರಿಶೀಲಿಸಲಾಗಿದೆ. ನಿಮ್ಮ ವಾಲೆಟ್‌ಗೆ {tokens} ಟೋಕನ್‌ಗಳನ್ನು ಸೇರಿಸಲಾಗಿದೆ. B0SS ಆಯ್ಕೆ ಮಾಡಿದ್ದಕ್ಕೆ ಧನ್ಯವಾದಗಳು.',
    rejected: 'ನಿಮ್ಮ ಪಾವತಿಯನ್ನು ನಮಗೆ ಪರಿಶೀಲಿಸಲು ಸಾಧ್ಯವಾಗಲಿಲ್ಲ. ನಿಮ್ಮ ಖಾತೆಯಿಂದ ಹಣ ಕಡಿತವಾಗಿದ್ದರೆ, ದಯವಿಟ್ಟು ನಿಮ್ಮ UPI ವಹಿವಾಟು ID ಯೊಂದಿಗೆ ಸಪೋರ್ಟ್ ಅನ್ನು ಸಂಪರ್ಕಿಸಿ.',
  },
  ml: {
    submitted: 'നിങ്ങളുടെ പേയ്‌മെന്റ് 24 മണിക്കൂറിനുള്ളിൽ പരിശോധിച്ച് നിങ്ങളുടെ സേവനം ആരംഭിക്കും. ഞങ്ങളുടെ സേവനം തിരഞ്ഞെടുത്തതിന് നന്ദി.',
    approved: 'നിങ്ങളുടെ പേയ്‌മെന്റ് സ്ഥിരീകരിച്ചു. നിങ്ങളുടെ വാലറ്റിൽ {tokens} ടോക്കണുകൾ ചേർത്തു. B0SS തിരഞ്ഞെടുത്തതിന് നന്ദി.',
    rejected: 'നിങ്ങളുടെ പേയ്‌മെന്റ് ഞങ്ങൾക്ക് സ്ഥിരീകരിക്കാൻ കഴിഞ്ഞില്ല. നിങ്ങളുടെ അക്കൗണ്ടിൽ നിന്ന് പണം കുറഞ്ഞിട്ടുണ്ടെങ്കിൽ, നിങ്ങളുടെ UPI ഇടപാട് ID സഹിതം സപ്പോർട്ടിനെ ബന്ധപ്പെടുക.',
  },
  or: {
    submitted: 'ଆପଣଙ୍କ ପେମେଣ୍ଟ 24 ଘଣ୍ଟା ମଧ୍ୟରେ ଯାଞ୍ଚ କରାଯିବ ଏବଂ ଆପଣଙ୍କ ସେବା ଆରମ୍ଭ ହେବ। ଆମ ସେବା ବାଛିଥିବାରୁ ଧନ୍ୟବାଦ।',
    approved: 'ଆପଣଙ୍କ ପେମେଣ୍ଟ ଯାଞ୍ଚ ହୋଇଛି। ଆପଣଙ୍କ ୱାଲେଟରେ {tokens} ଟୋକେନ ଯୋଡ଼ାଯାଇଛି। B0SS ବାଛିଥିବାରୁ ଧନ୍ୟବାଦ।',
    rejected: 'ଆମେ ଆପଣଙ୍କ ପେମେଣ୍ଟ ଯାଞ୍ଚ କରିପାରିଲୁ ନାହିଁ। ଯଦି ଆପଣଙ୍କ ଖାତାରୁ ଟଙ୍କା କଟିଯାଇଛି, ଦୟାକରି ଆପଣଙ୍କ UPI ଟ୍ରାଞ୍ଜାକସନ ID ସହିତ ସପୋର୍ଟ ସହ ଯୋଗାଯୋଗ କରନ୍ତୁ।',
  },
  ur: {
    submitted: 'آپ کی ادائیگی 24 گھنٹوں کے اندر تصدیق کی جائے گی اور آپ کی سروس شروع ہو جائے گی۔ ہماری سروس منتخب کرنے کا شکریہ۔',
    approved: 'آپ کی ادائیگی کی تصدیق ہو گئی ہے۔ آپ کے والیٹ میں {tokens} ٹوکن شامل کر دیے گئے ہیں۔ B0SS منتخب کرنے کا شکریہ۔',
    rejected: 'ہم آپ کی ادائیگی کی تصدیق نہیں کر سکے۔ اگر آپ کے اکاؤنٹ سے رقم کٹ گئی ہے تو براہِ کرم اپنی UPI ٹرانزیکشن آئی ڈی کے ساتھ سپورٹ سے رابطہ کریں۔',
  },
};

/** Fills the message for `kind` in `language` (English fallback). */
export function paymentMessage(language, kind, vars = {}) {
  // Own-property lookups only: a stored language/kind named "constructor"
  // or "toString" must fall back, never resolve to a native function.
  const own = (obj, key) => (Object.hasOwn(obj, key) ? obj[key] : undefined);
  const row = own(PAYMENT_MESSAGES, language) ?? PAYMENT_MESSAGES.en;
  const text = own(row, kind) ?? own(PAYMENT_MESSAGES.en, kind) ?? '';
  return text.replace(/\{(\w+)\}/g, (_, key) => String(vars[key] ?? ''));
}
