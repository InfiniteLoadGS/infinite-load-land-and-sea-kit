// Terrain data clipmap: the generated heights around the camera, at ten resolutions.
//
// Level l is an N×N window with texels of t0·2^l metres, so ten levels run from 25 cm underfoot to 130 m at the
// horizon. The windows are toroidal: world texel (i, j) always lives at (i mod N, j mod N), so when the camera moves
// nothing is copied, only the newly exposed pages are generated. Each window is 8×8 pages, and a queue makes a few
// pages per frame, coarse levels first, which is how the terrain streams without hitches and without end.
//
// Making a page is three compute passes, up to B pages per dispatch:
//   generate  heights for the page plus a margin, into a scratch buffer
//   derive    slopes, curvature and masks from the scratch heights (the margin means pages never need their neighbours)
//   light     sun shadow and sky visibility, ray-marched through the clipmap. Re-run on its own when the sun moves.
//
//   heights  storage buffer, float32       exact, for vertices and marching
//   attr     rgba16f array: ∂h/∂x, ∂h/∂z, height, water depth  filtered, for shading, the ocean and plants
//   mask     rgba8 array:   curvature, moisture noise, temperature noise, rock hardness
//   light    rgba8 array:   sun visibility, sky visibility
//
// Water depth is that of streams and rivers: metres of water above the ground, negative where the ground is dry.

import * as THREE from 'three/webgpu';
import { Fn, If, Loop, Break, float, int, uint, vec2, vec3, vec4, ivec2, uvec2, uniform, uniformArray, instancedArray, globalId, computeKernel, storageTexture, textureStore, texture,
	abs, atan, ceil, clamp, cos, exp2, floor, fract, length, log2, max, min, mix, pow, saturate, select, sin, smoothstep, sqrt } from 'three/tsl';
import { simplex, fbm } from './noise.js';

const PAGES = 8; // per side
const MARGIN = 4;

export class TerrainClipmap {

	constructor( renderer, field, region, { resolution = 1024, levels = 10, texel = 0.25, batch = 4, trails = null } = {} ) {

		this.renderer = renderer;
		this.field = field;
		this.region = region;
		this.trails = trails; // paths cut into the land, or null
		const N = this.N = resolution, L = this.L = levels, B = this.B = batch;
		this.t0 = texel;
		this.P = N / PAGES;
		this.S = this.P + MARGIN * 2;
		this.cover = 3.4 * this.P; // texels around the camera that are always inside the window

		this.heights = instancedArray( L * N * N, 'float' );
		this.scratch = instancedArray( B * this.S * this.S, 'vec4' );
		const array = ( type, name ) => {

			const t = new THREE.StorageArrayTexture( N, N, L );
			t.type = type;
			t.format = THREE.RGBAFormat;
			t.wrapS = t.wrapT = THREE.RepeatWrapping; // wrapping is the torus
			t.magFilter = t.minFilter = THREE.LinearFilter;
			t.generateMipmaps = false;
			t.name = name;
			return t;

		};
		this.attr = array( THREE.HalfFloatType, 'terrain.attr' );
		this.mask = array( THREE.UnsignedByteType, 'terrain.mask' );
		this.light = array( THREE.UnsignedByteType, 'terrain.light' );

		this.jobs = Array.from( { length: B }, () => new THREE.Vector4() ); // first texel x, z, level
		this.u = {
			jobs: uniformArray( this.jobs, 'vec4' ),
			view: uniform( new THREE.Vector2() ), // camera xz the windows are centred on
			floorLevel: uniform( 0 ), // finest level that is complete; fractional while a new level fades in
			sun: uniform( new THREE.Vector3( 0, 1, 0 ) ),
			maxHeight: uniform( 1500 ),
		};
		this.centers = Array.from( { length: L }, () => ( { x: NaN, z: NaN } ) ); // window centre in pages
		this.table = Array.from( { length: L }, () => Array.from( { length: PAGES * PAGES }, () => ( { x: NaN, z: NaN, lit: false } ) ) );
		this.sunVersion = 0;
		this.locked = true;
		this.stats = { pending: 0, relight: 0 };
		this._build();

	}

	texel( l ) { return this.t0 * 2 ** l; }

	// ------------------------------------------------------------ TSL lookups

	// continuous level for a world xz: the finest window that safely contains it
	levelAt( xz ) {

		const d = abs( xz.sub( this.u.view ) );
		const l = log2( max( max( d.x, d.y ), 1e-3 ).div( this.cover * this.t0 ) ).add( 1 );
		return clamp( max( l, this.u.floorLevel ), 0, this.L - 1 );

	}
	uv( xz, level ) { return xz.div( exp2( level ).mul( this.t0 ) ).add( 0.5 ).div( this.N ); }

