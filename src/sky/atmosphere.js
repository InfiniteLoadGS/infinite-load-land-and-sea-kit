// Physically based sky, after Hillaire 2020, "A Scalable and Production Ready Sky and Atmosphere Rendering Technique".
//
// Air is modelled as three things, each thinning out with height:
//   Rayleigh  gas molecules, far smaller than a wavelength. They scatter blue ~6× more than red: blue noon, red sunset
//   Mie       dust and droplets. They scatter all colours alike, mostly forwards: the white glare around the sun, and haze
//   ozone     a layer near 25 km that absorbs orange. Without it twilight turns yellow-green instead of deep blue
//
// Three small tables are filled by compute shaders, so a pixel of sky costs a single texture read:
//   transmittance  256×64   how much light survives from the top of the air to a point. Refilled when the haze changes
//   multi          32×32    light that has bounced more than twice (a closed-form series). Same
//   view           256×128  the finished sky for the camera's height and the current sun. Refilled when the sun moves
//
// Lengths are kilometres in here and metres everywhere else.

import * as THREE from 'three/webgpu';
import { Fn, If, Loop, Break, float, int, vec2, vec3, vec4, uvec2, uniform, globalId, computeKernel, storageTexture, textureStore, texture,
	abs, acos, asin, atan, clamp, cos, dot, exp, length, max, min, mix, normalize, pow, saturate, select, sign, sin, smoothstep, sqrt } from 'three/tsl';

const RG = 6360, RT = 6460; // planet and top of the atmosphere
const RAYLEIGH = [ 5.802e-3, 13.558e-3, 33.1e-3 ], OZONE = [ 0.650e-3, 1.881e-3, 0.085e-3 ], MIE_S = 3.996e-3, MIE_A = 0.44e-3; // per km at sea level
const HR = 8, HM = 1.2; // scale heights

export class Atmosphere {

	constructor( renderer ) {

		this.renderer = renderer;
		this.u = {
			sun: uniform( new THREE.Vector3( 0, 1, 0 ) ),
			light: uniform( 9 ), // illuminance of the sun above the air, in the scene's light units
			rayleigh: uniform( 1 ), mie: uniform( 1 ),
			height: uniform( 0.05 ), // camera, km
			mieG: uniform( 0.8 ),
			ground: uniform( new THREE.Color( 0.12, 0.13, 0.14 ) ),
		};
		const tex = ( w, h, name, wrap = false ) => { const t = new THREE.StorageTexture( w, h ); t.type = THREE.HalfFloatType; t.generateMipmaps = false; t.minFilter = t.magFilter = THREE.LinearFilter; if ( wrap ) t.wrapS = THREE.RepeatWrapping; t.name = name; return t; };
		this.trans = tex( 256, 64, 'sky.transmittance' );
		this.multi = tex( 32, 32, 'sky.multi' );
		this.view = tex( 256, 128, 'sky.view', true );
		this._build();
		this._key = ''; this._viewKey = '';

	}

