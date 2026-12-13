'use strict';

const { spawn } = require('child_process');

class CancelledError extends Error {
  constructor() {
    super('Отменено');
    this.name = 'CancelledError';
  }
}

// Одна задача нарезки: следит за дочерними процессами и умеет их остановить.
class Job {
  constructor() {
    this.cancelled = false;
    this.children = new Set();
    this.cancelHooks = [];
  }

  // Вызывает fn при отмене (или сразу, если уже отменено). Нужно очереди, чтобы
  // ожидающая задача могла выйти из неё по отмене.
  onCancel(fn) {
    if (this.cancelled) fn();
    else this.cancelHooks.push(fn);
  }

  throwIfCancelled() {
    if (this.cancelled) throw new CancelledError();
  }

  spawn(cmd, args, options = {}) {
    this.throwIfCancelled();
    const child = spawn(cmd, args, { windowsHide: true, ...options });
    this.children.add(child);
    child.once('close', () => this.children.delete(child));
    return child;
  }

  // Запускает процесс до конца. onStdout / onStderr получают Buffer.
  // cwd: рабочая папка процесса (нужна, чтобы давать ffmpeg короткие относительные пути без двоеточий).
  run(cmd, args, { onStdout, onStderr, env, cwd } = {}) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        const opts = {};
        if (env) opts.env = { ...process.env, ...env };
        if (cwd) opts.cwd = cwd;
        child = this.spawn(cmd, args, opts);
      } catch (err) {
        reject(err);
        return;
      }
      let stderrTail = '';
      child.stdout.on('data', (d) => onStdout && onStdout(d));
      child.stderr.on('data', (d) => {
        stderrTail = (stderrTail + d.toString()).slice(-4000);
        if (onStderr) onStderr(d);
      });
      child.once('error', reject);
      child.once('close', (code) => {
        if (this.cancelled) reject(new CancelledError());
        else resolve({ code, stderr: stderrTail });
      });
    });
  }

  cancel() {
    if (this.cancelled) return;
    this.cancelled = true;
    for (const fn of this.cancelHooks.splice(0)) fn();
    for (const child of this.children) {
      try {
        child.kill();
      } catch (_) {
        /* уже завершён */
      }
    }
  }
}

module.exports = { Job, CancelledError };
