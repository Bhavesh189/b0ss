/*
  A tiny markdown renderer for chat messages. It supports what the assistant
  usually sends: paragraphs, **bold**, `inline code`, ``` code blocks ```
  and "- " bullet lists. It returns React elements (no innerHTML), so
  message text can never inject HTML.
*/

import { Fragment } from 'react';

export function renderMarkdown(text) {
  const blocks = splitCodeBlocks(text);

  return blocks.map((block, index) => {
    if (block.type === 'code') {
      return (
        <pre key={index} className="md-code-block">
          {block.language && <span className="md-code-block__lang">{block.language}</span>}
          <code>{block.content}</code>
        </pre>
      );
    }
    return <Fragment key={index}>{renderTextBlock(block.content)}</Fragment>;
  });
}

function splitCodeBlocks(text) {
  const parts = text.split(/```/);

  // Even indexes are normal text, odd indexes are inside a code fence
  return parts.map((part, index) => {
    if (index % 2 === 0) return { type: 'text', content: part };

    const firstLineBreak = part.indexOf('\n');
    const language = firstLineBreak > 0 ? part.slice(0, firstLineBreak).trim() : '';
    const content = firstLineBreak > 0 ? part.slice(firstLineBreak + 1) : part;
    return { type: 'code', language, content: content.replace(/\n$/, '') };
  });
}

function renderTextBlock(text) {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);

  return paragraphs.map((paragraph, index) => {
    const lines = paragraph.split('\n');
    const isList = lines.every((line) => line.trim().startsWith('- '));

    if (isList) {
      return (
        <ul key={index}>
          {lines.map((line, lineIndex) => (
            <li key={lineIndex}>{renderInline(line.trim().slice(2))}</li>
          ))}
        </ul>
      );
    }

    return (
      <p key={index}>
        {lines.map((line, lineIndex) => (
          <Fragment key={lineIndex}>
            {lineIndex > 0 && <br />}
            {renderInline(line)}
          </Fragment>
        ))}
      </p>
    );
  });
}

function renderInline(text) {
  const tokens = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);

  return tokens.map((token, index) => {
    if (token.startsWith('**') && token.endsWith('**')) {
      return <strong key={index}>{token.slice(2, -2)}</strong>;
    }
    if (token.startsWith('`') && token.endsWith('`')) {
      return <code key={index}>{token.slice(1, -1)}</code>;
    }
    return token;
  });
}
