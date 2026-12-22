// Finding routes. Plain JavaScript, no graphics: give it a grid of heights and some places, get back a network of paths.
//
// How a path decides where to go. The land is a grid of cells a few metres wide, and a walker may step to any of 16 neighbours.
// Each step costs its length, multiplied by how unpleasant it is:
//
//   climbing     gentle grades are nearly free. Past `grade` the price rises steeply, so on a steep hillside it is cheaper to walk
//                across the slope than straight up it. Doing that, turning, and coming back is a zigzag: nobody draws them, they are
//                simply the cheapest way up. A small price on sharp turns keeps the legs long
//   side slope   ground that falls away sideways is tiring and has to be dug out
//   water        the sea is forbidden. A stream costs a fixed toll to enter and a high price per metre, so paths cross it once,
//                squarely, and never wade along it
//   old paths    walking on a path that already exists is cheap. That is what makes new routes join the old ones and branch off
//                late, the way real trails do, instead of running beside them
//   whim         a little smooth noise, from the seed, so that flat ground does not produce ruler-straight lines
//
// Dijkstra's search with an A* estimate then finds the cheapest way. A route that still comes out too steep, too long or impossible
// is dropped: a bad path is worse than none.

const DIRS = [];
for ( let z = - 2; z <= 2; z ++ ) for ( let x = - 2; x <= 2; x ++ ) { const g = Math.max( Math.abs( x ), Math.abs( z ) ); if ( g === 1 || ( g === 2 && Math.abs( x ) + Math.abs( z ) === 3 ) ) DIRS.push( [ x, z, Math.hypot( x, z ) ] ); }

const rand = ( i, s ) => { let h = Math.imul( i ^ 0x9e3779b9, 0x85ebca6b ) ^ Math.imul( s + 1, 0xc2b2ae35 ); h ^= h >>> 13; h = Math.imul( h, 0x5bd1e995 ); return ( ( h ^ h >>> 15 ) >>> 0 ) / 4294967296; };
/** Smooth value noise, −1..1 */
export function whim( x, z, seed ) {

	const i = Math.floor( x ), j = Math.floor( z ), f = x - i, g = z - j, u = f * f * ( 3 - 2 * f ), v = g * g * ( 3 - 2 * g ), r = ( a, b ) => rand( Math.imul( i + a, 73856093 ) ^ Math.imul( j + b, 19349663 ), seed );
	return ( ( r( 0, 0 ) * ( 1 - u ) + r( 1, 0 ) * u ) * ( 1 - v ) + ( r( 0, 1 ) * ( 1 - u ) + r( 1, 1 ) * u ) * v ) * 2 - 1;

}

class Heap { // smallest first

	constructor() { this.k = []; this.v = []; }
	get size() { return this.k.length; }
	push( key, val ) { const { k, v } = this; let i = k.length; k.push( key ); v.push( val ); while ( i > 0 ) { const p = ( i - 1 ) >> 1; if ( k[ p ] <= key ) break; k[ i ] = k[ p ]; v[ i ] = v[ p ]; i = p; } k[ i ] = key; v[ i ] = val; }
	pop() { const { k, v } = this, top = v[ 0 ], key = k.pop(), val = v.pop(), n = k.length; if ( n ) { let i = 0; for ( ;; ) { let c = i * 2 + 1; if ( c >= n ) break; if ( c + 1 < n && k[ c + 1 ] < k[ c ] ) c ++; if ( k[ c ] >= key ) break; k[ i ] = k[ c ]; v[ i ] = v[ c ]; i = c; } k[ i ] = key; v[ i ] = val; } return top; }

}

/** The surveyed land: n × n cells of `cell` metres from ( ox, oz ). h: heights. wet: 1 where a stream runs. sea: height below which nobody walks. */
export class Land {

