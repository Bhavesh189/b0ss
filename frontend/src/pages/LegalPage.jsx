import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import BrandLockup from '../components/brand/BrandLockup';
import Icon from '../components/Icon';
import { LEGAL_PAGES, ROUTES } from '../config/app';
import { CONTACT_EMAIL, LEGAL_CONTENT, LEGAL_UPDATED } from '../content/legal';
import { t } from '../i18n';
import './LegalPage.css';

const sectionId = (heading) => heading.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');
const number = (i) => String(i + 1).padStart(2, '0');
const updated = new Date(LEGAL_UPDATED).toLocaleDateString('en-IN', {
  day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
});

export default function LegalPage() {
  const { page } = useParams();
  if (!LEGAL_PAGES.includes(page)) return <Navigate to={ROUTES.legal('terms')} replace />;
  return <Policy key={page} page={page} />;
}

function Policy({ page }) {
  const sections = LEGAL_CONTENT[page];
  const navigate = useNavigate();
  const { hash, key } = useLocation();
  const article = useRef(null);
  const [active, setActive] = useState(0);

  // The scrolling element outside the app shell is #root, not window.
  useLayoutEffect(() => {
    const target = hash && document.getElementById(hash.slice(1));
    if (target && article.current.contains(target)) {
      target.scrollIntoView({ block: 'start' });
      target.focus({ preventScroll: true });
    } else {
      document.getElementById('root').scrollTop = 0;
    }
  }, [hash, key]);

  useEffect(() => {
    const root = document.getElementById('root');
    const headings = [...article.current.querySelectorAll('h2')];
    const track = () => {
      const atEnd = root.scrollTop + root.clientHeight >= root.scrollHeight - 2;
      const next = headings.findIndex((h) => h.getBoundingClientRect().top > 148);
      setActive(atEnd || next < 0 ? headings.length - 1 : Math.max(0, next - 1));
    };
    track();
    root.addEventListener('scroll', track, { passive: true });
    window.addEventListener('resize', track);
    return () => {
      root.removeEventListener('scroll', track);
      window.removeEventListener('resize', track);
    };
  }, []);

  return (
    <div className="legal">
      <header className="legal__bar">
        <div className="legal__bar-inner">
          <Link to={ROUTES.home} aria-label="B0SS"><BrandLockup size={28} /></Link>
          <nav className="legal__pages" aria-label={t('legal.otherPages')}>
            {LEGAL_PAGES.map((id) => (
              <Link key={id} to={ROUTES.legal(id)} aria-current={id === page ? 'page' : undefined}>{t(`legal.short.${id}`)}</Link>
            ))}
          </nav>
          <button type="button" className="legal__back" onClick={() => window.history.length > 1 ? navigate(-1) : navigate(ROUTES.home)}>
            <Icon name="chevronLeft" size={16} /> {t('legal.back')}
          </button>
        </div>
      </header>
      <main className="legal__layout">
        <header className="legal__title">
          <p className="legal__label"><Icon name="legal" size={17} />{t('legal.policyCenter')}</p>
          <h1>{t(`legal.pages.${page}.title`)}</h1>
          <div className="legal__meta">
            <time dateTime={LEGAL_UPDATED}>{t('legal.updated', { date: updated })}</time>
            <span>{t('legal.sectionCount', { count: sections.length })}</span>
          </div>
        </header>
        <nav className="legal__index" aria-label={t('legal.onThisPage')}>
          <div className="legal__label">{t('legal.onThisPage')}</div>
          {sections.map(({ heading }, i) => (
            <Link key={heading} to={{ hash: '#' + sectionId(heading) }} replace
              aria-current={active === i ? 'location' : undefined}>
              <span aria-hidden="true">{number(i)}</span>{heading}
            </Link>
          ))}
          <select aria-label={t('legal.onThisPage')} value={active} onChange={(event) => navigate({ hash: '#' + sectionId(sections[event.target.value].heading) }, { replace: true })}>
            {sections.map(({ heading }, i) => <option key={heading} value={i}>{number(i)} · {heading}</option>)}
          </select>
        </nav>
        <article className="legal__article" ref={article}>
          {sections.map(({ heading, body, list }, i) => (
            <section key={heading}>
              <h2 id={sectionId(heading)} tabIndex={-1}><span aria-hidden="true">{number(i)}</span>{heading}</h2>
              {body && <p>{body}</p>}
              {list && <ul className="legal__list">{list.map((line) => <li key={line}>{line}</li>)}</ul>}
            </section>
          ))}
          <footer className="legal__footer">
            <div><p>{t('legal.contact')}</p><a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a></div>
            <button type="button" onClick={() => {
              navigate({ hash: '' }, { replace: true });
              document.getElementById('root').scrollTop = 0;
              document.querySelector('.legal__bar a')?.focus({ preventScroll: true });
            }}>
              {t('legal.toTop')} <Icon name="arrowUp" size={15} />
            </button>
          </footer>
        </article>
      </main>
    </div>
  );
}