	fetch( tex, xz, level ) { return texture( tex, this.uv( xz, level ) ).depth( int( level ) ).level( 0 ); }

	// one tap from the containing level
	sample( tex, xz ) { const l = floor( this.levelAt( xz ) ).toVar(); return this.fetch( tex, xz, l ); }

	// two taps, blended across the level boundary so shading never pops
	sampleSmooth( tex, xz, lv = this.levelAt( xz ).toVar() ) {

		const l0 = floor( lv ).toVar(), l1 = min( l0.add( 1 ), this.L - 1 ), b = smoothstep( 0.55, 1, fract( lv ) );
		return mix( this.fetch( tex, xz, l0 ), this.fetch( tex, xz, l1 ), b );

	}

	// buffer index of a world texel (integers may be negative; & works on two's complement)
	index( level, ix, iz ) { const N = this.N; return level.mul( N * N ).add( iz.bitAnd( N - 1 ).mul( N ) ).add( ix.bitAnd( N - 1 ) ); }

	// exact bilinear height from the float buffer (compute and vertex stages)
	heightExact( xz, level ) {

		const t = exp2( level ).mul( this.t0 ), q = xz.div( t ).toVar(), q0 = floor( q ).toVar(), f = q.sub( q0 ).toVar();
		const x = int( q0.x ).toVar(), z = int( q0.y ).toVar(), l = int( level ).toVar(), H = ( a, b ) => this.heights.element( this.index( l, x.add( a ), z.add( b ) ) );
		return mix( mix( H( 0, 0 ), H( 1, 0 ), f.x ), mix( H( 0, 1 ), H( 1, 1 ), f.x ), f.y );

	}

	// The land itself at a world point: hills, erosion, river channels. `t` = texel size it is wanted for ( float node ). Also used to survey
	// the ground for paths, so both always agree. Returns nodes; call inside a Fn.
	landAt( world, t ) {

		const { region, field } = this;
		const minWave = t.mul( 2 ).toVar();
		const e = region.sample( world, t ).toVar();
		// is there a river? A channel narrower than a few texels cannot be drawn at this level, so it fades out
		// (looked up through a gentle warp, so rivers meander instead of following the simulation's grid)
		const wp = world.add( field.offset ).toVar(), WS = field.u.seed.add( 710 );
		const warp = vec2( simplex( wp.div( 78 ), WS ).x, simplex( wp.div( 78 ), WS.add( 1 ) ).x ).mul( 3.6 ).add( vec2( simplex( wp.div( 23 ), WS.add( 2 ) ).x, simplex( wp.div( 23 ), WS.add( 3 ) ).x ).mul( 1.1 ) );
		const rv = region.riverAt( world.add( warp ).toVar() ).toVar(), size = smoothstep( 0.35, 0.8, rv.x ).toVar();
		const half = mix( smoothstep( 0.29, 0.38, rv.x ).mul( 1.1 ).add( 0.8 ), float( 8.5 ), size.mul( size ).mul( 0.6 ).add( size.mul( 0.4 ) ) ).toVar();
		const bend = simplex( world.add( field.offset ).div( 11 ), field.u.seed.add( 700 ) ).x.mul( 0.28 ).add( simplex( world.add( field.offset ).div( 3.1 ), field.u.seed.add( 701 ) ).x.mul( 0.09 ) );
		const x = max( rv.y, 0 ).div( half ).add( bend ).toVar(); // 0 mid-stream, 1 at the water's edge
		const river = rv.w.mul( smoothstep( 0.29, 0.32, rv.x ) ).mul( smoothstep( half.mul( 1.5 ), half.mul( 0.7 ), t ) ).mul( smoothstep( - 0.6, 0.6, rv.z ) ).mul( smoothstep( 0, 0.05, field.u.streams ) ).toVar();
		const near = river.mul( smoothstep( 2.4, 1.2, x ) ).toVar();
		const c = field.coarse( world, minWave, e, near ).toVar();
		const h = c.x.toVar();
		const slope = length( c.yz ).toVar();
		const sediment = smoothstep( 0.35, 0.1, slope ).mul( e.w ).toVar(); // valley floors and fans are smooth
		h.addAssign( field.detail( world, h, slope, sediment, minWave ).mul( near.mul( 0.85 ).oneMinus() ) );
		const water = h.sub( 4 ).toVar(); // no water: the surface lies deep under the ground
		If( river.greaterThan( 0 ), () => {

			const deep = mix( float( 0.5 ), float( 1.5 ), size ).mul( river ), top = rv.z.sub( 0.3 ).toVar(); // the water stands a little below the valley floor
			const bed = select( x.lessThan( 1 ), top.sub( deep.mul( x.mul( x ).oneMinus() ) ), top.add( x.sub( 1 ).mul( half ).mul( 0.55 ) ) );
			const cut = min( h, bed ).toVar();
			cut.assign( max( cut, select( x.lessThan( 1 ), cut, top.add( 0.1 ).sub( smoothstep( 1.35, 2.3, x ).mul( 5 ) ) ) ) ); // banks hold the water in
			h.assign( mix( h, cut, river ) );
			water.assign( mix( h.sub( 4 ), top.sub( smoothstep( 1.12, 1.8, x ).mul( 4 ) ).sub( field.u.streams.oneMinus().mul( 0.6 ) ), smoothstep( 0.5, 1, river ) ) );

		} );
		return { h, sediment, slope, water, x, half, river };

	}

