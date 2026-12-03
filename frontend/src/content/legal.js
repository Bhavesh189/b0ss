/*
  B0SS legal pages, written for what the product actually does and stores
  (checked against the backend models and the live server setup on 2026-12-03), in line with India's
  Digital Personal Data Protection Act, 2023 (DPDP Act).

  When the backend starts storing something new, or a new service provider
  is added, update the matching section here and bump LEGAL_UPDATED.
  Keep the wording plain: short sentences, no legal filler.

  Each section is { heading, body?, list? }: list is an array of short lines
  shown as bullets under the body.
*/
export const LEGAL_UPDATED = '2026-12-03';

export const CONTACT_EMAIL = 'bhaveshyt.infinity@gmail.com';

export const LEGAL_CONTENT = {
  privacy: [
    {
      heading: 'Who we are',
      body: `B0SS (hackwithai.xyz) is an AI assistant for bug bounty hunting and security research, run by Bhavesh Sharma, an individual in India. Under the Digital Personal Data Protection Act, 2023 (DPDP Act) we are the "Data Fiduciary" for your personal data. For anything in this policy, write to ${CONTACT_EMAIL}.`,
    },
    {
      heading: 'What we store about you',
      body: 'Only what B0SS needs to work:',
      list: [
        'Account: your name, email address, and a password hash if you set a password. We never store the password itself.',
        'Google sign-in: if you sign in with or link Google, your Google account ID, the name and email Google shares, and the web address of your Google profile photo. We do not ask Google for your contacts, phone number or location.',
        'Guest accounts: a one-way hash of a random ID kept in your browser, so the same browser gets the same guest account back, and a one-way hash of your IP address at sign-up, used only to limit how many accounts and free messages can come from one network.',
        'Settings: theme, language, voice and the other choices you make in Settings.',
        'Your work: hunts and chats, reactions, voice-call transcripts (text only, never audio), the files you upload or B0SS creates for you, reports and platform submissions, schedules, and the memory B0SS keeps about you and your preferences so it can remember context.',
        'Linked platforms and keys: API tokens for HackerOne, Bugcrowd and other services you connect, and secrets you save in the secure vault. They are encrypted (AES-256) before they are stored and are never shown back to you.',
        'Usage and payments: tokens and messages used, your balance, and records of token packs you buy (pack, amount, B0SS Payment ID, time, payment status, and when and by whom it was approved or rejected). For UPI payments B0SS also stores the 12-digit UPI transaction ID (UTR) you enter, so the payment can be matched in our bank records. Your UPI app details, bank account and card details are never collected.',
        'Support: what you send through Help & Support or Report an issue, plus the optional technical details (browser, page, app version) you choose to attach.',
        'Activity log: what happened and when (sign up, sign in or out and how, a message sent, a hunt started or finished, a setting changed), with a rough device label such as "Chrome on Android". It never holds message contents, passwords, tokens or IP addresses.',
        'Sign-in sessions: which devices are signed in, so you can sign them out from Settings.',
      ],
    },
    {
      heading: 'Why we use it',
      body: 'To create and secure your account, sign you in, run the hunts and tasks you ask for, show your profile (your Google photo, or the first letter of your name), keep your chats in sync across your devices, count usage and take payments, answer support requests, and protect B0SS from abuse. We do not sell your personal data and do not use it for advertising.',
    },
    {
      heading: 'Your consent',
      body: 'By creating an account or continuing as a guest you agree to this processing for the purposes above. You can withdraw consent at any time: delete your data with Settings → Data controls → Reset B0SS, or ask us to delete your account. Withdrawing does not undo processing already done, and some features need the data to work.',
    },
    {
      heading: 'Who else processes your data',
      body: 'B0SS uses a few service providers ("Data Processors"). Each receives only what its job needs:',
      list: [
        'Meta (Meta Model API, Muse Spark models): the messages, files, call transcripts, relevant memories and tool results of a hunt are sent to Meta\'s AI models to generate B0SS\'s replies.',
        'Google Sign-In: checks your Google login.',
        'MongoDB Atlas: the cloud database for account data (account, Google sign-in, settings, encrypted keys, usage, payments, support, activity log, sessions). It may store data outside India.',
        'Oracle Cloud (Hyderabad, India): hosts the B0SS server, where hunts, chats, files and memory are kept.',
        'GitHub Pages and Cloudflare: serve the website and run its domain names. Like any web host, they see normal web traffic such as your IP address.',
        'Your browser\'s speech service: on a call or when you use the mic, your browser turns your speech into text. Some browsers (such as Chrome) do this on their maker\'s servers under their own privacy terms; B0SS receives only the text.',
        'Your UPI app and bank: token packs are paid by UPI directly to B0SS (no payment gateway). Your UPI app and bank handle the transfer under their own terms; B0SS only receives the money and the transaction ID you share.',
        'HackerOne, Bugcrowd and other services you link: receive what you approve B0SS to send them, such as reports.',
        'Web search (DuckDuckGo or another search service): the agent\'s search queries, never your account details.',
        'Email provider, if email notifications are switched on: your email address and the text of the notification.',
        'Hunt targets: the in-scope systems B0SS tests see its requests, like any security test.',
      ],
    },
    {
      heading: 'Model improvement',
      body: 'B0SS does not use your content to train AI models. The "Help improve AI models" setting in Settings → Data controls is off by default and today changes nothing; if we ever start using it, we will say so here first. The AI provider (Meta) processes requests under its own API terms.',
    },
    {
      heading: 'How long we keep it',
      list: [
        'Account, settings and your work: until you delete them or your account.',
        'Activity log entries: deleted automatically after 365 days, or straight away with Reset B0SS.',
        'Token usage records: deleted after 400 days.',
        'Sign-in sessions: removed when they expire or you sign out.',
        'Payment records: as long as tax and accounting law requires.',
        'Support messages: until the request is resolved and no longer needed.',
      ],
    },
    {
      heading: 'Your rights',
      body: 'Under the DPDP Act you can:',
      list: [
        'Access: get a summary of the personal data we hold and who we shared it with. Settings → Data controls → Export gives you a copy.',
        'Correct and update: change your name, email and settings in Settings, or ask us to correct anything else.',
        'Erase: Reset B0SS deletes your hunts, chats, files, memory, saved secrets, platform submissions and activity log. To delete the account itself, write to us and we will do it within 30 days.',
        'Nominate: name someone who can use these rights for you if you die or become unable to.',
        'Grievance redressal: complain to us (see below). If you are not satisfied with our answer, you can approach the Data Protection Board of India.',
      ],
    },
    {
      heading: 'Children',
      body: 'B0SS is for adults. If you are under 18, please do not use it. If we learn that an account belongs to a child, we will delete it.',
    },
    {
      heading: 'Security',
      body: 'Passwords are hashed with Argon2, tokens and secrets are encrypted, all traffic uses HTTPS, and sign-in sessions can be revoked from Settings. No system is perfectly secure, but if a breach affects your personal data, we will tell you and the Data Protection Board as the law requires.',
    },
    {
      heading: 'Grievance officer and contact',
      body: `Grievance officer: Bhavesh Sharma, ${CONTACT_EMAIL}, or Settings → Help & Support. We aim to reply within 7 days and to resolve complaints within 30 days.`,
    },
    {
      heading: 'Changes',
      body: 'If we change what we collect or why, we will update this page and its date, and tell you in the app before the change applies to you.',
    },
  ],

  terms: [
    {
      heading: 'Agreement',
      body: 'These terms are between you and B0SS, run by Bhavesh Sharma, an individual in India. By using B0SS you agree to them, to the Acceptable Use Policy and to the Privacy Policy. You must be 18 or older.',
    },
    {
      heading: 'What B0SS does',
      body: 'B0SS is an AI agent for security research. It plans and runs reconnaissance and tests, only against targets that are in scope, keeps notes, writes reports and, with your approval, files them on platforms you have linked. It runs on our servers, so a hunt keeps going after you close the tab. B0SS is a tool: it does not guarantee that it will find vulnerabilities or that a report will be accepted.',
    },
    {
      heading: 'Your account',
      body: 'Keep your login safe and tell us at once if someone else uses it. You are responsible for what happens under your account, including the targets you point B0SS at. A guest account lives in one browser; clearing that browser\'s data loses access to it.',
    },
    {
      heading: 'Authorisation is your responsibility',
      body: 'B0SS only tests targets that are in scope: assets listed as in scope by a HackerOne or Bugcrowd program you have linked in Armory, or assets you have verified you own. Its tools refuse anything else, including private and internal network addresses. You are responsible for having permission for every target you give B0SS and for following each program\'s rules (scope, rate limits, testing restrictions). Scope lists can be wrong or out of date, so check them yourself; if you are unsure whether something is allowed, do not test it. Testing a system without permission can be an offence under the Information Technology Act, 2000 and other laws.',
    },
    {
      heading: 'AI output',
      body: 'B0SS\'s replies and findings are generated by AI and can be wrong. Verify a finding yourself before you rely on it or submit it. Nothing is submitted to a bug bounty platform without your approval.',
    },
    {
      heading: 'Your content',
      body: 'You own what you put into B0SS and what it produces for you, including reports. You let us store and process it only to run the service for you.',
    },
    {
      heading: 'Tokens and payments',
      body: 'Each account gets a small number of free messages (the current number is shown in the app; we may change it). While B0SS is in its testing phase, token packs cannot be bought. After launch you can buy token packs; the price and number of tokens are shown before you pay. Tokens are used up by the work B0SS does for you: every AI call it makes on your behalf, including reading (input), writing (output) and reasoning tokens, the short memory update after a hunt and any helper agents it starts. They are not money and cannot be transferred. Payments are made by UPI, in Indian rupees, directly to the B0SS UPI ID shown at checkout; there is no payment gateway. Payments are checked by hand, and tokens are added after the payment is verified, normally within 24 hours. Payments from outside India are not accepted yet (coming soon), but you can still use B0SS and its free messages; prices shown in other currencies are approximate. If your payment went through but tokens were not added, or a payment could not be verified, contact Support with your B0SS Payment ID and UPI transaction ID and we will add the tokens or refund the payment to the same UPI account. Refunds are made manually. Unused tokens are otherwise refunded only where Indian consumer law requires it.',
    },
    {
      heading: 'Bounties',
      body: 'Any bounty a platform pays for a report is between you and that platform. B0SS takes no share and does not promise any payout.',
    },
    {
      heading: 'Availability',
      body: 'We work to keep B0SS running but cannot promise it is always available or error-free. B0SS runs on a single small server, so it runs one hunt at a time and other hunts wait in a queue. A hunt may pause if the server restarts; B0SS tries to resume it.',
    },
    {
      heading: 'Suspension and closing your account',
      body: 'You can stop using B0SS and delete your data at any time. We may suspend or close an account that breaks these terms or the Acceptable Use Policy, or puts others at risk, and we will tell you why unless the law prevents it.',
    },
    {
      heading: 'Liability',
      body: 'As far as Indian law allows, B0SS is provided as is, and we are not liable for indirect losses or for what you do with B0SS\'s output. Our total liability to you is limited to what you paid us in the 12 months before the claim.',
    },
    {
      heading: 'Law and disputes',
      body: `These terms are governed by the laws of India, and Indian courts have jurisdiction. Please contact us first at ${CONTACT_EMAIL}; most problems are solved that way.`,
    },
    {
      heading: 'Changes to these terms',
      body: 'If we change these terms in a way that matters, we will tell you in the app before the change applies. Using B0SS after that means you accept the new terms.',
    },
  ],

  supplemental: [
    {
      heading: 'Bug bounty platforms',
      body: 'When you link HackerOne, Bugcrowd or another platform, its own terms and each program\'s policy also apply. Linking uses the platform\'s official API token, never your platform password. B0SS can read your programs and reports, and submits only after you approve. These platforms\' APIs do not let B0SS reply to triage, so B0SS drafts replies for you to send.',
    },
    {
      heading: 'Voice calls',
      body: 'On a call, your speech is turned into text and B0SS\'s replies are spoken with free open-source voices or your device\'s built-in voices. We do not keep call audio; your browser turns speech into text. What was said is kept as part of the conversation, like a chat.',
    },
    {
      heading: 'Background and scheduled work',
      body: 'Hunts, reminders and schedules you set keep running on our servers until they finish or you stop them, and use tokens while they run. They follow the same scope rules as any other hunt.',
    },
    {
      heading: 'Approvals',
      body: 'B0SS never submits a report to a platform without your approval: it shows you an approval card first, tied to the exact report text. With "Ask before consequential actions" on (the default), it also waits for your approval before sending, posting or spending on your behalf.',
    },
  ],

  'acceptable-use': [
    {
      heading: 'Authorised testing only',
      body: 'Only test assets you own or are explicitly authorised to test, such as in-scope assets of a bug bounty program you have joined. B0SS enforces this by testing only in-scope program assets and assets you verified you own, but you remain responsible for having permission. Respect every program\'s scope, rules, rate limits and safe-harbour terms.',
    },
    {
      heading: 'Not allowed',
      list: [
        'Testing or attacking systems without permission, or trying to make B0SS test out-of-scope targets (for example by adding an asset you do not own).',
        'Denial-of-service, or anything that degrades a service for its real users.',
        'Accessing, keeping or sharing other people\'s data beyond the minimum needed to prove a finding.',
        'Social engineering or phishing of real people.',
        'Creating or spreading malware.',
        'Using B0SS to harass anyone or to break Indian law, including the Information Technology Act, 2000.',
        'Trying to break into B0SS itself, other users\' accounts or its servers. Found a bug in B0SS? Tell us through Report an issue.',
      ],
    },
    {
      heading: 'Responsible disclosure',
      body: 'Report vulnerabilities to the affected organisation or program, not publicly, and give them reasonable time to fix them.',
    },
    {
      heading: 'Enforcement',
      body: `We may stop hunts, suspend accounts and cooperate with platforms or authorities, as the law requires, when this policy is broken. To report misuse of B0SS, write to ${CONTACT_EMAIL}.`,
    },
  ],
};
