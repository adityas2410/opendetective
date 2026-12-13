import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import Markdown from 'react-markdown';
import { renderToStaticMarkup } from 'react-dom/server';
import { remarkChatCitations } from '../desktop/renderer/chat-markdown.ts';

function render(text, citations) {
  return renderToStaticMarkup(React.createElement(Markdown, {
    remarkPlugins: [[remarkChatCitations, citations]],
  }, text));
}

test('saved long and shortened citations become links without adding duplicate filenames', () => {
  const sources = [
    { id: 'report', name: 'Incident.pdf', location: 'pages 1–2', start: 1, end: 2 },
    { id: 'photo', name: 'Scene_02.png', location: null, start: 1, end: 1 },
    { id: 'notes', name: 'Notes.txt', location: 'line 7', start: 1, end: 10 },
  ];
  const html = render([
    '- Incident.pdf (Incident.pdf, pages 1–2): Incident report.',
    '- **Scene_02.png** (Scene_02.png): Photo.',
    '- **Notes.txt** (line 7): Notes.',
  ].join('\n'), sources);
  assert.match(html, /data-chat-citation="0">Incident.pdf \(pages 1–2\)<\/a>/);
  assert.match(html, /data-chat-citation="1">Scene_02.png<\/a>/);
  assert.match(html, /data-chat-citation="2">\(line 7\)<\/a>/);
  assert.doesNotMatch(html, /Sources:|Incident.pdf \(Incident.pdf/);
});

test('ambiguous filenames offer separate links without guessing and code stays literal', () => {
  const sources = [
    { id: 'first', name: 'Scene.png', location: null, start: 1, end: 1 },
    { id: 'second', name: 'Scene.png', location: null, start: 1, end: 1 },
  ];
  const html = render('The file is (Scene.png).\n\n' + String.fromCharCode(96) + '(Scene.png)' + String.fromCharCode(96), sources);
  assert.match(html, /<p>The file is \(Scene.png\).<\/p>/);
  assert.match(html, /<code>\(Scene.png\)<\/code>/);
  assert.match(html, /Sources: <a [^>]*data-chat-citation="0"/);
  assert.match(html, /data-chat-citation="1"/);
  assert.doesNotMatch(render('The file is (Scene.png).', []), /<a /);
});
