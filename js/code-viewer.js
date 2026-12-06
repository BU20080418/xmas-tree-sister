/**
 * 查看代码面板：右下角 </> 按钮打开，从同目录 fetch 源码显示。
 *
 * 为什么不扫目录：浏览器没有目录读取能力，只能写死清单。
 * 为什么不放 photo-view.js：那份是早先的大图弹层实现，已经停用、没人 import，
 *   留在面板里只会让人以为页面还有两条查看照片的路。
 *
 * 所有文本都用 textContent 塞进 DOM（不拼 innerHTML），源码里的 < > & 不会
 * 破坏结构，也不存在把自己当 HTML 执行的问题。
 */

const FILES = [
    { path: 'index.html', label: 'index.html' },
    { path: 'css/style.css', label: 'css/style.css' },
    { path: 'js/main.js', label: 'js/main.js' },
    { path: 'js/ui.js', label: 'js/ui.js' },
    { path: 'js/scene.js', label: 'js/scene.js' },
    { path: 'js/tree.js', label: 'js/tree.js' },
    { path: 'js/particle.js', label: 'js/particle.js' },
    { path: 'js/photos.js', label: 'js/photos.js' },
    { path: 'js/snow.js', label: 'js/snow.js' },
    { path: 'js/gestures.js', label: 'js/gestures.js' },
    { path: 'js/config.js', label: 'js/config.js' },
    { path: 'js/perf.js', label: 'js/perf.js' },
    { path: 'js/capture.js', label: 'js/capture.js' },
    { path: 'js/demo.js', label: 'js/demo.js' },
    { path: 'js/utils.js', label: 'js/utils.js' },
    { path: 'js/audio.js', label: 'js/audio.js' },
    { path: 'js/code-viewer.js', label: 'js/code-viewer.js' },
];

const cache = new Map();

function linesInto(pre, text) {
    const frag = document.createDocumentFragment();
    const rows = text.replace(/\r\n?/g, '\n').split('\n');

    for (let i = 0; i < rows.length; i += 1) {
        const row = document.createElement('div');
        row.className = 'code-line';

        const no = document.createElement('span');
        no.className = 'code-ln';
        no.textContent = String(i + 1);
        no.setAttribute('aria-hidden', 'true');

        const body = document.createElement('span');
        body.className = 'code-txt';
        // 空行给个空格，否则行高被压没，看着像丢行
        body.textContent = rows[i] || ' ';

        row.append(no, body);
        frag.append(row);
    }

    pre.textContent = '';
    pre.append(frag);
}

async function loadFile(path) {
    if (cache.has(path)) return cache.get(path);

    const res = await fetch(path, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    cache.set(path, text);
    return text;
}

/**
 * @param {HTMLButtonElement} btn 右下角 </> 按钮
 * @param {{onToast?: (msg: string, tone?: string) => void}} options
 */
export function initCodeViewer(btn, options = {}) {
    const panel = document.getElementById('code-panel');
    const list = document.getElementById('code-files');
    const pre = document.getElementById('code-pre');
    const title = document.getElementById('code-panel-title');
    if (!btn || !panel || !list || !pre) return null;

    const closeBtn = document.getElementById('code-close');
    const copyBtn = document.getElementById('code-copy');

    let current = null;
    let currentText = '';
    let returnFocus = null;

    function setOpen(open) {
        panel.hidden = !open;
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        btn.classList.toggle('is-active', open);

        if (open) {
            returnFocus = document.activeElement;
            closeBtn?.focus();
        } else if (returnFocus && document.contains(returnFocus)) {
            returnFocus.focus();
        }
        returnFocus = null;
    }

    function markActive(path) {
        list.querySelectorAll('.code-file').forEach((el) => {
            el.classList.toggle('is-active', el.dataset.path === path);
            el.setAttribute('aria-selected', el.dataset.path === path ? 'true' : 'false');
        });
    }

    async function show(path, label) {
        current = path;
        markActive(path);
        if (title) title.textContent = label || path;

        // 大文件先给一句话，别让面板空白几百毫秒
        pre.textContent = '正在读取 ' + path + ' …';

        try {
            currentText = await loadFile(path);
            linesInto(pre, currentText);
            pre.scrollTop = 0;
        } catch (err) {
            currentText = '';
            pre.textContent =
                '读取失败：' + path + '（' + (err && err.message ? err.message : '未知错误') + '）\n' +
                '如果是直接双击打开的 index.html，浏览器会禁止读取本地文件；用 serve.py 启动后再看。';
        }
    }

    // 文件清单
    for (const file of FILES) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'code-file';
        item.dataset.path = file.path;
        item.setAttribute('role', 'tab');
        item.setAttribute('aria-selected', 'false');
        item.textContent = file.label;
        item.addEventListener('click', () => {
            show(file.path, file.label);
        });
        list.append(item);
    }

    btn.addEventListener('click', () => {
        const willOpen = panel.hidden;
        setOpen(willOpen);
        if (willOpen && !current) {
            show(FILES[0].path, FILES[0].label);
        }
    });

    closeBtn?.addEventListener('click', () => setOpen(false));

    copyBtn?.addEventListener('click', async () => {
        if (!currentText) return;
        try {
            await navigator.clipboard.writeText(currentText);
            copyBtn.textContent = '已复制';
        } catch (err) {
            // http + 非 localhost 下 clipboard 会被拦，退到老办法
            const ta = document.createElement('textarea');
            ta.value = currentText;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.append(ta);
            ta.select();
            let ok = false;
            try {
                ok = document.execCommand('copy');
            } catch (e) {
                ok = false;
            }
            ta.remove();
            copyBtn.textContent = ok ? '已复制' : '复制失败';
        }
        setTimeout(() => {
            copyBtn.textContent = '复制';
        }, 1400);
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !panel.hidden) {
            event.stopPropagation();
            setOpen(false);
        }
    });

    return { open: () => setOpen(true), close: () => setOpen(false), show };
}
