// Footpaths, trails and dirt roads.
//
// Everything is worked out once, when the land is built:
//
//   survey  ──►  places  ──►  routes  ──►  levelled lines  ──►  a map of the network  ──►  crossings and props
//   (heights)    (places.js)  (routes.js)  (profile, below)     (rasterise, below)         (crossings.js, props.js)
//
// After that a path costs one texture read wherever something asks about it.
//
// The map. A path is narrower than the terrain's grid, so its surface is drawn in the ground shader, not modelled. For that a pixel must
// know exactly how far it is from the middle of the path. The map stores, every two metres, the vector to the closest point of a
// path. Between texels vectors blend correctly (a plain distance would not: it has a crease along the middle, right where precision
// matters), so edges are sharp to a few centimetres from a 2 m texture. Halfway between two paths the vectors point opposite ways and
// would cancel out to a path that is not there; the plain distance, stored alongside, catches that.
//
// Carving. Next to the vectors is the height the path wants to have. Where tiles are generated the land is held between two planes that
// rise and fall away from the path's edge: whatever sticks out above is cut, whatever is missing below is filled. That one rule levels
// the ground across a road, and leaves a bank above it and an embankment below it, wherever they are needed. Rivers win over paths.
//
// Use with your own terrain: see examples/heightmap-trails.html, and "Trails" in the README.

import * as THREE from 'three/webgpu';
import { Fn, If, float, int, vec2, vec3, vec4, uniform, texture, instancedArray, abs, clamp, floor, length, max, min, mix, saturate, select, smoothstep } from 'three/tsl';
import { Land, buildNetwork, whim } from './routes.js';

export const STYLES = {
	// half: half width in m. grade: the climb it is comfortable with. shelf: level ground beside it. smooth: how evenly it is levelled, in m.
	// cut and fill: steepness of the banks. dig: how far it may leave the natural ground
	'Forest trail': { half: 0.7, grade: 0.24, shelf: 0.6, smooth: 4, cut: 1.2, fill: 0.9, dig: 1.3, wear: 0.9, fences: 0.25, markers: 0.8, trunk: null },
	'Coastal path': { half: 0.8, grade: 0.2, shelf: 0.65, smooth: 5, cut: 1.1, fill: 0.85, dig: 1.4, wear: 1, fences: 0.85, markers: 0.6, trunk: null },
	'Hillside dirt road': { half: 0.7, grade: 0.15, shelf: 0.6, smooth: 5, cut: 1.2, fill: 0.9, dig: 1.6, wear: 1, fences: 0.4, markers: 0.4, trunk: { half: 1.75, shelf: 0.7, smooth: 11, dig: 3.2, cut: 1.05, fill: 0.75 } }, // the first routes are the road, the rest footpaths
};
export const MATCH_STYLE = { Coastal: 'Coastal path', Islands: 'Coastal path', 'Rolling Hills': 'Hillside dirt road', Desert: 'Hillside dirt road' };
export const ROAD = 1.2; // wider than this has wheel ruts
const REACH = 14; // metres each side that know about the path

export class Trails {

	constructor( renderer, { size = 3584, texel = 2 } = {} ) {

		this.renderer = renderer; this.size = size; this.texel = texel;
		const n = this.n = Math.round( size / texel );
		this.data = new Uint16Array( n * n * 4 );
		this.map = new THREE.DataTexture( this.data, n, n, THREE.RGBAFormat, THREE.HalfFloatType );
		this.map.magFilter = this.map.minFilter = THREE.LinearFilter; this.map.name = 'trails.map';
		this.heights = instancedArray( n * n, 'float' );
		this.dist = new Float32Array( n * n );
		this.u = { center: uniform( new THREE.Vector2() ), on: uniform( 0 ), width: uniform( 1 ), wear: uniform( 1 ), strip: uniform( 1 ), mud: uniform( 1 ), cut: uniform( 1.1 ), fill: uniform( 0.9 ), shelf: uniform( 0.6 ) };
		this.settings = { style: null, count: 6, zigzag: 1, loops: 1, enabled: true, props: 1 };
		this.lines = []; this.places = []; this.crossings = []; this.version = 0;
		this._clear();

	}