	_build() {

		const u = this.u, WG = [ 8, 8, 1 ];
		// scattering and extinction at radius r
		const medium = ( r ) => {

			const h = max( r.sub( RG ), 0 );
			const ray = vec3( ...RAYLEIGH ).mul( exp( h.div( - HR ) ).mul( u.rayleigh ) ).toVar();
			const dm = exp( h.div( - HM ) ).mul( u.mie ).toVar();
			const oz = max( float( 1 ).sub( abs( h.sub( 25 ) ).div( 15 ) ), 0 );
			return { ray, mie: dm.mul( MIE_S ).toVar(), ext: ray.add( dm.mul( MIE_S + MIE_A ) ).add( vec3( ...OZONE ).mul( oz ) ).toVar() };

		};
		// distance to a sphere of radius R from radius r along a ray whose zenith cosine is mu (−1 = miss)
		const toTop = ( r, mu ) => r.mul( mu ).negate().add( sqrt( max( r.mul( r ).mul( mu.mul( mu ).sub( 1 ) ).add( RT * RT ), 0 ) ) );
		const toGround = ( r, mu ) => { const d = r.mul( r ).mul( mu.mul( mu ).sub( 1 ) ).add( RG * RG ).toVar(); return select( d.greaterThan( 0 ).and( mu.lessThan( 0 ) ), r.mul( mu ).negate().sub( sqrt( max( d, 0 ) ) ), - 1 ); };

		const H = Math.sqrt( RT * RT - RG * RG );
		const transUV = ( r, mu ) => { // Bruneton's mapping: most texels near the horizon

			const rho = sqrt( max( r.mul( r ).sub( RG * RG ), 0 ) ).toVar(), d = toTop( r, mu ), dMin = float( RT ).sub( r ), dMax = rho.add( H );
			return vec2( d.sub( dMin ).div( dMax.sub( dMin ) ), rho.div( H ) ).mul( vec2( 255 / 256, 63 / 64 ) ).add( vec2( 0.5 / 256, 0.5 / 64 ) );

		};
		this._sunAt = ( r, mu ) => texture( this.trans, transUV( r, mu ) ).level( 0 ).rgb.mul( smoothstep( - 0.006, 0.006, mu.add( sqrt( max( float( 1 ).sub( float( RG * RG ).div( r.mul( r ) ) ), 0 ) ) ) ) ); // 0 behind the planet

		this.kTrans = computeKernel( Fn( () => {

			const uv = vec2( float( globalId.x ).div( 255 ), float( globalId.y ).div( 63 ) );
			const rho = uv.y.mul( H ).toVar(), r = sqrt( rho.mul( rho ).add( RG * RG ) ).toVar();
			const dMin = float( RT ).sub( r ), dMax = rho.add( H ), d = dMin.add( uv.x.mul( dMax.sub( dMin ) ) ).toVar();
			const mu = select( d.lessThan( 1e-4 ), 1, clamp( float( H * H ).sub( rho.mul( rho ) ).sub( d.mul( d ) ).div( r.mul( d ).mul( 2 ).max( 1e-5 ) ), - 1, 1 ) ).toVar();
			const tau = vec3( 0 ).toVar(), dt = d.div( 40 );
			Loop( { start: int( 0 ), end: int( 40 ), type: 'int', condition: '<' }, ( { i } ) => {

				const t = float( i ).add( 0.5 ).mul( dt );
				tau.addAssign( medium( sqrt( r.mul( r ).add( t.mul( t ) ).add( r.mul( mu ).mul( t ).mul( 2 ) ) ) ).ext.mul( dt ) );

			} );
			textureStore( this.trans, uvec2( globalId.xy ), vec4( exp( tau.negate() ), 1 ) ).toWriteOnly();

		} )(), WG );

		// light gathered along a ray. multi = false: also returns the two terms the multiple-scattering series needs
		const march = ( r0, dir, sun, steps, full ) => {

			const mu = dir.y, tg = toGround( r0, mu ).toVar(), hit = tg.greaterThan( 0 ).toVar(), T = select( hit, tg, toTop( r0, mu ) ).toVar();
			const L = vec3( 0 ).toVar(), f = vec3( 0 ).toVar(), thru = vec3( 1 ).toVar(), cosS = dot( dir, sun ).toVar(), prev = float( 0 ).toVar();
			const g = u.mieG, pR = cosS.mul( cosS ).add( 1 ).mul( 3 / ( 16 * Math.PI ) );
			const pM = float( 3 / ( 8 * Math.PI ) ).mul( g.mul( g ).oneMinus() ).mul( cosS.mul( cosS ).add( 1 ) ).div( g.mul( g ).add( 2 ).mul( pow( g.mul( g ).add( 1 ).sub( g.mul( cosS ).mul( 2 ) ).max( 1e-4 ), 1.5 ) ) );
			Loop( { start: int( 0 ), end: int( steps ), type: 'int', condition: '<' }, ( { i } ) => {

				const e = float( i ).add( 1 ).div( steps ), t1 = T.mul( full ? e.mul( e ) : e ).toVar(), dt = t1.sub( prev ).toVar(), t = prev.add( dt.mul( 0.5 ) ).toVar();
				prev.assign( t1 );
				const p = vec3( dir.x.mul( t ), r0.add( dir.y.mul( t ) ), dir.z.mul( t ) ).toVar(), r = length( p ).toVar(), muS = dot( p, sun ).div( r ).toVar();
				const m = medium( r ), stepT = exp( m.ext.mul( dt ).negate() ).toVar(), sunT = this._sunAt( r, muS ).toVar();
				let S;
				if ( full ) {

					const ms = texture( this.multi, vec2( muS.mul( 0.5 ).add( 0.5 ), saturate( r.sub( RG ).div( RT - RG ) ) ).mul( 31 / 32 ).add( 0.5 / 32 ) ).level( 0 ).rgb;
					S = sunT.mul( m.ray.mul( pR ).add( m.mie.mul( pM ) ) ).add( ms.mul( m.ray.add( m.mie ) ) );

				} else {

					S = sunT.mul( m.ray.add( m.mie ) ).mul( 1 / ( 4 * Math.PI ) );
					const s = m.ray.add( m.mie );
					f.addAssign( thru.mul( s.sub( s.mul( stepT ) ).div( m.ext ) ) );

				}
				L.addAssign( thru.mul( S.sub( S.mul( stepT ) ).div( m.ext ) ) );
				thru.mulAssign( stepT );

			} );
			If( hit, () => { // sunlight bouncing off the ground

				const p = vec3( dir.x.mul( T ), r0.add( dir.y.mul( T ) ), dir.z.mul( T ) ), muS = dot( normalize( p ), sun ).toVar();
				L.addAssign( thru.mul( this._sunAt( float( RG + 0.01 ), muS ) ).mul( saturate( muS ) ).mul( vec3( u.ground ) ).div( Math.PI ) );

			} );
			return { L, f };

		};

		this.kMulti = computeKernel( Fn( () => {

			const uv = vec2( float( globalId.x ), float( globalId.y ) ).div( 31 ), muS = uv.x.mul( 2 ).sub( 1 ).toVar(), r = uv.y.mul( RT - RG - 0.02 ).add( RG + 0.01 ).toVar();
			const sun = vec3( sqrt( max( muS.mul( muS ).oneMinus(), 0 ) ), muS, 0 ).toVar(), L2 = vec3( 0 ).toVar(), fms = vec3( 0 ).toVar();
			const N = 8;
			Loop( { start: int( 0 ), end: int( N * N ), type: 'int', condition: '<' }, ( { i } ) => {

				const a = float( i.mod( N ) ).add( 0.5 ).div( N ).mul( Math.PI * 2 ), c = float( i.div( N ) ).add( 0.5 ).div( N ).mul( 2 ).sub( 1 ).toVar(), s = sqrt( c.mul( c ).oneMinus() );
				const o = march( r, vec3( cos( a ).mul( s ), c, sin( a ).mul( s ) ).toVar(), sun, 16, false );
				L2.addAssign( o.L.div( N * N ) ); fms.addAssign( o.f.div( N * N ) );

			} );
			textureStore( this.multi, uvec2( globalId.xy ), vec4( L2.div( vec3( 1 ).sub( fms ) ), 1 ) ).toWriteOnly();

		} )(), WG );

		this.kView = computeKernel( Fn( () => {

			const a = float( globalId.x ).add( 0.5 ).div( 256 ).sub( 0.5 ).mul( Math.PI * 2 ), v = float( globalId.y ).add( 0.5 ).div( 128 ).mul( 2 ).sub( 1 ).toVar();
			const lat = v.mul( v ).mul( sign( v ) ).mul( Math.PI / 2 ).toVar();
			const dir = vec3( sin( a ).mul( cos( lat ) ), sin( lat ), cos( a ).mul( cos( lat ) ) ).toVar();
			const o = march( u.height.max( 0.002 ).add( RG ).toVar(), dir, vec3( u.sun ), 32, true );
			textureStore( this.view, uvec2( globalId.xy ), vec4( o.L.mul( u.light ), 1 ) ).toWriteOnly();

		} )(), WG );

	}

