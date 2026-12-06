#!/usr/bin/env python3
"""本地静态服务器：双击启动用。

为什么不能直接双击 index.html：
  浏览器在 file:// 协议下会禁用摄像头（getUserMedia），手势永远不生效。
  必须通过 http://localhost 访问，而 localhost 本身被浏览器视为"安全上下文"。

这个脚本比 `python -m http.server` 多做三件事：
  1. 明确的 MIME 表 —— .js/.mjs 必须是 text/javascript，.wasm 必须是
     application/wasm，否则 ES module 与 WebAssembly 会被浏览器拒收；
  2. 端口被占用时自动往后找（8000 → 8001 → ...）；
  3. 起来后自动打开默认浏览器。

只用标准库，Mac / Windows / Linux 通用。
"""
import http.server
import os
import socket
import socketserver
import sys
import threading
import webbrowser

HERE = os.path.dirname(os.path.abspath(__file__))

# 手势调试回传：页面在 ?diag=1 时会把摄像头/模型的现场数据 POST 到这里，
# 逐行追加到这个文件。只在本机 127.0.0.1 上监听，端口外不可达。
DIAG_LOG = os.path.join(HERE, "diag.log")

EXTRA_MIME = {
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".map": "application/json",
    ".wasm": "application/wasm",
    ".task": "application/octet-stream",
    ".html": "text/html; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
}


class Server(socketserver.ThreadingTCPServer):
    """带"端口独占"语义的静态服务器。

    为什么不能只用 allow_reuse_address = True：
      Windows 上 SO_REUSEADDR 不是"快速重启"，而是"允许别的进程也绑同一个端口"。
      实测：8000 已被占用时，free_port() 仍返回 8000，随后 TCPServer 也能绑上，
      两个进程抢同一个端口，请求会随机落到其中一个 —— 用户看到的就是
      "刷新一下页面变回旧版本 / 偶尔打不开"。
    所以 Windows 用 SO_EXCLUSIVEADDRUSE 独占端口，其它平台照旧用 SO_REUSEADDR。
    """
    daemon_threads = True
    allow_reuse_address = (os.name != "nt")

    def server_bind(self):
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        socketserver.TCPServer.server_bind(self)

    def handle_error(self, request, client_address):
        """浏览器刷新 / 关标签会中断正在下载的文件，这属于正常现象。

        默认实现会往黑窗口里甩一大段 traceback，用户会以为坏了。
        连接被对端打断就静默，其它异常照常打印。
        """
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, BrokenPipeError, ConnectionAbortedError)):
            return
        super().handle_error(request, client_address)


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        **EXTRA_MIME,
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=HERE, **kwargs)

    def do_POST(self):
        """只处理 /__diag：把手势调试数据逐行追加进 diag.log。

        其它路径一律 404 —— 这个服务器只用来跑静态资源，不应该变成一个能写盘的通口。
        """
        path = self.path.split("?", 1)[0]
        if path != "/__diag":
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        # 单条限制 8KB，防止有人拿它当网盘写
        raw = self.rfile.read(min(length, 8192)) if length > 0 else b""
        try:
            with open(DIAG_LOG, "ab") as f:
                f.write(raw.strip() + b"\n")
        except OSError as err:
            sys.stderr.write("  diag 写入失败: %s\n" % err)
        self.send_response(204)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, fmt, *args):
        # 只打印 4xx/5xx，正常请求和 __diag 的 204 静默，窗口里干净
        if not args:
            return
        # 浏览器每开一次页面都会顺带要 favicon.ico。项目里没有这个文件，
        # 404 是固定行为，不该在黑窗口里闪一行"错误"让收礼物的人以为坏了。
        if "favicon.ico" in str(args[0]):
            return
        if str(args[1])[:1] in ("4", "5"):
            sys.stderr.write("  %s\n" % (fmt % args))


def open_server(start=8000, tries=40):
    """从 start 开始找一个能真正独占的端口，返回已经绑好的服务器。

    不用"先探测再绑定"的两步走：探测和绑定之间端口可能被别人抢走。
    这里直接尝试绑定，失败就换下一个 —— 一步完成，没有空窗期。
    """
    last_error = None
    for port in range(start, start + tries):
        try:
            return Server(("127.0.0.1", port), Handler), port
        except OSError as err:
            last_error = err
    raise SystemExit(
        "端口 %d-%d 全被占用，起不来（最后一次错误：%s）" % (start, start + tries - 1, last_error)
    )


def say(text):
    """立即刷出，避免输出被重定向到文件时全部卡在缓冲里。"""
    print(text, flush=True)


def main():
    httpd, port = open_server()
    url = "http://localhost:%d/" % port
    with httpd:
        say("=" * 46)
        say("  圣诞树已启动：%s" % url)
        if port != 8000:
            say("  （8000 被别的程序占用，已自动换到 %d 端口）" % port)
        say("  浏览器会自己打开；没打开就手动访问上面的地址")
        say("  关闭这个黑窗口 = 停止服务")
        say("=" * 46)

        def open_browser():
            try:
                webbrowser.open(url)
            except Exception:  # 没有默认浏览器等极端情况，不影响服务器继续跑
                pass

        # 自动化/验收脚本可设 XM_NO_BROWSER=1 跳过开浏览器
        if not os.environ.get("XM_NO_BROWSER"):
            threading.Timer(1.0, open_browser).start()
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            say("\n已停止。")


if __name__ == "__main__":
    main()
