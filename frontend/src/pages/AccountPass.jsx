import BrandMark from '../components/brand/BrandMark';
import Wordmark from '../components/brand/Wordmark';

// One decorative illustration per account screen. Logo outlines come from the app.
export default function AccountPass() {
  return (
    <svg className="account-pass" viewBox="0 0 600 730" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="pass-face" x2="0.76" y2="1">
          <stop stopColor="#525359" /><stop offset=".24" stopColor="#27282c" />
          <stop offset=".68" stopColor="#17181b" /><stop offset="1" stopColor="#08090c" />
        </linearGradient>
        <linearGradient id="pass-edge" x2="1" y2=".18">
          <stop stopColor="#d1d2d3" /><stop offset=".4" stopColor="#686c6f" />
          <stop offset=".86" stopColor="#2e3032" /><stop offset="1" stopColor="#929396" />
        </linearGradient>
        <linearGradient id="pass-ribbon" x2="0" y2="1">
          <stop stopColor="#dbff86" /><stop offset=".88" stopColor="#bdff38" />
          <stop offset="1" stopColor="#82aa30" />
        </linearGradient>
        <pattern id="pass-knit" patternUnits="userSpaceOnUse" width="5" height="5">
          <path d="M0 1h5M1 0v5M4 0v5" stroke="#3b5214" opacity=".38" strokeWidth=".6" />
          <path d="M0 3h5" stroke="#fff" opacity=".44" />
        </pattern>
        <clipPath id="pass-clip"><rect x="152" y="164" width="296" height="410" rx="27" /></clipPath>
      </defs>
      <g transform="rotate(12 300 362)">
        <rect x="232" y="-550" width="136" height="771" rx="8" fill="url(#pass-ribbon)" />
        <rect x="232" y="-550" width="136" height="771" fill="url(#pass-knit)" />
        <path d="M239 -550V165M361 -550V165" stroke="#78a525" strokeWidth="2" strokeDasharray="3 3" />
        <path d="M246 6h108m-108 9h108M246 33h108m-108 9h108" stroke="#18200c" strokeWidth="5" />
        <rect x="152" y="170" width="296" height="410" rx="27" fill="#0e0e10" />
        <rect x="152" y="164" width="296" height="410" rx="27" fill="url(#pass-face)" stroke="url(#pass-edge)" strokeWidth="2" />
        <g clipPath="url(#pass-clip)" fill="none" stroke="#edf0e6" strokeWidth=".85" opacity=".16">
          {Array.from({ length: 38 }, (_, i) =>
            <path key={i} d={`M120 ${235 + i * 7} Q${275 - i * 2} ${225 + i * 7} 300 ${353 + i * 3} T480 ${300 + i * 5}`} />
          )}
        </g>
        <rect x="219" y="191" width="162" height="25" rx="12" fill="#08090c" stroke="#696b6f" />
        <rect x="233" y="76" width="134" height="132" rx="6" fill="url(#pass-ribbon)" />
        <rect x="233" y="76" width="134" height="132" rx="6" fill="url(#pass-knit)" />
        <path d="M239 82h122v114H239ZM239 82l122 114m0-114L239 196" stroke="#6f9421" strokeWidth="2" strokeDasharray="4 3" fill="none" />
        <g transform="translate(222 267)">
          <BrandMark size={156} />
        </g>
        <path d="M179 487H421" stroke="#ffffff" opacity=".18" />
        <g transform="translate(180 514)" color="#f7f7f8"><Wordmark height={24} /></g>
        <path d="M328 526h88" stroke="#c6ff3d" strokeWidth="24" strokeDasharray="2 3 1 4 4 2 1 3 2 1 4 4 1 3" />
      </g>
    </svg>
  );
}