	// ------------------------------------------------------------ use in shaders

	/** Radiance of the clear sky in a direction. One texture read. */
	sky( dir ) {

		const lat = asin( clamp( dir.y, - 1, 1 ) ), v = sqrt( abs( lat ).div( Math.PI / 2 ) ).mul( sign( lat ) );
		return texture( this.view, vec2( atan( dir.x, dir.z ).div( Math.PI * 2 ).add( 0.5 ), v.mul( 0.5 ).add( 0.5 ).clamp( 0.004, 0.996 ) ) ).level( 0 ).rgb;

	}

	// ------------------------------------------------------------ CPU

	/** Colour of sunlight after crossing the air, for the directional light: the same integral as the table. */
	sunlight( elevation, out = new THREE.Color() ) {

		const mu = Math.sin( Math.max( elevation, - 0.8 ) * Math.PI / 180 ), r0 = RG + 0.05, d = - r0 * mu + Math.sqrt( r0 * r0 * ( mu * mu - 1 ) + RT * RT ), n = 48, tau = [ 0, 0, 0 ];
		for ( let i = 0; i < n; i ++ ) {

			const a = ( i / n ) ** 2 * d, b = ( ( i + 1 ) / n ) ** 2 * d, t = ( a + b ) / 2, h = Math.max( Math.sqrt( r0 * r0 + t * t + 2 * r0 * mu * t ) - RG, 0 );
			const R = Math.exp( - h / HR ) * this.u.rayleigh.value, M = Math.exp( - h / HM ) * this.u.mie.value * ( MIE_S + MIE_A ), O = Math.max( 1 - Math.abs( h - 25 ) / 15, 0 );
			for ( let c = 0; c < 3; c ++ ) tau[ c ] += ( RAYLEIGH[ c ] * R + M + OZONE[ c ] * O ) * ( b - a );

		}
		return out.setRGB( ...tau.map( ( t ) => Math.exp( - t ) ) );

	}

	update( cameraHeight = 50 ) {

		const u = this.u, r = this.renderer;
		u.height.value = THREE.MathUtils.clamp( Math.round( cameraHeight / 50 ) * 0.05, 0.05, 20 );
		const key = [ u.rayleigh.value.toFixed( 3 ), u.mie.value.toFixed( 3 ) ].join();
		if ( key !== this._key ) { this._key = key; this._viewKey = ''; r.compute( this.kTrans, [ 32, 8, 1 ] ); r.compute( this.kMulti, [ 4, 4, 1 ] ); }
		const s = u.sun.value, vk = [ s.x.toFixed( 4 ), s.y.toFixed( 4 ), s.z.toFixed( 4 ), u.light.value.toFixed( 3 ), u.height.value ].join();
		if ( vk !== this._viewKey ) { this._viewKey = vk; r.compute( this.kView, [ 32, 16, 1 ] ); return true; }
		return false;

	}

}