	constructor( { n, cell, ox, oz, h, wet = null, sea = 1.3 } ) {

		Object.assign( this, { n, cell, ox, oz, h, wet: wet ?? new Uint8Array( n * n ), sea } );
		const m = this.steep = new Float32Array( n * n );
		for ( let j = 1; j < n - 1; j ++ ) for ( let i = 1; i < n - 1; i ++ ) { const k = j * n + i; m[ k ] = Math.hypot( h[ k + 1 ] - h[ k - 1 ], h[ k + n ] - h[ k - n ] ) / ( 2 * cell ); }

	}
	x( k ) { return this.ox + ( k % this.n ) * this.cell; }
	z( k ) { return this.oz + Math.floor( k / this.n ) * this.cell; }
	index( x, z ) { const i = Math.round( ( x - this.ox ) / this.cell ), j = Math.round( ( z - this.oz ) / this.cell ); return i < 2 || j < 2 || i > this.n - 3 || j > this.n - 3 ? - 1 : j * this.n + i; }
	height( x, z, out = - 100 ) {

		const { n, h } = this, fx = ( x - this.ox ) / this.cell, fz = ( z - this.oz ) / this.cell, i = Math.floor( fx ), j = Math.floor( fz );
		if ( i < 0 || j < 0 || i >= n - 1 || j >= n - 1 ) return out;
		const a = fx - i, b = fz - j, k = j * n + i;
		return ( h[ k ] * ( 1 - a ) + h[ k + 1 ] * a ) * ( 1 - b ) + ( h[ k + n ] * ( 1 - a ) + h[ k + n + 1 ] * a ) * b;

	}
	/** Closest cell to a point where one can stand: dry, above the sea, not steep. −1 if there is none within reach. */
	stand( x, z, reach = 120, steepest = 0.45 ) {

		let best = - 1, bd = Infinity; const R = Math.ceil( reach / this.cell ), c = this.index( x, z ); if ( c < 0 ) return - 1;
		for ( let j = - R; j <= R; j ++ ) for ( let i = - R; i <= R; i ++ ) { const d = Math.hypot( i, j ) * this.cell; if ( d >= bd || d > reach ) continue; const k = this.index( x + i * this.cell, z + j * this.cell ); if ( k < 0 || this.wet[ k ] || this.h[ k ] < this.sea + 0.3 || this.steep[ k ] > steepest ) continue; bd = d; best = k; }
		return best;

	}

}

/** Cheapest way from cell a to cell b: a list of cells, or null. `on`: 1 where a path already runs. */
export function findRoute( land, a, b, { grade = 0.25, zigzag = 1, seed = 1, on = null, cliff = 1.25 } = {} ) {

	const { n, cell, h, wet, steep, sea } = land, N = n * n, cost = new Float32Array( N ).fill( Infinity ), from = new Int32Array( N ).fill( - 1 ), via = new Int8Array( N ).fill( - 1 ), done = new Uint8Array( N ), heap = new Heap();
	const bx = b % n, bz = Math.floor( b / n ), est = ( k ) => Math.hypot( k % n - bx, Math.floor( k / n ) - bz ) * cell * ( on ? 0.4 : 0.85 );
	const G = grade / Math.max( zigzag, 0.05 ) ** 0.6; // more zigzag = less willing to climb
	cost[ a ] = 0; heap.push( est( a ), a );
	while ( heap.size ) {

		const k = heap.pop();
		if ( done[ k ] ) continue;
		done[ k ] = 1;
		if ( k === b ) break;
		const i = k % n, j = ( k - i ) / n, back = via[ k ];
		for ( let d = 0; d < DIRS.length; d ++ ) {

			const D = DIRS[ d ], x = i + D[ 0 ], z = j + D[ 1 ];
			if ( x < 2 || z < 2 || x > n - 3 || z > n - 3 ) continue;
			const q = z * n + x;
			if ( done[ q ] || h[ q ] < sea ) continue;
			const L = D[ 2 ] * cell, g = Math.abs( h[ q ] - h[ k ] ) / L, m = Math.max( steep[ q ], steep[ k ] );
			if ( m > cliff && ! wet[ q ] ) continue;
			const side = Math.sqrt( Math.max( m * m - g * g, 0 ) ), r = g / G;
			let c = L * ( 1 + r * r * 0.9 + ( r > 1 ? ( r - 1 ) * 14 : 0 ) + side * 0.7 + Math.max( side - 0.7, 0 ) * 5 );
			c *= 1 + 0.35 * whim( x * cell / 46, z * cell / 46, seed );
			if ( h[ q ] < sea + 1 ) c *= 1.8;
			if ( wet[ q ] ) c = c * 4 + ( wet[ k ] ? 0 : 55 );
			else if ( on && on[ q ] && on[ k ] ) c *= 0.42;
			if ( back >= 0 ) { const B = DIRS[ back ], t = ( B[ 0 ] * D[ 0 ] + B[ 1 ] * D[ 1 ] ) / ( B[ 2 ] * D[ 2 ] ); c += t < - 0.2 ? 16 : t < 0.75 ? 2.5 : 0; }
			c += cost[ k ];
			if ( c < cost[ q ] ) { cost[ q ] = c; from[ q ] = k; via[ q ] = d; heap.push( c + est( q ), q ); }

		}

	}
	if ( from[ b ] < 0 ) return null;
	const out = [ b ]; for ( let k = b; k !== a; ) { k = from[ k ]; out.push( k ); }
	return out.reverse();

}

