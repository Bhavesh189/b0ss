/**
 * Predefined "account blocked" notice (zero AI tokens).
 *
 * When an account is blocked — too many accounts from one device, or blocked
 * by an admin — the user sees this in chat instead of a reply. It is formal,
 * polite, company-level, gender-neutral, and never assumes why the block
 * happened: the restore request is already with Support, and the user can add
 * details from Settings → Help & Support.
 *
 * Only English, Hindi and Hinglish are translated; every other language falls
 * back to English. (The recharge messages cover ~100 languages because they
 * fire for every user; a block is rare, so three languages is the honest
 * scope for this round.)
 */
const MESSAGES = Object.assign(Object.create(null), {
  en: {
    dir: 'ltr',
    text: 'Your account has been paused for a security check. Your restore request is already with our Support team, and they will review it shortly. If you would like to add anything, please write to us from Settings → Help & Support. Thank you for your patience.',
  },
  hi: {
    dir: 'ltr',
    text: 'आपका खाता सुरक्षा जाँच के लिए अस्थायी रूप से रोक दिया गया है। आपकी बहाली का अनुरोध पहले से ही हमारी Support टीम के पास है, और वे जल्द ही इसकी समीक्षा करेंगे। यदि आप कुछ और जोड़ना चाहते हैं, तो कृपया Settings → Help & Support से हमें लिखें। आपके धैर्य के लिए धन्यवाद।',
  },
  hinglish: {
    dir: 'ltr',
    text: 'Aapka account security check ke liye temporarily pause kar diya gaya hai. Aapki restore request pehle se hi hamari Support team ke paas hai, aur woh jald hi iski review karenge. Agar aap kuch aur batana chahte hain, to kripya Settings → Help & Support se humein likhein. Aapke dhairya ke liye dhanyavaad.',
  },
});

/** The predefined blocked notice: { language, dir, text }. English fallback. */
export function blockedMessage(language) {
  const key = MESSAGES[language] ? language : 'en';
  return { language: key, ...MESSAGES[key] };
}
