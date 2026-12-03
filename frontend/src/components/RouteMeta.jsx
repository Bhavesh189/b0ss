import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { metaForPath } from '../config/seo';

// Finds <meta name|property="…"> or <link rel="…"> in <head>, creating it if missing
function headTag(tag, attr, key) {
  let el = document.head.querySelector(`${tag}[${attr}="${key}"]`);
  if (!el) {
    el = document.createElement(tag);
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  return el;
}

/*
  Keeps <head> in step with the current route: title, description, canonical,
  og:url / og:title and robots. Private routes get `noindex, nofollow`.
  Renders nothing. Values come from src/config/seo.js.
*/
export default function RouteMeta() {
  const { pathname } = useLocation();

  useEffect(() => {
    // Router paths are relative to the Vite base; strip it for the public URL
    const base = import.meta.env.BASE_URL.replace(/\/$/, '');
    const path = base && pathname.startsWith(base) ? pathname.slice(base.length) || '/' : pathname;
    const meta = metaForPath(path);

    document.title = meta.title;
    headTag('meta', 'name', 'description').setAttribute('content', meta.description);
    headTag('meta', 'name', 'robots').setAttribute('content', meta.robots);
    headTag('link', 'rel', 'canonical').setAttribute('href', meta.canonical);
    headTag('meta', 'property', 'og:url').setAttribute('content', meta.canonical);
    headTag('meta', 'property', 'og:title').setAttribute('content', meta.title);
  }, [pathname]);

  return null;
}
