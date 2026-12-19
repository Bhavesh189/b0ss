import { useId } from 'react';

// A small vector interpretation of the B0SS hood. No image downloads or canvas.
export default function SupportMark() {
  const id = useId();
  const paint = (key) => 'url(#' + id + key + ')';
  return (
    <svg className="care-art" viewBox="0 0 348 242" fill="none" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={id + 'hood'} x1=".23" y1=".08" x2=".75" y2=".93">
          <stop stopColor="#717477"/><stop offset=".22" stopColor="#4b4d51"/>
          <stop offset=".62" stopColor="#242529"/><stop offset="1" stopColor="#101114"/>
        </linearGradient>
        <linearGradient id={id + 'frame'} x1=".3" y1="0" x2=".42" y2="1">
          <stop stopColor="#17191c"/><stop offset=".53" stopColor="#343639"/><stop offset="1" stopColor="#63666b"/>
        </linearGradient>
        <linearGradient id={id + 'glass'} x1=".25" y1="0" x2=".55" y2=".74">
          <stop stopColor="#33373a"/><stop offset=".53" stopColor="#111216"/><stop offset="1" stopColor="#08090a"/>
        </linearGradient>
        <linearGradient id={id + 'lime'} x1="0" y1="0" x2=".7" y2="1">
          <stop stopColor="#e3ff9c"/><stop offset=".55" stopColor="#c3ff49"/><stop offset="1" stopColor="#95dd1c"/>
        </linearGradient>
        <linearGradient id={id + 'metal'} x1="0" x2="1" y1=".28" y2=".86">
          <stop stopColor="#b3b7bc"/><stop offset=".15" stopColor="#626569"/><stop offset=".64" stopColor="#222327"/><stop offset="1" stopColor="#090a0b"/>
        </linearGradient>
        <radialGradient id={id + 'shade'}>
          <stop stopColor="#1b2412" stopOpacity=".19"/><stop offset="1" stopColor="#33362d" stopOpacity="0"/>
        </radialGradient>
        <filter id={id + 'light'} x="-80%" y="-80%" width="260%" height="260%">
          <feGaussianBlur stdDeviation="3.5"/>
        </filter>
      </defs>
      <ellipse cx="176" cy="219" rx="89" ry="10" fill={paint('shade')} />
      <path d="M58 180c-54-17-46-60-17-53 22 5-4 35-16 10C17 120 38 102 75 106M268 166c58-8 76-39 44-61" stroke="currentColor" strokeOpacity=".38" strokeWidth="1.5" strokeDasharray="3 6" strokeLinecap="round"/>
      <g className="care-art__head" transform="rotate(-9 174 120)">
        <path d="M94 126Q85 32 177 28Q265 28 260 129" stroke="#191b1e" strokeWidth="15"/>
        <path d="M89 115C87 61 119 21 176 22C230 23 265 62 265 115" stroke="#929598" strokeWidth="2"/>
        <path d="M120 52Q177 9 233 54" stroke="#333639" strokeWidth="17" strokeLinecap="round"/>
        <rect x="75" y="97" width="38" height="62" rx="18" transform="rotate(10 94 128)" fill={paint('metal')} stroke="#18191c" strokeWidth="3"/>
        <path d="M178 37C218 36 247 69 255 119C266 170 217 190 174 204C163 207 149 199 132 190C103 176 85 159 92 122C101 75 133 37 178 37Z" fill={paint('hood')} stroke="#18191c" strokeWidth="2.5"/>
        <path d="M99 112C110 75 139 40 178 40C195 40 210 46 220 54" stroke="#f9fafb" strokeOpacity=".27" strokeWidth="3" strokeLinecap="round"/>
        <path d="M164 75C199 75 235 107 235 137C235 162 202 181 164 196C129 184 95 161 97 137C101 108 130 75 164 75Z" fill={paint('frame')} stroke="#17191d" strokeWidth="2"/>
        <path d="M162 84C192 84 225 112 225 137C225 156 196 174 163 187C136 178 104 156 105 137C107 115 135 84 162 84Z" fill={paint('glass')} stroke="#090b0f" strokeWidth="2.5"/>
        <path d="M112 127Q143 65 198 103" stroke="white" strokeOpacity=".12" strokeWidth="2.5" strokeLinecap="round"/>
        <g fill="#baff31">
          {[137,182].map((x) => (
            <g key={x}>
              <rect x={x} y="120" width="12" height="25" rx="6" filter={paint('light')} opacity=".6"/>
              <rect x={x} y="120" width="12" height="25" rx="6" fill={paint('lime')}/>
            </g>
          ))}
        </g>
        <path d="M154 153q10 9 20 0" stroke="#caff59" strokeWidth="3.5" strokeLinecap="round"/>
        <g transform="rotate(-9 253 132)">
          <rect x="233" y="99" width="45" height="69" rx="21" fill="#0c0e11" stroke="#313236" strokeWidth="2"/>
          <rect x="240" y="101" width="37" height="63" rx="18" fill={paint('metal')}/>
          <rect x="246" y="109" width="31" height="47" rx="15" fill={paint('hood')} stroke="#66686b"/>
          <path d="M257 128v12m5-15v17m5-14v9" stroke="#bdff34" strokeWidth="2.4" strokeLinecap="round"/>
        </g>
        <path d="M252 156C252 186 230 186 201 183" stroke="#16181b" strokeWidth="7" strokeLinecap="round"/>
        <path d="M253 159Q248 187 210 181" stroke="#64686d" strokeWidth="1.5"/>
        <rect x="179" y="173" width="34" height="16" rx="8" fill={paint('metal')} stroke="#16171b" strokeWidth="2"/>
        <circle cx="187" cy="181" r="2.2" fill="#c4ff40"/>
      </g>
      <g transform="rotate(-12 66 66)">
        <path d="M41 44H86Q98 44 98 56V78Q98 90 86 90H84L86 102L67 90H41Q29 90 29 78V56Q29 44 41 44Z" fill="#639d0b" />
        <path d="M40 40H85Q97 40 97 52V74Q97 86 85 86H81L85 99L67 86H40Q28 86 28 74V52Q28 40 40 40Z" fill={paint('lime')} />
        {[47,62,77].map((x) => <circle key={x} cx={x} cy="63" r="4.15" fill="#20241e"/>)}
      </g>
      <path d="M292 37Q294 56 310 57Q294 59 292 77Q289 59 273 57Q289 55 292 37ZM307 164Q307 176 319 177Q308 178 307 189Q305 178 295 177Q305 175 307 164Z" fill="currentColor" />
      <path d="M80 173Q82 187 95 189Q82 190 80 204Q78 190 65 189Q78 187 80 173ZM317 28L319 36L327 38L319 40L317 48L315 40L307 38L315 36Z" fill={paint('lime')} />
    </svg>
  );
}
