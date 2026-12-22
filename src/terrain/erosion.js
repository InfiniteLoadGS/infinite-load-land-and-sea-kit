// Simulated erosion of the "home region", a square of several kilometres, run on the GPU when terrain is generated.
//
// Hydraulic part: the stream-power law used in geomorphology. Rain falls everywhere and runs downhill; each cell
// passes its water to all lower neighbours in proportion to slope^p, so the water crossing a cell equals the
// area A that drains through it. Rivers then cut at a rate
//     dh/dt = U - K · A^m · S          (m ≈ 0.45, S = slope to the lowest neighbour)
// while the land is slowly pushed up at a rate U proportional to its un-eroded height. Where the two balance you get
// what real ranges have: branching valleys, sharp divides and straight slopes. It is integrated implicitly
// (h ← (h + k·h_receiver) / (1 + k)), so it is stable at any strength. What is cut travels downstream as
// sediment and settles where the land flattens (after Davy & Lague 2009 / Yuan et al. 2019), which makes fans and
// valley floors.
//
// Thermal part: wherever a slope is steeper than the talus angle, loose rock slides to the lower neighbour.
//
// Water needs about one iteration per cell to cross the map, so this runs coarse to fine: big valleys settle at
// 32 m cells, and each finer pass starts from the last one and only has to add detail.
//
// Rivers: afterwards the centreline of every stream is traced through the drainage map, and each cell near one learns three
// things from it: how much water it carries, how far away it is, and how high its water stands. The tile generator cuts
// channels from that (clipmap.js) and river.js draws the water, level from bank to bank and falling only downstream.
//
// The output is a *difference* from the un-eroded height that fades to zero at the region's border, so the region
// drops into the endless procedural world without a seam.

import * as THREE from 'three/webgpu';
import { simplex } from './noise.js';
import { Fn, If, float, int, uint, vec2, vec4, ivec2, uvec2, uniform, instancedArray, globalId, computeKernel, textureStore, texture,
	abs, clamp, exp, length, log2, max, min, mix, pow, saturate, select, smoothstep, floor } from 'three/tsl';

const NEIGHBOURS = [ [ - 1, 0, 1 ], [ 1, 0, 1 ], [ 0, - 1, 1 ], [ 0, 1, 1 ], [ - 1, - 1, Math.SQRT2 ], [ 1, - 1, Math.SQRT2 ], [ - 1, 1, Math.SQRT2 ], [ 1, 1, Math.SQRT2 ] ];

export class ErosionRegion {

	/**
	 * @param {HeightField} field
	 * @param {object} o  resolution (power of two), size in metres
	 */
	constructor( renderer, field, { resolution = 2048, size = 8192 } = {} ) {

		this.renderer = renderer;
		this.field = field;
		this.M = resolution;
		this.size = size;
		const MM = resolution * resolution;
		field.simWave.value = size / resolution * 6;
		this.u = {
			center: uniform( new THREE.Vector2() ), m: uniform( resolution, 'int' ), prevM: uniform( 0, 'int' ), cell: uniform( size / resolution ),
			dt: uniform( 1 ), intensity: uniform( 1 ), talus: uniform( 0.78 ), thermal: uniform( 1 ), deposition: uniform( 0.6 ), active: uniform( 0 ),
		};
		this.h0 = instancedArray( MM, 'float' ); // un-eroded
		this.hA = instancedArray( MM, 'float' );
		this.hB = instancedArray( MM, 'float' );
		this.qA = instancedArray( MM, 'vec2' ); // drainage area (m²), sediment flux (m³ per step)
		this.qB = instancedArray( MM, 'vec2' );
		this.w = instancedArray( MM, 'float' ); // Σ slope^p to lower neighbours
		this.delta = instancedArray( MM, 'vec2' ); // result: height change, drainage area

		// flow, deposited, eroded, for shading: filtered lookups
		this.aux = new THREE.StorageTexture( resolution, resolution );
		this.aux.type = THREE.HalfFloatType;
		this.aux.generateMipmaps = true;
		this.aux.minFilter = THREE.LinearMipmapLinearFilter;
		this.aux.name = 'terrain.regionAux';

		// rivers: drainage of the nearest stream (same scale as `flow`), vector to its centreline in metres, 1 near a stream
		this.river = new THREE.StorageTexture( resolution, resolution );
		this.river.type = THREE.HalfFloatType;
		this.river.generateMipmaps = false;
		this.river.magFilter = this.river.minFilter = THREE.LinearFilter;
		this.river.name = 'terrain.rivers';

		this._build();

	}

