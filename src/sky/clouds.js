// Clouds: one density function, used four ways.
//
//   volumetric  rays are marched through the cloud layer and lit (High, Medium)
//   flat        the same clouds collapsed onto a sheet: a few texture reads (Low, phones, tablets, and all reflections)
//   shadow map  the density added up along the sun's direction, so patches of shade on the hills match the clouds above
//   wisps       a thin sheet of high ice cloud, always flat because it really is
//
// Cost. Volumetric clouds are the most expensive part of the sky, so they are spread out in two ways:
//   • rays are marched at a quarter of the screen's width and height: 1 in 16 pixels
//   • each frame marches a different corner of a 2×2 block. A second pass keeps the older corners, moved to where the camera now
//     sees them, so after four frames there is a half-resolution picture. Old values that no longer fit are clamped, not kept
// Within a ray, light is only computed where there is cloud, and the ray stops once nothing behind it can be seen.
// The shadow map is refreshed a quarter at a time.
//
// All heights and distances are metres.

import * as THREE from 'three/webgpu';
import { Fn, If, Loop, Break, float, int, vec2, vec3, vec4, ivec2, uvec2, uniform, globalId, computeKernel, textureStore, texture, texture3D, textureLoad,
	abs, clamp, dot, exp, floor, fract, length, max, min, mix, normalize, pow, saturate, select, smoothstep, sqrt } from 'three/tsl';
import { createCloudNoise } from './noise3d.js';

export const CLOUD_QUALITY = {
	low: { volumetric: false, steps: 28, shadow: 256, shadowSteps: 4, noise: 64 },
	medium: { volumetric: true, steps: 36, shadow: 384, shadowSteps: 7, noise: 96 },
	high: { volumetric: true, steps: 56, shadow: 512, shadowSteps: 9, noise: 128 },
};
const MAP = 42000, FAR = 48000, EARTH2 = 2 * 6.36e6;
const HG = ( c, g ) => float( ( 1 - g * g ) / ( 4 * Math.PI ) ).div( pow( float( 1 + g * g ).sub( c.mul( 2 * g ) ).max( 1e-3 ), 1.5 ) );

export class Clouds {

	constructor( renderer, atmosphere, { quality = 'high', volumetric = CLOUD_QUALITY[ quality ].volumetric, shadowExtent = 14000 } = {} ) {

		this.renderer = renderer; this.atmosphere = atmosphere; this.quality = quality;
		this.Q = CLOUD_QUALITY[ quality ];
		this.volumetric = volumetric; // may be switched at any time
		this.noise = createCloudNoise( renderer, { shape: this.Q.noise } );
		this.u = {
			coverage: uniform( 0.4 ), density: uniform( 1 ), type: uniform( 0.8 ), // type: 0 = flat stratus, 1 = towering cumulus
			base: uniform( 1300 ), thickness: uniform( 1500 ), wisps: uniform( 0.4 ), dark: uniform( 0 ), veil: uniform( 0 ), // veil: how much of the open sky is hidden, for the colour of distant air. dark: rain-bearing cloud absorbs more
			wind: uniform( new THREE.Vector2() ), // metres drifted so far
			high: uniform( new THREE.Vector2() ), evolve: uniform( 0 ),
			lightDir: uniform( new THREE.Vector3( 0, 1, 0 ) ), light: uniform( new THREE.Color( 1, 1, 1 ) ), night: uniform( new THREE.Color( 0, 0, 0 ) ),
			flash: uniform( new THREE.Vector4( 0, 0, 0, 0 ) ), // lightning: x, y, z, brightness
			haze: uniform( 1 / 30000 ), cam: uniform( new THREE.Vector3() ),
			shadowCenter: uniform( new THREE.Vector2() ), shadowExtent: uniform( shadowExtent ), shadowStrength: uniform( 1 ), row: uniform( 0, 'int' ), steps: uniform( this.Q.steps, 'int' ), sheet: uniform( volumetric ? 0 : 1 ),
		};
		this.drift = { x: 0, z: 0, hx: 0, hz: 0 };
		this._shadow();
		this.frame = 0;
		// what the compositing pass reads; the textures behind them swap every frame
		const blank = new THREE.DataTexture( new Uint8Array( [ 0, 0, 0, 255 ] ), 1, 1 ); blank.needsUpdate = true;
		this.colorNode = texture( blank ); this.distNode = texture( blank );
		this.blank = blank;

	}

