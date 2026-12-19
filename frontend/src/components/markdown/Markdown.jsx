/*
  A small markdown renderer for chat messages. Supports what the assistant
  usually sends: paragraphs, ### headings, **bold**, *italic*, `inline code`,
  ``` code blocks ```, "-" and "1." lists, and [links](https://…).

  It builds React elements (no innerHTML), so message text can never inject
  HTML, and links pass safeMarkdownUrl (http(s) without embedded
  credentials, plain mailto only) — message text is model-written and the
  model reads untrusted target pages, so a disguised link must not render.
*/

import { Fragment } from 'react';
import { safeMarkdownUrl } from '../../utils/url';
import CodeBlock from './CodeBlock';
import './Markdown.css';

export default function Markdown({ text }) {
  // Text comes from API payloads; junk (null, a number, an object from a
  // partial response) renders as nothing instead of crashing the screen.
  const safe = typeof text === 'string' ? text : '';
  return <div className="markdown">{splitCodeBlocks(safe).map(renderBlock)}</div>;
}

function renderBlock(block, index) {
  if (block.type === 'code') {
    return <CodeBlock key={index} language={block.language} code={block.content} isOpen={block.isOpen} />;
  }
  return <Fragment key={index}>{renderTextBlock(block.content)}</Fragment>;
}

function splitCodeBlocks(text) {
  const parts = text.split(/```/);

  // Even indexes are normal text, odd indexes are inside a code fence.
  // While streaming, the last fence may not be closed yet.
  return parts.map((part, index) => {
    if (index % 2 === 0) return { type: 'text', content: part };

    const firstLineBreak = part.indexOf('\n');
    const language = firstLineBreak > 0 ? part.slice(0, firstLineBreak).trim() : '';
    const content = firstLineBreak >= 0 ? part.slice(firstLineBreak + 1) : part;
    return { type: 'code', language, content: content.replace(/\n$/, ''), isOpen: index === parts.length - 1 };
  });
}

const BULLET = /^\s*[-*]\s+/;
const NUMBERED = /^\s*(\d+)[.)]\s+/;
const HEADING = /^(#{1,4})\s+(.*)$/;
// A table row: "| a | b |" (pipes at the edges optional). The separator row
// is cells of dashes/colons: "| --- | :---: |".
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_SEP = /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/;

function tableCells(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  // Split on unescaped pipes only: a cell written "a \| b" (the GFM way
  // to put a pipe in a cell) must stay one cell, not shift every column
  // after it. "\\" stays literal so a following pipe still delimits.
  const cells = [];
  let cell = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      cell += '|';
      i += 1;
    } else if (trimmed[i] === '\\' && trimmed[i + 1] === '\\') {
      cell += '\\\\';
      i += 1;
    } else if (trimmed[i] === '|') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += trimmed[i];
    }
  }
  cells.push(cell.trim());
  return cells;
}

// Walks the lines once and groups them into headings, lists, tables and
// paragraphs, so a heading or list doesn't need a blank line before it.
function renderTextBlock(text) {
  const blocks = [];
  let current = null;

  const startBlock = (type) => {
    current = { type, lines: [] };
    blocks.push(current);
  };

  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) {
      current = null;
      continue;
    }
    // GFM table: header row, separator row, then body rows.
    if (TABLE_ROW.test(line) && TABLE_SEP.test(lines[i + 1] ?? '')) {
      const rows = [tableCells(line)];
      i += 2; // skip the separator
      while (i < lines.length && TABLE_ROW.test(lines[i])) {
        rows.push(tableCells(lines[i]));
        i += 1;
      }
      i -= 1; // the for-loop's i += 1 lands on the first non-table line
      blocks.push({ type: 'table', rows });
      current = null;
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) {
      blocks.push({ type: 'heading', lines: [heading[2]] });
      current = null;
      continue;
    }
    const numbered = line.match(NUMBERED);
    const type = BULLET.test(line) ? 'ul' : numbered ? 'ol' : 'p';
    if (current?.type !== type) {
      startBlock(type);
      if (type === 'ol') {
        // Keep the author's first number: a reply continuing "3. … 4. …"
        // must not renumber from 1. Junk-huge numbers stay unnumbered
        // rather than emitting a broken start attribute.
        const start = Number(numbered[1]);
        if (Number.isSafeInteger(start) && start <= 999_999) current.start = start;
      }
    }
    current.lines.push(type === 'ul' ? line.replace(BULLET, '') : type === 'ol' ? line.replace(NUMBERED, '') : line);
  }

  return blocks.map((block, index) => {
    if (block.type === 'heading') return <h4 key={index}>{renderInline(block.lines[0])}</h4>;
    if (block.type === 'table') {
      const [head, ...body] = block.rows;
      return (
        <div key={index} className="markdown-table__wrap">
          <table className="markdown-table">
            <thead>
              <tr>
                {head.map((cell, i) => (
                  <th key={i}>{renderInline(cell)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {body.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, i) => (
                    <td key={i}>{renderInline(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    if (block.type === 'ul' || block.type === 'ol') {
      const List = block.type;
      return (
        <List key={index} start={block.type === 'ol' && block.start !== undefined && block.start !== 1 ? block.start : undefined}>
          {block.lines.map((line, i) => (
            <li key={i}>{renderInline(line)}</li>
          ))}
        </List>
      );
    }
    return (
      <p key={index}>
        {block.lines.map((line, lineIndex) => (
          <Fragment key={lineIndex}>
            {lineIndex > 0 && <br />}
            {renderInline(line.trim())}
          </Fragment>
        ))}
      </p>
    );
  });
}

// Link text may not contain '[' and the URL may not contain '(': with
// either allowed, every '[' in bracket spam rescans to end of line
// (quadratic — 16k '[' cost ~700 ms per render, repeated per streaming
// delta). A URL with '(' (Wikipedia-style) stays literal text instead of
// linking the truncated target the old pattern produced.
const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\[\]]+\]\([^)\s(]+\)|\*[^*\s][^*]*\*)/g;

function renderInline(text) {
  return text.split(INLINE).map((token, index) => {
    // Length guards: a bare "**" / "`" plain segment also starts and ends
    // with the marker, and slicing it produced an empty element — the
    // characters vanished from the message. Real tokens are at least
    // "**x**" / "`x`".
    if (token.length > 4 && token.startsWith('**') && token.endsWith('**') && !token.slice(2, -2).includes('*')) return <strong key={index}>{token.slice(2, -2)}</strong>;
    if (token.length > 2 && token.startsWith('`') && token.endsWith('`') && !token.slice(1, -1).includes('`')) return <code key={index}>{token.slice(1, -1)}</code>;
    if (token.length > 2 && token.startsWith('*') && token.endsWith('*') && !token.slice(1, -1).includes('*')) return <em key={index}>{token.slice(1, -1)}</em>;

    const link = token.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
    if (link) {
      const href = safeMarkdownUrl(link[2]);
      if (!href) return link[1];
      // The real host on hover, so link text that looks like one site
      // cannot quietly point at another.
      const title = href.startsWith('mailto:') ? href.slice('mailto:'.length) : new URL(href).hostname;
      return (
        <a key={index} href={href} title={title} target="_blank" rel="noreferrer noopener">
          {link[1]}
        </a>
      );
    }
    return token;
  });
}