	_cell() {

		const m = this.u.m, i = int( globalId.x ), j = int( globalId.y );
		return { m, i, j, idx: j.mul( m ).add( i ) };

	}

	_build() {

		const u = this.u, WG = [ 8, 8, 1 ];
		const at = ( m, i, j ) => clamp( j, 0, m.sub( 1 ) ).mul( m ).add( clamp( i, 0, m.sub( 1 ) ) );

		// start a level: fresh un-eroded heights at this resolution plus what the coarser level carved
		this.kInit = computeKernel( Fn( () => {

			const { m, i, j, idx } = this._cell();
			const world = vec2( float( i ).add( 0.5 ), float( j ).add( 0.5 ) ).mul( u.cell ).sub( this.size / 2 ).add( u.center ).toVar();
			const h = this.field.base( world.add( this.field.offset ).toVar(), max( u.cell.mul( 2 ), this.field.simWave ) ).toVar();
			this.h0.element( idx ).assign( h );
			const d = float( 0 ).toVar(), a = u.cell.mul( u.cell ).toVar();
			If( u.prevM.greaterThan( 0 ), () => {

				const pm = u.prevM;
				const s = vec2( float( i ).add( 0.5 ), float( j ).add( 0.5 ) ).mul( 0.5 ).sub( 0.5 ).toVar();
				const s0 = floor( s ).toVar(), f = s.sub( s0 ).toVar();
				const x = int( s0.x ), y = int( s0.y );
				const g = ( ox, oy ) => this.delta.element( at( pm, x.add( ox ), y.add( oy ) ) );
				const v = mix( mix( g( 0, 0 ), g( 1, 0 ), f.x ), mix( g( 0, 1 ), g( 1, 1 ), f.x ), f.y ).toVar();
				d.assign( v.x );
				a.assign( max( v.y.mul( 0.5 ), a ) );

			} );
			this.hA.element( idx ).assign( h.add( d ) );
			this.qA.element( idx ).assign( vec2( a, 0 ) );

		} )(), WG );

		const route = ( H ) => computeKernel( Fn( () => {

			const { m, i, j, idx } = this._cell();
			const h = H.element( idx ).toVar(), sum = float( 0 ).toVar();
			for ( const [ ox, oy, d ] of NEIGHBOURS ) sum.addAssign( pow( max( h.sub( H.element( at( m, i.add( ox ), j.add( oy ) ) ) ).div( u.cell.mul( d ) ), 0 ), 1.6 ) );
			this.w.element( idx ).assign( sum );

		} )(), WG );

		const erode = ( H, Q, H2, Q2 ) => computeKernel( Fn( () => {

			const { m, i, j, idx } = this._cell();
			const h = H.element( idx ).toVar(), h0 = this.h0.element( idx ).toVar();
			const area = u.cell.mul( u.cell );
			const A = float( area ).toVar(), Qs = float( 0 ).toVar();
			const low = float( 1e9 ).toVar(), lowD = float( 1 ).toVar(), best = float( 0 ).toVar(), minN = float( 1e9 ).toVar(), slide = float( 0 ).toVar(), lap = float( 0 ).toVar();
			// hard and soft rock: patches that hold cliffs, and patches that only hold screes
			const world = vec2( float( i ).add( 0.5 ), float( j ).add( 0.5 ) ).mul( u.cell ).sub( this.size / 2 ).add( u.center ).add( this.field.offset );
			const hard = simplex( world.div( 620 ), this.field.u.seed.add( 900 ) ).x.add( simplex( world.div( 170 ), this.field.u.seed.add( 901 ) ).x.mul( 0.5 ) );
			const talus = u.talus.mul( mix( float( 0.85 ), float( 1.9 ), smoothstep( 0.35, 1.05, hard ) ) ).toVar();
			for ( const [ ox, oy, d ] of NEIGHBOURS ) {

				const n = at( m, i.add( ox ), j.add( oy ) ).toVar(), hn = H.element( n ).toVar(), dist = u.cell.mul( d );
				const s = hn.sub( h ).div( dist ).toVar(); // > 0: the neighbour is higher
				If( s.greaterThan( 0 ), () => { // its water and mud arrive here

					const share = pow( s, 1.6 ).div( max( this.w.element( n ), 1e-9 ) );
					const q = Q.element( n ).toVar();
					A.addAssign( q.x.mul( share ) );
					Qs.addAssign( q.y.mul( share ) );

				} ).ElseIf( s.negate().greaterThan( best ), () => { best.assign( s.negate() ); low.assign( hn ); lowD.assign( dist ); } );
				minN.assign( min( minN, hn ) );
				// loose rock moves across every edge steeper than the talus angle, equally out of one cell and into the other
				const over = max( abs( s ).sub( talus ), 0 ).mul( dist );
				slide.addAssign( select( s.greaterThan( 0 ), over, over.negate() ) );
				lap.addAssign( hn.sub( h ).div( d * d ) );

			}
			const land = smoothstep( 5, 34, h ).toVar(); // rivers stop cutting at the coast, so beaches keep their profile
			const dt = u.dt, hn = h.add( pow( max( h0, 0 ), 0.85 ).mul( 0.0125 ).mul( dt ).mul( land ) ).toVar(); // uplift, in proportion to the un-eroded height
			If( best.greaterThan( 0 ), () => {

				const k = u.intensity.mul( 0.062 ).mul( dt ).mul( pow( A, 0.45 ) ).div( lowD ).mul( land );
				hn.assign( hn.add( k.mul( low ) ).div( k.add( 1 ) ) );

			} ).Else( () => { // a pit: fill it a little so water finds a way out

				hn.addAssign( clamp( minN.sub( h ).add( 0.02 ), 0, 2 ).mul( land ) );

			} );
			const eroded = max( h.sub( hn ), 0 ).toVar();
			const settle = min( Qs.div( A ).mul( u.deposition ).mul( 0.3 ), Qs.div( area ) ).mul( smoothstep( 0.22, 0.02, best ) ).min( dt.mul( 0.06 ) ).mul( smoothstep( - 12, 2, h ) ).toVar();
			hn.addAssign( settle );
			hn.addAssign( slide.mul( 0.09 ).mul( u.thermal ).mul( smoothstep( - 6, 6, h ) ) );
			hn.addAssign( lap.mul( smoothstep( 0.3, 0.08, best ).mul( 0.05 ).add( 0.006 ) ).mul( land ) ); // soil creep rounds hilltops, floods level valley floors

			hn.assign( max( hn, min( h0, 1.6 ) ) ); // the coastline stays where the noise put it

			// the border of the region does not move
			const e = min( min( i, j ), min( m.sub( 1 ).sub( i ), m.sub( 1 ).sub( j ) ) );
			H2.element( idx ).assign( select( e.lessThan( 2 ), h0, hn ) );
			Q2.element( idx ).assign( vec2( A, max( Qs.add( eroded.sub( settle ).mul( area ) ), 0 ) ) );

		} )(), WG );

		this.kRoute = [ route( this.hA ), route( this.hB ) ];
		this.kErode = [ erode( this.hA, this.qA, this.hB, this.qB ), erode( this.hB, this.qB, this.hA, this.qA ) ];

		// end of a level (results always end up in A)
		this.kFinish = computeKernel( Fn( () => {

			const { idx } = this._cell();
			this.delta.element( idx ).assign( vec2( this.hA.element( idx ).sub( this.h0.element( idx ) ), this.qA.element( idx ).x ) );

		} )(), WG );

		// final: fade the change out towards the border, and write the shading map
		this.kPublish = computeKernel( Fn( () => {

			const { m, i, j, idx } = this._cell();
			const uv = vec2( float( i ).add( 0.5 ), float( j ).add( 0.5 ) ).div( float( m ) );
			const e = min( min( uv.x, uv.y ), min( uv.x.oneMinus(), uv.y.oneMinus() ) );
			const fade = smoothstep( 0.01, 0.16, e ).toVar();
			const d = this.delta.element( idx ).toVar();
			const dh = d.x.mul( fade ).toVar();
			const flow = saturate( log2( max( d.y, 1 ) ).sub( 12 ).div( 12 ) ).mul( fade ); // 0 at 4,000 m², 1 at 16 km²
			this.delta.element( idx ).assign( vec2( dh, d.y ) );
			textureStore( this.aux, uvec2( i, j ), vec4( flow, max( dh, 0 ), max( dh.negate(), 0 ), fade ) ).toWriteOnly();

		} )(), WG );

		// ---- rivers. The simulation's buffers are free by now, so they are reused: q = closest point on a
		// stream's centreline in cells (−1: none near), h = the height of its water
		const RING = 7;
		const flowAt = ( n ) => saturate( log2( max( this.delta.element( n ).y, 1 ) ).sub( 12 ).div( 12 ) );
		const ground = ( n ) => this.h0.element( n ).add( this.delta.element( n ).x );
		this.kSeed = computeKernel( Fn( () => {

			const { m, i, j, idx } = this._cell();
			const f = flowAt( idx ).toVar(), line = float( 0 ).toVar();
			// on a centreline there is some direction in which both neighbours carry less
			for ( const [ x, y ] of [ [ 1, 0 ], [ 0, 1 ], [ 1, 1 ], [ 1, - 1 ] ] ) {

				const a = flowAt( at( m, i.add( x ), j.add( y ) ) ), b = flowAt( at( m, i.sub( x ), j.sub( y ) ) ).toVar();
				const lo = f.sub( max( a, b ) );
				line.assign( max( line, lo ) );

			}
			const e = min( min( i, j ), min( m.sub( 1 ).sub( i ), m.sub( 1 ).sub( j ) ) );
			const on = f.greaterThan( 0.285 ).and( line.greaterThan( 0.004 ) ).and( e.greaterThan( int( float( m ).mul( 0.03 ) ) ) );
			this.qA.element( idx ).assign( select( on, vec2( float( i ), float( j ) ), vec2( - 1 ) ) );
			this.hA.element( idx ).assign( ground( idx ) );

		} )(), WG );
		const near = ( Q, H, Q2, H2 ) => computeKernel( Fn( () => { // take over the closest stream point any neighbour knows

			const { m, i, j, idx } = this._cell(), here = vec2( float( i ), float( j ) ).toVar();
			const q = Q.element( idx ).toVar(), h = H.element( idx ).toVar(), d = select( q.x.lessThan( 0 ), float( RING ), length( q.sub( here ) ) ).toVar();
			for ( const [ ox, oy ] of NEIGHBOURS ) {

				const n = at( m, i.add( ox ), j.add( oy ) ).toVar(), qn = Q.element( n ).toVar(), dn = length( qn.sub( here ) ).toVar();
				If( qn.x.greaterThanEqual( 0 ).and( dn.lessThan( d.sub( 0.001 ) ) ), () => { q.assign( qn ); d.assign( dn ); h.assign( H.element( n ) ); } );

			}
			Q2.element( idx ).assign( q );
			H2.element( idx ).assign( h );

		} )(), WG );
		const soften = ( Q, H, Q2, H2 ) => computeKernel( Fn( () => { // before spreading: turns the staircase of cells into a curve

			const { m, i, j, idx } = this._cell();
			const q = Q.element( idx ).toVar(), h = H.element( idx ).toVar(), w = float( 2 ).toVar(), sq = q.mul( 2 ).toVar(), sh = h.mul( 2 ).toVar();
			for ( const [ ox, oy ] of NEIGHBOURS ) {

				const n = at( m, i.add( ox ), j.add( oy ) ).toVar(), qn = Q.element( n ).toVar(), k = select( qn.x.greaterThanEqual( 0 ), float( 1 ), 0 ).toVar();
				w.addAssign( k ); sq.addAssign( qn.mul( k ) ); sh.addAssign( H.element( n ).mul( k ) );

			}
			const on = q.x.greaterThanEqual( 0 );
			Q2.element( idx ).assign( select( on, sq.div( w ), q ) );
			H2.element( idx ).assign( select( on, sh.div( w ), h ) );

		} )(), WG );
		this.kSpread = [ near( this.qA, this.hA, this.qB, this.hB ), near( this.qB, this.hB, this.qA, this.hA ) ];
		this.kSoften = [ soften( this.qA, this.hA, this.qB, this.hB ), soften( this.qB, this.hB, this.qA, this.hA ) ];
		this.kRivers = computeKernel( Fn( () => {

			const { m, i, j, idx } = this._cell();
			const q = this.qA.element( idx ).toVar(), on = q.x.greaterThanEqual( 0 ), f = float( 0 ).toVar();
			const x = int( floor( q.x.add( 0.5 ) ) ).toVar(), y = int( floor( q.y.add( 0.5 ) ) ).toVar();
			for ( let b = - 1; b <= 1; b ++ ) for ( let a = - 1; a <= 1; a ++ ) f.assign( max( f, flowAt( at( m, x.add( a ), y.add( b ) ) ) ) );
			const off = q.sub( vec2( float( i ), float( j ) ) ).mul( u.cell );
			textureStore( this.river, uvec2( i, j ), select( on, vec4( f, off, 1 ), vec4( 0, u.cell.mul( RING ), 0, 0 ) ) ).toWriteOnly();
			this.w.element( idx ).assign( this.hA.element( idx ) );

		} )(), WG );

	}

