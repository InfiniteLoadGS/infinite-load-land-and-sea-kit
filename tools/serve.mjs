// A small web server for this folder. Needs Node.js 18 or newer and nothing else: node tools/serve.mjs
// Only this computer can reach it. It reads files from this folder and changes nothing.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath( new URL( '..', import.meta.url ) ), base = resolve( root ) + sep;
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.md': 'text/plain; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.glb': 'model/gltf-binary' };

const server = createServer( async ( request, response ) => {

	try {

		let name = decodeURIComponent( new URL( request.url, 'http://localhost' ).pathname );
		if ( name.endsWith( '/' ) ) name += 'index.html';
		const file = resolve( base, '.' + name );
		if ( ! file.startsWith( base ) ) throw new Error( 'outside the folder' );
		const data = await readFile( file );
		response.writeHead( 200, { 'Content-Type': types[ extname( file ).toLowerCase() ] || 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'no-cache' } );
		response.end( request.method === 'HEAD' ? undefined : data );

	} catch { response.writeHead( 404 ); response.end( 'Not found' ); }

} );

let port = 8080;
server.on( 'error', ( e ) => {

	if ( e.code === 'EADDRINUSE' && port < 8100 ) server.listen( ++ port, '127.0.0.1' );
	else { console.error( '\n  Could not start: ' + e.message ); process.exit( 1 ); }

} );
server.on( 'listening', () => {

	const url = `http://127.0.0.1:${ port }/`;
	console.log( `\n  Infinite Load Land and Sea Kit\n\n  Running at ${ url }\n  If your browser says it has no WebGPU, open that address in Chrome, Edge or Brave.\n\n  Keep this window open while you play. Close it to stop.\n` );
	if ( process.platform === 'win32' && ! process.argv.includes( '--no-browser' ) ) spawn( 'explorer.exe', [ url ] ).on( 'error', () => {} );

} );
server.listen( port, '127.0.0.1' );