	// ------------------------------------------------------------ density

	/** 0..1 cloud at a world point. `fine`: also erode the edges (skipped for shadows and light). */
	density( p, fine = true ) {

		const u = this.u;
		return Fn( () => {

			const out = float( 0 ).toVar(), rel = p.xz.sub( u.cam.xz );
			const h = p.y.add( dot( rel, rel ).div( EARTH2 ) ).sub( u.base ).div( u.thickness ).toVar(); // the layer curves down with the planet
			If( h.greaterThan( 0 ).and( h.lessThan( 1 ) ), () => {

				const q = p.xz.add( u.wind ).toVar(), w = texture( this.noise.map, q.div( MAP ) ).level( 0 ).toVar();
				const need = u.coverage.mul( 1.22 ).oneMinus(), cov = saturate( w.r.sub( need ).div( 0.42 ) ).toVar();
				h.subAssign( w.a.mul( 0.65 ).add( w.g.mul( 0.35 ) ).mul( 0.2 ) ); // an uneven underside, or a closed sky is a plain grey lid
				If( cov.greaterThan( 0.01 ).and( h.greaterThan( 0 ) ), () => {

					const tall = saturate( u.type.mul( w.g.mul( 0.7 ).add( 0.62 ) ) ).toVar();
					const top = mix( float( 0.3 ), cov.mul( 0.55 ).add( 0.45 ), tall ).toVar(); // the thickest clouds stand tallest
					const profile = smoothstep( 0, mix( float( 0.06 ), float( 0.13 ), tall ), h ).mul( smoothstep( top, top.mul( 0.35 ), h ) ).toVar();
					const s = texture3D( this.noise.shape, vec3( q.x, p.y.add( u.evolve ), q.y ).div( vec3( 5200, 3600, 5200 ) ) ).level( 0 ).r;
					const d = saturate( s.mul( 1.25 ).add( 0.1 ).mul( profile ).sub( cov.oneMinus() ).div( cov.max( 0.05 ) ) ).toVar();
					if ( fine ) If( d.greaterThan( 0 ).and( d.lessThan( 0.7 ) ), () => {

						const e = texture3D( this.noise.detail, vec3( q.x, p.y.sub( u.evolve.mul( 1.7 ) ), q.y ).div( 760 ) ).level( 0 ).r;
						const bite = mix( e.oneMinus(), e, saturate( h.mul( 6 ) ) ).mul( 0.42 ); // wispy underneath, billowing above
						d.assign( saturate( d.sub( bite.mul( d.oneMinus() ) ).div( float( 1 ).sub( bite.mul( 0.5 ) ) ) ) );

					} );
					out.assign( d.mul( smoothstep( 0, 0.25, h ).mul( 0.6 ).add( 0.4 ) ).mul( u.density ) );

				} );

			} );
			return out;

		} )();

	}

	get sigma() { return this.u.dark.mul( 0.045 ).add( 0.026 ); } // extinction per metre where density is 1

	// ------------------------------------------------------------ shadows

	_shadow() {

		const u = this.u, n = this.Q.shadow, steps = this.Q.shadowSteps, t = this.shadowTexture = new THREE.StorageTexture( n, n );
		t.type = THREE.HalfFloatType; t.generateMipmaps = false; t.minFilter = t.magFilter = THREE.LinearFilter; t.name = 'clouds.shadow';
		this.kShadow = computeKernel( Fn( () => { // each texel is a point at sea level; follow the light up through the layer

			const id = ivec2( int( globalId.x ), int( globalId.y ).mul( 4 ).add( u.row ) );
			const xz = vec2( id ).add( 0.5 ).div( n ).sub( 0.5 ).mul( u.shadowExtent ).add( u.shadowCenter ).toVar();
			const slant = u.lightDir.xz.div( max( u.lightDir.y, 0.14 ) ).toVar(), dy = u.thickness.div( steps ), path = length( vec3( slant.x, 1, slant.y ) ).mul( dy ).min( 1500 );
			const sum = float( 0 ).toVar();
			Loop( { start: int( 0 ), end: int( steps ), type: 'int', condition: '<' }, ( { i } ) => {

				const y = u.base.add( float( i ).add( 0.5 ).mul( dy ) ).toVar();
				sum.addAssign( this.density( vec3( xz.x.add( slant.x.mul( y ) ), y, xz.y.add( slant.y.mul( y ) ) ).toVar(), false ) );

			} );
			const T = exp( sum.mul( path ).mul( this.sigma ).mul( - 0.42 ) ); // 0.42: forward scattering means much of the light still arrives
			textureStore( t, uvec2( id ), vec4( mix( float( 0.03 ), 1, T ), 0, 0, 1 ) ).toWriteOnly();

		} )(), [ 8, 8, 1 ] );

	}