	_clear() { const F = THREE.DataUtils.toHalfFloat, r = F( REACH ), w = F( 0.7 ), d = this.data; for ( let i = 0; i < d.length; i += 4 ) { d[ i ] = r; d[ i + 1 ] = 0; d[ i + 2 ] = r; d[ i + 3 ] = w; } this.dist.fill( REACH ); }

	// ------------------------------------------------------------ for shaders

	/** vec4( vector to the middle of the nearest path, distance, half width ). 14 m when there is none near. */
	field( xz ) {

		const u = this.u, uv = xz.sub( u.center ).div( this.size ).add( 0.5 ).toVar(), t = texture( this.map, uv ).level( 0 ).toVar();
		const inside = max( abs( uv.x.sub( 0.5 ) ), abs( uv.y.sub( 0.5 ) ) ).lessThan( 0.497 ).and( u.on.greaterThan( 0 ) );
		return vec4( t.xy, select( inside, max( length( t.xy ), t.z.sub( this.texel * 0.8 ) ), REACH ), t.w.mul( u.width ) );

	}

	/** 0 on the path, 1 where things may grow or lie. `from` and `to`: metres outside the path's edge. */
	clear( xz, from, to ) { const f = this.field( xz ).toVar(); return smoothstep( f.w.add( from ), f.w.add( to ), f.z ); }

	/** Grass: none in the middle, thin at the edge, and a strip between the wheels of a road. */
	grass( xz, rough = 0 ) {

		const f = this.field( xz ).toVar(), e = f.z.div( f.w ).add( rough ).toVar();
		const strip = smoothstep( 0.32, 0.12, e ).mul( smoothstep( ROAD - 0.15, ROAD + 0.1, f.w ) ).mul( 0.55 ).mul( this.u.strip );
		return max( smoothstep( 0.8, 1.55, e ), strip ).mul( this.u.wear.min( 1 ) ).add( this.u.wear.min( 1 ).oneMinus() );

	}

	/** Terrain height with the path cut into it. h: natural height. river: 0..1 where a river has the say. t: texel size of the tile being made. */
	carve( xz, h, river = float( 0 ), t = float( 0.5 ) ) {

		const n = this.n, u = this.u;
		return Fn( () => {

			const out = h.toVar(), f = this.field( xz ).toVar();
			If( f.z.lessThan( REACH - 2.5 ), () => {

				const q = xz.sub( u.center ).div( this.texel ).add( n / 2 - 0.5 ).toVar(), q0 = floor( q ).toVar(), k = q.sub( q0 ).toVar(), i = int( q0.x ), j = int( q0.y );
				const Y = float( 0 ).toVar(), W = float( 0 ).toVar();
				for ( const [ a, b ] of [ [ 0, 0 ], [ 1, 0 ], [ 0, 1 ], [ 1, 1 ] ] ) { const y = this.heights.element( clamp( j.add( b ), 0, n - 1 ).mul( n ).add( clamp( i.add( a ), 0, n - 1 ) ) ).toVar(), w = ( a ? k.x : k.x.oneMinus() ).mul( b ? k.y : k.y.oneMinus() ).mul( select( y.greaterThan( - 999 ), 1, 0 ) ).toVar(); Y.addAssign( y.mul( w ) ); W.addAssign( w ); }
				If( W.greaterThan( 0.2 ), () => {

					const y = Y.div( W ), flat = f.w.add( u.shelf ), off = max( f.z.sub( flat ), 0 ).toVar(), slack = off.div( REACH - 2.5 ).pow( 4 ).mul( 9 ); // the last metres let go, so nothing ends in a step
					const worn = smoothstep( f.w, 0, f.z ).mul( 0.07 ); // feet and wheels dig in a little
					const held = clamp( h, y.sub( off.mul( u.fill ) ).sub( slack ).sub( worn ), y.add( off.mul( u.cut ) ).add( slack ).sub( worn ) );
					out.assign( mix( h, held, river.oneMinus().mul( smoothstep( flat.mul( 6 ), flat.mul( 2.5 ), t ) ) ) ); // too narrow for coarse tiles: fade out

				} );

			} );
			return out;

		} )();

	}

	// ------------------------------------------------------------ for JavaScript

