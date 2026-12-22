// Places worth walking to, read from the surveyed land. The first one is the landing: where you come ashore, and where every path starts.
// Each: { name, x, z, note }. `note` is the small print on its signpost.

import { findHeadland } from '../terrain/bridge.js';

export function findPlaces( land, { harbour, direction, river = null, treeLine = 600, count = 6 } ) {

	const { n, cell, h, steep, wet } = land, out = [], H = ( x, z ) => land.height( x, z );
	const far = ( x, z, d ) => out.every( ( p ) => Math.hypot( p.x - x, p.z - z ) > d );
	const each = ( step, f ) => { for ( let j = 6; j < n - 6; j += step ) for ( let i = 6; i < n - 6; i += step ) if ( ! home || piece[ j * n + i ] === home ) f( land.ox + i * cell, land.oz + j * cell, j * n + i ); };
	const seaNear = ( x, z, r ) => { let s = 0; for ( let k = 0; k < 12; k ++ ) if ( H( x + Math.cos( k * 0.5236 ) * r, z + Math.sin( k * 0.5236 ) * r ) < 0 ) s ++; return s / 12; };

	// which piece of walkable land each cell belongs to, so that nothing starts, or ends, on a scrap of beach cut off by water or cliffs
	const piece = new Int32Array( n * n ), size = [ 0 ], todo = [];
	for ( let k = 0; k < n * n; k ++ ) {

		if ( piece[ k ] || h[ k ] < land.sea || steep[ k ] > 1.25 ) continue;
		const id = size.length; size.push( 0 ); piece[ k ] = id; todo.push( k );
		while ( todo.length ) {

			const c = todo.pop(), i = c % n, j = ( c - i ) / n; size[ id ] ++;
			for ( let b = - 1; b <= 1; b ++ ) for ( let a = - 1; a <= 1; a ++ ) { const x = i + a, z = j + b, q = z * n + x; if ( x < 2 || z < 2 || x > n - 3 || z > n - 3 || piece[ q ] || h[ q ] < land.sea || steep[ q ] > 1.25 ) continue; piece[ q ] = id; todo.push( q ); }

		}

	}
	const enough = Math.min( 2500, size.reduce( ( a, b ) => Math.max( a, b ), 0 ) ); // 2500 cells = 16 hectares
	let home = 0; // once there is a landing: the piece it is on

	// landing: a gentle shore, close to the harbour, that leads somewhere
	let best = null;
	each( 1, ( x, z, k ) => { if ( h[ k ] < 1.8 || h[ k ] > 5 || steep[ k ] > 0.22 || wet[ k ] || size[ piece[ k ] ] < enough ) return; const s = Math.hypot( x - harbour.x, z - harbour.y ) + steep[ k ] * 300 - Math.min( H( x + direction.x * 120, z + direction.y * 120 ), 15 ) * 6; if ( ! best || s < best.s ) best = { s, x, z, k }; } );
	if ( ! best ) return out;
	home = piece[ best.k ];
	out.push( { name: 'Harbour', x: best.x, z: best.z, note: 'boats, mostly' } );
	const start = out[ 0 ], reach = ( x, z ) => Math.hypot( x - start.x, z - start.z );

	const l = findHeadland( { harbour, landDirection: direction, height: ( x, z ) => land.height( x, z, - 1 ) } );
	if ( l ) out.push( { name: 'Lighthouse', x: l.x, z: l.z, y: l.h, note: 'still there', reach: 60, steepest: 0.6, lighthouse: l } );
	if ( river && reach( river.x, river.z ) < 1700 ) out.push( { name: 'River', x: river.x, z: river.z, note: 'wet', reach: 60 } );

	// the best climb: high for its distance, the top of its surroundings, and not a wall
	best = null;
	each( 2, ( x, z, k ) => {

		const d = reach( x, z ), y = h[ k ]; if ( d < 350 || d > 1900 || y < 40 || y > 620 || steep[ k ] > 0.5 ) return;
		let lower = 0; for ( let a = 0; a < 12; a ++ ) for ( const r of [ 60, 160 ] ) if ( H( x + Math.cos( a * 0.5236 ) * r, z + Math.sin( a * 0.5236 ) * r ) < y ) lower ++;
		const s = Math.min( y, 260 ) / 260 + lower / 24 * 1.6 - d / 3200; if ( lower >= 20 && ( ! best || s > best.s ) ) best = { s, x, z, y, top: lower === 24 };

	} );
	if ( best ) out.push( { name: best.top ? 'Summit' : 'Viewpoint', x: best.x, z: best.z, note: 'uphill', steepest: 0.6 } );

	// another beach
	best = null;
	each( 2, ( x, z, k ) => { const d = reach( x, z ); if ( d < 450 || d > 1500 || h[ k ] < 1.7 || h[ k ] > 4 || steep[ k ] > 0.16 || ! far( x, z, 260 ) ) return; const s = - d / 900 - steep[ k ] * 3 - Math.abs( seaNear( x, z, 40 ) - 0.45 ); if ( ! best || s > best.s ) best = { s, x, z }; } );
	if ( best ) out.push( { name: 'Quiet Beach', x: best.x, z: best.z, note: 'please keep it that way' } );

	// low, level ground inland with hills around it, then lesser lookouts, until there are enough
	best = null;
	each( 3, ( x, z, k ) => { const d = reach( x, z ), y = h[ k ]; if ( d < 400 || d > 1700 || y < 8 || y > 220 || steep[ k ] > 0.15 || wet[ k ] || ! far( x, z, 320 ) ) return; let hi = 0; for ( let a = 0; a < 8; a ++ ) hi += Math.min( H( x + Math.cos( a * 0.785 ) * 380, z + Math.sin( a * 0.785 ) * 380 ) - y, 150 ) / 8; const s = hi / 90 - steep[ k ] * 4 - d / 2500; if ( ! best || s > best.s ) best = { s, x, z }; } );
	if ( best ) out.push( { name: 'Meadow', x: best.x, z: best.z, note: 'grass' } );
	const extra = [ [ 'Lookout', 'look out' ], [ 'Other Lookout', 'similar' ], [ 'Far End', 'then turn around' ] ];
	while ( out.length < count + 1 && extra.length ) {

		best = null;
		each( 3, ( x, z, k ) => { const d = reach( x, z ), y = h[ k ]; if ( d < 300 || d > 1900 || y < 18 || y > Math.min( treeLine * 1.3, 420 ) || steep[ k ] > 0.35 || wet[ k ] || ! far( x, z, 480 ) ) return; let low = 0; for ( let a = 0; a < 10; a ++ ) low += Math.min( Math.max( y - H( x + Math.cos( a * 0.628 ) * 120, z + Math.sin( a * 0.628 ) * 120 ), - 20 ), 60 ) / 600; const s = low - d / 4000; if ( ! best || s > best.s ) best = { s, x, z }; } );
		if ( ! best ) break;
		const [ name, note ] = extra.shift(); out.push( { name, x: best.x, z: best.z, note, steepest: 0.5 } );

	}
	return [ out[ 0 ], ...out.slice( 1, count + 1 ) ];

}