	/** Share of direct light that reaches a world point past the clouds. One texture read: multiply your sun by it. */
	shadowAt( p ) {

		const u = this.u, slant = u.lightDir.xz.div( max( u.lightDir.y, 0.14 ) );
		const uv = p.xz.sub( slant.mul( p.y ) ).sub( u.shadowCenter ).div( u.shadowExtent );
		const e = max( abs( uv.x ), abs( uv.y ) ), T = texture( this.shadowTexture, uv.add( 0.5 ) ).level( 0 ).r;
		const mean = mix( float( 1 ), float( 0.06 ), smoothstep( 0.2, 0.95, u.coverage ).mul( u.density.min( 1 ) ) ); // beyond the map: the average
		const below = smoothstep( u.base.add( u.thickness.mul( 0.4 ) ), u.base, p.y ); // peaks above the layer stand in the sun
		return mix( float( 1 ), mix( T, mean, smoothstep( 0.4, 0.49, e ) ), below.mul( u.shadowStrength ) );

	}

	// ------------------------------------------------------------ light

	/** Colour of the air near the horizon: the clear sky's, greyed and dimmed when clouds shut the light out. */
	hazy( sky ) { const u = this.u; return mix( sky, vec3( dot( sky, vec3( 0.25, 0.5, 0.25 ) ) ).mul( vec3( 0.94, 1, 1.08 ) ).mul( mix( float( 0.9 ), float( 0.5 ), u.dark ) ), u.veil ); }

	// sky light reaching the cloud, sampled once per ray
	// (under a closed sky most of it is sunlight that has soaked through the clouds, which is why overcast light is white)
	_ambient() { const a = this.atmosphere, n = vec3( this.u.night ).add( vec3( this.u.light ).mul( this.u.veil ).mul( mix( float( 0.055 ), float( 0.02 ), this.u.dark ) ) ); return { top: a.sky( vec3( 0.01, 1, 0 ) ).add( n ).toVar(), side: a.sky( vec3( 0.7, 0.12, 0.7 ) ).add( a.sky( vec3( - 0.7, 0.12, - 0.7 ) ) ).mul( 0.5 ).add( n ).toVar() }; }

	// Light that reaches a point behind optical depth `tau`. Real clouds scatter light many times, which carries it much deeper than a
	// single bounce; three octaves with less and less extinction and direction stand in for that (Wrenninge 2013).
	_scatter( tau, c ) {

		let s = float( 0 );
		for ( let o = 0; o < 3; o ++ ) { const k = 0.5 ** o, g = 0.62 ** o; s = s.add( mix( HG( c, - 0.18 * g ), HG( c, 0.8 * g ), 0.62 ).mul( exp( tau.mul( - ( 0.34 ** o ) ) ) ).mul( k ) ); }
		return s;

	}

	// ------------------------------------------------------------ flat clouds and wisps, for the sky dome

