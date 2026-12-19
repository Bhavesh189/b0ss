import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from '../../components/Icon';
import { LEGAL_PAGES, ROUTES } from '../../config/app';
import { CONTACT_EMAIL, LEGAL_CONTENT } from '../../content/legal';
import { t } from '../../i18n';
import { policyAnchor, policyResults } from './policySearch';
import { SettingsSectionHeader } from './SettingsBlocks';
import './LegalSection.css';

const icons = { privacy: 'lock', terms: 'file', supplemental: 'readme', 'acceptable-use': 'legal' };

export default function LegalSection() {
  const [term, setTerm] = useState('');
  const input = useRef(null);
  const clear = () => {
    setTerm('');
    input.current?.focus({ preventScroll: true });
  };
  const pages = LEGAL_PAGES.map((page) => ({ page, title: t('legal.short.' + page), sections: LEGAL_CONTENT[page] }));
  const results = term.trim() ? policyResults(pages, term) : null;

  return (
    <section className="policy-hub">
      <SettingsSectionHeader title={t('settings.sections.legal')} description={t('settings.descriptions.legal')} />
      <div role="search" className="policy-hub__search">
        <Icon name="search" size={18} />
        <input ref={input} type="search" aria-label={t('legal.search')} placeholder={t('legal.search')} value={term}
          autoComplete="off" maxLength={100} onChange={(event) => setTerm(event.target.value)} />
        {term && <button type="button" onClick={clear} aria-label={t('help.clear')}><Icon name="close" size={17} /></button>}
      </div>
      {results ? (
        <div>
          <p className="policy-hub__count" role="status">{t('help.matches', { count: results.length })}</p>
          {results.map(({ page, title, heading, context }) => (
            <Link className="policy-hub__result" key={page + heading} to={ROUTES.legal(page) + '#' + policyAnchor(heading)}>
              <span>
                <small>{title}</small>{heading}
                {context && <span className="policy-hub__context">{context}</span>}
              </span>
              <Icon name="chevronRight" size={17} />
            </Link>
          ))}
          {!results.length && <p className="settings-text">{t('legal.noMatch')}</p>}
        </div>
      ) : (
        <div className="policy-hub__pages">
          {pages.map(({ page, sections }) => (
            <Link className="policy-hub__link" key={page} to={ROUTES.legal(page)}>
              <span className="policy-hub__icon"><Icon name={icons[page]} size={22} /></span>
              <span>{t(`legal.pages.${page}.title`)}<small>{t('legal.sectionCount', { count: sections.length })}</small></span>
              <Icon name="chevronRight" size={17} />
            </Link>
          ))}
        </div>
      )}
      <aside className="policy-hub__notices">
        <p><Icon name="alert" size={17}/>{t('legal.aiNotice')}</p>
        <p><Icon name="lock" size={17}/>{t('legal.scopeNotice')}</p>
      </aside>
      <p className="settings-text">{t('legal.contact')} <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a></p>
    </section>
  );
}