/** Cells to a flowing line with a point every `step` metres. The ends stay where they are. */
export function smoothLine( points, { step = 1, rounds = 5, keep = 3.2 } = {} ) {

	const resample = ( p, s ) => { const out = [ p[ 0 ] ]; let need = s; for ( let i = 1; i < p.length; i ++ ) { let [ ax, az ] = p[ i - 1 ]; const [ bx, bz ] = p[ i ]; let L = Math.hypot( bx - ax, bz - az ); while ( L >= need && L > 0 ) { const t = need / L; ax += ( bx - ax ) * t; az += ( bz - az ) * t; out.push( [ ax, az ] ); L = Math.hypot( bx - ax, bz - az ); need = s; } need -= L; } const e = p[ p.length - 1 ], l = out[ out.length - 1 ]; if ( Math.hypot( e[ 0 ] - l[ 0 ], e[ 1 ] - l[ 1 ] ) < s * 0.5 && out.length > 1 ) out.pop(); out.push( e ); return out; };
	let p = resample( points, 4 ); const at = p;
	for ( let r = 0; r < rounds; r ++ ) p = p.map( ( q, i ) => { if ( i === 0 || i === p.length - 1 ) return q; const a = p[ i - 1 ], b = p[ i + 1 ]; let x = ( a[ 0 ] + q[ 0 ] * 2 + b[ 0 ] ) / 4, z = ( a[ 1 ] + q[ 1 ] * 2 + b[ 1 ] ) / 4; const dx = x - at[ i ][ 0 ], dz = z - at[ i ][ 1 ], d = Math.hypot( dx, dz ); if ( d > keep ) { x = at[ i ][ 0 ] + dx / d * keep; z = at[ i ][ 1 ] + dz / d * keep; } return [ x, z ]; } );
	// Catmull-Rom between the smoothed points
	const fine = [];
	for ( let i = 0; i < p.length - 1; i ++ ) { const a = p[ Math.max( i - 1, 0 ) ], b = p[ i ], c = p[ i + 1 ], d = p[ Math.min( i + 2, p.length - 1 ) ]; for ( let s = 0; s < 6; s ++ ) { const t = s / 6, f = ( u ) => 0.5 * ( 2 * b[ u ] + ( c[ u ] - a[ u ] ) * t + ( 2 * a[ u ] - 5 * b[ u ] + 4 * c[ u ] - d[ u ] ) * t * t + ( 3 * b[ u ] - a[ u ] - 3 * c[ u ] + d[ u ] ) * t * t * t ); fine.push( [ f( 0 ), f( 1 ) ] ); } }
	fine.push( p[ p.length - 1 ] );
	return resample( fine, step );

}

/**
 * The whole network. places: [ { name, x, z } ], the first is where everything starts.
 * Returns { lines: [ { points: [ [ x, z ] … ], to, join } ], reached: [ place … ] }. `join` = { line, i }, where a branch leaves an older line.
 */