	/** Clouds painted on the sky in direction `dir`: vec4( light, transmittance ). */
	flat( dir, sheet = this.u.sheet ) { // `sheet`: 0 leaves only the wisps, because the volumetric pass draws the rest

		const u = this.u, A = this.atmosphere;
		return Fn( () => {

			const L = vec3( 0 ).toVar(), T = float( 1 ).toVar();
			If( dir.y.greaterThan( 0.005 ), () => {

				const c = dot( dir, u.lightDir ).toVar(), amb = this._ambient(), sky = this.hazy( A.sky( dir ) ).add( vec3( u.night ) ).toVar();
				const plane = ( H ) => { const y = max( dir.y, 0.005 ); return H.div( y.add( sqrt( y.mul( y ).add( H.mul( 4 / EARTH2 ) ) ) ).mul( 0.5 ) ); }; // distance to a sheet that curves with the planet
				const over = ( col, a, d ) => { const f = exp( d.mul( u.haze ).negate() ); L.addAssign( T.mul( a ).mul( mix( sky, col, f ) ) ); T.mulAssign( a.oneMinus() ); };
				If( float( sheet ).greaterThan( 0.5 ), () => {

					const d = plane( max( u.base.add( u.thickness.mul( 0.2 ) ).sub( u.cam.y ), 60 ) ).toVar(), p = u.cam.add( dir.mul( d ) ).toVar();
					p.y.assign( u.base.add( u.thickness.mul( 0.24 ) ).sub( dot( p.xz.sub( u.cam.xz ), p.xz.sub( u.cam.xz ) ).div( EARTH2 ) ) );
					const fine = texture( this.noise.map, p.xz.add( u.wind.mul( 1.12 ) ).div( MAP / 5 ) ).level( 0 ).a.toVar();
					const a0 = this.density( p, false ).toVar(), n = saturate( a0.sub( fine.oneMinus().mul( 0.35 ).mul( a0.oneMinus() ) ) ).toVar();
					// depth towards the sun, from one more read: bright rims on the sunny side, grey hearts
					const side = this.density( p.add( vec3( u.lightDir.x, 0, u.lightDir.z ).mul( 420 ) ).add( vec3( 0, u.thickness.mul( 0.12 ), 0 ) ).toVar(), false );
					const tau = n.mul( n.add( 0.12 ) ).mul( u.thickness ).mul( 0.007 ).toVar(), lit = this._scatter( side.mul( u.thickness ).mul( 0.0042 ).add( tau.mul( 0.35 ) ), c );
					over( vec3( u.light ).mul( lit ).mul( 1.9 ).add( mix( amb.side, amb.top, 0.4 ).mul( mix( float( 0.85 ), float( 0.42 ), saturate( tau.mul( 0.12 ).add( u.dark.mul( 0.5 ) ) ) ) ) ).add( vec3( 0.75, 0.82, 1 ).mul( u.flash.w ).mul( 0.35 ) ), exp( tau.negate() ).oneMinus().mul( smoothstep( 0.01, 0.06, dir.y ) ), d );

				} );
				const dh = plane( float( 8200 ).sub( u.cam.y ).max( 400 ) ).toVar(), q = u.cam.xz.add( dir.xz.mul( dh ) ).add( u.high ).div( 30000 ).toVar();
				const m = texture( this.noise.map, q ).level( 0 ), w = smoothstep( float( 0.95 ).sub( u.wisps.mul( 0.75 ) ), float( 1.35 ).sub( u.wisps.mul( 0.6 ) ), m.b.add( m.a.mul( 0.22 ) ) ).mul( 0.6 ).mul( smoothstep( 0.03, 0.16, dir.y ) );
				over( vec3( u.light ).mul( this._scatter( float( 0.35 ), c ) ).mul( 1.5 ).add( amb.top.mul( 0.9 ) ), w.mul( smoothstep( 0, 0.1, u.wisps ) ), dh );

			} );
			return vec4( L, T );

		} )();

	}

	// ------------------------------------------------------------ volumetric

