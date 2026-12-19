// Match common words for a topic. Never send searches or form drafts to a server.
const aliases = {
  picture: 'avatar profile image picture upload photo photos size dp फोटो फ़ोटो प्रोफाइल प्रोफ़ाइल तस्वीर बदलें badlu badalna',
  payment: 'upi transaction billing token tokens receipt refund recharge charged pay paid stuck pending missing received failed paise aaya mile पेमेंट भुगतान पैसे रिफंड टोकन आया मिले',
  email: 'email address google account password login sign in मेल ईमेल पासवर्ड अकाउंट बदलें badlu badalna',
  report: 'issue problem error bug diagnostics support contact feedback dikkat समस्या दिक्कत रिपोर्ट शिकायत',
  privacy: 'privacy delete data grievance complaint contact support डेटा प्राइवेसी गोपनीयता हटाएं',
};
const fillers = new Set((
  'a an and are can do does for how i in is it me my of on the to what where why ' +
  'mera meri mere ka ki ke ko hai nahi nhi kaise kare karu मेरा मेरी मेरे का की के को है नहीं कैसे क्या करूँ करें'
).split(' '));

function words(text) {
  // Keep vowel signs and other combining marks attached to their letters.
  return text.normalize().toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [];
}

export function filterArticles(articles, query) {
  if (!query.trim()) return articles;
  const all = words(query);
  if (!all.length) return [];
  const terms = all.filter((word) => !fillers.has(word));
  if (!terms.length) return [];
  return articles.filter(({ question, answer, topic }) => {
    const text = [question, answer, aliases[topic]].join(' ').normalize().toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}