	/** Distance to the middle of the nearest path in metres, up to 14. */
	distance( x, z ) {

		const n = this.n, fx = ( x - this.u.center.value.x ) / this.texel + n / 2 - 0.5, fz = ( z - this.u.center.value.y ) / this.texel + n / 2 - 0.5, i = Math.floor( fx ), j = Math.floor( fz );
		if ( ! this.u.on.value || i < 0 || j < 0 || i >= n - 1 || j >= n - 1 ) return REACH;
		const a = fx - i, b = fz - j, k = j * n + i, d = this.dist;
		return ( d[ k ] * ( 1 - a ) + d[ k + 1 ] * a ) * ( 1 - b ) + ( d[ k + n ] * ( 1 - a ) + d[ k + n + 1 ] * a ) * b;

	}

	/** The same cut and fill for terrains whose heights live on the CPU. Slow and exact: for baking a heightmap once, not per frame. */
	carveCPU( x, z, h ) {

		if ( this.distance( x, z ) > REACH - 2.5 ) return h;
		let bd = Infinity, y = 0, half = 0.7;
		for ( const L of this.lines ) { const p = L.points; for ( let i = 0; i < p.length; i ++ ) if ( ! L.skip[ i ] ) { const dx = p[ i ][ 0 ] - x, dz = p[ i ][ 1 ] - z, d = dx * dx + dz * dz; if ( d < bd ) { bd = d; y = L.y[ i ]; half = L.half; } } }
		const u = this.u, off = Math.max( Math.sqrt( bd ) - half - u.shelf.value, 0 ), s = ( off / ( REACH - 2.5 ) ) ** 4 * 9;
		return Math.min( Math.max( h, y - off * u.fill.value - s ), y + off * u.cut.value + s );

	}

	// ------------------------------------------------------------ building

	/**
	 * grid():    → { n, cell, ox, oz, h, wet }   the land without paths, a few metres per cell, centred on `center`
	 * points( Float32Array of x, z ) → Float32Array of ( height, water level, 0..1 across the river ( 1 = its edge, 9 = none ), river half width )
	 * places( land ) → [ { name, x, z, note } ], the landing first
	 */
	async build( { grid, points, places, center, style = 'Forest trail', seed = 1, tick = async () => {} } ) {

		const s = this.settings, S = this.style = STYLES[ s.style ?? style ];
		this.lines = []; this.places = []; this.crossings = []; this.version ++;
		this._clear();
		this.u.center.value.set( center.x, center.z );
		this.u.shelf.value = S.shelf; this.u.cut.value = S.cut; this.u.fill.value = S.fill;
		if ( s.enabled && s.count > 0 ) {

			const land = this.land = new Land( await grid() );
			const found = places( land );
			await tick();
			if ( found.length > 1 ) {

				const net = await buildNetwork( land, found, { grade: S.grade, zigzag: s.zigzag, seed, loops: s.loops, tick } );
				this.places = net.reached; this.lines = net.lines;
				await this._profile( points, S, seed );
				this._rasterise();

			}

		}
		this.u.on.value = this.lines.length ? 1 : 0;
		this.map.needsUpdate = true; this.heights.value.needsUpdate = true;
		return this;

	}