	resize( w, h ) { // drawing-buffer pixels

		this.w = w; this.h = h;
		if ( ! this.volumetric ) return;
		const lw = Math.max( 16, Math.ceil( w / 4 ) ), lh = Math.max( 16, Math.ceil( h / 4 ) );
		if ( this.lw === lw && this.lh === lh ) return;
		this.lw = lw; this.lh = lh;
		for ( const t of this.textures || [] ) t.dispose();
		const mk = ( a, b, n ) => { const t = new THREE.StorageTexture( a, b ); t.type = THREE.HalfFloatType; t.generateMipmaps = false; t.minFilter = t.magFilter = THREE.LinearFilter; t.name = 'clouds.' + n; return t; };
		const low = mk( lw, lh, 'low' ), lowD = mk( lw, lh, 'lowDist' ), hist = [ 0, 1 ].map( () => [ mk( lw * 2, lh * 2, 'color' ), mk( lw * 2, lh * 2, 'dist' ) ] );
		this.textures = [ low, lowD, ...hist.flat() ]; this.hist = hist; this.fresh = 0;
		const u = this.u, A = this.atmosphere, LIGHT = 4;
		const v = this.v ??= { inv: uniform( new THREE.Matrix4() ), world: uniform( new THREE.Matrix4() ), prev: uniform( new THREE.Matrix4() ), off: uniform( new THREE.Vector2() ), seed: uniform( 0 ), keep: uniform( 0 ) };
		const size2 = vec2( lw * 2, lh * 2 );
		const ray = ( px ) => { const n = px.add( 0.5 ).div( size2 ), q = v.inv.mul( vec4( n.x.mul( 2 ).sub( 1 ), n.y.mul( - 2 ).add( 1 ), 1, 1 ) ); return normalize( v.world.mul( vec4( q.xyz.div( q.w ), 0 ) ).xyz ); };

		this.kMarch = computeKernel( Fn( () => {

			const px = vec2( float( globalId.x ), float( globalId.y ) ).mul( 2 ).add( v.off ), dir = ray( px ).toVar(), cam = u.cam;
			const L = vec3( 0 ).toVar(), T = float( 1 ).toVar(), dSum = float( 0 ).toVar(), wSum = float( 0 ).toVar();
			// where the ray is inside the layer. Its bottom bends down with the planet, so look a little below it
			const lo = u.base.sub( 160 ), hi = u.base.add( u.thickness ), iy = float( 1 ).div( select( abs( dir.y ).lessThan( 1e-4 ), 1e-4, dir.y ) );
			const ta = lo.sub( cam.y ).mul( iy ).toVar(), tb = hi.sub( cam.y ).mul( iy ).toVar();
			const t0 = max( min( ta, tb ), 0 ).toVar(), t1 = min( max( ta, tb ), FAR ).toVar();
			If( t1.greaterThan( t0 ), () => {

				const c = dot( dir, u.lightDir ).toVar(), amb = this._ambient(), sky = this.hazy( A.sky( normalize( vec3( dir.x, max( dir.y, 0.015 ), dir.z ) ) ) ).add( vec3( u.night ) ).toVar();
				const jitter = fract( fract( dot( vec2( float( globalId.x ), float( globalId.y ) ), vec2( 0.06711056, 0.00583715 ) ) ).mul( 52.9829189 ).add( v.seed ) ).toVar();
				const span = t1.sub( t0 ), prev = t0.toVar();
				// heavy cloud is mottled: darker where more is piled on top
				const e0 = cam.xz.add( dir.xz.mul( t0 ) ).add( u.wind ).toVar(), heavy = texture( this.noise.map, e0.div( 9500 ) ).level( 0 ).a.mul( 0.55 ).add( texture( this.noise.map, e0.div( 26000 ) ).level( 0 ).g.mul( 0.45 ) );
				const mottle = mix( float( 1 ), smoothstep( 0.3, 0.68, heavy ).mul( 1.15 ).add( 0.45 ), u.veil.mul( u.dark.mul( 0.5 ).add( 0.5 ) ) ).toVar();
				Loop( { start: int( 0 ), end: u.steps, type: 'int', condition: '<' }, ( { i } ) => {

					// steps grow with distance, like the pixels do
					const e = float( i ).add( 1 ).div( float( u.steps ) ), next = t0.add( span.mul( mix( e, e.mul( e ), saturate( span.div( 12000 ) ) ) ) ).toVar(), dt = next.sub( prev ).toVar(), t = prev.add( dt.mul( jitter ) ).toVar();
					prev.assign( next );
					const p = cam.add( dir.mul( t ) ).toVar(), d = this.density( p, true ).toVar();
					If( d.greaterThan( 0.004 ), () => {

						const tau = float( 0 ).toVar();
						let s = 0; // samples towards the light, each twice as far as the last
						for ( let k = 0; k < LIGHT; k ++ ) { const len = 45 * 2 ** k; tau.addAssign( this.density( p.add( u.lightDir.mul( s + len * 0.5 ) ).toVar(), false ).mul( len ) ); s += len; }
						tau.mulAssign( this.sigma );
						const h = saturate( p.y.sub( u.base ).div( u.thickness ) ), sig = d.mul( this.sigma ).toVar();
						const powder = mix( float( 1 ), exp( sig.mul( - 160 ) ).oneMinus(), saturate( c.mul( - 0.5 ).add( 0.5 ) ).mul( 0.55 ) ); // dark creases, seen with the sun behind you
						const S = vec3( u.light ).mul( this._scatter( tau, c ) ).mul( powder ).mul( 1.9 ).add( mix( amb.side.mul( 0.5 ), amb.top, h.mul( 0.75 ).add( 0.1 ) ).mul( mix( float( 0.9 ), float( 0.62 ), u.dark ) ).mul( mix( float( 1.35 ), float( 0.6 ), d.mul( 1.4 ).min( 1 ) ) ) ).toVar(); // thin parts let more sky through
						const fl = p.sub( u.flash.xyz ); S.addAssign( vec3( 0.72, 0.8, 1 ).mul( u.flash.w ).mul( exp( dot( fl, fl ).div( - 2.2e6 ) ).mul( 4 ).add( 0.03 ) ) );
						const Ts = exp( sig.mul( dt ).negate() ).toVar(), a = T.mul( Ts.oneMinus() ).toVar();
						L.addAssign( S.mul( mix( float( 1 ), float( 0.8 ), u.dark ) ).mul( a ) );
						dSum.addAssign( t.mul( a ) ); wSum.addAssign( a ); T.mulAssign( Ts );
						If( T.lessThan( 0.015 ), () => { T.assign( 0 ); Break(); } );

					} );

				} );
				// the air between here and the cloud
				const dist = dSum.div( max( wSum, 1e-4 ) ), f = exp( dist.mul( u.haze ).negate() );
				L.mulAssign( mottle );
				L.assign( mix( sky.mul( T.oneMinus() ), L, f ) );
				const edge = smoothstep( 0, 0.02, abs( dir.y ).add( smoothstep( 0, 400, abs( cam.y.sub( u.base ) ) ).oneMinus() ) ); // nothing useful at the exact horizon
				L.mulAssign( edge ); T.assign( mix( float( 1 ), T, edge ) );

			} );
			const id = uvec2( globalId.xy );
			textureStore( low, id, vec4( L, T ) ).toWriteOnly();
			textureStore( lowD, id, vec4( select( wSum.greaterThan( 1e-3 ), dSum.div( max( wSum, 1e-3 ) ), FAR ).div( 1000 ), 0, 0, 1 ) ).toWriteOnly();

		} )(), [ 8, 8, 1 ] );

		this.kResolve = [ 0, 1 ].map( ( w ) => computeKernel( Fn( () => {

			const [ outC, outD ] = hist[ w ], [ inC ] = hist[ 1 - w ];
			const P = vec2( float( globalId.x ), float( globalId.y ) ).toVar(), block = floor( P.div( 2 ) ).toVar(), isNew = length( P.sub( block.mul( 2 ) ).sub( v.off ) ).lessThan( 0.1 );
			const uvL = P.sub( v.off ).div( 2 ).add( 0.5 ).div( vec2( lw, lh ) ).toVar(), now = texture( low, uvL ).level( 0 ).toVar(), dist = texture( lowD, uvL ).level( 0 ).r.toVar();
			const lo = now.toVar(), hi = now.toVar();
			for ( const [ x, y ] of [ [ - 1, 0 ], [ 1, 0 ], [ 0, - 1 ], [ 0, 1 ], [ 1, 1 ], [ - 1, - 1 ] ] ) { const s = texture( low, uvL.add( vec2( x / lw, y / lh ) ) ).level( 0 ).toVar(); lo.assign( min( lo, s ) ); hi.assign( max( hi, s ) ); }
			const q = v.prev.mul( vec4( u.cam.add( ray( P ).mul( dist.mul( 1000 ) ) ), 1 ) ).toVar(), was = q.xy.div( q.w ).mul( vec2( 0.5, - 0.5 ) ).add( 0.5 ).toVar();
			const inside = q.w.greaterThan( 0 ).and( was.x.greaterThan( 0 ) ).and( was.y.greaterThan( 0 ) ).and( was.x.lessThan( 1 ) ).and( was.y.lessThan( 1 ) );
			const pad = hi.sub( lo ).mul( 0.25 ).add( 0.01 ), old = clamp( texture( inC, was ).level( 0 ), lo.sub( pad ), hi.add( pad ) );
			const k = select( inside, v.keep, 0 ).mul( select( isNew, 0.62, 0.96 ) );
			textureStore( outC, uvec2( globalId.xy ), mix( now, old, k ) ).toWriteOnly();
			textureStore( outD, uvec2( globalId.xy ), vec4( dist, 0, 0, 1 ) ).toWriteOnly();

		} )(), [ 8, 8, 1 ] ) );

	}