	// Runs the whole simulation. `tick( progress )` is awaited between batches so the page stays responsive.
	async run( center, params, tick = async () => {} ) {

		const r = this.renderer, u = this.u, M = this.M;
		u.center.value.copy( center );
		u.intensity.value = params.intensity;
		u.thermal.value = params.thermal;
		u.talus.value = Math.tan( params.talus * Math.PI / 180 );
		u.deposition.value = params.deposition;

		// coarse to fine; fewer steps are needed as each level starts from a nearly finished one
		const levels = [ [ 8, 300 ], [ 4, 160 ], [ 2, 80 ], [ 1, 44 ] ].map( ( [ d, n ] ) => ( { m: M / d, n: Math.max( 2, Math.round( n * params.iterations / 2 ) * 2 ) } ) );
		const cost = levels.reduce( ( a, l ) => a + l.n * l.m * l.m, 0 );
		let done = 0, prev = 0;
		for ( const { m, n } of levels ) {

			u.m.value = m; u.prevM.value = prev; u.cell.value = this.size / m; u.dt.value = this.size / m / 72;
			const wg = [ m / 8, m / 8, 1 ];
			r.compute( this.kInit, wg );
			const batch = Math.max( 2, Math.round( 24 * ( 512 / m ) ** 2 ) );
			for ( let s = 0; s < n; s ++ ) {

				r.compute( this.kRoute[ s & 1 ], wg );
				r.compute( this.kErode[ s & 1 ], wg );
				done += m * m;
				if ( s % batch === batch - 1 ) await tick( done / cost );

			}
			r.compute( this.kFinish, wg );
			prev = m;

		}
		const wg = [ M / 8, M / 8, 1 ];
		r.compute( this.kPublish, wg );
		r.compute( this.kSeed, wg );
		for ( let s = 0; s < 4; s ++ ) r.compute( this.kSoften[ s & 1 ], wg );
		for ( let s = 0; s < 6; s ++ ) r.compute( this.kSpread[ s & 1 ], wg );
		for ( let s = 0; s < 2; s ++ ) r.compute( this.kSoften[ s & 1 ], wg );
		r.compute( this.kRivers, wg );
		u.active.value = 1;

	}