export async function buildNetwork( land, places, { grade = 0.25, zigzag = 1, seed = 1, loops = 1, tick = async () => {} } = {} ) {

	const { n, cell } = land, on = new Uint8Array( n * n ), owner = new Map(), lines = [], reached = [], home = land.stand( places[ 0 ].x, places[ 0 ].z );
	if ( home < 0 ) return { lines, reached };
	const cellsOf = [];
	const add = ( cells, to, join ) => {

		const id = lines.length;
		// follow the cells between steps too, or a later path could slip through the gaps
		cells.forEach( ( k, i ) => { on[ k ] = 1; if ( ! owner.has( k ) ) owner.set( k, [ id, i ] ); if ( i ) { const p = cells[ i - 1 ], mx = Math.round( ( p % n + k % n ) / 2 ), mz = Math.round( ( Math.floor( p / n ) + Math.floor( k / n ) ) / 2 ); on[ mz * n + mx ] = 1; } } );
		cellsOf.push( cells );
		lines.push( { cells, to, join } );

	};
	reached.push( { ...places[ 0 ], x: land.x( home ), z: land.z( home ), cell: home } );
	const todo = places.slice( 1 ).map( ( p ) => ( { ...p, cell: land.stand( p.x, p.z, p.reach ?? 120, p.steepest ?? 0.45 ) } ) ).filter( ( p ) => p.cell >= 0 && p.cell !== home );
	todo.sort( ( a, b ) => Math.hypot( a.x - places[ 0 ].x, a.z - places[ 0 ].z ) - Math.hypot( b.x - places[ 0 ].x, b.z - places[ 0 ].z ) );
	const good = ( cells, a, b ) => { // steepness and detour, measured, not assumed

		let len = 0, bad = 0;
		for ( let i = 1; i < cells.length; i ++ ) { const k = cells[ i ], p = cells[ i - 1 ], L = Math.hypot( k % n - p % n, Math.floor( k / n ) - Math.floor( p / n ) ) * cell; len += L; if ( Math.abs( land.h[ k ] - land.h[ p ] ) / L > grade * 2 + 0.08 ) bad += L; }
		const direct = Math.hypot( land.x( a ) - land.x( b ), land.z( a ) - land.z( b ) ), climb = Math.abs( land.h[ a ] - land.h[ b ] );
		return len > 24 && bad < 20 + len * 0.03 && len < 260 + direct * 3 + climb * 1.6 / grade;

	};
	for ( const p of todo ) {

		if ( on[ p.cell ] ) { reached.push( { ...p, x: land.x( p.cell ), z: land.z( p.cell ) } ); continue; }
		const route = findRoute( land, home, p.cell, { grade, zigzag, seed, on: lines.length ? on : null } );
		await tick();
		if ( ! route ) continue;
		let s = route.length - 1; while ( s > 0 && ! owner.has( route[ s ] ) ) s --; // the last stretch that is new
		const cells = lines.length ? route.slice( s ) : route;
		if ( cells.length < 3 || ! good( cells, cells[ 0 ], p.cell ) ) continue;
		const o = lines.length ? owner.get( cells[ 0 ] ) : null;
		add( cells, reached.length, o && { line: o[ 0 ], cell: cells[ 0 ] } );
		reached.push( { ...p, x: land.x( p.cell ), z: land.z( p.cell ) } );

	}
	// a loop or two: join places whose way round is much longer than the way across
	const len = new Map(); { // distance from home along the network
		const q = [ home ]; len.set( home, 0 ); const nb = new Map(); for ( const L of lines ) L.cells.forEach( ( k, i ) => { if ( i ) { const p = L.cells[ i - 1 ]; ( nb.get( k ) ?? nb.set( k, [] ).get( k ) ).push( p ); ( nb.get( p ) ?? nb.set( p, [] ).get( p ) ).push( k ); } } );
		while ( q.length ) { const k = q.shift(); for ( const m of nb.get( k ) ?? [] ) if ( ! len.has( m ) ) { len.set( m, len.get( k ) + Math.hypot( k % n - m % n, Math.floor( k / n ) - Math.floor( m / n ) ) * cell ); q.push( m ); } }

	}
	const pairs = [];
	for ( let i = 1; i < reached.length; i ++ ) for ( let j = i + 1; j < reached.length; j ++ ) { const a = reached[ i ], b = reached[ j ], d = Math.hypot( a.x - b.x, a.z - b.z ), way = ( len.get( a.cell ) ?? 0 ) + ( len.get( b.cell ) ?? 0 ); if ( d > 150 && way > d * 2.4 ) pairs.push( [ way / d, a, b ] ); }
	pairs.sort( ( a, b ) => b[ 0 ] - a[ 0 ] );
	for ( const [ , a, b ] of pairs.slice( 0, 4 ) ) {

		if ( loops <= 0 ) break;
		const route = findRoute( land, a.cell, b.cell, { grade, zigzag, seed: seed + 7, on } ); await tick();
		if ( ! route ) continue;
		let s = 0; while ( s < route.length - 1 && on[ route[ s + 1 ] ] ) s ++; let e = s + 1; while ( e < route.length && ! owner.has( route[ e ] ) ) e ++;
		if ( e >= route.length || ! owner.has( route[ s ] ) ) continue;
		const cells = route.slice( s, e + 1 );
		if ( cells.length * cell < 140 || ! good( cells, cells[ 0 ], cells[ cells.length - 1 ] ) ) continue;
		const o = owner.get( cells[ 0 ] ), z = owner.get( cells[ cells.length - 1 ] );
		add( cells, - 1, { line: o[ 0 ], cell: cells[ 0 ] } );
		lines[ lines.length - 1 ].end = { line: z[ 0 ], cell: cells[ cells.length - 1 ] };
		loops --;

	}
	// Cells to curves. Smoothing moves lines a little, so branches are pinned to the nearest point of the finished line they leave.
	for ( const L of lines ) {

		const p = L.cells.map( ( k ) => [ land.x( k ), land.z( k ) ] );
		const pin = ( o, idx ) => { const T = lines[ o.line ].points; if ( ! T ) return null; let b = 0, bd = Infinity; T.forEach( ( q, i ) => { const d = Math.hypot( q[ 0 ] - p[ idx ][ 0 ], q[ 1 ] - p[ idx ][ 1 ] ); if ( d < bd ) { bd = d; b = i; } } ); p[ idx ] = [ ...T[ b ] ]; return { line: o.line, i: b }; };
		if ( L.join ) L.join = pin( L.join, 0 );
		if ( L.end ) L.end = pin( L.end, p.length - 1 );
		L.points = smoothLine( p );
		delete L.cells;

	}
	return { lines, reached };

}
