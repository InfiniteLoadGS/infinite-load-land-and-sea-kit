# A small web server for this folder. Needs Python 3.7 or newer and nothing else: python tools/serve.py
# Only this computer can reach it. It reads files from this folder and changes nothing.
import functools, http.server, os, sys, webbrowser

class Handler(http.server.SimpleHTTPRequestHandler):
    # Windows can have the wrong type on record for .js, which stops browsers from loading it
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.js': 'text/javascript', '.mjs': 'text/javascript',
                      '.json': 'application/json', '.webp': 'image/webp', '.glb': 'model/gltf-binary'}

    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache')
        super().end_headers()

    def log_message(self, *args):
        pass

class Server(http.server.ThreadingHTTPServer):
    allow_reuse_address = False  # on Windows, reuse would let two servers share a port

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
for port in range(8080, 8101):
    try:
        server = Server(('127.0.0.1', port), functools.partial(Handler, directory=root))
        break
    except OSError:
        pass
else:
    sys.exit('\n  Could not start: no free port was found.')

url = f'http://127.0.0.1:{port}/'
print(f'\n  Infinite Load Land and Sea Kit\n\n  Running at {url}\n  If your browser says it has no WebGPU, open that address in Chrome, Edge or Brave.\n\n  Keep this window open while you play. Close it to stop.\n', flush=True)
if '--no-browser' not in sys.argv:
    webbrowser.open(url)
try:
    server.serve_forever()
except KeyboardInterrupt:
    pass