	// ( height change, its gradient x, z, weight of the simulation ) at a world point, for the tile generator. Cubic B-spline over the
	// simulation grid, so sub-metre tiles see a smooth surface. `texel` widens the taps for coarse tiles.
	sample( world, texel ) {

		const M = this.M, u = this.u, cell = this.size / M;
		return Fn( () => {

			const out = vec4( 0 ).toVar();
			const rel = world.sub( u.center ).add( this.size / 2 ).div( cell ).sub( 0.5 ).toVar();
			const inside = rel.x.greaterThan( 3 ).and( rel.y.greaterThan( 3 ) ).and( rel.x.lessThan( M - 4 ) ).and( rel.y.lessThan( M - 4 ) );
			If( inside.and( u.active.greaterThan( 0 ) ), () => {

				const k = max( floor( float( texel ).div( cell * 2 ) ), 1 ).toVar(); // tap spacing in cells
				const s = rel.div( k ).toVar(), s0 = floor( s ).toVar(), f = s.sub( s0 ).toVar();
				const weights = ( t ) => { const t2 = t.mul( t ), t3 = t2.mul( t ), r = t.oneMinus(); return [ r.mul( r ).mul( r ).div( 6 ), t3.mul( 3 ).sub( t2.mul( 6 ) ).add( 4 ).div( 6 ), t3.mul( - 3 ).add( t2.mul( 3 ) ).add( t.mul( 3 ) ).add( 1 ).div( 6 ), t3.div( 6 ) ].map( ( n ) => n.toVar() ); };
				const slopes = ( t ) => { const t2 = t.mul( t ), r = t.oneMinus(); return [ r.mul( r ).mul( - 0.5 ), t2.mul( 1.5 ).sub( t.mul( 2 ) ), t2.mul( - 1.5 ).add( t ).add( 0.5 ), t2.mul( 0.5 ) ].map( ( n ) => n.toVar() ); };
				const wx = weights( f.x ), wy = weights( f.y ), dx = slopes( f.x ), dy = slopes( f.y );
				const sp = k.mul( cell );
				const edge = min( min( rel.x, rel.y ), min( rel.x.negate().add( M ), rel.y.negate().add( M ) ) ).div( M );
				for ( let b = 0; b < 4; b ++ ) for ( let a = 0; a < 4; a ++ ) {

					const x = clamp( int( s0.x.add( a - 1 ).mul( k ) ), 0, M - 1 ), y = clamp( int( s0.y.add( b - 1 ).mul( k ) ), 0, M - 1 );
					const v = this.delta.element( y.mul( M ).add( x ) ).x.toVar();
					out.addAssign( vec4( wx[ a ].mul( wy[ b ] ), dx[ a ].mul( wy[ b ] ).div( sp ), wx[ a ].mul( dy[ b ] ).div( sp ), 0 ).mul( v ) );

				}
				out.w.assign( smoothstep( 0.01, 0.16, edge ) );

			} );
			return out;

		} )();

	}