	// Heights along each line, one point per metre, and the crossings.
	async _profile( survey, S, seed ) {

		const { lines } = this;
		lines.forEach( ( L, i ) => { const wide = S.trunk && i < 2; L.half = wide ? S.trunk.half : S.half; L.rule = wide ? { ...S, ...S.trunk } : S; L.road = L.half > ROAD; } );
		// feet do not keep a perfect line
		for ( const L of lines ) { const m = L.points.length - 1; L.points = L.points.map( ( [ x, z ], i ) => { const e = Math.min( 1, i / 12, ( m - i ) / 12 ), a = L.road ? 0.25 : 0.5; return [ x + whim( x / 9, z / 9, seed + 3 ) * a * e, z + whim( x / 9, z / 9, seed + 4 ) * a * e ]; } ); }

		const snap = () => { for ( const L of lines ) { if ( L.join ) L.points[ 0 ] = [ ...lines[ L.join.line ].points[ L.join.i ] ]; if ( L.end ) L.points[ L.points.length - 1 ] = [ ...lines[ L.end.line ].points[ Math.min( L.end.i, lines[ L.end.line ].points.length - 1 ) ] ]; } };
		snap();
		let D = await this._measure( survey );
		// Crossings: straighten the line over the water, square to the banks, then measure again.
		lines.forEach( ( L, l ) => {

			const d = D[ l ], N = L.points.length; L.cross = [];
			for ( let i = 1; i < N - 1; i ++ ) {

				if ( ! ( d[ i * 4 + 2 ] < 1.12 ) ) continue;
				let e = i; for ( let k = i; k < Math.min( N - 1, i + 60 ) && k - e < 5; k ++ ) if ( d[ k * 4 + 2 ] < 1.12 ) e = k;
				const a = Math.max( i - 2, 0 ), b = Math.min( e + 2, N - 1 );
				// arrive in line with the crossing, not at an angle
				{ const p = L.points, l = Math.hypot( p[ b ][ 0 ] - p[ a ][ 0 ], p[ b ][ 1 ] - p[ a ][ 1 ] ) || 1, ux = ( p[ b ][ 0 ] - p[ a ][ 0 ] ) / l, uz = ( p[ b ][ 1 ] - p[ a ][ 1 ] ) / l; for ( let k = 1; k <= 7; k ++ ) { const w = 1 - THREE.MathUtils.smoothstep( k, 3, 8 ); if ( a - k > 0 ) p[ a - k ] = [ p[ a - k ][ 0 ] * ( 1 - w ) + ( p[ a ][ 0 ] - ux * k ) * w, p[ a - k ][ 1 ] * ( 1 - w ) + ( p[ a ][ 1 ] - uz * k ) * w ]; if ( b + k < N - 1 ) p[ b + k ] = [ p[ b + k ][ 0 ] * ( 1 - w ) + ( p[ b ][ 0 ] + ux * k ) * w, p[ b + k ][ 1 ] * ( 1 - w ) + ( p[ b ][ 1 ] + uz * k ) * w ]; } }
				const A = L.points[ a ], B = L.points[ b ];
				for ( let k = a + 1; k < b; k ++ ) { const t = ( k - a ) / ( b - a ); L.points[ k ] = [ A[ 0 ] + ( B[ 0 ] - A[ 0 ] ) * t, A[ 1 ] + ( B[ 1 ] - A[ 1 ] ) * t ]; }
				L.cross.push( { a, b } ); i = b;

			}

		} );
		D = await this._measure( survey );
		lines.forEach( ( L, l ) => {

			const d = D[ l ], N = L.points.length, h = new Float32Array( N ), R = L.rule; L.natural = h; L.skip = new Uint8Array( N );
			for ( let i = 0; i < N; i ++ ) h[ i ] = d[ i * 4 ];
			for ( const c of L.cross ) {

				let level = - 1e9, deep = 0, half = 0; for ( let k = c.a; k <= c.b; k ++ ) if ( d[ k * 4 + 2 ] < 1.1 ) { level = Math.max( level, d[ k * 4 + 1 ] ); deep = Math.max( deep, d[ k * 4 + 1 ] - h[ k ] ); half = Math.max( half, d[ k * 4 + 3 ] ); }
				let A = L.points[ c.a ], B = L.points[ c.b ], span = Math.hypot( B[ 0 ] - A[ 0 ], B[ 1 ] - A[ 1 ] );
				const small = ! L.road && half < 2.2 && deep < 0.95 && span < 11;
				if ( ! small ) { // a bridge starts behind the bank, where the path is free to raise the ground to its deck

					for ( let k = 0; k < 9 && c.a > 3 && d[ c.a * 4 + 2 ] < 1.95; k ++ ) c.a --;
					for ( let k = 0; k < 9 && c.b < N - 4 && d[ c.b * 4 + 2 ] < 1.95; k ++ ) c.b ++;
					A = L.points[ c.a ]; B = L.points[ c.b ]; span = Math.hypot( B[ 0 ] - A[ 0 ], B[ 1 ] - A[ 1 ] );

				}
				Object.assign( c, { level, deep, half, span, kind: small ? 'stones' : 'bridge' } );
				// the banks at both ends: a bridge needs room for high water below it
				const lift = c.kind === 'bridge' ? 0.85 : 0.22;
				c.ya = Math.max( h[ c.a ], level + lift ); c.yb = Math.max( h[ c.b ], level + lift );
				if ( c.kind === 'bridge' ) { const r = Math.min( span * 0.06, 1.2 ); c.ya = Math.max( c.ya, Math.max( c.ya, c.yb ) - r ); c.yb = Math.max( c.yb, c.ya - r ); }
				for ( let k = c.a; k <= c.b; k ++ ) h[ k ] = c.ya + ( c.yb - c.ya ) * ( k - c.a ) / Math.max( c.b - c.a, 1 );
				for ( let k = c.a + 1; k < c.b; k ++ ) L.skip[ k ] = 1;

			}
			// level it: a wide average, held near the real ground, and never steeper than the style allows for long
			let y = Float32Array.from( h );
			const pinned = new Map(); for ( const c of L.cross ) { for ( let k = c.a; k <= c.b; k ++ ) pinned.set( k, h[ k ] ); for ( const k of [ 1, 2 ] ) { if ( c.a - k > 0 ) pinned.set( c.a - k, c.ya - 0.02 * k ); if ( c.b + k < N - 1 ) pinned.set( c.b + k, c.yb - 0.02 * k ); } } // two metres of level ground at each end
			if ( L.join ) { const T = lines[ L.join.line ]; if ( T.y ) { pinned.set( 0, T.y[ Math.min( L.join.i, T.y.length - 1 ) ] ); } }
			if ( L.end ) { const T = lines[ L.end.line ]; if ( T.y ) pinned.set( N - 1, T.y[ Math.min( L.end.i, T.y.length - 1 ) ] ); }
			const rounds = Math.ceil( R.smooth * R.smooth * 1.5 );
			for ( let r = 0; r < rounds; r ++ ) {

				const p = y; y = new Float32Array( N );
				for ( let i = 0; i < N; i ++ ) { const v = ( p[ Math.max( i - 1, 0 ) ] + p[ i ] * 2 + p[ Math.min( i + 1, N - 1 ) ] ) / 4; y[ i ] = pinned.get( i ) ?? Math.min( Math.max( v, h[ i ] - R.dig ), h[ i ] + R.dig * 0.8 ); }

			}
			// where a crag or a bank is still too steep, dig further
			const top = R.grade * 1.8;
			for ( let r = 0; r < 260; r ++ ) { let bad = 0; for ( let q = 1; q < N; q ++ ) { const i = r & 1 ? N - q : q, d = y[ i ] - y[ i - 1 ], over = Math.abs( d ) - top; if ( over <= 0.004 ) continue; bad ++; const a = pinned.has( i ) ? 0 : 1, b = pinned.has( i - 1 ) ? 0 : 1, w = a + b; if ( ! w ) continue; const m = Math.sign( d ) * over / w; y[ i ] -= m * a; y[ i - 1 ] += m * b; } if ( ! bad ) break; }
			L.y = y;
			L.length = N - 1;
			for ( const c of L.cross ) this.crossings.push( { ...c, line: l, half: L.half, river: c.half, A: L.points[ c.a ], B: L.points[ c.b ] } );

		} );

	}