	// ------------------------------------------------------------ kernels

	_build() {

		const { N, S, P, L, t0, region, field, u } = this, WG = [ 8, 8, 1 ];

		this.kGenerate = computeKernel( Fn( () => {

			const i = int( globalId.x ), j = int( globalId.y ), s = int( globalId.z );
			const job = u.jobs.element( s ).toVar();
			const t = exp2( job.z ).mul( t0 ).toVar();
			const world = vec2( job.x.add( float( i.sub( MARGIN ) ) ), job.y.add( float( j.sub( MARGIN ) ) ) ).mul( t ).toVar();
			const land = this.landAt( world, t ), { h, sediment, slope, water, x } = land;
			if ( this.trails ) h.assign( this.trails.carve( world, h, land.river.mul( smoothstep( 1.9, 1.15, x ) ), t ) );
			this.scratch.element( s.mul( S * S ).add( j.mul( S ) ).add( i ) ).assign( vec4( h, sediment, slope, clamp( min( water.sub( h ), x.oneMinus().mul( 3 ).add( 1.2 ) ), - 4, 8 ) ) );

		} )(), WG );

		this.kDerive = computeKernel( Fn( () => {

			const i = int( globalId.x ), j = int( globalId.y ), s = int( globalId.z );
			const job = u.jobs.element( s ).toVar();
			const t = exp2( job.z ).mul( t0 ).toVar();
			const at = ( ox, oz ) => this.scratch.element( s.mul( S * S ).add( j.add( MARGIN + oz ).mul( S ) ).add( i.add( MARGIN + ox ) ) );
			const c = at( 0, 0 ).toVar(), h = c.x;
			const gx = at( 1, 0 ).x.sub( at( - 1, 0 ).x ).div( t.mul( 2 ) ).toVar();
			const gz = at( 0, 1 ).x.sub( at( 0, - 1 ).x ).div( t.mul( 2 ) ).toVar();
			// curvature, + in hollows and − on crests: the average of a ring minus the centre, relative to its size
			const ring = at( 3, 0 ).x.add( at( - 3, 0 ).x ).add( at( 0, 3 ).x ).add( at( 0, - 3 ).x ).mul( 0.25 ).sub( h );
			const near = at( 1, 0 ).x.add( at( - 1, 0 ).x ).add( at( 0, 1 ).x ).add( at( 0, - 1 ).x ).mul( 0.25 ).sub( h );
			const curv = ring.div( t.mul( 3 ) ).mul( 1.1 ).add( near.div( t ).mul( 0.7 ) );

			const ix = int( job.x ).add( i ).toVar(), iz = int( job.y ).add( j ).toVar(), l = int( job.z ).toVar();
			const world = vec2( float( ix ), float( iz ) ).mul( t ), p = world.add( field.offset ).toVar(), S0 = field.u.seed.mul( 131 );
			const moist = fbm( p, float( 1400 ), float( 5 ), float( 2.2 ), float( 0.55 ), t.mul( 2 ), S0.add( 500 ) ).mul( 0.42 ).add( 0.5 );
			const temp = simplex( p.div( 3100 ), S0.add( 510 ) ).x.mul( 0.35 ).add( simplex( p.div( 370 ), S0.add( 511 ) ).x.mul( 0.15 ) ).add( 0.5 );
			const hard = fbm( p, float( 210 ), float( 4 ), float( 2.3 ), float( 0.5 ), t.mul( 2 ), S0.add( 520 ) ).mul( 0.5 ).add( 0.5 );

			this.heights.element( this.index( l, ix, iz ) ).assign( h );
			const tx = uvec2( ix.bitAnd( N - 1 ), iz.bitAnd( N - 1 ) ).toVar();
			textureStore( storageTexture( this.attr ).depth( l ).toWriteOnly(), tx, vec4( gx, gz, h, c.w ) );
			textureStore( storageTexture( this.mask ).depth( l ).toWriteOnly(), tx, saturate( vec4( curv.mul( 0.5 ).add( 0.5 ), moist, temp, hard ) ) );

		} )(), WG );

		// level to read at horizontal distance d from a point on level l, coarse enough to be cheap and to contain it
		const marchLevel = ( xz, l, d ) => {

			const a = abs( xz.sub( u.view ) );
			const need = ceil( log2( max( max( a.x, a.y ).add( 2 ), 1e-3 ).div( this.cover * t0 ) ) );
			return clamp( max( max( float( l ), need ), floor( log2( max( d.mul( 0.07 ).div( t0 ), 1 ) ) ) ), 0, L - 1 );

		};

		this.kLight = computeKernel( Fn( () => {

			const s = int( globalId.z ), job = u.jobs.element( s ).toVar();
			const ix = int( job.x ).add( int( globalId.x ) ).toVar(), iz = int( job.y ).add( int( globalId.y ) ).toVar(), l = int( job.z ).toVar();
			const t = exp2( job.z ).mul( t0 ).toVar();
			const p = vec2( float( ix ), float( iz ) ).mul( t ).toVar();
			const h = this.heights.element( this.index( l, ix, iz ) ).toVar();

			// (seabed counts from the water's surface, so the sea is shaded where its surface is)
			// sun: walk towards it in growing steps, keep the tightest gap between the ray and the ground.
			// gap / distance is the angle by which the sun clears the ridge, which gives a penumbra that widens with distance.
			const sunXZ = length( u.sun.xz ).toVar();
			const dir = u.sun.xz.div( max( sunXZ, 1e-4 ) ).toVar(), rise = u.sun.y.div( max( sunXZ, 1e-4 ) ).toVar();
			const vis = float( 1 ).toVar(), d = t.mul( 1.5 ).toVar();
			If( u.sun.y.greaterThan( - 0.05 ), () => {

				Loop( { start: int( 0 ), end: int( 44 ), type: 'int', condition: '<' }, () => {

					const y = max( h, 0 ).add( d.mul( rise ) ).add( t.mul( 0.35 ) ).toVar();
					If( y.greaterThan( u.maxHeight ).or( vis.lessThan( 0.01 ) ), () => { Break(); } );
					const q = p.add( dir.mul( d ) ).toVar();
					const gap = y.sub( this.heightExact( q, marchLevel( q, l, d ) ) );
					vis.assign( min( vis, saturate( gap.div( d.mul( 0.035 ) ).add( 0.5 ) ) ) );
					d.mulAssign( 1.24 );

				} );

			} ).Else( () => { vis.assign( 0 ); } );

			// sky: horizon angle in eight directions out to a few hundred metres
			const occ = float( 0 ).toVar();
			const g = texture( this.attr, this.uv( p, float( l ) ) ).depth( l ).level( 0 ).xy.toVar();
			for ( let a = 0; a < 8; a ++ ) {

				const ang = ( a + 0.5 ) / 8 * Math.PI * 2, dv = vec2( Math.cos( ang ), Math.sin( ang ) );
				const hor = float( 0 ).toVar();
				for ( const r of [ 1.6, 5, 16, 50, 160, 420 ] ) {

					const rr = max( float( r ), t.mul( 1.5 ) ), q = p.add( dv.mul( rr ) ).toVar();
					const lv = marchLevel( q, l, rr.mul( 3 ) ).toVar(), tt = exp2( lv ).mul( t0 );
					const hq = this.heights.element( this.index( int( lv ), int( floor( q.x.div( tt ).add( 0.5 ) ) ), int( floor( q.y.div( tt ).add( 0.5 ) ) ) ) );
					hor.assign( max( hor, hq.sub( h ).div( rr ) ) );

				}
				occ.addAssign( hor.div( sqrt( hor.mul( hor ).add( 1 ) ) ) ); // sine of the horizon angle

			}
			const sky = pow( saturate( float( 1 ).sub( occ.div( 8 ) ) ), 1.5 );
			textureStore( storageTexture( this.light ).depth( l ).toWriteOnly(), uvec2( ix.bitAnd( N - 1 ), iz.bitAnd( N - 1 ) ), vec4( smoothstep( 0, 1, vis ), sky, 0, 1 ) );

		} )(), WG );

	}

