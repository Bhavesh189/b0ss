/*
  A small markdown renderer for chat messages. Supports what the assistant
  usually sends: paragraphs, ### headings, **bold**, *italic*, `inline code`,
  ``` code blocks ```, "-" and "1." lists, and [links](https://…).

  It builds React elements (no innerHTML), so message text can never inject
  HTML, and links only allow http(s) and mailto.
*/

import { Fragment } from 'react';
import CodeBlock from './CodeBlock';
import './Markdown.css';

export default function Markdown({ text }) {
  return <div className="markdown">{splitCodeBlocks(text).map(renderBlock)}</div>;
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
const NUMBERED = /^\s*\d+[.)]\s+/;
const HEADING = /^(#{1,4})\s+(.*)$/;
// A table row: "| a | b |" (pipes at the edges optional). The separator row
// is cells of dashes/colons: "| --- | :---: |".
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_SEP = /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/;

function tableCells(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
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
    const type = BULLET.test(line) ? 'ul' : NUMBERED.test(line) ? 'ol' : 'p';
    if (current?.type !== type) startBlock(type);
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
        <List key={index}>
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

const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\)|\*[^*\s][^*]*\*)/g;
const SAFE_URL = /^(https?:|mailto:)/i;

function renderInline(text) {
  return text.split(INLINE).map((token, index) => {
    if (token.startsWith('**') && token.endsWith('**')) return <strong key={index}>{token.slice(2, -2)}</strong>;
    if (token.startsWith('`') && token.endsWith('`')) return <code key={index}>{token.slice(1, -1)}</code>;
    if (token.startsWith('*') && token.endsWith('*') && token.length > 2) return <em key={index}>{token.slice(1, -1)}</em>;

    const link = token.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
    if (link) {
      if (!SAFE_URL.test(link[2])) return link[1];
      return (
        <a key={index} href={link[2]} target="_blank" rel="noreferrer noopener">
          {link[1]}
        </a>
      );
    }
    return token;
  });
}