	// ------------------------------------------------------------ per frame

	/** windX, windZ: m/s at cloud height */
	update( camera, dt, windX, windZ ) {

		const u = this.u, r = this.renderer, D = this.drift;
		D.x -= windX * dt; D.z -= windZ * dt; D.hx -= windX * 2.2 * dt; D.hz -= windZ * 2.2 * dt;
		const wrap = 10374000; // a common multiple of all the repeats, so it never jumps
		u.wind.value.set( D.x % wrap, D.z % wrap ); u.high.value.set( D.hx % 30000, D.hz % 30000 );
		u.evolve.value = ( u.evolve.value + dt * 1.6 ) % ( 3600 * 760 );
		u.cam.value.copy( camera.position );

		// shadow map, centred ahead of the camera and moved in whole texels
		const n = this.Q.shadow, e = u.shadowExtent.value, cell = e / n * 8;
		const cx = Math.round( camera.position.x / cell ) * cell, cz = Math.round( camera.position.z / cell ) * cell;
		const jumped = Math.hypot( cx - u.shadowCenter.value.x, cz - u.shadowCenter.value.y ) > 1 || this._stale;
		u.shadowCenter.value.set( cx, cz ); this._stale = false;
		for ( let k = 0; k < ( jumped ? 4 : 1 ); k ++ ) { u.row.value = ( this.frame + k ) & 3; r.compute( this.kShadow, [ n / 8, n / 32, 1 ] ); }

		if ( this.volumetric && this.lw ) {

			const v = this.v, w = this.frame & 1, o = [ [ 0, 0 ], [ 1, 1 ], [ 1, 0 ], [ 0, 1 ] ][ this.frame & 3 ];
			v.inv.value.copy( camera.projectionMatrixInverse ); v.world.value.copy( camera.matrixWorld );
			v.off.value.set( ...o ); v.seed.value = ( this.frame * 0.61803 ) % 1; v.keep.value = this.fresh > 0 ? 1 : 0;
			r.compute( this.kMarch, [ Math.ceil( this.lw / 8 ), Math.ceil( this.lh / 8 ), 1 ] );
			r.compute( this.kResolve[ w ], [ Math.ceil( this.lw / 4 ), Math.ceil( this.lh / 4 ), 1 ] );
			( v.now ??= new THREE.Matrix4() ).multiplyMatrices( camera.projectionMatrix, camera.matrixWorldInverse );
			v.prev.value.copy( v.now );
			this.colorNode.value = this.hist[ w ][ 0 ]; this.distNode.value = this.hist[ w ][ 1 ];
			this.fresh ++;

		}
		this.frame ++;

	}

	setVolumetric( on, steps = this.Q.steps ) {

		this.volumetric = on; this.u.sheet.value = on ? 0 : 1; this.u.steps.value = steps;
		if ( on ) { this.resize( this.w, this.h ); this.fresh = 0; } else this.colorNode.value = this.distNode.value = this.blank;

	}

	cut() { this.fresh = 0; this._stale = true; } // after a camera jump: forget the old picture

	/** Lays the volumetric clouds over a scene colour. `dist` = metres to whatever the pixel shows (huge for sky). */
	composite( color, dist, uv ) {

		const c = this.colorNode.sample( uv ), d = this.distNode.sample( uv ).r.mul( 1000 );
		const k = saturate( dist.sub( d.mul( 0.96 ) ).div( d.mul( 0.08 ).add( 60 ) ) ); // hills in front of the cloud stay clear, peaks inside it fade
		return mix( color, color.mul( c.a ).add( c.rgb ), k );

	}

}