	// ------------------------------------------------------------ streaming

	invalidate() {

		for ( const lv of this.table ) for ( const p of lv ) { p.x = NaN; p.lit = false; }
		for ( const c of this.centers ) c.x = NaN;
		this.u.floorLevel.value = this.L - 1;

	}

	setSun( dir ) {

		if ( this.u.sun.value.distanceToSquared( dir ) < 1e-6 ) return;
		this.u.sun.value.copy( dir );
		for ( const lv of this.table ) for ( const p of lv ) p.lit = false;

	}

	/** Moves the windows to the camera and generates up to `budget` missing pages (and relights as many). */
	update( camera, budget = 16, dt = 1 / 60 ) {

		if ( this.locked ) return;
		const { P, L } = this;
		const missing = [], dark = [];
		let complete = 0;
		for ( let l = L - 1; l >= 0; l -- ) {

			const pw = P * this.texel( l ), c = this.centers[ l ], cx = camera.x / pw, cz = camera.z / pw;
			// hysteresis, so standing on a page border does not regenerate it back and forth
			if ( ! ( Math.abs( cx - c.x ) <= 0.6 ) ) c.x = Math.round( cx );
			if ( ! ( Math.abs( cz - c.z ) <= 0.6 ) || Number.isNaN( c.z ) ) c.z = Math.round( cz );
			let miss = 0;
			for ( let j = - PAGES / 2; j < PAGES / 2; j ++ ) for ( let i = - PAGES / 2; i < PAGES / 2; i ++ ) {

				const px = c.x + i, pz = c.z + j;
				const slot = this.table[ l ][ ( ( pz % PAGES ) + PAGES ) % PAGES * PAGES + ( ( px % PAGES ) + PAGES ) % PAGES ];
				const far = Math.max( Math.abs( px + 0.5 - cx ), Math.abs( pz + 0.5 - cz ) );
				if ( slot.x !== px || slot.z !== pz ) { miss ++; missing.push( { l, px, pz, slot, key: - l * 100 + far } ); } else if ( ! slot.lit ) dark.push( { l, px, pz, slot, key: far * this.texel( l ) } );

			}
			if ( miss ) complete = Math.max( complete, l + 1 );

		}
		this.u.view.value.set( camera.x, camera.z );
		missing.sort( ( a, b ) => a.key - b.key );
		const make = missing.slice( 0, budget );
		for ( let k = 0; k < make.length; k += this.B ) this._dispatch( make.slice( k, k + this.B ) );
		if ( make.length === missing.length ) complete = 0;

		// light only once everything coarser exists (rays look far away)
		const lightQueue = complete === 0 ? [ ...dark, ...make ].sort( ( a, b ) => a.key - b.key ).slice( 0, budget * 2 ) : [];
		for ( let k = 0; k < lightQueue.length; k += this.B ) this._dispatch( lightQueue.slice( k, k + this.B ), true );

		// a level that just became complete fades in instead of popping
		const f = this.u.floorLevel;
		complete = Math.min( complete, L - 1 );
		f.value = complete > f.value ? complete : Math.max( complete, f.value - dt * 6 );
		this.stats.pending = missing.length - make.length;
		this.stats.relight = dark.length + make.length - lightQueue.length;

	}

	_dispatch( list, lightOnly = false ) {

		const { P, S } = this, r = this.renderer;
		list.forEach( ( j, i ) => this.jobs[ i ].set( j.px * P, j.pz * P, j.l, 0 ) );
		if ( ! lightOnly ) {

			r.compute( this.kGenerate, [ S / 8, S / 8, list.length ] );
			r.compute( this.kDerive, [ P / 8, P / 8, list.length ] );
			for ( const j of list ) { j.slot.x = j.px; j.slot.z = j.pz; j.slot.lit = false; }

		} else {

			r.compute( this.kLight, [ P / 8, P / 8, list.length ] );
			for ( const j of list ) j.slot.lit = true;

		}

	}

	// generate everything around a point right now (start-up, teleports, tests)
	async fill( camera, tick = async () => {}, budget = 32 ) {

		const total = this.L * PAGES * PAGES;
		do {

			this.update( camera, budget, 1 );
			await tick( 1 - ( this.stats.pending + this.stats.relight * 0.5 ) / total );

		} while ( this.stats.pending > 0 || this.stats.relight > 0 );
		this.u.floorLevel.value = 0;

	}

}