	// Rivers at a world point: ( drainage of the nearest stream 0..1, distance to its centreline in metres, height of its water ).
	// The height comes from the full-precision buffer through the same cubic filter as the land.
	riverAt( world ) {

		const M = this.M, u = this.u, cell = this.size / M;
		return Fn( () => {

			const out = vec4( 0, 1e3, 0, 0 ).toVar(), uv = this.uv( world ).toVar();
			const inside = max( abs( uv.x.sub( 0.5 ) ), abs( uv.y.sub( 0.5 ) ) ).lessThan( 0.48 ).and( u.active.greaterThan( 0 ) );
			If( inside, () => {

				const r = texture( this.river, uv ).level( 0 ).toVar();
				If( r.x.greaterThan( 0.05 ), () => {

					const s = uv.mul( M ).sub( 0.5 ).toVar(), s0 = floor( s ).toVar(), f = s.sub( s0 ).toVar();
					const weights = ( t ) => { const t2 = t.mul( t ), t3 = t2.mul( t ), q = t.oneMinus(); return [ q.mul( q ).mul( q ).div( 6 ), t3.mul( 3 ).sub( t2.mul( 6 ) ).add( 4 ).div( 6 ), t3.mul( - 3 ).add( t2.mul( 3 ) ).add( t.mul( 3 ) ).add( 1 ).div( 6 ), t3.div( 6 ) ].map( ( n ) => n.toVar() ); };
					const wx = weights( f.x ), wy = weights( f.y ), h = float( 0 ).toVar();
					for ( let b = 0; b < 4; b ++ ) for ( let a = 0; a < 4; a ++ ) h.addAssign( this.w.element( int( s0.y ).add( b - 1 ).mul( M ).add( int( s0.x ).add( a - 1 ) ) ).mul( wx[ a ].mul( wy[ b ] ) ) );
					out.assign( vec4( r.x.div( max( r.w, 0.01 ) ), length( r.yz ), h, r.w ) );

				} );

			} );
			return out;

		} )();

	}

	// Which way is downstream, and how steeply: the gradient of the water level (negate it to go with the flow).
	riverSlope( world ) {

		const M = this.M, cell = this.size / M;
		const s = this.uv( world ).mul( M ).sub( 0.5 ).toVar(), s0 = floor( s ).toVar(), f = s.sub( s0 ).toVar();
		const H = ( a, b ) => this.w.element( clamp( int( s0.y ).add( b ), 0, M - 1 ).mul( M ).add( clamp( int( s0.x ).add( a ), 0, M - 1 ) ) );
		const L = ( a, b ) => mix( mix( H( a, b ), H( a + 1, b ), f.x ), mix( H( a, b + 1 ), H( a + 1, b + 1 ), f.x ), f.y );
		return vec2( L( 1, 0 ).sub( L( - 1, 0 ) ), L( 0, 1 ).sub( L( 0, - 1 ) ) ).div( cell * 2 );

	}

	// uv into `aux` for a world point
	uv( world ) { return world.sub( this.u.center ).div( this.size ).add( 0.5 ); }

}
