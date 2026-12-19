/// <reference lib="dom" />
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dictationInsertion, terminalDictation } from './dictation.js';

test('диктовка разделяет слова при вставке и сохраняет пробелы и пунктуацию вокруг выделения', () => {
  assert.equal(dictationInsertion('', 0, 0, 'Привет.'), 'Привет.');
  assert.equal(dictationInsertion('Первое.', 7, 7, 'Второе.'), ' Второе.');
  assert.equal(dictationInsertion('Привет, мир!', 8, 11, 'друзья'), 'друзья');
  assert.equal(dictationInsertion('Проверькод', 7, 7, 'вот этот'), ' вот этот ');
  assert.equal(dictationInsertion('/plan ', 6, 6, 'тест'), 'тест');
  assert.equal(dictationInsertion('«»', 1, 1, 'текст'), 'текст');
});

test('вставка в PTY не содержит Enter, Escape, Tab и других управляющих кодов', () => {
  assert.equal(terminalDictation('эхо\r\nтекст\u2028и\tкод'), 'эхо текст и код');
  assert.equal(terminalDictation('echo \x1b[201~\x03exit\x7f\u0085'), 'echo  [201~ exit ');
  assert.equal(terminalDictation(' Привет, мир! '), ' Привет, мир! ');
});
