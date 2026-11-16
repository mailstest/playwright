import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractCodes, extractLinks, visibleText } from './extract.js';

test('links: anchors in document order, then the text part, each value once', () => {
  assert.deepEqual(
    extractLinks({
      html: '<p><a href="https://a.example/1">x</a> <area href="https://a.example/2"> <a href="https://a.example/1">y</a></p>',
      text: 'see https://a.example/3, and https://a.example/1.',
    }),
    [
      { url: 'https://a.example/1', source: 'html' },
      { url: 'https://a.example/2', source: 'html' },
      { url: 'https://a.example/3', source: 'text' },
    ],
  );
});

test('links: an href is entity-decoded, so a token in the URL survives', () => {
  const [link] = extractLinks({
    html: `<a href='https://a.example/v?x=1&amp;token=a&#x62;c&#100;'>go</a>`,
  });
  assert.equal(link?.url, 'https://a.example/v?x=1&token=abcd');
});

test('links: comments, script, style, title and textarea hold none', () => {
  assert.deepEqual(
    extractLinks({
      html: '<!-- <a href="https://hidden.example/c"> --><script>var s = "<a href=\'https://hidden.example/s\'>"</script><style>a{}</style><title><a href="https://hidden.example/t"></title><textarea><a href="https://hidden.example/x"></textarea><a href="https://shown.example/">k</a>',
    }),
    [{ url: 'https://shown.example/', source: 'html' }],
  );
});

test('links: text URLs lose sentence punctuation, and an unbalanced closing bracket', () => {
  assert.deepEqual(
    extractLinks({
      text: '(https://a.example/p) and https://a.example/w_(x), done!',
    }).map((l) => l.url),
    ['https://a.example/p', 'https://a.example/w_(x)'],
  );
});

test('links: a message with neither part has none', () => {
  assert.deepEqual(extractLinks({ text: null, html: null }), []);
});

test('codes: subject, then text, then the HTML visible text; a group wins over the match', () => {
  assert.deepEqual(
    extractCodes(
      {
        subject: 'code 111111',
        text: 'code 222222',
        html: '<p>code <b>333</b>333</p>',
      },
      /code (\d{6})/,
    ),
    [
      { value: '111111', source: 'subject' },
      { value: '222222', source: 'text' },
      { value: '333333', source: 'html' },
    ],
  );
});

test('codes: a string pattern, the whole match without a group, empty values skipped, each value once', () => {
  assert.deepEqual(
    extractCodes({ text: 'A 123456 B 123456 C 654321 D' }, '\\d{6}'),
    [
      { value: '123456', source: 'text' },
      { value: '654321', source: 'text' },
    ],
  );
  assert.deepEqual(extractCodes({ text: 'abc' }, /x*/), []);
});

test('codes: a hex colour in an attribute is not visible text, so it matches no six digits', () => {
  const html =
    '<td style="background:#123456" bgcolor="#654321"><font color=#111222>hi</font></td><style>.a{color:#999888}</style><!-- 777666 --><script>var c=555444</script>';
  assert.deepEqual(extractCodes({ html }, /\d{6}/), []);
  assert.equal(visibleText(html).trim(), 'hi');
});

test('codes: entities in the visible text decode before matching', () => {
  assert.deepEqual(
    extractCodes({ html: '<p>PIN&nbsp;&#52;&#x32;1337</p>' }, /PIN\s(\d+)/),
    [{ value: '421337', source: 'html' }],
  );
});