	async _measure( survey ) { // all lines in one trip to the GPU

		const total = this.lines.reduce( ( a, L ) => a + L.points.length, 0 ), xz = new Float32Array( total * 2 ); let o = 0;
		for ( const L of this.lines ) for ( const p of L.points ) { xz[ o ++ ] = p[ 0 ]; xz[ o ++ ] = p[ 1 ]; }
		const all = await survey( xz ); o = 0;
		return this.lines.map( ( L ) => { const d = all.subarray( o * 4, ( o + L.points.length ) * 4 ); o += L.points.length; return d; } );

	}

	_rasterise() {

		const { n, texel, data, dist } = this, F = THREE.DataUtils.toHalfFloat, Y = this.heights.value.array, cx = this.u.center.value.x, cz = this.u.center.value.y;
		Y.fill( - 1000 );
		const W = new Float32Array( n * n ), R = Math.ceil( REACH / texel ), wx = ( i ) => ( i + 0.5 - n / 2 ) * texel + cx, wz = ( j ) => ( j + 0.5 - n / 2 ) * texel + cz;
		for ( const L of this.lines ) for ( let s = 0; s < L.points.length - 1; s ++ ) {

			if ( L.skip[ s ] || L.skip[ s + 1 ] ) continue; // over water: the bridge is a thing, not ground
			const [ ax, az ] = L.points[ s ], [ bx, bz ] = L.points[ s + 1 ], ex = bx - ax, ez = bz - az, ll = ex * ex + ez * ez || 1e-6;
			const ci = Math.round( ( ax - cx ) / texel + n / 2 - 0.5 ), cj = Math.round( ( az - cz ) / texel + n / 2 - 0.5 );
			for ( let j = Math.max( cj - R, 0 ); j <= Math.min( cj + R, n - 1 ); j ++ ) for ( let i = Math.max( ci - R, 0 ); i <= Math.min( ci + R, n - 1 ); i ++ ) {

				const x = wx( i ), z = wz( j ), t = Math.min( 1, Math.max( 0, ( ( x - ax ) * ex + ( z - az ) * ez ) / ll ) ), dx = ax + ex * t - x, dz = az + ez * t - z, d = Math.hypot( dx, dz ), k = j * n + i;
				if ( d >= REACH ) continue;
				// where a footpath meets a road, the road's surface wins as far as it reaches
				const rank = d - ( L.road ? 0.9 : 0 ), old = dist[ k ] - ( W[ k ] > ROAD ? 0.9 : 0 );
				if ( W[ k ] && rank >= old ) continue;
				dist[ k ] = d; W[ k ] = L.half; Y[ k ] = L.y[ s ] + ( L.y[ s + 1 ] - L.y[ s ] ) * t;
				data[ k * 4 ] = F( dx ); data[ k * 4 + 1 ] = F( dz ); data[ k * 4 + 2 ] = F( d ); data[ k * 4 + 3 ] = F( L.half );

			}

		}

	}

