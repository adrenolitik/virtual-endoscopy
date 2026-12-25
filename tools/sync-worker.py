"""Пересобирает js/ve-worker-src.js из js/ve-worker.js.

Нужно потому, что Chrome блокирует new Worker('js/ve-worker.js') при открытии
index.html по file:// (origin 'null'). Воркер создаётся из Blob-URL, а исходник
берётся из window.VE_WORKER_SRC.

Запуск:  python tools/sync-worker.py
"""
import os

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
src = open(os.path.join(root, 'js', 've-worker.js'), encoding='utf-8').read()
if '`' in src or '${' in src:
    raise SystemExit('ve-worker.js содержит ` или ${ — обёртка String.raw сломается, экранируйте.')
out = (
    "/* Автогенерировано из js/ve-worker.js скриптом tools/sync-worker.py — не редактировать вручную. */\n"
    "window.VE_WORKER_SRC = String.raw`" + src + "`;\n"
)
open(os.path.join(root, 'js', 've-worker-src.js'), 'w', encoding='utf-8').write(out)
print('js/ve-worker-src.js обновлён,', len(out), 'символов')
