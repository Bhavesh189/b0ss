// Canned replies for demo mode, picked by simple keyword rules.

const rules = [
  {
    match: /code|react|bug|function/i,
    reply:
      "Sure! Ye ek chhota sa example hai:\n\n```jsx\nfunction Greeting({ name }) {\n  return <p>Hello, {name}!</p>;\n}\n```\n\nBackend connect hote hi main asli code bhi likh dunga.",
  },
  {
    match: /plan|schedule|day/i,
    reply:
      'Theek hai, plan ready karta hoon:\n\n- **Subah:** sabse important kaam pehle\n- **Dopahar:** meetings aur review\n- **Shaam:** thoda break, phir gym\n\nKuch change karna ho to bata dena.',
  },
  {
    match: /gift|buy|price/i,
    reply: 'Budget ke hisaab se 3 options dhoondh ke laata hoon. Kiske liye gift hai aur unhe kya pasand hai?',
  },
];

export function pickReply(text) {
  const rule = rules.find((item) => item.match.test(text));
  if (rule) return rule.reply;
  return `Samajh gaya: "${text}". Abhi main **demo mode** me hoon, isliye ye sample reply hai. Backend API judte hi asli jawab milega.`;
}
