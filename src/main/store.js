'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Маленькое хранилище настроек в папке данных приложения (settings.json).
 * Сюда кладётся последний выбранный шаблон, чтобы настраивать его один раз.
 */
function createStore(dir) {
  const file = path.join(dir, 'settings.json');

  function read() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return data && typeof data === 'object' ? data : {};
    } catch (_) {
      return {};
    }
  }

  return {
    get(key) {
      return read()[key];
    },
    set(key, value) {
      const data = read();
      data[key] = value;
      fs.mkdirSync(dir, { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    },
  };
}

module.exports = { createStore };