	// ------------------------------------------------------------ signposts: which way, and how far

	/** For a point on the network: [ { place, distance, dx, dz } ], the direction in which to set off for each place. */
	directions( line, index ) {

		if ( ! this._graph || this._graph.version !== this.version ) this._graph = this._link();
		const g = this._graph, id = g.first[ line ] + index, out = [];
		g.fields.forEach( ( f, p ) => {

			const d = f[ id ]; if ( ! ( d < 1e8 ) || d < 12 ) return;
			let at = id; for ( let s = 0; s < 9; s ++ ) { let b = at; for ( const m of g.next( at ) ) if ( f[ m ] < f[ b ] ) b = m; if ( b === at ) break; at = b; }
			const a = g.xz( id ), b = g.xz( at ), l = Math.hypot( b[ 0 ] - a[ 0 ], b[ 1 ] - a[ 1 ] ) || 1;
			out.push( { place: this.places[ p ], distance: d, dx: ( b[ 0 ] - a[ 0 ] ) / l, dz: ( b[ 1 ] - a[ 1 ] ) / l } );

		} );
		return out.sort( ( a, b ) => a.distance - b.distance );

	}
	_link() {

		const first = [], line = []; let N = 0; this.lines.forEach( ( L, l ) => { first.push( N ); for ( let i = 0; i < L.points.length; i ++ ) line.push( l ); N += L.points.length; } );
		const extra = new Map(), tie = ( a, b ) => { ( extra.get( a ) ?? extra.set( a, [] ).get( a ) ).push( b ); ( extra.get( b ) ?? extra.set( b, [] ).get( b ) ).push( a ); };
		this.lines.forEach( ( L, l ) => { if ( L.join ) tie( first[ l ], first[ L.join.line ] + L.join.i ); if ( L.end ) tie( first[ l ] + L.points.length - 1, first[ L.end.line ] + L.end.i ); } );
		const next = ( k ) => { const l = line[ k ], out = []; if ( k > first[ l ] ) out.push( k - 1 ); if ( k + 1 < first[ l ] + this.lines[ l ].points.length ) out.push( k + 1 ); return extra.has( k ) ? out.concat( extra.get( k ) ) : out; };
		const xz = ( k ) => this.lines[ line[ k ] ].points[ k - first[ line[ k ] ] ];
		const fields = this.places.map( ( p ) => { let s = 0, bd = Infinity; for ( let k = 0; k < N; k ++ ) { const q = xz( k ), d = Math.hypot( q[ 0 ] - p.x, q[ 1 ] - p.z ); if ( d < bd ) { bd = d; s = k; } } const f = new Float32Array( N ).fill( 1e9 ), q = [ s ]; f[ s ] = 0; for ( let h = 0; h < q.length; h ++ ) for ( const m of next( q[ h ] ) ) if ( f[ m ] > 1e8 ) { f[ m ] = f[ q[ h ] ] + 1; q.push( m ); } return f; } );
		return { version: this.version, first, next, xz, fields };

	}

}
